import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SQLiteStateStore} from '../src/runtime/sqlite-state-store.js';
import {emptyState} from '../src/runtime/state-store.js';
import {digestSnapshot} from '../src/runtime/backup-stream.js';

// Reproduce a busy event loop at a controlled boundary. No assertion relies
// on wall-clock response times or on a particular machine's SQLite speed.
const work=()=>{const start=performance.now();while(performance.now()-start<20){}};

test('a burst of writes gives a waiting callback a turn between commits without changing order',async t=>{
 const store=new SQLiteStateStore({state:emptyState()});t.after(()=>store.close());
 const order=[];
 const writes=Array.from({length:4},(_,index)=>store.transaction(state=>{
  order.push('start'+index);
  if(index===0){setImmediate(()=>order.push('callback'));work();}
  state.audit.push({type:'test',index});
  order.push('end'+index);
 },{returnState:false}));
 await Promise.all(writes);
 assert.ok(order.indexOf('callback')>order.indexOf('end0'));
 assert.ok(order.indexOf('callback')<order.indexOf('start1'));
 assert.deepEqual((await store.load()).audit.map(row=>row.index),[0,1,2,3]);
 assert.equal(store.metrics().commits,4);
});

test('an abort delivered during a large digest stops before consuming the remaining rows',async()=>{
 let rows=0;
 const controller=new AbortController();
 const snapshot={keys:()=>['observations'],collection:()=>'array',
  *entries(){
   setImmediate(()=>controller.abort());
   work();
   for(let id=0;id<16;id++){rows++;yield [String(id),{value:'x'.repeat(128*1024)}];}
  }};
 await assert.rejects(digestSnapshot(snapshot,controller.signal),{name:'AbortError'});
 assert.ok(rows<16);
});
