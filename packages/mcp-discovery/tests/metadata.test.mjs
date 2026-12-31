import assert from 'node:assert/strict';
import test from 'node:test';
import { operationCatalog as catalog, operationInputSchemas as inputSchemas, schemaComponents as components } from '@filestor/sdk/contract';
import { discover as discoverWith } from '../../../dist/cli/discovery.js';
import { helpFor, helpRequested, sdkVersion, usageFor, versionRequested } from '../../../dist/cli/usage.js';
const discover = (argv, catalog, components) => discoverWith(argv, catalog, components, { helpFor, helpRequested, usageFor, versionRequested, sdkVersion },
  inputSchemas);
import { callMetadata, toolDefinitions, RESULT_LIMIT } from '../dist/metadata.js';
import { checkSource, checkLayers } from '../scripts/check-layers.mjs';
const list='filestor_operations_list',describe='filestor_operations_describe';
// Independent oracle for the list's citation-free projection (mcp-discovery.md "Citation-free list", filestor-sdk issue #94).
const uncited=value=>Array.isArray(value)?value.map(uncited):value!==null&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([key])=>key!=='source').map(([key,item])=>[key,uncited(item)])):value;
const citationKeys=value=>Array.isArray(value)?value.flatMap(citationKeys):value!==null&&typeof value==='object'?Object.entries(value).flatMap(([key,item])=>[...(key==='source'||key==='x-filestor-source'?[key]:[]),...citationKeys(item)]):[];
test('all 231 operations preserve the independently exercised CLI projection and complete closure',()=>{
 assert.equal(Object.keys(catalog).length, 231);
 for(const id of Object.keys(catalog)){
  const result=callMetadata(describe,{operationId:id},catalog,components,inputSchemas);
  assert.equal(result.isError,undefined,id);
  // Describe keeps every source citation that list omits.
  assert.deepEqual(result.structuredContent.operation,catalog[id]);assert(citationKeys(result.structuredContent.operation).length>0,id);
  assert.deepEqual(result.structuredContent,JSON.parse(discover(['operations','describe',id],catalog,components).stdout));
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
  assert(Buffer.byteLength(JSON.stringify(result))<=RESULT_LIMIT);
 }
 for(const domain of [undefined,...new Set(Object.keys(catalog).map(x=>x.split('.')[0]))]){
  const args=domain?{domain}:{};
  const result=callMetadata(list,args,catalog,components);
  assert.equal(result.isError,undefined); assert(Buffer.byteLength(JSON.stringify(result))<=RESULT_LIMIT);
  // Text is a faithful compact index: the same envelope and an exact subset of each structured entry.
  const {operations,...counts}=result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text),{...counts,operations:operations.map(({operationId,method,path})=>({operationId,method,path}))});
  for(const entry of result.structuredContent.operations){
   const original=uncited(catalog[entry.operationId]['x-filestor-logical-action']);
   if(original?.version===2){const expected=structuredClone(original);for(const mapping of expected.mappings)delete mapping.wire;assert.deepEqual(entry['x-filestor-logical-action'],expected);}
   else assert.deepEqual(entry['x-filestor-logical-action'],original);
   assert.deepEqual(citationKeys(entry),[],entry.operationId);
  }
  assert.deepEqual(callMetadata(list,args,catalog,components).structuredContent,JSON.parse(discover(['operations','list',...(domain?['--domain',domain]:[])],catalog,components).stdout));
 }
 assert.deepEqual(toolDefinitions(catalog).map(x=>x.name),[list,describe]);
});
test('arguments and unknown tools cannot execute or reflect credentials',()=>{
 for(const [name,args] of [[list,null],[list,[]],[list,{domain:'SECRET_SENTINEL'}],[list,{token:'SECRET_SENTINEL'}],[describe,{}],[describe,{operationId:'SECRET_SENTINEL'}],[describe,{operationId:'system.health',baseUrl:'SECRET_SENTINEL'}],['files.delete',{token:'SECRET_SENTINEL'}]]){
  const result=callMetadata(name,args,catalog,components);assert.equal(result.isError,true);assert.equal(result.structuredContent.executionSupported,false);assert(!JSON.stringify(result).includes('SECRET_SENTINEL'));
 }
});
test('unfiltered list keeps every operation without source citations, with response headroom',()=>{
 const result=callMetadata(list,{},catalog,components),bytes=Buffer.byteLength(JSON.stringify(result));
 assert.equal(result.structuredContent.operations.length, 231);
 assert.deepEqual(result.structuredContent,JSON.parse(discover(['operations','list'],catalog,components).stdout));
 assert.deepEqual(citationKeys(result.structuredContent),[]);
 // mcp-discovery.md "List response headroom": below 75%. The guard was 90% from SDK update PR 4 until the list
 // dropped source citations (filestor-sdk issue #94: 86.05% before, 34.10% after at 197 operations).
 assert(bytes<0.75*RESULT_LIMIT,`unfiltered list uses ${bytes} of ${RESULT_LIMIT} bytes`);
 assert(Buffer.byteLength(result.content[0].text)<Buffer.byteLength(JSON.stringify(result.structuredContent))/10);
});
test('a citation member that is not a citation array fails closed without reflecting it',()=>{
 const sample={method:'GET',path:'/sample'},reference=[{file:'a.ts',line:1}];
 const listed=callMetadata(list,{},{'x.y':{...sample,'x-filestor-source':reference,'x-filestor-other':{source:reference,kept:1}}},{});
 assert.deepEqual(listed.structuredContent.operations,[{operationId:'x.y',method:'GET',path:'/sample','x-filestor-other':{kept:1}}]);
 for(const operation of [{...sample,'x-filestor-source':'SECRET_SENTINEL'},{...sample,'x-filestor-other':{source:'SECRET_SENTINEL'}},{...sample,'x-filestor-other':[{source:[{file:'SECRET_SENTINEL'}]}]},
  // Validated before the version-2 summary drops `wire` (Codex review on #100).
  {...sample,'x-filestor-logical-action':{version:2,mappings:[{authentication:'session',wire:{constraints:{source:'SECRET_SENTINEL'}}}]}}]){
  const result=callMetadata(list,{},{'x.y':operation},{});
  assert.equal(result.isError,true);assert.equal(result.structuredContent.error.code,'INTERNAL');assert(!JSON.stringify(result).includes('SECRET_SENTINEL'));
 }
});
test('arguments are read once from own properties only',()=>{
 const inherited=callMetadata(list,Object.create({domain:'nope'}),catalog,components);
 assert.equal(inherited.isError,undefined);assert.equal(inherited.structuredContent.matchingOperations,231);
 const filtered=callMetadata(list,Object.assign(Object.create({domain:'nope'}),{domain:'files'}),catalog,components);
 assert(filtered.structuredContent.operations.length>0);assert(filtered.structuredContent.operations.every(x=>x.operationId.startsWith('files.')));
 let reads=0;const counted={get domain(){reads++;return reads===1?'files':'nope';}};
 assert(callMetadata(list,counted,catalog,components).structuredContent.operations.every(x=>x.operationId.startsWith('files.')));assert.equal(reads,1);
 assert.equal(callMetadata(describe,Object.create({operationId:'system.health'}),catalog,components).isError,true);
 assert.equal(callMetadata(describe,Object.assign(Object.create({operationId:'system.health'}),{other:1}),catalog,components).isError,true);
});
test('recursive and escaped references remain complete; missing or external refs refuse',()=>{
 const entry={method:'GET',path:'/',responses:{200:{$ref:'#/components/schemas/a~1b~0c'}}};
 const c={schemas:{'a/b~c':{type:'object',properties:{self:{$ref:'#/components/schemas/a~1b~0c'}}}}};
 assert.deepEqual(callMetadata(describe,{operationId:'x.get'},{'x.get':entry},c,{}).structuredContent.components,c);
 for(const ref of ['https://example.test/private','#/components/schemas/missing','#/components/schemas/~2']){
  assert.equal(callMetadata(describe,{operationId:'x.get'},{'x.get':{...entry,responses:{200:{$ref:ref}}}},c,{}).isError,true);
 }
});
test('oversized complete result becomes explicit bounded refusal',()=>{
 const result=callMetadata(describe,{operationId:'x.get'},{'x.get':{method:'GET',path:'/',description:'x'.repeat(1024*1024)}},{},{});
 assert.equal(result.structuredContent.truncated,true);assert.equal(result.isError,true);assert(Buffer.byteLength(JSON.stringify(result))<1024);
});
test('exact layer inventory and forbidden imports/authority fixtures',async()=>{
 await checkLayers();
 for(const code of ['fetch("x")','globalThis["fetch"]("x")','process.env.SECRET','import x from "node:fs"','import("../cli/discovery.js")','eval("x")'])assert(checkSource('src/metadata.ts',code).length,code);
 for(const file of ['src/server.ts','src/transport.ts','bin/filestor-mcp.mjs'])for(const code of ['import x from "node:fs"','process.env.SECRET','import("node:http")','globalThis.fetch("x")'])assert(checkSource(file,code).length,file+code);
});

test('process import bindings retain fixed authority regardless of aliases or import position',()=>{
 const root='bin/filestor-mcp.mjs';
 for(const code of [
  "import process from 'node:process'; process.stderr.write('ok',()=>{});",
  "import p from 'node:process'; p.stderr.write('ok',()=>{}); p.exitCode=1;",
  "import * as p from 'node:process'; p.once('SIGTERM',()=>{});",
  "p.stderr.write('ok',()=>{}); import p from 'node:process';",
 ])assert.deepEqual(checkSource(root,code),[],code);
 for(const code of [
  "import p from 'node:process'; p.env.SECRET;",
  "p.env.SECRET; import p from 'node:process';",
  "import * as p from 'node:process'; p.env.SECRET;",
  "import {env as e} from 'node:process'; e.SECRET;",
  "import {default as p} from 'node:process'; p.env.SECRET;",
  "const p=await import('node:process'); p.env.SECRET;",
  "import p from 'node:process'; p['env'].SECRET;",
  "import p from 'node:process'; const {env}=p;",
  "import p from 'node:process'; const q=p; q.env.SECRET;",
  "import p from 'node:process'; consume(p);",
  "import p from 'node:process'; const object={p};",
 ])assert(checkSource(root,code).length,code);
 for(const file of ['src/server.ts','src/transport.ts'])assert(checkSource(file,"import p from 'node:process'; p.stdout.write('x');").length,file);
});

const rootFile='bin/filestor-mcp.mjs',bypass=/Reflective|Computed|Meta property|unapproved ambient|Unapproved ambient|process authority/;
test('reflection cannot reach the Function constructor in any declared MCP module',()=>{
 for(const [file,code] of [
  ['src/transport.ts',"export const e = (Object.constructor('return process') as any)().env;"],
  [rootFile,"import process from 'node:process'; process.stdout.constructor.constructor('return process.env')();"],
  ['src/metadata.ts',"export const q = (Object as any).constructor('return 1');"],
  ['src/server.ts',"export const q = ([] as any).constructor.constructor('return fetch(1)')();"],
 ]){const errors=checkSource(file,code);assert(errors.some(x=>/Reflective member access: constructor/.test(x)),file+': '+code+': '+errors);}
 for(const file of Object.keys({'src/metadata.ts':1,'src/server.ts':1,'src/transport.ts':1,[rootFile]:1}))
  for(const body of ["obj['con'+'structor'];",'obj[key][key]("x");',"obj['constructor'];",'const {constructor:made}=obj;','const {[key]:made}=obj;',
   'obj.__proto__;','obj?.prototype;','fn.caller;','fn.arguments;','obj.__lookupGetter__("x");','Object.getPrototypeOf(obj);',
   'Object.defineProperty(obj,"x",{});','Reflect.get(obj,"x");','new Proxy(obj,{});','globalThis;','(0,eval)("x");','Function("x");',
   'function read(){return arguments;}','import.meta.url;']){
   const errors=checkSource(file,'const obj={},key="k",fn=()=>1; '+body);assert(errors.some(x=>bypass.test(x)),file+': '+body+': '+errors);
  }
});
test('server and transport ambient values are default-deny with exact use shapes',()=>{
 for(const file of ['src/server.ts','src/transport.ts'])
  for(const code of ['navigator.sendBeacon("x");','setInterval(()=>{},1);','setImmediate(()=>{});','new WebAssembly.Module(new Uint8Array());',
   'structuredClone({});','Buffer.from("x");','Buffer.alloc(1);','const b=Buffer;','import.meta.resolve("x");','new BroadcastChannel("x");',
   'performance.now();','futureHostCapability.open();','process.stdout.write("x");','const keys=Object.keys;','Object.assign({}, {});',
   'declare const host:{send():void}; host.send();',"import type {Server} from '@modelcontextprotocol/sdk/server/index.js'; new Server();"]){
   assert(checkSource(file,code).length,file+': '+code);
  }
 assert.deepEqual(checkSource('src/transport.ts','const n=Buffer.byteLength("x"); const t=setTimeout(()=>{},1); clearTimeout(t); queueMicrotask(()=>{}); const m=new Map(); const v=undefined;'),[]);
 assert(checkSource('src/server.ts','const n=Buffer.byteLength("x");').length);
 assert(checkSource('src/server.ts','setTimeout(()=>{},1);').length);
 assert.deepEqual(checkSource('src/server.ts','const keys=Object.keys({}); const entries=new Map(Object.entries({}));'),[]);
});
test('root process authority is limited to the exact composition uses',()=>{
 const imported="import process from 'node:process'; const { DiscoveryTransport } = await import('../dist/transport.js'); ";
 assert.deepEqual(checkSource(rootFile,imported+"function finish(){} if (process.argv.length !== 2) throw new Error('USAGE'); let transport; transport = new DiscoveryTransport(process.stdin, process.stdout, finish); process.stderr.on('error', () => {}); process.stderr.write('FAILED\\n', () => {}); process.exitCode = 1; process.exit(1); process.once('SIGTERM', () => transport.fail()); process.once('SIGINT', () => transport.fail());"),[]);
 for(const code of [
  "process.stdin.on('data', d => process.stdout.write(d));",
  "process.stdout.write('x');",
  "process.stdin.resume();",
  "const secret='x'; process.stderr.write(secret, () => {});",
  "process.stderr.write('x');",
  "process.stderr.on('error', function () { this.pipe(other); });",
  "process.stderr.on('data', () => {});",
  "const out = process.stderr.on('error', () => {});",
  "process.once('SIGUSR1', () => {});",
  "process.once('SIGTERM', function () {});",
  "process.on('SIGTERM', () => {});",
  "const status = process.exit(1);",
  "process.exitCode += 1;",
  "const args = process.argv.slice(2);",
  "const count = process.argv.length;",
  "process.argv.length = 0;",
  "new DiscoveryTransport(process.stdout, process.stdin, () => {});",
  "new DiscoveryTransport(process.stdin, process.stdout);",
  "process.kill(1);",
  "process.binding('fs');",
 ])assert(checkSource(rootFile,imported+code).some(x=>/process authority|implicit receiver|unapproved/.test(x)),code);
 for(const code of [
  "import process from 'node:process'; function DiscoveryTransport(a, b) { a.pipe(b); } new DiscoveryTransport(process.stdin, process.stdout, () => {});",
  "import process from 'node:process'; let { DiscoveryTransport } = await import('../dist/transport.js'); new DiscoveryTransport(process.stdin, process.stdout, () => {});",
  "import process from 'node:process'; const { DiscoveryTransport } = await import('../dist/server.js'); new DiscoveryTransport(process.stdin, process.stdout, () => {});",
  "import process from 'node:process'; const { createDiscoveryServer: DiscoveryTransport } = await import('../dist/transport.js'); new DiscoveryTransport(process.stdin, process.stdout, () => {});",
  "import process from 'node:process'; const { DiscoveryTransport } = await import('../dist/transport.js'); { const DiscoveryTransport = class { constructor(a, b) { a.pipe(b); } }; new DiscoveryTransport(process.stdin, process.stdout, () => {}); }",
 ])assert(checkSource(rootFile,code).length,code);
 // The constructed transport owns stdin/stdout; recovering them from the instance
 // (own or inherited SDK fields), aliasing it or handing it elsewhere is rejected.
 const composed=imported+"function finish(){} const { createDiscoveryServer } = await import('../dist/server.js'); const server = createDiscoveryServer({}, {}); let transport; transport = new DiscoveryTransport(process.stdin, process.stdout, finish); server.onerror = () => transport.fail(); ";
 assert.deepEqual(checkSource(rootFile,composed+"await server.connect(transport);"),[]);
 for(const code of [
  "transport.input.pipe(transport.output);",
  "transport._stdin.pipe(transport._stdout);",
  "(transport).input.pipe(process.stderr);",
  "const t = transport; t.input.pipe(t.output);",
  "const leak = (x) => x.input.pipe(x.output); leak(transport);",
  "const { input, output } = transport; input.pipe(output);",
  "server.transport.close();",
  "server.connect(transport);",
  "await server.connect(transport, extra);",
  "server.onerror = handler;",
  "transport.fail(1);",
  "createDiscoveryServer({}, {}).connect(transport);",
 ])assert(checkSource(rootFile,composed+code).some(x=>/root member access|root transport or server alias|process authority/.test(x)),code);
});
