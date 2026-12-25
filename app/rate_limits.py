"""Shared per-minute pacing and Gemini cooldowns for subtitle requests."""
import asyncio
import hashlib
import os
import sqlite3
import time

from app import storage


class QuotaBudgetError(RuntimeError):
    pass


class GeminiRateLimitError(ValueError):
    def __init__(self, retry_after=0, *, from_provider=False):
        super().__init__('Gemini-ի հարցումների կամ քվոտայի սահմանաչափը հասել է (HTTP 429)։ '
                         'Սպասիր, ստուգիր API-ի սահմանաչափերը և կրկնիր թարգմանությունը։')
        self.retry_after = retry_after
        self.from_provider = from_provider


def limits(model):
    # Leave headroom below the owner's observed quotas. Unknown models fail safe.
    defaults = (10, 200000) if model == 'gemini-3.1-flash-lite' else (3, 200000)
    return tuple(min(default, max(1, int(os.getenv(name, default)))) for name, default in zip(
        ('GEMINI_SAFE_RPM', 'GEMINI_SAFE_TPM'), defaults))


def _budget_schema(db):
    db.execute('CREATE TABLE IF NOT EXISTS gemini_requests (model TEXT, sent REAL, tokens INTEGER)')
    if 'project' not in {row[1] for row in db.execute('PRAGMA table_info(gemini_requests)')}:
        # Existing requests stay in the legacy scope.
        db.execute("ALTER TABLE gemini_requests ADD COLUMN project TEXT NOT NULL DEFAULT ''")
    db.execute('CREATE TABLE IF NOT EXISTS gemini_key_projects (key_hash TEXT PRIMARY KEY, project TEXT NOT NULL)')
    db.execute('CREATE INDEX IF NOT EXISTS gemini_requests_project_model_sent ON gemini_requests(project,model,sent)')
    db.execute('CREATE TABLE IF NOT EXISTS gemini_cooldowns (project TEXT, model TEXT, retry_at REAL, PRIMARY KEY(project,model))')


def _project(db):
    key_hash = hashlib.sha256(os.getenv('GEMINI_API_KEY', '').encode()).hexdigest()
    registered = db.execute('SELECT project FROM gemini_key_projects WHERE key_hash=?', (key_hash,)).fetchone()
    return registered[0] if registered else ''


def register_project(api_key, project):
    """Associate a key with its owner-supplied project without storing the key.

    Keys for the same project share one budget. Unregistered keys retain the
    conservative legacy budget rather than obtaining a fresh budget per key.
    """
    if not api_key or not project or project != project.strip():
        raise ValueError('An API key and its Google Cloud project ID are required.')
    key_hash = hashlib.sha256(api_key.encode()).hexdigest()
    storage.DB.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(storage.DB, timeout=10) as db:
        db.execute('BEGIN IMMEDIATE')
        _budget_schema(db)
        existing = db.execute('SELECT project FROM gemini_key_projects WHERE key_hash=?', (key_hash,)).fetchone()
        if existing and existing[0] != project:
            raise ValueError('This key is already registered to a different project.')
        db.execute('INSERT OR IGNORE INTO gemini_key_projects VALUES (?,?)', (key_hash, project))


def record_cooldown(model, delay):
    """Keep other jobs and manual retries from calling Gemini during a cooldown."""
    with sqlite3.connect(storage.DB, timeout=10) as db:
        db.execute('BEGIN IMMEDIATE')
        _budget_schema(db)
        db.execute('INSERT INTO gemini_cooldowns VALUES (?,?,?) ON CONFLICT(project,model) '
                   'DO UPDATE SET retry_at=MAX(retry_at,excluded.retry_at)',
                   (_project(db), model, time.time() + delay))


def reserve(model, tokens, now=None):
    """Atomically reserve a call, or return seconds until minute capacity frees."""
    now = time.time() if now is None else now
    rpm, tpm = limits(model)
    if tokens > tpm:
        raise QuotaBudgetError('Subtitle request exceeds the safe token budget. Use a smaller subtitle chunk.')
    storage.DB.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(storage.DB, timeout=10) as db:
        db.execute('BEGIN IMMEDIATE')
        _budget_schema(db)
        project = _project(db)
        cooldown = db.execute('SELECT retry_at FROM gemini_cooldowns WHERE project=? AND model=?', (project, model)).fetchone()
        if cooldown and cooldown[0] > now:
            # The worker waits outside the chunk deadline.
            raise GeminiRateLimitError(cooldown[0] - now)
        db.execute('DELETE FROM gemini_requests WHERE sent <= ?', (now - 61,))
        recent = db.execute('SELECT sent,tokens FROM gemini_requests WHERE model=? AND project=? AND sent>? ORDER BY sent',
                            (model, project, now - 61)).fetchall()
        if len(recent) >= rpm or sum(row[1] for row in recent) + tokens > tpm:
            return max(0.1, recent[0][0] + 61 - now)
        db.execute('INSERT INTO gemini_requests (model,sent,tokens,project) VALUES (?,?,?,?)', (model, now, tokens, project))
    return 0


async def acquire(model, contents, instruction, schema):
    # UTF-8 bytes conservatively overestimate text tokens without another API call.
    tokens = len((contents + instruction + schema).encode('utf-8')) + 4096
    while True:
        delay = reserve(model, tokens)
        if not delay:
            return
        await asyncio.sleep(delay)
