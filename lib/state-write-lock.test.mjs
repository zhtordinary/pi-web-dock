import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const {acquireStateWriteLock,resolveStateWriteLockIdentity}=require('../bin/state-write-lock.cjs');
function fixture(t) { const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-kernel-lock-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root; }
test('nested writer is rejected promptly and released after exceptions', t=>{
 const file=path.join(fixture(t),'state.json');const release=acquireStateWriteLock(file);
 try {
  assert.throws(()=>acquireStateWriteLock(file),{code:'ELOCKED'});
  // A waiting writer on the holder's own thread would wait on itself.
  const started=Date.now();assert.throws(()=>acquireStateWriteLock(file,5_000),{code:'ELOCKED'});
  assert.ok(Date.now()-started<1_000);
 }finally{release();}
 acquireStateWriteLock(file)();
});
test('a stale in-process marker is revalidated after the kernel lock disappeared', t=>{
 const root=fixture(t),file=path.join(root,'state.json');
 const identity = resolveStateWriteLockIdentity(file);
 const lockPath = `${identity}.writer.sqlite`;
 const markers = globalThis.__piStateWriteLockPaths;
 assert.ok(markers instanceof Set);
 markers.add(lockPath);
 try {
  const release = acquireStateWriteLock(file);
  release();
 } finally {
  markers.delete(lockPath);
 }
});
test('a waiting writer acquires after another process releases its lock', async t=>{
 const root=fixture(t),file=path.join(root,'state.json'),worker=path.join(root,'holder.cjs');
 fs.writeFileSync(worker,`const {acquireStateWriteLock}=require(${JSON.stringify(require.resolve('../bin/state-write-lock.cjs'))});const release=acquireStateWriteLock(${JSON.stringify(file)});process.send('locked');process.once('message',()=>setTimeout(()=>{release();process.disconnect();},100));`);
 const child=fork(worker,[],{stdio:['ignore','ignore','pipe','ipc']});t.after(()=>{try{child.kill('SIGKILL')}catch{}});
 await new Promise((resolve,reject)=>{child.once('message',resolve);child.once('error',reject)});
 assert.throws(()=>acquireStateWriteLock(file),{code:'ELOCKED'});
 const started=Date.now();child.send('release');acquireStateWriteLock(file,5_000)();
 assert.ok(Date.now()-started>=100);
});
test('nonexistent files reached through parent aliases share a lock', t=>{
 const root=fixture(t);fs.mkdirSync(path.join(root,'physical'));fs.symlinkSync(path.join(root,'physical'),path.join(root,'alias'));
 const release=acquireStateWriteLock(path.join(root,'physical','new.json'));
 try {assert.throws(()=>acquireStateWriteLock(path.join(root,'alias','new.json')),{code:'ELOCKED'});}finally{release();}
});

test('long paths and directory aliases share one cross-process lock', t=>{
 const root=fixture(t);let dir=path.join(root,'physical');
 while(path.join(dir,'state.json.writer.sqlite').length<290) dir=path.join(dir,'segment-'+ 'x'.repeat(30));
 fs.mkdirSync(dir,{recursive:true});
 const alias=path.join(root,'alias');fs.symlinkSync(dir,alias,'junction');
 const file=path.join(dir,'state.json');
 const script=`const {acquireStateWriteLock}=require(${JSON.stringify(require.resolve('../bin/state-write-lock.cjs'))});try{const release=acquireStateWriteLock(process.argv[1]);release();process.stdout.write('acquired')}catch(error){process.stdout.write(String(error.code))}`;
 const contend=()=>spawnSync(process.execPath,['--input-type=commonjs','-e',script,file],{encoding:'utf8'});
 const release=acquireStateWriteLock(path.join(alias,'state.json'));
 try {const blocked=contend();assert.equal(blocked.error,undefined);assert.equal(blocked.status,0,blocked.stderr);assert.equal(blocked.stdout,'ELOCKED');}finally{release();}
 const next=contend();assert.equal(next.error,undefined);assert.equal(next.status,0,next.stderr);assert.equal(next.stdout,'acquired');
});
for (const pause of process.platform === 'win32' ? ['event-loop'] : ['signal', 'event-loop']) test(`paused writer cannot be evicted by time and process death releases its lock (${pause})`, async t=>{
 const root=fixture(t),file=path.join(root,'state.json'),worker=path.join(root,'holder.cjs');
 fs.writeFileSync(worker,`const {acquireStateWriteLock}=require(${JSON.stringify(require.resolve('../bin/state-write-lock.cjs'))});acquireStateWriteLock(${JSON.stringify(file)});process.on('message',action=>{if(action==='pause')process.send('paused',()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0));});process.send('locked');`);
 const child=fork(worker,[],{stdio:['ignore','ignore','pipe','ipc']});t.after(()=>{try{child.kill('SIGKILL')}catch{}});
 const exited=once(child,'exit');
 try {
  assert.equal((await once(child,'message'))[0],'locked');
  if (pause === 'signal') child.kill('SIGSTOP'); else {const paused=once(child,'message');child.send('pause');assert.equal((await paused)[0],'paused');}
  fs.utimesSync(`${file}.writer.sqlite`,new Date(0),new Date(0));
  assert.throws(()=>acquireStateWriteLock(file),{code:'ELOCKED'});
  child.kill('SIGKILL');await exited;
  acquireStateWriteLock(file)();
 } finally {
  if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
  await exited;
 }
});


test('managed symlinks share their physical lock and hard links fail closed', t=>{
 const root=fixture(t),file=path.join(root,'state.json');fs.writeFileSync(file,'{}');
 const alias=path.join(root,'alias.json');fs.symlinkSync(file,alias);
 const release=acquireStateWriteLock(alias);
 try { assert.throws(()=>acquireStateWriteLock(file),{code:'ELOCKED'}); } finally { release(); }
 fs.unlinkSync(alias);fs.linkSync(file,alias);
 assert.throws(()=>acquireStateWriteLock(alias),{code:'ESTATEALIAS'});
 assert.equal(fs.readFileSync(file,'utf8'),'{}');
});

test('managed symlink remains intact after a transactional atomic write', async t=>{
 const {withStateFileTransaction}=await import('./state-file-transaction.ts');
 const {writePrivateFileAtomicSync}=await import('./atomic-file.ts');
 const root=fixture(t),file=path.join(root,'state.json'),alias=path.join(root,'managed.json');
 fs.writeFileSync(file,'old');fs.symlinkSync(file,alias);
 withStateFileTransaction(alias,()=>writePrivateFileAtomicSync(alias,'new'));
 assert.equal(fs.lstatSync(alias).isSymbolicLink(),true);
 assert.equal(fs.readFileSync(file,'utf8'),'new');
 const release=acquireStateWriteLock(file);
 try {assert.throws(()=>withStateFileTransaction(alias,()=>{}),{code:'ELOCKED'});} finally {release();}
});

test('legacy locks are checked at both literal and physical state paths', async t=>{
 const {withStateFileTransaction}=await import('./state-file-transaction.ts');
 const root=fixture(t),file=path.join(root,'state.json'),alias=path.join(root,'managed.json');
 fs.writeFileSync(file,'{}');fs.symlinkSync(file,alias);

 fs.writeFileSync(`${file}.lock`,'legacy physical lock');
 assert.throws(()=>withStateFileTransaction(alias,()=>{}),{code:'ELOCKED'});
 fs.unlinkSync(`${file}.lock`);

 fs.writeFileSync(`${alias}.lock`,'legacy alias lock');
 assert.throws(()=>withStateFileTransaction(alias,()=>{}),{code:'ELOCKED'});
 fs.unlinkSync(`${alias}.lock`);
 fs.symlinkSync(path.join(root,'missing-target'),`${file}.lock`);
 assert.throws(()=>withStateFileTransaction(alias,()=>{}),{code:'ELOCKED'});
});
