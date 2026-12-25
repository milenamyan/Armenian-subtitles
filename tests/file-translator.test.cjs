const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const code=fs.readFileSync('static/file-translator.js','utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
test('older server without ETA uses active chunk timing',async()=>{
  const h=harness();h.$('translate-file').files=[{name:'rus.vtt',size:20}];
  await h.$('file-translation-form').fire('submit');
  h.setState({...h.initial(),total:1554,completed:1236,active_chunk:{first:1237,last:1248},elapsed:47});
  await h.tick();
  assert.match(h.field('status').textContent,/Մոտավոր մնացել է՝ 21 րոպե/);
});
test('remaining estimate updates and disappears on pause',async()=>{
  const h=harness();h.$('translate-file').files=[{name:'test.srt',size:20}];
  await h.$('file-translation-form').fire('submit');
  assert.match(h.field('status').textContent,/Մնացած ժամանակը հաշվարկվում է/);
  h.setState({...h.initial(),completed:12,estimated_remaining_seconds:3780});await h.tick();
  assert.match(h.field('status').textContent,/Մոտավոր մնացել է՝ 1 ժամ 3 րոպե/);
  h.setState({...h.initial(),running:false,phase:'cancelled'});await h.tick();
  assert.doesNotMatch(h.field('status').textContent,/Մոտավոր մնացել է/);
});
function harness(fetchOverride,browser={session:new Map(),queues:new Map()}){
  const nodes=new Map(),timers=new Map(),calls=[],uploads=[],rows=[],events=[];
  const {session,queues}=browser;
  const indexedDB={
    open(){
      const request={result:{transaction(){
        const transaction={objectStore:()=>({
          get(key){
            const read={result:structuredClone(queues.get(key))};
            queueMicrotask(()=>read.onsuccess());
            return read;
          },
          put(value,key){
            queues.set(key,structuredClone(value));
            queueMicrotask(()=>transaction.oncomplete());
          },
          delete(key){
            queues.delete(key);
            queueMicrotask(()=>transaction.oncomplete());
          }
        })};
        return transaction;
      }}};
      queueMicrotask(()=>request.onsuccess());
      return request;
    }
  };
  let current={id:'abc',filename:'test.srt',total:24,completed:0,running:true,ready:false,error:'',active_chunk:null,download_url:null};
  let nextTimer=0;
  function node(hidden=false){
    const listeners=new Map();
    return {
      textContent:'',hidden,disabled:false,classList:{toggle(){}},
      setAttribute(name,value){this[name]=value;},
      addEventListener(name,fn){listeners.set(name,fn);},
      fire(name){return listeners.get(name)?.({preventDefault(){}});}
    };
  }
  const $=id=>{
    if(!nodes.has(id))nodes.set(id,node());
    return nodes.get(id);
  };
  const input=$('translate-file');
  input.files=[];
  Object.defineProperty(input,'value',{set(){input.files=[];}});
  const form=$('file-translation-form');
  let submission;
  form.requestSubmit=()=>{submission=form.fire('submit');};
  $('file-translation-queue').append=row=>{
    const index=rows.indexOf(row);
    if(index!==-1)rows.splice(index,1);
    rows.push(row);
  };
  $('file-translation-row').content={firstElementChild:{cloneNode(){
    const fields=new Map();
    return {
      querySelector(selector){
        const name=selector.slice('[data-file-'.length,-1);
        if(!fields.has(name))fields.set(name,node(name!=='status'&&name!=='name'));
        return fields.get(name);
      },
      remove(){rows.splice(rows.indexOf(this),1);}
    };
  }}};
  const context=vm.createContext({document:{getElementById:$},indexedDB,crypto:webcrypto,sessionStorage:{setItem:(k,v)=>session.set(k,v),getItem:k=>session.get(k),removeItem:k=>session.delete(k)},
    window:{dispatchEvent:event=>events.push(event.type)},CustomEvent:class{constructor(type){this.type=type;}},
    FormData:class{append(key,file){assert.equal(key,'subtitles');this.filename=file.name;uploads.push(file.name);}},
    setTimeout:fn=>{timers.set(++nextTimer,fn);return nextTimer;},clearTimeout:id=>timers.delete(id),
    fetch:async(url,options)=>{calls.push([url,options?.method]);return fetchOverride?fetchOverride(url,options,current):{ok:true,json:async()=>({...current})};}
  });
  vm.runInContext(code,context);
  return {
    $,rows,calls,uploads,timers,session,browser,events,setState:s=>current=s,initial:()=>({...current}),
    field:(name,index=0)=>rows[index].querySelector(`[data-file-${name}]`),
    select:(...names)=>{
      input.files=names.map(name=>({name,size:20}));
      input.fire('change');
      return submission;
    },
    tick:async()=>{const all=[...timers.values()];timers.clear();for(const fn of all)await fn();}
  };
}
test('temporary provider failures show automatic retry and keep polling',async()=>{
  const h=harness();h.$('translate-file').files=[{name:'test.srt',size:20}];
  await h.$('file-translation-form').fire('submit');
  h.setState({...h.initial(),completed:12,phase:'retrying',retry_after_seconds:28});
  await h.tick();
  assert.match(h.field('status').textContent,/Ավտոմատ կրկին կփորձենք 28/);
  assert.equal(h.field('progress').value,12);
  assert.equal(h.field('retry').hidden,true);
  assert.equal(h.field('cancel').hidden,false);
  assert.equal(h.$('translate-file-submit').disabled,false);
  assert.equal(h.timers.size,1);
});
test('file-only form shows progress then refreshes history and clears the queue',async()=>{
  const h=harness();h.$('translate-file').files=[{name:'test.srt',size:20}];
  await h.$('file-translation-form').fire('submit');
  assert.equal(h.calls[0][0],'/api/subtitle-files');assert.equal(h.$('translate-file-submit').disabled,false);
  h.setState({...h.initial(),completed:12,active_chunk:{first:13,last:24},elapsed:8});await h.tick();
  assert.equal(h.field('progress').value,12);assert.match(h.field('status').textContent,/13–24/);
  h.setState({...h.initial(),completed:24,running:false,ready:true,download_url:'/api/subtitle-files/abc/download'});await h.tick();
  assert.equal(h.rows.length,0);
  assert.equal(h.$('file-translation-queue').hidden,true);
  assert.deepEqual(h.events,['haysub-library-updated']);
  assert.equal(h.calls.some(([,method])=>method==='DELETE'),false);
  assert.equal(h.$('translate-file-submit').disabled,false);assert.equal(h.timers.size,0);
});

test('an outdated poll failure cannot restore a removed row',async()=>{
  let rejectPoll;
  const h=harness(async(url,options,current)=>{
    if(!options?.method)return new Promise((resolve,reject)=>{rejectPoll=reject;});
    return {ok:true,json:async()=>({...current})};
  });
  await h.select('test.srt');
  const polling=h.tick();
  await h.field('remove').fire('click');
  rejectPoll(Error('stale request failed'));
  await polling;
  assert.equal(h.rows.length,0);
  assert.equal(h.$('file-translation-queue').hidden,true);
  assert.equal(h.session.has('haysub:file-job'),false);
  assert.equal(h.timers.size,0);
});

test('missing restored jobs clear the session and hide unusable retry',async()=>{
  const h=harness(async(url,options,current)=>options?.method
    ?{ok:true,json:async()=>({...current})}
    :{ok:false,status:404,json:async()=>({detail:'Job not found'})});
  h.$('translate-file').files=[{name:'test.srt',size:20}];
  await h.$('file-translation-form').fire('submit');
  await h.tick();
  assert.equal(h.field('retry').hidden,true);
  assert.equal(h.field('remove').hidden,true);
  assert.equal(h.$('translate-file-submit').disabled,false);
  assert.equal(h.session.has('haysub:file-job'),false);
  assert.equal(h.timers.size,0);
});

test('non-JSON server errors display the HTTP status',async()=>{
  const h=harness(async()=>({ok:false,status:502,statusText:'Bad Gateway',json:async()=>{throw SyntaxError('Unexpected token');}}));
  h.$('translate-file').files=[{name:'test.srt',size:20}];
  await h.$('file-translation-form').fire('submit');
  assert.match(h.field('status').textContent,/HTTP 502: Bad Gateway/);
  assert.equal(h.$('translate-file-submit').disabled,false);
});
test('failure remains in the queue for manual retry and leaves on success',async()=>{
  const h=harness();h.$('translate-file').files=[{name:'test.srt',size:20}];await h.$('file-translation-form').fire('submit');
  h.setState({...h.initial(),completed:12,error:'Gemini unavailable',running:false});await h.tick();
  assert.equal(h.field('retry').hidden,false);assert.equal(h.timers.size,0);
  h.setState({...h.initial(),completed:24,error:'',running:false,ready:true,download_url:'/done'});
  await h.field('retry').fire('click');
  assert.ok(h.calls.some(([url,method])=>url==='/api/subtitle-files/abc/retry'&&method==='POST'));
  assert.equal(h.rows.length,0);
  assert.deepEqual(h.events,['haysub-library-updated']);
});
test('invalid file never starts translation',async()=>{
  const h=harness();h.$('translate-file').files=[{name:'test.txt',size:20}];await h.$('file-translation-form').fire('submit');
  assert.equal(h.calls.length,0);assert.match(h.$('file-selection-error').textContent,/SRT\/VTT/);
});

test('cancel stops polling, preserves progress and allows retry',async()=>{
  const h=harness();h.$('translate-file').files=[{name:'test.srt',size:20}];
  await h.$('file-translation-form').fire('submit');
  assert.equal(h.field('cancel').hidden,false);
  h.setState({...h.initial(),completed:12,running:false,phase:'cancelled'});
  await h.field('cancel').fire('click');
  assert.ok(h.calls.some(([url,method])=>url==='/api/subtitle-files/abc/cancel'&&method==='POST'));
  assert.equal(h.field('progress').value,12);
  assert.equal(h.field('cancel').hidden,true);
  assert.equal(h.field('retry').hidden,false);
  assert.equal(h.$('translate-file-submit').disabled,false);
  assert.equal(h.timers.size,0);
  h.setState({...h.initial(),running:true,phase:'translating'});
  await h.field('retry').fire('click');
  assert.equal(h.field('cancel').hidden,false);
});
test('restored cache count is shown immediately before processing missing cues',async()=>{
  const h=harness();h.setState({...h.initial(),completed:12,restored_cues:12,cache_cues:12,compatible_cache_cues:12});
  h.$('translate-file').files=[{name:'test.srt',size:20}];await h.$('file-translation-form').fire('submit');
  assert.equal(h.field('progress').value,12);
  assert.match(h.field('cache').textContent,/12 \/ 24/);
  assert.match(h.field('cache').textContent,/նախորդ տարբերակի/);
});


test('selecting a file submits the unified upload form automatically',async()=>{
  const h=harness();let submitted=false;
  h.$('file-translation-form').requestSubmit=()=>{submitted=true;};
  h.$('translate-file').files=[{name:'prepared.srt',size:20}];
  await h.$('translate-file').fire('change');
  assert.equal(submitted,true);
});

test('a prepared Armenian upload refreshes history immediately without polling',async()=>{
  const h=harness();h.setState({...h.initial(),completed:24,running:false,ready:true,phase:'ready',download_url:'/ready'});
  h.$('translate-file').files=[{name:'prepared.srt',size:20}];
  await h.$('file-translation-form').fire('submit');
  assert.equal(h.rows.length,0);
  assert.equal(h.$('file-translation-queue').hidden,true);
  assert.deepEqual(h.events,['haysub-library-updated']);
  assert.equal(h.$('translate-file-submit').disabled,false);
  assert.equal(h.timers.size,0);
});


test('queued files start one at a time and each completed file leaves the queue',async()=>{
  const h=harness(async(url,options,current)=>{
    const data=options?.body
      ?{...current,id:options.body.filename,running:true,ready:false,completed:0,download_url:null}
      :current;
    return {ok:true,json:async()=>data};
  });
  await h.select('first.srt','second.vtt');
  assert.deepEqual(h.uploads,['first.srt']);
  assert.equal(h.$('translate-file').disabled,false);
  assert.match(h.field('status',1).textContent,/Սպասում է հերթին/);
  await h.select('third.srt');
  assert.deepEqual(h.uploads,['first.srt']);
  await h.tick();
  assert.deepEqual(h.uploads,['first.srt']);

  const completed=name=>({...h.initial(),id:name,completed:24,running:false,ready:true,download_url:`/${name}/download`});
  h.setState(completed('first.srt'));
  await h.tick();
  assert.deepEqual(h.uploads,['first.srt','second.vtt']);
  assert.equal(h.rows.length,2);
  assert.equal(h.field('name').textContent,'second.vtt');
  assert.equal(h.field('name',1).textContent,'third.srt');
  h.setState(completed('second.vtt'));
  await h.tick();
  assert.equal(h.rows.length,1);
  assert.equal(h.field('name').textContent,'third.srt');
  h.setState(completed('third.srt'));
  await h.tick();
  assert.deepEqual(h.uploads,['first.srt','second.vtt','third.srt']);
  assert.equal(h.rows.length,0);
  assert.equal(h.$('file-translation-queue').hidden,true);
  assert.deepEqual(h.events,Array(3).fill('haysub-library-updated'));
  const markup=fs.readFileSync('static/index.html','utf8');
  assert.match(markup,/<input id="translate-file"[^>]*\bmultiple\b/);
  assert.doesNotMatch(markup,/file-complete-dialog|data-file-download/);
  assert.equal(h.timers.size,0);
});

test('a failed status check holds the queue until the active job is confirmed stopped',async()=>{
  let failCheck=true;
  const h=harness(async(url,options,current)=>{
    if(!options?.method&&failCheck)throw Error('Disconnected');
    const data=options?.body?{...current,id:options.body.filename,running:true,error:''}:current;
    return {ok:true,json:async()=>data};
  });
  await h.select('first.srt','second.srt');
  await h.tick();
  assert.deepEqual(h.uploads,['first.srt']);
  assert.match(h.field('status').textContent,/Disconnected/);
  assert.equal(h.timers.size,1);
  failCheck=false;
  h.setState({...h.initial(),id:'first.srt',running:false,error:'Translation failed'});
  await h.tick();
  assert.deepEqual(h.uploads,['first.srt','second.srt']);
  assert.match(h.field('status').textContent,/Translation failed/);
  assert.equal(h.field('retry').hidden,false);
});

test('retry joins the tail and waits for earlier uploads',async()=>{
  const retryUrl='/api/subtitle-files/first.srt/retry';
  const h=harness(async(url,options,current)=>{
    let data=current;
    if(options?.body||url===retryUrl){
      data={...current,id:options.body?.filename||'first.srt',running:true,ready:false,error:''};
    }
    return {ok:true,json:async()=>data};
  });
  await h.select('first.srt','second.srt','third.srt');
  h.setState({...h.initial(),id:'first.srt',running:false,error:'Failed'});
  await h.tick();
  await h.field('retry').fire('click');
  assert.equal(h.field('name',2).textContent,'first.srt');
  assert.equal(h.calls.some(([url])=>url===retryUrl),false);
  h.setState({...h.initial(),id:'second.srt',running:false,ready:true,download_url:'/second'});
  await h.tick();
  assert.deepEqual(h.uploads,['first.srt','second.srt','third.srt']);
  assert.equal(h.calls.some(([url])=>url===retryUrl),false);
  h.setState({...h.initial(),id:'third.srt',running:false,ready:true,download_url:'/third'});
  await h.tick();
  assert.ok(h.calls.some(([url,method])=>url===retryUrl&&method==='POST'));
  h.setState({...h.initial(),id:'first.srt',running:false,ready:true,download_url:'/first'});
  await h.tick();
  assert.equal(h.rows.length,0);
  assert.deepEqual(h.events,Array(3).fill('haysub-library-updated'));
});

test('invalid and removed waiting files do not block valid uploads',async()=>{
  const h=harness();
  await h.select('first.srt','invalid.txt','remove.vtt','last.srt');
  assert.match(h.$('file-selection-error').textContent,/invalid\.txt/);
  await h.field('remove',1).fire('click');
  assert.deepEqual(h.uploads,['first.srt']);
  h.setState({...h.initial(),completed:24,running:false,ready:true,download_url:'/done'});
  await h.tick();
  assert.deepEqual(h.uploads,['first.srt','last.srt']);
  assert.equal(h.calls.some(([,method])=>method==='DELETE'),false);
});

test('refresh resumes polling the active job and restores waiting files in order',async()=>{
  const original=harness();
  await original.select('first.srt','remove.srt','second.vtt','third.srt');
  await original.field('remove',1).fire('click');
  assert.deepEqual(original.uploads,['first.srt']);

  const refreshed=harness(async(url,options,current)=>{
    const data=options?.body?{...current,id:options.body.filename,running:true,ready:false}:current;
    return {ok:true,json:async()=>data};
  },original.browser);
  await settle();
  assert.deepEqual(refreshed.calls,[['/api/subtitle-files/abc',undefined]]);
  assert.deepEqual(refreshed.rows.map((_,i)=>refreshed.field('name',i).textContent),['first.srt','second.vtt','third.srt']);
  assert.equal(refreshed.uploads.length,0);

  refreshed.setState({...refreshed.initial(),running:false,ready:true});
  await refreshed.tick();
  assert.deepEqual(refreshed.uploads,['second.vtt']);
  refreshed.setState({...refreshed.initial(),id:'second.vtt',running:false,ready:true});
  await refreshed.tick();
  assert.deepEqual(refreshed.uploads,['second.vtt','third.srt']);
  refreshed.setState({...refreshed.initial(),id:'third.srt',running:false,ready:true});
  await refreshed.tick();
  assert.equal(refreshed.browser.queues.size,0);
  assert.equal(refreshed.rows.length,0);
});

test('refresh during the initial upload restores the original file and the rest of the queue',async()=>{
  const original=harness(()=>new Promise(()=>{}));
  void original.select('uploading.srt','waiting.vtt');
  await settle();
  assert.deepEqual(original.uploads,['uploading.srt']);
  assert.equal(original.session.has('haysub:file-job'),false);

  const refreshed=harness(undefined,original.browser);
  await settle();
  assert.deepEqual(refreshed.uploads,['uploading.srt']);
  assert.equal(refreshed.field('name',1).textContent,'waiting.vtt');
  assert.match(refreshed.field('status',1).textContent,/Սպասում է հերթին/);
});
