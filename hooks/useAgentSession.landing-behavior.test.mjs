import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const source=readFileSync(new URL('./useAgentSession.ts',import.meta.url),'utf8');
const tree=ts.createSourceFile('hook.ts',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
let callback;
let mountEffect;
function visit(node){
 if(ts.isCallExpression(node)&&node.expression.getText(tree)==='useLayoutEffect'&&node.arguments[0]?.getText(tree).includes('pendingScrollToUserRef.current = false'))callback=node.arguments[0];
 if(ts.isCallExpression(node)&&node.expression.getText(tree)==='useEffect'&&node.arguments[0]?.getText(tree).includes('reader.reconcileTail().then'))mountEffect=node.arguments[0];
 ts.forEachChild(node,visit);
}
visit(tree);
assert.ok(callback);
assert.ok(mountEffect);
function harness(preference){const writes=[];const ctx={messages:[{role:'user',content:'latest'}],streamingStore:{getState:()=>({streamingMessage:null})},pendingScrollToUserRef:{current:false},viewport:{initialized:false,resizeCount:0,resize(){this.resizeCount++;}},sessionOpenScrollRef:{current:preference},scrollUserMsgToTop(options){ctx.viewport.initialized=true;writes.push(['question',options?.follow??true]);return true;},scrollToBottom(){ctx.viewport.initialized=true;writes.push(['bottom']);}};const commit=vm.runInNewContext(ts.transpileModule(`(${callback.getText(tree)})`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,ctx);return {ctx,writes,commit};}
function openingHarness(preference,{entryIds=['q1','a1'],nextEntryIds=entryIds,userScrolled=false,initialized=true}={}){
 const writes=[],followWrites=[];
 let state={requestedScope:{sessionId:'s',peer:null},transcript:{loaded:entryIds.length>0,entryIds:[...entryIds]}};
 let finishReconcile;
 const pending=new Promise(resolve=>{finishReconcile=resolve;});
 const ctx={
  session:{id:'s'},sessionRunning:false,remotePeer:null,
  newSessionLifecycleGenerationRef:{current:0},
  sessionHookMountedRef:{current:true},
  sessionIdRef:{current:'s'},
  sessionOpenScrollRef:{current:preference},
  viewport:{follow:preference==='answer-bottom',initialized,userScrolled,setFollow(value){ctx.viewport.follow=value;followWrites.push(value);}},
  reader:{
   setScope(scope){state={...state,requestedScope:scope};},
   getState:()=>state,
   reconcileTail:()=>pending,
   dispose(){},
  },
  scrollUserMsgToTop(options){ctx.viewport.initialized=true;writes.push(['question',options?.follow??true]);return true;},
  scrollToBottom(behavior){ctx.viewport.initialized=true;writes.push(['bottom',behavior]);},
  window:{addEventListener(){},removeEventListener(){}},
  document:{visibilityState:'visible',addEventListener(){},removeEventListener(){}},
 };
 const run=vm.runInNewContext(ts.transpileModule(`(${mountEffect.getText(tree)})`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,ctx);
 const cleanup=run();
 return {
  ctx,writes,followWrites,cleanup,
  async settle(result={kind:'window'}){
   state={...state,transcript:{loaded:true,entryIds:[...nextEntryIds]}};
   finishReconcile(result);
   await pending;
   await Promise.resolve();
  },
 };
}
for(const preference of ['last-question','answer-bottom'])test(`cold and cached first commits synchronously land at latest: ${preference}`,()=>{const h=harness(preference);h.commit();assert.deepEqual(h.writes,[preference==='last-question'?['question',false]:['bottom']]);h.commit();assert.equal(h.writes.length,1);assert.equal(h.ctx.viewport.resizeCount,1);});
test('an empty first commit does not consume the opening preference',()=>{const h=harness('last-question');h.ctx.messages=[];h.commit();assert.equal(h.ctx.viewport.initialized,false);h.ctx.messages=[{}];h.commit();assert.deepEqual(h.writes,[['question',false]]);});
test('sending pins the newest question and remains attached without hiding the row',()=>{const h=harness('answer-bottom');h.ctx.pendingScrollToUserRef.current=true;h.commit();assert.equal(h.ctx.pendingScrollToUserRef.current,false);assert.deepEqual(h.writes,[['question',true]]);});
test('cached last-question opening never flips follow to bottom and only repositions when newer tail arrives',async()=>{
 const unchanged=openingHarness('last-question',{entryIds:['q1','a1'],nextEntryIds:['q1','a1']});
 assert.deepEqual(unchanged.followWrites,[]);
 await unchanged.settle();
 assert.deepEqual(unchanged.writes,[]);
 unchanged.cleanup();

 const updated=openingHarness('last-question',{entryIds:['q1','a1'],nextEntryIds:['q1','a1','q2','a2']});
 assert.deepEqual(updated.followWrites,[]);
 await updated.settle();
 assert.deepEqual(updated.writes,[['question',false]]);
 updated.cleanup();

 const scrolled=openingHarness('last-question',{entryIds:['q1','a1'],nextEntryIds:['q1','a1','q2','a2'],userScrolled:true});
 await scrolled.settle();
 assert.deepEqual(scrolled.writes,[]);
 scrolled.cleanup();
});
test('opening starts history window reconciliation before metadata bootstrap in hook source order',()=>{
 const historyIndex=source.indexOf('const historyReadyPromise = reader.reconcileTail({ reuseInitial: true });');
 const metadataIndex=source.indexOf('loadSession(session.id, false)');
 assert.ok(historyIndex>=0&&metadataIndex>historyIndex,'latest history must start before metadata and state bootstrap');
});
