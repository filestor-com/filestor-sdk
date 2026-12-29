import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { DiscoveryTransport } from '../dist/transport.js';
import { protocolSmoke,raw,initialize,initialized,call,lines,sentinel,stalledBound } from './protocol-helper.mjs';
test('official client initializes, lists exactly two tools and repeats safe metadata calls',()=>protocolSmoke());
test('a complete final call followed by EOF delivers both complete responses then exits',async()=>{
 const r=await raw(lines(initialize,initialized,call));assert.equal(r.code,0);assert.equal(r.signal,null);assert.equal(r.stderr,'');
 const messages=r.stdout.trim().split('\n').map(JSON.parse);assert.deepEqual(messages.map(x=>x.id).sort(),[1,2]);
 assert.equal(messages.find(x=>x.id===2).result.structuredContent.operations.length, 230);
 for(const m of messages)assert(Buffer.byteLength(JSON.stringify(m)+'\n')<=1024*1024);
});
test('malformed, incomplete and oversized input terminate without reflecting bytes',async()=>{
 for(const body of ['SECRET_SENTINEL','{"SECRET_SENTINEL":','x'.repeat(65537),'{"SECRET_SENTINEL":}\n']){
  const r=await raw(body);assert.equal(r.code,1);assert(!r.stdout.includes('SECRET_SENTINEL'));assert(!r.stderr.includes('SECRET_SENTINEL'));
 }
 const r=await raw('',{args:['--token','SECRET_SENTINEL']});assert.equal(r.code,1);assert(!r.stderr.includes('SECRET_SENTINEL'));
});
test('empty EOF exits cleanly; rejected SDK shape emits only fixed protocol errors',async()=>{
 assert.equal((await raw('')).code,0);
 const r=await raw(lines(initialize,{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:123,arguments:{token:'SECRET_SENTINEL'}}}));
 assert.equal(r.code,0);assert(!r.stdout.includes('SECRET_SENTINEL'));assert(!r.stderr.includes('SECRET_SENTINEL'));
 assert.deepEqual(r.stdout.trim().split('\n').map(JSON.parse).find(x=>x.id===3).error,{code:-32602,message:'REQUEST_REJECTED'});
});
test('invalid tools/call and tools/list params are JSON-RPC Invalid params without reflection',async()=>{
 const invalid=[
  {name:'filestor_operations_list',arguments:'SECRET_SENTINEL'},{name:5},{name:'filestor_operations_list',arguments:['SECRET_SENTINEL']},
  {arguments:{}},{name:'filestor_operations_list',arguments:{},task:'SECRET_SENTINEL'},undefined];
 const requests=invalid.map((params,index)=>({jsonrpc:'2.0',id:10+index,method:'tools/call',...(params===undefined?{}:{params})}));
 requests.push({jsonrpc:'2.0',id:30,method:'tools/list',params:{cursor:5}},{jsonrpc:'2.0',id:31,method:'tools/list',params:{cursor:['SECRET_SENTINEL']}});
 const r=await raw(lines(initialize,initialized,...requests,{...call,id:40}));
 assert.equal(r.code,0);assert.equal(r.stderr,'');assert(!r.stdout.includes('SECRET_SENTINEL'));
 const messages=new Map(r.stdout.trim().split('\n').map(JSON.parse).map(x=>[x.id,x]));
 for(const {id} of requests)assert.deepEqual(messages.get(id).error,{code:-32602,message:'REQUEST_REJECTED'},String(id));
 assert.equal(messages.get(40).result.structuredContent.operations.length, 230);
});
test('write throws, callback failures and error events fail without raw details',async()=>{
 for(const kind of ['throw','callback','event']){
  const input=new PassThrough(),output=new PassThrough();let failed;
  const t=new DiscoveryTransport(input,output,x=>{failed=x;});await t.start();
  if(kind==='throw')output.write=()=>{throw Error('PRIVATE');};
  if(kind==='callback')output.write=(_b,cb)=>{cb(Error('PRIVATE'));return true;};
  if(kind==='event'){output.emit('error',Error('PRIVATE'));assert.equal(failed,true);continue;}
  await assert.rejects(t.send({jsonrpc:'2.0',id:1,result:{}}),/OUTPUT_FAILED/);assert.equal(failed,true);
 }
});
test('EOF waits for successful response callback; stalled output hits bounded failure',async()=>{
 const input=new PassThrough();let callback,finished;
 const output=new Writable({write(_c,_e,cb){callback=cb;}});
 const t=new DiscoveryTransport(input,output,x=>{finished=x;});t.onmessage=m=>{void t.send({jsonrpc:'2.0',id:m.id,result:{}});};await t.start();
 input.end(lines({jsonrpc:'2.0',id:1,method:'ping'}));await new Promise(r=>setImmediate(r));assert.equal(finished,undefined);
 callback();await new Promise(r=>setImmediate(r));assert.equal(finished,false);
 const result=await raw(lines(initialize,initialized,call),{read:false,timeout:stalledBound});assert.equal(result.code,1);assert.equal(result.signal,null);
});
test('network sentinel is sticky even when caught, and intercepts installed process work',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'mcp sentinel '));
 try{const file=path.join(dir,'caught.mjs');await writeFile(file,"import net from 'node:net';try{net.connect(1,'localhost')}catch{}\n");assert.equal((await raw('',{entry:file,preload:sentinel})).code,97);}
 finally{await rm(dir,{recursive:true,force:true});}
});
test('binary output failure preloads cannot reflect raw exceptions',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'mcp output failure '));
 try{
  for(const kind of ['throw','callback','event']){
   const file=path.join(dir,kind+'.mjs');
   const action=kind==='throw'?"throw new Error('SECRET_SENTINEL')":kind==='callback'?"callback(new Error('SECRET_SENTINEL'));return false":"process.stdout.emit('error',new Error('SECRET_SENTINEL'));return false";
   await writeFile(file,`import ${JSON.stringify(new URL('./no-network.mjs',import.meta.url).href)};process.stdout.write=(_bytes,callback)=>{${action}};\n`);
   const r=await raw(lines(initialize),{preload:file});assert.equal(r.code,1);assert.equal(r.stdout,'');assert(!r.stderr.includes('SECRET_SENTINEL'));
  }
 } finally{await rm(dir,{recursive:true,force:true});}
});
test('cancelled request plus EOF settles without waiting for a suppressed response',async()=>{
 const cancelled={jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:2}};
 const r=await raw(lines(initialize,initialized,{...call,params:{name:'filestor_operations_describe',arguments:{operationId:'system.health'}}},cancelled));
 assert.equal(r.code,0);assert.equal(r.stderr,'');assert.deepEqual(r.stdout.trim().split('\n').map(JSON.parse).map(x=>x.id),[1]);
});
test('caught network attempt followed by serving the real binary fails official-client smoke',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'mcp caught serve '));
 try{const file=path.join(dir,'caught-serve.mjs');await writeFile(file,`import net from 'node:net';try{net.connect(1,'localhost')}catch{}await import(${JSON.stringify(new URL('../bin/filestor-mcp.mjs',import.meta.url).href)});\n`);
 await assert.rejects(protocolSmoke(file),/MCP child must exit cleanly/);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('cancellation retains an already-started write until callback completion',async()=>{
 const input=new PassThrough();let callback,finished;
 const output=new Writable({write(_c,_e,cb){callback=cb;}});
 const t=new DiscoveryTransport(input,output,x=>{finished=x;});t.onmessage=m=>{if('id' in m)void t.send({jsonrpc:'2.0',id:m.id,result:{}});};await t.start();
 input.end(lines({jsonrpc:'2.0',id:2,method:'ping'},{jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:2}}));
 await new Promise(r=>setImmediate(r));assert.equal(finished,undefined);callback();await new Promise(r=>setImmediate(r));assert.equal(finished,false);
});
test('requests continue after cancellation and a settled ID can be reused',async()=>{
 const {StdioClientTransport}=await import('@modelcontextprotocol/sdk/client/stdio.js');
 const {binary}=await import('./protocol-helper.mjs');
 const transport=new StdioClientTransport({command:process.execPath,args:['--import',sentinel,binary],stderr:'pipe'}),messages=[];
 let stderr='';transport.stderr.on('data',x=>{stderr+=x;});transport.onmessage=m=>messages.push(m);
 const waitFor=async id=>{const end=Date.now()+4000;while(!messages.some(m=>m.id===id)){assert(Date.now()<end,'response deadline');await new Promise(r=>setTimeout(r,10));}};
 try{
  await transport.start();const child=transport._process;const settled=new Promise(r=>child.once('close',(code,signal)=>r({code,signal})));
  child.stdin.write(lines(initialize,initialized,call,{jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:2}},{jsonrpc:'2.0',id:3,method:'ping'}));
  await waitFor(3);assert(!messages.some(m=>m.id===2));
  await transport.send({jsonrpc:'2.0',id:2,method:'ping'});await waitFor(2);
  child.stdin.end();const result=await settled;assert.equal(result.code,0);assert.equal(result.signal,null);assert.equal(stderr,'');
 }finally{await transport.close();}
});

test('incomplete trailing EOF drains admitted calls before fixed failure',async()=>{
 const r=await raw(lines(initialize,initialized,call)+'{"SECRET_SENTINEL":');
 assert.equal(r.code,1);assert.equal(r.signal,null);assert.equal(r.stderr,'MCP_DISCOVERY_FAILED\n');
 const messages=r.stdout.trim().split('\n').map(JSON.parse);assert.deepEqual(messages.map(x=>x.id).sort(),[1,2]);
 assert.equal(messages.find(x=>x.id===2).result.structuredContent.operations.length, 230);
 assert(!r.stdout.includes('SECRET_SENTINEL'));
});
test('incomplete trailing EOF retains an admitted response until its write callback',async()=>{
 const input=new PassThrough();let callback,finished;
 const output=new Writable({write(_c,_e,cb){callback=cb;}});
 const t=new DiscoveryTransport(input,output,x=>{finished=x;});t.onmessage=m=>{void t.send({jsonrpc:'2.0',id:m.id,result:{}});};await t.start();
 input.end(lines({jsonrpc:'2.0',id:1,method:'ping'})+'{"SECRET_SENTINEL":');
 await new Promise(r=>setImmediate(r));assert.equal(finished,undefined);callback();await new Promise(r=>setImmediate(r));assert.equal(finished,true);
 const stalled=await raw(lines(initialize,initialized,call)+'{"SECRET_SENTINEL":',{read:false,timeout:stalledBound});assert.equal(stalled.code,1);assert.equal(stalled.signal,null);
});

test('stale cancellations do not suppress later same-ID requests in one input batch',async()=>{
 const r=await raw(lines(initialize,initialized,{jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:2}},call));
 assert.equal(r.code,0);assert.equal(r.stderr,'');
 const messages=r.stdout.trim().split('\n').map(JSON.parse);assert.deepEqual(messages.map(x=>x.id).sort(),[1,2]);
 assert.equal(messages.find(x=>x.id===2).result.structuredContent.operations.length, 230);
});
test('stale cancellation and SDK-ignored IDs retain deferred response ownership',async()=>{
 for(const id of [2,0,'']){
  const input=new PassThrough();let callback,finished,reply;
  const output=new Writable({write(_c,_e,cb){callback=cb;}});
  const t=new DiscoveryTransport(input,output,x=>{finished=x;});
  t.onmessage=m=>{if('id' in m)reply=()=>t.send({jsonrpc:'2.0',id:m.id,result:{}});};await t.start();
  const request={jsonrpc:'2.0',id,method:'ping'},cancel={jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id}};
  input.end(id===2?lines(cancel,request):lines(request,cancel));
  await new Promise(r=>setImmediate(r));assert.equal(finished,undefined);
  const written=reply();await new Promise(r=>setImmediate(r));assert.equal(finished,undefined);
  callback();await written;await new Promise(r=>setImmediate(r));assert.equal(finished,false);
 }
 for(const id of [0,'']){
  const r=await raw(lines(initialize,initialized,{...call,id},{jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id}}));
  assert.equal(r.code,0);assert.equal(r.stdout.trim().split('\n').map(JSON.parse).find(x=>x.id===id).result.structuredContent.operations.length, 230);
 }
});
function fakeChild(){
 const child=new EventEmitter();Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,signalCode:null,kill(){this.signalCode='SIGKILL';return true;}});return child;
}
test('raw helper observes trailing bytes and stream EOF after process exit',async()=>{
 const child=fakeChild();
 const result=raw('',{spawnChild:()=>child});
 child.exitCode=0;child.emit('exit',0,null);
 await new Promise(r=>setImmediate(r));
 child.stdout.end('FINAL_RESPONSE');child.stderr.end('FINAL_DIAGNOSTIC');
 await new Promise(r=>setImmediate(r));child.emit('close',0,null);
 assert.deepEqual(await result,{code:0,signal:null,stdout:'FINAL_RESPONSE',stderr:'FINAL_DIAGNOSTIC'});
});
test('raw helper rejects an exited child whose inherited pipes never close',async()=>{
 const child=fakeChild();const result=raw('',{spawnChild:()=>child,timeout:30});
 child.exitCode=0;child.emit('exit',0,null);
 await assert.rejects(result,/close stdio within bound/);
 assert(child.stdout.destroyed);assert(child.stderr.destroyed);
});
