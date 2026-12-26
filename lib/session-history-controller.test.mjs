import test from 'node:test';
import assert from 'node:assert/strict';
import {createJiti} from 'jiti';
const {fetchSessionHistory, prefetchSessionHistory}=await createJiti(import.meta.url).import('./session-history-controller.ts');
test('transport serializes turns, inclusive range and explicit root without inventing a revision',async t=>{
 const urls=[];t.mock.method(globalThis,'fetch',async url=>{urls.push(String(url));return {ok:true,json:async()=>({kind:'window',items:[]})};});
 const signal=new AbortController().signal;
 await fetchSessionHistory({sessionId:'s',peer:null},{mode:'window',turns:10,before:'old'},signal);
 await fetchSessionHistory({sessionId:'s',peer:null,leafId:null},{mode:'window',from:'a',to:'z',after:'m'},signal);
 const a=new URL(urls[0],'http://test'),b=new URL(urls[1],'http://test');assert.equal(a.searchParams.get('turns'),'10');assert.equal(a.searchParams.has('revision'),false);assert.equal(a.searchParams.has('leafId'),false);assert.equal(b.searchParams.get('from'),'a');assert.equal(b.searchParams.get('to'),'z');assert.equal(b.searchParams.get('leafId'),'');
});
test('bulk history retries legacy peers only after a bad-request response',async t=>{
 const urls=[],signals=[];
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  urls.push(String(url));signals.push(options.signal);
  if(urls.length===1)return {status:400,ok:false,json:async()=>({error:'unknown parameter'})};
  return {status:200,ok:true,json:async()=>({kind:'content',text:'ok'})};
 });
 const page=await fetchSessionHistory({sessionId:'legacy',peer:'peer'},{mode:'content',entryId:'e',surface:'message',offset:4,bulk:true},new AbortController().signal);
 assert.equal(page.text,'ok');assert.equal(urls.length,2);assert.equal(signals[0],signals[1]);
 const first=new URL(urls[0],'http://test'),second=new URL(urls[1],'http://test');
 assert.equal(first.searchParams.get('bulk'),'1');assert.equal(second.searchParams.has('bulk'),false);
 assert.equal(second.searchParams.get('offset'),'4');assert.match(second.pathname,/\/api\/remote\/sessions\//);
});
test('bulk history does not retry authorization failures',async t=>{
 for(const status of [401,403])await t.test(String(status),async t=>{
  let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;return {status,ok:false,json:async()=>({error:'forbidden'})};});
  await assert.rejects(fetchSessionHistory({sessionId:'s',peer:null},{mode:'content',entryId:'e',surface:'message',bulk:true},new AbortController().signal));
  assert.equal(calls,1);
 });
});
test('automatic transcript hydration reconstructs a large message from a legacy peer',async t=>{
 const jiti=createJiti(import.meta.url);
 const {TranscriptReader}=await jiti.import('./transcript-reader.ts');
 const {createHistoryProjection,readHistoryPage,parseHistoryRequest}=await jiti.import('./session-history.ts');
 const content='legacy message '.repeat(20_000);
 const entries=[{type:'message',id:'old',parentId:null,timestamp:'2026-01-01T00:00:00Z',message:{role:'user',content}}];
 const projection=createHistoryProjection(entries,{sessionId:'legacy-auto'});let rejected=0,accepted=0;
 t.mock.method(globalThis,'fetch',async url=>{
  const params=new URL(String(url),'http://test').searchParams;
  if(params.has('bulk')){rejected++;return {status:400,ok:false,json:async()=>({error:'unsupported'})};}
  const page=readHistoryPage(projection,parseHistoryRequest(params));
  if(params.get('mode')==='content')accepted++;
  return {status:200,ok:true,json:async()=>page};
 });
 const reader=new TranscriptReader({sessionId:'legacy-auto',peer:'peer'});
 try{
  await reader.reset();
  assert.equal(reader.getState().transcript.messages[0].content,content);
  assert.ok(accepted>1);assert.equal(rejected,accepted);
 }finally{reader.dispose();}
});
test('concurrent identical window requests share one transport',async t=>{
 let calls=0,release; t.mock.method(globalThis,'fetch',async()=>{calls++;return new Promise(resolve=>{release=resolve;});});
 const a=fetchSessionHistory({sessionId:'s',peer:null},{mode:'window',after:'cursor'},new AbortController().signal);
 const b=fetchSessionHistory({sessionId:'s',peer:null},{mode:'window',after:'cursor'},new AbortController().signal);
 await new Promise(resolve=>setImmediate(resolve)); assert.equal(calls,1);
 release({ok:true,json:async()=>({kind:'window',items:[]})});
 await Promise.all([a,b]);
});
test('history requests bind stalled transport and preserve caller cancellation',async t=>{
 let deadline=new AbortController();
 const caller=new AbortController(),timeouts=[];
 t.mock.method(AbortSignal,'timeout',ms=>{timeouts.push(ms);return deadline.signal;});
 let signal;
 t.mock.method(globalThis,'fetch',async(_url,options)=>{signal=options.signal;return {ok:true,json:async()=>({kind:'window',items:[]})};});
 await fetchSessionHistory({sessionId:'s',peer:null},{mode:'window'},caller.signal);
 assert.deepEqual(timeouts,[15000]);assert.notEqual(signal,caller.signal);
 deadline.abort(new DOMException('Timed out','TimeoutError'));
 assert.equal(signal.aborted,true);assert.equal(signal.reason.name,'TimeoutError');assert.equal(caller.signal.aborted,false);
 deadline=new AbortController();
 const pending=fetchSessionHistory({sessionId:'s',peer:null},{mode:'index'},caller.signal);
 caller.abort();await assert.rejects(pending,{name:'AbortError'});
 assert.equal(signal.aborted,true);assert.equal(deadline.signal.aborted,false);
});
test('canceling full index demand does not abort another caller of the same page',async t=>{
 const first=new AbortController(),second=new AbortController();let networkSignal,release;
 const fetchMock=t.mock.method(globalThis,'fetch',async(_url,{signal})=>{networkSignal=signal;return new Promise(resolve=>{release=resolve;});});
 const scope={sessionId:'shared-index',peer:null},q={mode:'index',offset:0};
 const full=fetchSessionHistory(scope,q,first.signal);
 const jump=fetchSessionHistory(scope,q,second.signal);
 first.abort();await assert.rejects(full,{name:'AbortError'});
 assert.equal(networkSignal.aborted,false);
 release({ok:true,json:async()=>({kind:'index',nodes:[]})});
 assert.equal((await jump).kind,'index');assert.equal(fetchMock.mock.callCount(),1);
});
test('a new index caller starts fresh before a canceled transport settles',async t=>{
 const flights=[];
 t.mock.method(globalThis,'fetch',async(_url,{signal})=>new Promise(resolve=>{flights.push({signal,resolve});}));
 const scope={sessionId:'restart-index',peer:null},q={mode:'index',offset:0};
 const caller=new AbortController();const old=fetchSessionHistory(scope,q,caller.signal);
 caller.abort();
 const fresh=fetchSessionHistory(scope,q,new AbortController().signal);
 await assert.rejects(old,{name:'AbortError'});
 assert.equal(flights.length,2);assert.equal(flights[0].signal.aborted,true);assert.equal(flights[1].signal.aborted,false);
 flights[0].resolve({ok:true,json:async()=>({kind:'index',nodes:[],revision:'old'})});
 flights[1].resolve({ok:true,json:async()=>({kind:'index',nodes:[],revision:'fresh'})});
 assert.equal((await fresh).revision,'fresh');
});
test('remote inline media URLs are rebound only for own history endpoints',async t=>{
 const image=url=>({type:'image',source:{type:'url',url}});
 t.mock.method(globalThis,'fetch',async()=>({ok:true,json:async()=>({kind:'window',items:[{entryId:'u',orderKey:[0,1,0],role:'user',contentState:'full',message:{role:'user',content:[image('/api/sessions/s/history?mode=image'),image('https://external/image')]}},{entryId:'p',orderKey:[1,1,1],role:'assistant',contentState:'placeholder',message:null}]})}));
 const page=await fetchSessionHistory({sessionId:'s',peer:'peer'},{mode:'window'},new AbortController().signal);
 assert.match(page.items[0].message.content[0].source.url,/\/api\/remote\/sessions/);assert.equal(page.items[0].message.content[1].source.url,'https://external/image');
});
test('prefetchSessionHistory shares in-flight reads and hands off once after completion',async t=>{
 let calls=0,release;
 t.mock.method(globalThis,'fetch',async()=>{calls++;return new Promise(resolve=>{release=resolve;});});
 const c1=new AbortController(),c2=new AbortController();
 prefetchSessionHistory({sessionId:'pf',peer:null},{mode:'window'},c1.signal);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls,1);
 const joined=fetchSessionHistory({sessionId:'pf',peer:null},{mode:'window'},c2.signal);
 assert.equal(calls,1);
 release({ok:true,json:async()=>({kind:'window',items:[]})});
 const page1=await joined;
 assert.equal(page1.kind,'window');

 // Completed prefetch hands off once, then subsequent calls hit the network cleanly.
 prefetchSessionHistory({sessionId:'pf2',peer:null},{mode:'window'},new AbortController().signal);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls,2);
 release({ok:true,json:async()=>({kind:'window',items:[{entryId:'x',orderKey:[0,0,0],role:'user',contentState:'full',message:null}]})});
 await new Promise(resolve=>setImmediate(resolve));
 const handoff=await fetchSessionHistory({sessionId:'pf2',peer:null},{mode:'window'},new AbortController().signal);
 assert.equal(calls,2);
 assert.equal(handoff.items[0].entryId,'x');
 const nextPromise=fetchSessionHistory({sessionId:'pf2',peer:null},{mode:'window'},new AbortController().signal);
 assert.equal(calls,3);
 release({ok:true,json:async()=>({kind:'window',items:[]})});
 await nextPromise;
});
