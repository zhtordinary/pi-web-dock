import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const source=readFileSync(new URL('./useAgentSession.ts',import.meta.url),'utf8');
const tree=ts.createSourceFile('hook.ts',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
let callback;
let landingLayoutEffect;
let mountEffect;
let landingCallback;
function visit(node){
 if(ts.isCallExpression(node)&&node.expression.getText(tree)==='useLayoutEffect'&&node.arguments[0]?.getText(tree).includes('pendingScrollToUserRef.current = false')){callback=node.arguments[0];landingLayoutEffect=node;}
 if(ts.isCallExpression(node)&&node.expression.getText(tree)==='useEffect'&&node.arguments[0]?.getText(tree).includes('reader.reconcileTail().then'))mountEffect=node.arguments[0];
 if(ts.isVariableDeclaration(node)&&node.name.getText(tree)==='landOpeningSession')landingCallback=node.initializer?.arguments?.[0];
 ts.forEachChild(node,visit);
}
visit(tree);
assert.ok(callback);
assert.ok(landingLayoutEffect);
assert.ok(mountEffect);
assert.ok(landingCallback);
function harness(preference){const writes=[];const ctx={messages:[{role:'user',content:'latest'}],streamingStore:{getState:()=>({streamingMessage:null})},pendingScrollToUserRef:{current:false},openingLandingPendingRef:{current:false},viewport:{initialized:false,resizeCount:0,resize(){this.resizeCount++;}},sessionOpenScrollRef:{current:preference},scrollUserMsgToTop(options){ctx.viewport.initialized=true;writes.push(['question',options?.follow??true]);return true;},scrollToBottom(){ctx.viewport.initialized=true;writes.push(['bottom']);}};const commit=vm.runInNewContext(ts.transpileModule(`(${callback.getText(tree)})`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,ctx);return {ctx,writes,commit};}
function openingHarness(preference,{entryIds=['q1','a1'],nextEntryIds=entryIds,userScrolled=false,initialized=true}={}){
 const writes=[],followWrites=[];
 const transcript=ids=>({loaded:ids.length>0,entryIds:[...ids],messages:ids.map(id=>({role:id.startsWith('q')?'user':'assistant'}))});
 let state={requestedScope:{sessionId:'s',peer:null},transcript:transcript(entryIds)};
 let finishReconcile;
 const pending=new Promise(resolve=>{finishReconcile=resolve;});
 const row=id=>({isConnected:true,dataset:{entryId:id}});
 const ctx={
  session:{id:'s'},sessionRunning:false,remotePeer:null,
  lastUserMsgRef:{current:row(entryIds.findLast(id=>id.startsWith('q')))},
  scrollContainerRef:{current:{}},
  openingScopeRef:{current:undefined},
  newSessionLifecycleGenerationRef:{current:0},
  sessionHookMountedRef:{current:true},
  sessionIdRef:{current:'s'},
  sessionOpenScrollRef:{current:preference},
  openingLandingPendingRef:{current:false},
  pendingScrollToUserRef:{current:false},
  streamingStore:{getState:()=>({streamingMessage:null})},
  isSubagentWakeMessage:()=>false,
  viewport:{follow:preference==='answer-bottom',initialized,userScrolled,setFollow(value){ctx.viewport.follow=value;followWrites.push(value);},reset(){ctx.viewport.initialized=false;ctx.viewport.userScrolled=false;ctx.viewport.follow=true;},resize(){}},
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
 const actual=node=>vm.runInNewContext(ts.transpileModule(`(${node.getText(tree)})`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,ctx);
 ctx.landOpeningSession=actual(landingCallback);
 const commit=actual(callback);
 const cleanup=actual(mountEffect)();
 return {
  ctx,writes,followWrites,cleanup,
  async settle(result={kind:'window'},mountLatest=true){
   state={...state,transcript:transcript(nextEntryIds)};
   if(mountLatest) ctx.lastUserMsgRef.current=row(nextEntryIds.findLast(id=>id.startsWith('q')));
   finishReconcile(result);
   await pending;
   await Promise.resolve();
  },
  mountLatest(){ctx.lastUserMsgRef.current=row(nextEntryIds.findLast(id=>id.startsWith('q')));ctx.messages=state.transcript.messages;commit();},
 };
}
for(const preference of ['last-question','answer-bottom'])test(`cold and cached first commits synchronously land at latest: ${preference}`,()=>{const h=harness(preference);h.commit();assert.deepEqual(h.writes,[preference==='last-question'?['question',false]:['bottom']]);h.commit();assert.equal(h.writes.length,1);assert.equal(h.ctx.viewport.resizeCount,1);});
test('an empty first commit does not consume the opening preference',()=>{const h=harness('last-question');h.ctx.messages=[];h.commit();assert.equal(h.ctx.viewport.initialized,false);h.ctx.messages=[{}];h.commit();assert.deepEqual(h.writes,[['question',false]]);});
test('opening landing retries when the loading placeholder is replaced',()=>{
 const dependencies=landingLayoutEffect.arguments[1]?.getText(tree) ?? '';
 assert.match(dependencies,/\bloading\b/);
});
test('opening does not fall to the bottom before the latest question row mounts',async()=>{
 const h=openingHarness('last-question',{entryIds:['q1','a1'],nextEntryIds:['q2','a2'],initialized:false});
 await h.settle({kind:'window'},false);
 assert.deepEqual(h.writes,[]);
 assert.equal(h.ctx.viewport.initialized,false);
 assert.equal(h.ctx.openingLandingPendingRef.current,true);
 h.mountLatest();
 assert.deepEqual(h.writes,[['question',false]]);
 h.cleanup();
});
test('answer-bottom opening still goes directly to the physical bottom',async()=>{
 const h=openingHarness('answer-bottom',{entryIds:['q1','a1'],nextEntryIds:['q2','a2'],initialized:false});
 await h.settle({kind:'window'},false);
 assert.deepEqual(h.writes,[['bottom','auto']]);
 h.cleanup();
});
test('opening retries a pending landing after the question row mounts',()=>{
 const h=harness('last-question');
 let mounted=false;
 h.ctx.openingLandingPendingRef.current=true;
 h.ctx.landOpeningSession=()=>{
  if(!mounted) return false;
  h.ctx.openingLandingPendingRef.current=false;
  return h.ctx.scrollUserMsgToTop({follow:false});
 };
 h.commit();
 assert.deepEqual(h.writes,[]);
 mounted=true;
 h.commit();
 assert.deepEqual(h.writes,[['question',false]]);
});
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
