import test from 'node:test';
import assert from 'node:assert/strict';
import {createJiti} from 'jiti';
const {TranscriptViewport}=await createJiti(import.meta.url).import('./transcript-viewport.ts');
function harness(){
 const writes=[];let top=0;const rows=[0,1,2,3,4,5,6,7,8,9].map(i=>({dataset:{entryId:`e${i}`},isConnected:true,y:i*100,getBoundingClientRect(){return {top:this.y-top,bottom:this.y-top+100};}}));
 const container={scrollHeight:1000,clientHeight:200,get scrollTop(){return top;},set scrollTop(v){top=v;},getBoundingClientRect:()=>({top:0}),querySelectorAll:()=>rows,scrollTo({top:value}){top=Math.max(0,Math.min(value,this.scrollHeight-this.clientHeight));writes.push(top);}};
 const changes=[];const viewport=new TranscriptViewport(()=>container,v=>changes.push(v));return {viewport,container,rows,writes,changes};
}
test('opening landing does not consume initialization before the container mounts',()=>{
 const viewport=new TranscriptViewport(()=>null,()=>{});
 viewport.scrollToBottom();
 assert.equal(viewport.initialized,false);
});
test('prepend preserves the currently visible row including scrolling during the request',()=>{
 const h=harness();h.viewport.scrollToEntry(h.rows[4],17);h.container.scrollTop+=30;h.viewport.onScroll();const before=h.rows[4].getBoundingClientRect().top;
 h.viewport.commit(()=>{for(const row of h.rows)row.y+=400;h.container.scrollHeight+=400;});assert.equal(h.rows[4].getBoundingClientRect().top,before);assert.ok(h.container.scrollTop>0);
});
test('rapid upward native scrolling never loses the current row during consecutive prepends',()=>{
 const h=harness();h.viewport.scrollToEntry(h.rows[8]);for(let n=0;n<20;n++){h.container.scrollTop-=20;h.viewport.onScroll();const row=h.rows.find(row=>row.getBoundingClientRect().bottom>0);const before=row.getBoundingClientRect().top;h.viewport.commit(()=>{h.rows.forEach(row=>row.y+=100);h.container.scrollHeight+=100;});assert.equal(row.getBoundingClientRect().top,before);}
});
test('following growth stays at the bottom while upward native scrolling detaches',()=>{
 const h=harness();h.viewport.scrollToBottom();h.viewport.commit(()=>h.container.scrollHeight+=300);assert.equal(h.container.scrollTop,1100);
 h.container.scrollTop=400;h.viewport.onScroll();assert.equal(h.viewport.follow,false);h.viewport.commit(()=>h.container.scrollHeight+=200);assert.equal(h.container.scrollTop,400);
});
test('downward native movement near the tail reattaches without a reading-intent state',()=>{
 const h=harness();h.viewport.scrollToEntry(h.rows[2]);assert.equal(h.viewport.follow,false);h.container.scrollTop=750;h.viewport.onScroll();assert.equal(h.viewport.follow,true);
});
test('image/markdown reflow uses the same visible-row restoration as data commit',()=>{
 const h=harness();h.viewport.scrollToEntry(h.rows[4],12);h.rows.forEach(row=>row.y+=150);h.container.scrollHeight+=150;h.viewport.resize();assert.equal(h.rows[4].getBoundingClientRect().top,12);
});
test('programmatic navigation synchronizes previousScrollTop so its own scroll event is not user input',()=>{
 const h=harness();h.viewport.scrollToEntry(h.rows[4],16,true);h.viewport.onScroll();assert.equal(h.viewport.follow,true);assert.equal(h.rows[4].getBoundingClientRect().top,16);
});
test('a delayed programmatic scroll event cannot replace the opening anchor after reflow',()=>{
 const h=harness();h.rows.slice(4).forEach(row=>row.y+=16);h.container.scrollHeight+=16;
 h.viewport.scrollToEntry(h.rows[4],16,false);
 h.rows.slice(1).forEach(row=>row.y+=150);h.container.scrollHeight+=150;
 h.viewport.onScroll();h.viewport.resize();
 assert.equal(h.rows[4].getBoundingClientRect().top,16);
 assert.equal(h.viewport.userScrolled,false);
});
test('actual user scrolling during reflow preserves the newly selected reading position',()=>{
 const h=harness();h.rows.slice(4).forEach(row=>row.y+=16);h.container.scrollHeight+=16;
 h.viewport.scrollToEntry(h.rows[4],16,false);
 h.rows.slice(1).forEach(row=>row.y+=150);h.container.scrollHeight+=150;
 h.container.scrollTop+=40;h.viewport.onScroll();
 const visible=h.rows.find(row=>row.getBoundingClientRect().bottom>0),offset=visible.getBoundingClientRect().top;
 h.rows.slice(1).forEach(row=>row.y+=70);h.container.scrollHeight+=70;h.viewport.resize();
 assert.equal(h.viewport.userScrolled,true);
 assert.equal(visible.getBoundingClientRect().top,offset);
});
test('programmatic question landing at the physical tail stays detached until native downward movement',()=>{
 const h=harness();h.viewport.scrollToEntry(h.rows[8],0,false);h.viewport.onScroll();assert.equal(h.viewport.follow,false);
 h.container.scrollHeight+=500;h.viewport.resize();assert.equal(h.container.scrollTop,800);assert.equal(h.viewport.follow,false);
 h.container.scrollTop=1300;h.viewport.onScroll();assert.equal(h.viewport.follow,true);
});
test('a detached viewport is not moved by settle without a layout change',()=>{
 const h=harness();h.viewport.scrollToEntry(h.rows[3]);const before=h.container.scrollTop;h.viewport.commit(()=>{});assert.equal(h.container.scrollTop,before);
});
test('opening a short last turn can place the question at the top',()=>{
 let top=0;
 const spacer={isConnected:true,style:{height:''},getBoundingClientRect:()=>({top:1000-top})};
 const row={dataset:{entryId:'latest'},isConnected:true,getBoundingClientRect:()=>({top:900-top,bottom:950-top})};
 const container={clientHeight:500,get scrollTop(){return top;},get scrollHeight(){return 1000+(parseFloat(spacer.style.height)||0);},
  getBoundingClientRect:()=>({top:0}),querySelector:()=>spacer,querySelectorAll:()=>[row],
  scrollTo({top:value}){top=Math.max(0,Math.min(value,this.scrollHeight-this.clientHeight));}};
 const viewport=new TranscriptViewport(()=>container,()=>{});
 viewport.scrollToEntry(row,16,false,true);
 assert.equal(row.getBoundingClientRect().top,16,'a short answer must not leave the question below previous content');
 assert.equal(viewport.follow,false);
 viewport.scrollToBottom();
 assert.equal(spacer.style.height,'','following the latest answer must remove opening-only space');
});
test('reset starts a new session landing without inheriting the previous viewport',()=>{
 const h=harness();
 h.viewport.scrollToEntry(h.rows[8],0,false);
 h.viewport.userScrolled=true;
 h.viewport.reset();
 assert.equal(h.viewport.initialized,false);
 assert.equal(h.viewport.userScrolled,false);
 assert.equal(h.viewport.follow,true);
});
test('userScrolled ignores programmatic positioning and layout-shrink clamping, and records native movement',()=>{
 const h=harness();
 h.viewport.scrollToEntry(h.rows[8],0,false);
 h.viewport.onScroll();
 assert.equal(h.viewport.userScrolled,false);
 // Shrinking scrollHeight clamps scrollTop to the new physical max without user input.
 h.container.scrollHeight=960;
 h.container.scrollTop=760;
 h.viewport.onScroll();
 assert.equal(h.viewport.userScrolled,false);
 h.container.scrollTop=600;
 h.viewport.onScroll();
 assert.equal(h.viewport.userScrolled,true);
});
