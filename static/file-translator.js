/* Process subtitle files in selection order and show unfinished jobs. */
(() => {
  'use strict';
  const $=id=>document.getElementById(id);
  const form=$('file-translation-form');
  const input=$('translate-file');
  const list=$('file-translation-queue');
  const template=$('file-translation-row');
  const selectionError=$('file-selection-error');
  const storageStatus=$('file-queue-storage-status');
  const entries=new Set();
  const waiting=[];
  const endpoint='/api/subtitle-files';
  const jobKey='haysub:file-job';
  const queueKey='haysub:file-queue';
  let queueId,queueDatabase;
  let active=null;
  let timer=null;
  let pollVersion=0;
  let timingSample=null;

  function show(entry,text,error=false){
    entry.status.textContent=text;
    entry.status.classList.toggle('error',error);
  }

  function addEntry(file,id=null,filename=file?.name||''){
    const row=template.content.firstElementChild.cloneNode(true);
    const entry={row,file,id,phase:'queued',changing:false};
    for(const name of ['name','cache','progress','status','retry','cancel','remove']){
      entry[name]=row.querySelector(`[data-file-${name}]`);
    }
    entry.name.textContent=filename;
    entry.retry.addEventListener('click',async()=>{
      if(entry.phase!=='stopped'||!entry.id||entry.changing)return;
      list.append(row);
      enqueue(entry);
      updateControls();
      await saveQueue();
      return startNext();
    });
    entry.cancel.addEventListener('click',()=>changeJob(entry,false));
    entry.remove.addEventListener('click',()=>changeJob(entry,true));
    entries.add(entry);
    list.append(row);
    list.hidden=false;
    return entry;
  }

  function enqueue(entry){
    entry.phase='queued';
    waiting.push(entry);
    show(entry,'Սպասում է հերթին։');
  }

  function updateControls(){
    for(const entry of entries){
      const queued=entry.phase==='queued';
      const running=entry.phase==='active'&&Boolean(entry.id);
      const stopped=entry.phase==='stopped'&&Boolean(entry.id);
      entry.cancel.hidden=!running;
      entry.cancel.disabled=entry.changing;
      entry.retry.hidden=!stopped;
      entry.retry.disabled=entry.changing;
      entry.remove.hidden=!queued&&!running&&!stopped;
      entry.remove.disabled=entry.changing||(stopped&&Boolean(active)&&entry!==active);
      entry.remove.textContent=queued?'Հեռացնել հերթից':'Կանգնեցնել և հեռացնել գործընթացը';
    }
  }

  function removeEntry(entry){
    const index=waiting.indexOf(entry);
    if(index!==-1)waiting.splice(index,1);
    entries.delete(entry);
    entry.row.remove();
    list.hidden=entries.size===0;
  }

  async function request(url,options){
    const response=await fetch(url,options);
    if(!response.ok){
      let error;try{error=await response.json();}catch{}
      const failure=Error(typeof error?.detail==='string'?error.detail:`HTTP ${response.status}: ${response.statusText||'Չհաջողվեց կատարել հարցումը։'}`);
      failure.status=response.status;throw failure;
    }
    return response.json();
  }
  function remember(id){try{if(id)sessionStorage.setItem(jobKey,id);else sessionStorage.removeItem(jobKey);}catch{}}

  function openQueueDatabase(){
    return new Promise((resolve,reject)=>{
      const request=indexedDB.open('haysub-subtitle-queue',1);
      request.onupgradeneeded=()=>request.result.createObjectStore('queues');
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error);
    });
  }

  function queueStorageError(){
    storageStatus.textContent='Չհաջողվեց պահպանել թարգմանության հերթը դիտարկիչում։ Էջը թարմացնելիս սպասող ֆայլերը կարող են կորել։';
    storageStatus.hidden=false;
  }

  function saveQueue(){
    if(!queueDatabase)return Promise.resolve();
    const record=entry=>({file:entry.file,id:entry.id,filename:entry.name.textContent,starting:entry.starting});
    const pending=waiting.map(record);
    const current=active?.phase==='active'?record(active):null;
    return new Promise(resolve=>{
      try{
        const transaction=queueDatabase.transaction('queues','readwrite');
        transaction.oncomplete=()=>{
          storageStatus.hidden=true;
          resolve();
        };
        transaction.onabort=()=>{
          queueStorageError();
          resolve();
        };
        const store=transaction.objectStore('queues');
        if(current||pending.length)store.put({current,pending},queueId);
        else store.delete(queueId);
      }catch{
        queueStorageError();
        resolve();
      }
    });
  }

  async function restoreQueue(){
    let savedId,savedQueue;
    try{
      savedId=sessionStorage.getItem(jobKey);
      queueId=sessionStorage.getItem(queueKey);
      if(!queueId){
        queueId=Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
        sessionStorage.setItem(queueKey,queueId);
      }
      queueDatabase=await openQueueDatabase();
      savedQueue=await new Promise((resolve,reject)=>{
        const request=queueDatabase.transaction('queues').objectStore('queues').get(queueId);
        request.onsuccess=()=>resolve(request.result);
        request.onerror=()=>reject(request.error);
      });
    }catch{
      queueDatabase=null;
      queueStorageError();
    }
    const current=savedQueue?.current;
    if(current?.starting&&(!savedId||current.id===savedId)){
      enqueue(addEntry(current.file,current.id,current.filename));
    }else if(savedId||current?.id){
      active=addEntry(null,savedId||current.id,current?.filename);
      active.phase='active';
      show(active,'Վերականգնվում է թարգմանության վիճակը…');
    }
    for(const item of savedQueue?.pending||[]){
      enqueue(addEntry(item.file,item.id,item.filename));
    }
    updateControls();
    if(active)void poll(active);
    else void startNext();
  }

  function remainingTime(state){
    if(!state.running){timingSample=null;return '';}
    const now=Date.now();
    if(!timingSample||timingSample.id!==state.id||state.completed<timingSample.completed){
      timingSample={id:state.id,completed:state.completed,started:now};
    }
    let seconds=state.estimated_remaining_seconds;
    if(!Number.isFinite(seconds)||seconds<=0){
      // Older running servers may omit ETA. Measure observed progress locally,
      // excluding subtitles already restored before this page was opened.
      const gained=state.completed-timingSample.completed;
      const observed=gained>0?(now-timingSample.started)/1000/gained:0;
      const chunkSize=state.active_chunk?Math.max(1,state.active_chunk.last-state.active_chunk.first+1):0;
      const current=chunkSize&&state.elapsed>0?state.elapsed/chunkSize:0;
      const pace=Math.max(observed,current);
      if(pace>0)seconds=Math.ceil(pace*(state.total-state.completed));
    }
    if(!Number.isFinite(seconds)||seconds<=0)return ' · Մնացած ժամանակը հաշվարկվում է…';
    const minutes=Math.ceil(seconds/60);
    const duration=minutes<60?`${minutes} րոպե`:`${Math.floor(minutes/60)} ժամ${minutes%60?` ${minutes%60} րոպե`:''}`;
    return ` · Մոտավոր մնացել է՝ ${duration}`;
  }
  function render(entry,state){
    if(!entry.name.textContent)entry.name.textContent=state.filename;
    const restored=state.restored_cues||0;
    entry.cache.textContent=restored?`Պահված աշխատանքից վերականգնվել է ${restored} / ${state.total} հատված։`+(state.compatible_cache_cues?` Դրանցից ${state.compatible_cache_cues}-ը՝ ստուգված նախորդ տարբերակի քեշից։`:''):'Այս ֆայլի համար համընկնող պահված թարգմանություն դեռ չի գտնվել։';
    entry.cache.hidden=false;
    entry.progress.max=state.total;
    entry.progress.value=state.completed;
    entry.progress.hidden=false;
    if(state.phase==='cancelled')show(entry,`Թարգմանությունը չեղարկված է։ Պահպանված է ${state.completed} / ${state.total} հատված։`);
    else if(state.error)show(entry,`${state.completed} / ${state.total} հատված պատրաստ է։ ${state.error}`,true);
    else if(state.phase==='retrying'){
      const reason=state.retry_reason==='rate_limit'?'Gemini-ն սահմանափակել է հարցումները։':'Gemini ծառայությունը ժամանակավորապես անհասանելի է։';
      show(entry,`${state.completed} / ${state.total} հատված պատրաստ է։ ${reason} Ավտոմատ կրկին կփորձենք ${state.retry_after_seconds??30} վայրկյանից։ Պատրաստ թարգմանությունները պահպանված են։`);
    }
    else if(state.running){
      const chunk=state.active_chunk?` · ${state.active_chunk.first}–${state.active_chunk.last} · ${state.elapsed} վրկ`:'';
      show(entry,`Թարգմանվում է՝ ${state.completed} / ${state.total} հատված${chunk}${remainingTime(state)}`);
    }
    else show(entry,`Թարգմանությունը կանգ է առել։ Պահպանված է ${state.completed} / ${state.total} հատված։`);
  }

  function stopPolling(){
    clearTimeout(timer);
    timer=null;
    pollVersion++;
  }

  function advance(){
    stopPolling();
    active=null;
    timingSample=null;
    remember(null);
    updateControls();
    void saveQueue();
    return startNext();
  }

  function schedulePoll(entry,delay=1000){
    timer=setTimeout(()=>poll(entry),delay);
  }

  function jobUnavailable(error){
    return error.status===404||error.status===409;
  }

  function receive(entry,state){
    const wasStarting=entry.starting;
    entry.starting=false;
    entry.id=state.id;
    // Uploads with the same content can reuse a previous server job.
    for(const previous of entries){
      if(previous!==entry&&previous.phase==='stopped'&&previous.id===entry.id)previous.id=null;
    }
    if(state.ready){
      removeEntry(entry);
      window.dispatchEvent(new CustomEvent('haysub-library-updated'));
      return advance();
    }
    render(entry,state);
    if(state.running){
      remember(entry.id);
      if(wasStarting)void saveQueue();
      updateControls();
      schedulePoll(entry);
      return;
    }
    entry.phase='stopped';
    return advance();
  }

  async function poll(entry){
    if(active!==entry||entry.changing)return;
    const version=pollVersion;
    let state;
    try{
      state=await request(`${endpoint}/${entry.id}`);
    }catch(error){
      if(active!==entry||version!==pollVersion)return;
      if(jobUnavailable(error)){
        entry.id=null;
        entry.phase='stopped';
        show(entry,error.message,true);
        return advance();
      }
      // A failed status request does not tell us whether the server has stopped.
      show(entry,`${error.message} Վիճակը նորից կստուգվի։`,true);
      schedulePoll(entry,3000);
      return;
    }
    if(active===entry&&version===pollVersion)return receive(entry,state);
  }

  async function startNext(){
    if(active||!waiting.length)return;
    const entry=waiting.shift();
    active=entry;
    entry.phase='active';
    entry.changing=true;
    entry.starting=true;
    updateControls();
    // Stage the raw file before sending it, so a refresh during upload can retry it.
    await saveQueue();
    let state;
    try{
      if(entry.id){
        show(entry,'Թարգմանությունը վերսկսվում է…');
        remember(entry.id);
        state=await request(`${endpoint}/${entry.id}/retry`,{method:'POST'});
      }else{
        show(entry,'Ֆայլը վերբեռնվում է․ ստուգվում են քեշն ու պահված առաջընթացը…');
        const data=new FormData();
        data.append('subtitles',entry.file);
        state=await request(endpoint,{method:'POST',body:data});
      }
    }catch(error){
      entry.file=null;
      entry.changing=false;
      entry.starting=false;
      show(entry,error.message,true);
      if(entry.id&&!jobUnavailable(error)){
        void saveQueue();
        updateControls();
        schedulePoll(entry,3000);
        return;
      }
      entry.id=null;
      entry.phase='stopped';
      return advance();
    }
    entry.file=null;
    entry.changing=false;
    return receive(entry,state);
  }

  async function changeJob(entry,remove){
    if(remove&&entry.phase==='queued'){
      removeEntry(entry);
      await saveQueue();
      return;
    }
    if(!entry.id||entry.changing||(active&&active!==entry))return;
    const wasActive=active===entry;
    active=entry;
    entry.changing=true;
    stopPolling();
    updateControls();
    show(entry,remove?'Գործընթացը կանգնեցվում և հեռացվում է…':'Թարգմանությունը չեղարկվում է…');
    const url=`${endpoint}/${entry.id}`;
    try{
      if(remove)await request(url,{method:'DELETE'});
      else await request(`${url}/cancel`,{method:'POST'});
    }catch(error){
      entry.changing=false;
      if(remove&&error.status===404){
        removeEntry(entry);
        return advance();
      }
      show(entry,error.message,true);
      if(!wasActive)return advance();
      updateControls();
      schedulePoll(entry,3000);
      return;
    }
    entry.changing=false;
    if(remove){
      removeEntry(entry);
      return advance();
    }
    updateControls();
    return poll(entry);
  }

  input.addEventListener('change',()=>{
    if(input.files.length)form.requestSubmit();
  });
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    const files=Array.from(input.files);
    input.value='';
    await restored;
    const rejected=[];
    for(const file of files){
      if(!/\.(srt|vtt)$/i.test(file.name)||!file.size||file.size>2*1024*1024)rejected.push(file.name);
      else enqueue(addEntry(file));
    }
    selectionError.textContent=rejected.length?`Ընտրիր ոչ դատարկ SRT/VTT ֆայլեր՝ մինչև 2 ՄԲ։ Չեն ավելացվել՝ ${rejected.join(', ')}։`:'';
    selectionError.hidden=rejected.length===0;
    updateControls();
    await saveQueue();
    return startNext();
  });

  const restored=restoreQueue();
})();
