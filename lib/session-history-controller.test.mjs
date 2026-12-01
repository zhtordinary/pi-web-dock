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
test('concurrent identical window requests share one transport',async t=>{
 let calls=0,release; t.mock.method(globalThis,'fetch',async()=>{calls++;return new Promise(resolve=>{release=resolve;});});
 const a=fetchSessionHistory({sessionId:'s',peer:null},{mode:'window',after:'cursor'},new AbortController().signal);
 const b=fetchSessionHistory({sessionId:'s',peer:null},{mode:'window',after:'cursor'},new AbortController().signal);
 await new Promise(resolve=>setImmediate(resolve)); assert.equal(calls,1);
 release({ok:true,json:async()=>({kind:'window',items:[]})});
 await Promise.all([a,b]);
});
test('history requests bind stalled transport and preserve caller cancellation',async t=>{
 const deadline=new AbortController(),caller=new AbortController();
 const timeouts=[];t.mock.method(AbortSignal,'timeout',ms=>{timeouts.push(ms);return deadline.signal;});
 let signal;
 t.mock.method(globalThis,'fetch',async(_url,options)=>{signal=options.signal;return {ok:true,json:async()=>({kind:'window',items:[]})};});
 await fetchSessionHistory({sessionId:'s',peer:null},{mode:'window'},caller.signal);
 assert.deepEqual(timeouts,[15000]);assert.notEqual(signal,caller.signal);
 deadline.abort(new DOMException('Timed out','TimeoutError'));
 assert.equal(signal.aborted,true);assert.equal(signal.reason.name,'TimeoutError');assert.equal(caller.signal.aborted,false);
 const fresh=new AbortController();t.mock.method(AbortSignal,'timeout',()=>fresh.signal);
 await fetchSessionHistory({sessionId:'s',peer:null},{mode:'index'},caller.signal);
 caller.abort();assert.equal(signal.aborted,true);assert.equal(fresh.signal.aborted,false);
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
