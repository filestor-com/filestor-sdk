import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
export const sentinel = fileURLToPath(new URL('./no-network.mjs', import.meta.url));
export const binary = fileURLToPath(new URL('../bin/filestor-mcp.mjs', import.meta.url));
export async function protocolSmoke(entry = binary) {
 const transport = new StdioClientTransport({ command: process.execPath, args: ['--import',sentinel,entry], stderr:'pipe' });
 const client = new Client({name:'filestor-test',version:'1.0.0'});
 let stderr='', child, settlement; transport.stderr.on('data',x=>{stderr+=x;});
 try {
  await client.connect(transport, {timeout:5000});
  // Pinned official transport has no public exit-status API. Observe its owned
  // ChildProcess in tests only; fail if that pinned seam ever changes.
  child=transport._process;assert(child && child.pid===transport.pid);
  settlement=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})));
  assert.equal(client.getServerVersion().name,'filestor-contract-discovery');
  const tools=await client.listTools();
  // Discovery only (no FILESTOR_* variable): the two discovery tools and the check tool.
  assert.deepEqual(tools.tools.map(x=>x.name),['filestor_operations_list','filestor_operations_describe','filestor_operations_check']);
  for(const tool of tools.tools){assert.equal(tool.annotations.readOnlyHint,true);assert.equal(tool.annotations.openWorldHint,false);assert.equal(tool.inputSchema.additionalProperties,false);}
  assert(tools.tools.slice(0,2).every(x=>x.description.endsWith('Application execution is unavailable.')));
  const check=await client.callTool({name:'filestor_operations_check',arguments:{operationId:'system.health'}});
  assert.equal(check.isError,undefined);assert.deepEqual(check.structuredContent.refusal,{code:'EXECUTION_NOT_CONFIGURED'});assert.equal(check.structuredContent.tool,null);
  for(let i=0;i<2;i++){
   const list=await client.callTool({name:'filestor_operations_list',arguments:{}});
   assert.equal(list.structuredContent.executionSupported,false);assert.equal(list.structuredContent.executionNote,discoveryNote);assert.equal(list.structuredContent.operations.length, 231);
   const description=await client.callTool({name:'filestor_operations_describe',arguments:{operationId:'auth.signInEmail'}});
   assert.equal(description.structuredContent.operationId,'auth.signInEmail');assert.equal(description.structuredContent.executionSupported,false);
  }
  for(const args of [{name:'files.delete',arguments:{token:'SECRET_SENTINEL'}},{name:'filestor_operations_list',arguments:{baseUrl:'SECRET_SENTINEL'}},{name:'filestor_operations_describe',arguments:{operationId:'SECRET_SENTINEL'}}]){
   const r=await client.callTool(args);assert.equal(r.isError,true);assert(!JSON.stringify(r).includes('SECRET_SENTINEL'));
  }
 } finally {await client.close();}
 const result=await settlement;
 assert.equal(result.code,0,'MCP child must exit cleanly, including sticky network sentinel');assert.equal(result.signal,null);
 assert.equal(child.stdout.readableEnded,true);assert.equal(child.stderr.readableEnded,true);
 assert.equal(stderr,'');
}
/** The inherited environment without any FILESTOR_* variable, so a
 * developer's own configuration never changes a discovery-only test. */
export const cleanEnvironment=(extra={})=>({...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('FILESTOR_'))),...extra});
/** The bound for a run that ends normally, from spawn to close. */
export const runBound=7000;
/** The server's EOF drain deadline (docs/design/mcp-discovery.md#protocol-and-tool-contract). */
export const drainDeadline=5000;
/** A stalled-output probe waits out the drain deadline before it fails closed,
 * so its bound is the deadline plus a normal run's bound (issue #188). */
export const stalledBound=drainDeadline+runBound;
export async function raw(input, {entry=binary,preload=sentinel,args=[],read=true,timeout=runBound,spawnChild=spawn,env=cleanEnvironment(),onSpawn}={}) {
 const child=spawnChild(process.execPath,['--import',preload,entry,...args],{stdio:['pipe','pipe','pipe'],env});
 onSpawn?.(child);
 let stdout='',stderr='',timer;
 if(read)child.stdout.on('data',x=>{stdout+=x;if(stdout.length>3*1024*1024)child.kill('SIGKILL');});
 else child.once('exit',()=>child.stdout.resume());
 child.stderr.on('data',x=>{stderr+=x;}); child.stdin.on('error',()=>{});
 try {
  const result=new Promise((resolve,reject)=>{
   timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('child must close stdio within bound without forced kill'));},timeout);
   child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));
  });
  if(input!==undefined)child.stdin.end(input);
  const {code,signal}=await result;
  assert.equal(child.stdout.readableEnded,true,'stdout must reach EOF');
  assert.equal(child.stderr.readableEnded,true,'stderr must reach EOF');
  return {code,signal,stdout,stderr};
 } finally {
  clearTimeout(timer);
  if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');
  child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();
 }
}

export const initialize={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}}};
export const initialized={jsonrpc:'2.0',method:'notifications/initialized'};
export const call={jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'filestor_operations_list',arguments:{}}};
export const lines=(...values)=>values.map(x=>JSON.stringify(x)+'\n').join('');

// Execution fixtures (docs/design/mcp-execution.md section 14): a loopback
// node:http server on 127.0.0.1 and a sticky preload that admits only
// connections and fetches to that port. Nothing else may reach the network.
export const tokenSentinel='synthetic-MCP-TOKEN-SENTINEL-do-not-reflect';
/** A synthetic token in the server's exact grammar (typed-client section 15.3);
 * `tokenSentinel` is outside it, so a released tool call with it fails
 * `TOKEN_PROVIDER_FAILED` before any request. */
export const validToken='fst_pat_v1_'+'A'.repeat(22)+'.'+'b'.repeat(43);
export const publicReads=['auth.getConfig','auth.ok','setup.getStatus','stripe.getConfig','system.health'];
/** The released token-mapped `read-safe` operations (typed-client section 15.2):
 * with a token the default policy admits them beside the public reads. */
export const tokenReads=['agents.list','files.info','files.list','files.listPage','files.listVersions','files.preview','organization.getPlan',
 'roots.bootstrap','roots.list','search.query','search.status','shares.listForPath','shares.listMine'];
/** The default `read-safe` table with a token: 18 operation tools. */
export const defaultTokenTools=[...publicReads,...tokenReads].sort();
export const publicBodies={'auth.getConfig':{authEnabled:true,googleAuthEnabled:false,maxUploadBytes:5},'auth.ok':{ok:true},
 'setup.getStatus':{needsSetup:true},'stripe.getConfig':{enabled:false},'system.health':{status:'ok'}};
export const publicPaths={'/api/auth/config':'auth.getConfig','/api/auth/ok':'auth.ok','/api/setup/status':'setup.getStatus',
 '/api/stripe/config':'stripe.getConfig','/api/health':'system.health'};
export const toolNameOf=id=>'filestor_'+id.split('.').join('_');
/** The released read the token round trips call, with a contract-valid body. */
export const tokenPaths={'/api/roots':'roots.list'};
export const tokenBodies={'roots.list':[]};
/** Answers each public read and `roots.list` with its contract-valid body and a Set-Cookie that must never be replayed. */
export const respondPublic=(request,response)=>{
 const pathname=new URL(request.url,'http://x').pathname;
 const id=publicPaths[pathname]??tokenPaths[pathname];
 response.writeHead(id===undefined?404:200,{'content-type':'application/json','set-cookie':'sid='+tokenSentinel+'; Path=/'});
 response.end(JSON.stringify(id===undefined?{}:publicBodies[id]??tokenBodies[id]));
};
/** A loopback fixture; `respond(request, response, record)` answers after the body is read. */
export async function loopback(respond=respondPublic) {
 const requests=[],sockets=new Set();
 const server=http.createServer((request,response)=>{
  const chunks=[];
  request.on('data',chunk=>chunks.push(chunk));
  request.on('end',()=>{
   const record={method:request.method,url:request.url,headers:request.headers,rawHeaders:request.rawHeaders,body:Buffer.concat(chunks).toString('utf8'),aborted:false,response};
   response.once('close',()=>{record.aborted=!response.writableFinished;});
   requests.push(record);respond(request,response,record);
  });
 });
 server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const {port}=server.address();
 return {port,requests,baseUrl:'http://127.0.0.1:'+port,
  close:()=>new Promise(resolve=>{for(const socket of sockets)socket.destroy();server.close(resolve);})};
}
/** A sticky preload admitting only 127.0.0.1:`port`; any other attempt makes the process exit 97. */
export async function portSentinel(port) {
 const directory=await mkdtemp(path.join(tmpdir(),'mcp port sentinel '));
 const file=path.join(directory,'sentinel '+port+'.mjs');
 await writeFile(file,`
  import net from 'node:net'; import tls from 'node:tls'; import http from 'node:http'; import https from 'node:https'; import dgram from 'node:dgram';
  import dns from 'node:dns'; import { syncBuiltinESMExports } from 'node:module';
  const port=${JSON.stringify(port)}; let attempted=false;
  process.on('exit',()=>{if(attempted)process.exitCode=97;});
  const blocked=()=>{attempted=true;throw new Error('NETWORK_FORBIDDEN');};
  const target=args=>{const first=Array.isArray(args[0])?args[0][0]:args[0];
   return first!==null&&typeof first==='object'?{port:Number(first.port),host:first.host}:{port:Number(first),host:args[1]};};
  const allowed=({port:p,host})=>p===port&&host==='127.0.0.1';
  for(const [owner,key] of [[net,'connect'],[net,'createConnection'],[net.Socket.prototype,'connect']]){
   const original=owner[key];owner[key]=function(...args){return allowed(target(args))?original.apply(this,args):blocked();};
  }
  for(const [owner,key] of [[net.Server.prototype,'listen'],[tls,'connect'],[http,'request'],[http,'get'],[https,'request'],[https,'get'],
   [dgram,'createSocket'],[dns,'lookup'],[dns,'resolve']])owner[key]=blocked;
  const originalFetch=globalThis.fetch;
  globalThis.fetch=(input,init)=>new URL(typeof input==='string'?input:input.url).origin==='http://127.0.0.1:'+port?originalFetch(input,init):blocked();
  globalThis.WebSocket=blocked;syncBuiltinESMExports();
 `);
 return {file,cleanup:()=>rm(directory,{recursive:true,force:true})};
}
/** The controlled environment of an execution subprocess: only the given variables. */
export function executionEnvironment(values={}) {
 const env={...values};
 if(process.env.SYSTEMROOT!==undefined)env.SYSTEMROOT=process.env.SYSTEMROOT;
 return env;
}
/** An official MCP client connected to the binary with exactly `env`, under `preload`, announcing `clientInfo`. */
export async function connectClient(env,preload,entry=binary,clientInfo={name:'filestor-test',version:'1.0.0'}) {
 const transport=new StdioClientTransport({command:process.execPath,args:['--import',pathToFileURL(preload).href,entry],env,stderr:'pipe'});
 let stderr='';transport.stderr.on('data',x=>{stderr+=x;});
 const client=new Client(clientInfo);
 await client.connect(transport,{timeout:5000});
 const child=transport._process;assert(child&&child.pid===transport.pid);
 const settled=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})));
 return {client,transport,child,stderr:()=>stderr,close:async()=>{await client.close();return settled;}};
}
// The discovery envelope's fixed explanation of executionSupported:false (FIX-49).
export const discoveryNote='executionSupported:false means this result is metadata and executed nothing. It does not say whether an operation can be called: operations check reports that.';
export const envelopeKeys=['version','operationId','mode','contentTrust','result','outcome','partialFailure','projection'];
/** Asserts one successful execution envelope, identical in text and structured form. */
export function executionEnvelope(result) {
 assert.equal(result.isError,undefined,JSON.stringify(result));
 assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
 assert.deepEqual(Object.keys(result.structuredContent),envelopeKeys);
 return result.structuredContent;
}
/** Asserts one value-free execution error envelope and returns its error. */
export function executionError(result) {
 assert.equal(result.isError,true,JSON.stringify(result));
 assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
 assert.deepEqual(Object.keys(result.structuredContent),['version','error']);
 return result.structuredContent.error;
}

/**
 * The installed-package execution smoke (verify): with a token in the
 * server's grammar, the default read-safe table holds the public reads and
 * the released token reads; a public read sends no credential and a released
 * read sends exactly `Authorization: Bearer <token>`, never a cookie; a
 * hidden tool is unknown with no fetch, and the check tool reports both. A
 * malformed token fails a released call with `TOKEN_PROVIDER_FAILED` before
 * any request; no mode reflects either token. Then an invalid environment
 * refuses to start, value-free.
 */
export async function executionSmoke(entry=binary) {
 const fixture=await loopback();const {file,cleanup}=await portSentinel(fixture.port);
 try {
  const values={FILESTOR_BASE_URL:fixture.baseUrl,FILESTOR_ALLOW_LOCALHOST_HTTP:'1'};
  const session=await connectClient(executionEnvironment({...values,FILESTOR_API_TOKEN:validToken}),file,entry);let settled;
  try {
   const {tools}=await session.client.listTools();
   assert.deepEqual(tools.map(x=>x.name),['filestor_operations_list','filestor_operations_describe','filestor_operations_check',...defaultTokenTools.map(toolNameOf)]);
   const health=executionEnvelope(await session.client.callTool({name:'filestor_system_health'}));
   assert.deepEqual(health,{version:1,operationId:'system.health',mode:'apiToken',contentTrust:'untrusted',
    result:{kind:'data',status:200,data:{status:'ok'},headers:{}},outcome:null,partialFailure:null,projection:{omitted:[]}});
   assert.equal(fixture.requests.length,1);assert.equal(fixture.requests[0].headers.authorization,undefined);assert.equal(fixture.requests[0].headers.cookie,undefined);
   const roots=executionEnvelope(await session.client.callTool({name:'filestor_roots_list'}));
   assert.deepEqual([roots.operationId,roots.mode,roots.result.status,roots.result.data],['roots.list','apiToken',200,[]]);
   assert.equal(fixture.requests.length,2);assert.equal(fixture.requests[1].url,'/api/roots');
   assert.equal(fixture.requests[1].headers.authorization,'Bearer '+validToken);assert.equal(fixture.requests[1].headers.cookie,undefined);
   const hidden=await session.client.callTool({name:'filestor_files_delete',arguments:{}});
   assert.equal(hidden.isError,true);assert.equal(hidden.structuredContent.error.code,'UNKNOWN_TOOL');
   assert.equal(executionError(await session.client.callTool({name:'filestor_system_health',arguments:{token:tokenSentinel}})).code,'INVALID_INPUT');
   assert.equal(fixture.requests.length,2);
   const check=async operationId=>(await session.client.callTool({name:'filestor_operations_check',arguments:{operationId}})).structuredContent;
   const listPage=await check('files.listPage');
   assert.deepEqual([listPage.tool,listPage.refusal,listPage.tokenReleaseGated],['filestor_files_listPage',null,false]);
   assert.deepEqual((await check('files.delete')).refusal,{code:'EXPOSURE_NOT_ENABLED'});
   assert(!JSON.stringify([tools,health,roots,hidden,listPage]).includes(validToken));
  } finally {settled=await session.close();}
  assert.deepEqual(settled,{code:0,signal:null});assert.equal(session.stderr(),'');
  const malformed=await connectClient(executionEnvironment({...values,FILESTOR_API_TOKEN:tokenSentinel}),file,entry);
  try {
   const failed=executionError(await malformed.client.callTool({name:'filestor_roots_list'}));
   assert.deepEqual(failed,{code:'TOKEN_PROVIDER_FAILED',class:'authentication',operationId:'roots.list',outcomeUnknown:false});
   assert.equal(fixture.requests.length,2);
  } finally {settled=await malformed.close();}
  assert.deepEqual(settled,{code:0,signal:null});assert.equal(malformed.stderr(),'');
  const refused=await raw('',{entry,preload:file,env:executionEnvironment({FILESTOR_BASE_URL:fixture.baseUrl+'/'+tokenSentinel,FILESTOR_ALLOW_LOCALHOST_HTTP:'1'})});
  assert.deepEqual([refused.code,refused.stdout,refused.stderr],[1,'','MCP_CONFIG_INVALID FILESTOR_BASE_URL\n']);
  assert.equal(fixture.requests.length,2);
  assert(!fixture.requests.some(x=>JSON.stringify(x.rawHeaders).includes(tokenSentinel)));
 } finally {await fixture.close();await cleanup();}
}

// Operator exposure policy fixtures (docs/design/mcp-execution.md sections 5
// and 14): contract-valid bodies for the public operations outside the
// default tier, and for the synthetic released operations.
const publicPage={title:'Notes',markdown:'# Notes',expiresAt:null,template:{siteTitle:null,theme:'minimal',accent:null,font:'sans',colorScheme:'auto',showFooter:true}};
export const policyBodies={'auth.isUsernameAvailable':{available:true},
 'auth.requestPasswordReset':{status:true,message:'If this email exists in our system, check your email for the reset link'},
 'publish.getPublicPageByDomain':publicPage,'publish.getPublicPageBySlug':publicPage,'signup.sendVerification':{ok:true},
 'search.reindex':{ok:true,accepted:true,alreadyRunning:false},'stripe.reactivateSubscription':{ok:true,plan:'team',requiresCheckout:true}};
/** [method, path pattern, operation ID, status] for the policy fixtures. */
export const policyRoutes=[['POST',/^\/api\/auth\/is-username-available$/u,'auth.isUsernameAvailable',200],
 ['POST',/^\/api\/auth\/request-password-reset$/u,'auth.requestPasswordReset',200],
 ['GET',/^\/api\/publish\/by-domain\/[^/]+\/[^/]+$/u,'publish.getPublicPageByDomain',200],
 ['GET',/^\/api\/publish\/by-slug\/[^/]+\/[^/]+$/u,'publish.getPublicPageBySlug',200],
 ['POST',/^\/api\/signup\/send-verification$/u,'signup.sendVerification',200],
 ['POST',/^\/api\/search\/reindex$/u,'search.reindex',202],
 ['POST',/^\/api\/stripe\/reactivate-subscription$/u,'stripe.reactivateSubscription',200],
 ['POST',/^\/api\/files\/bulk-delete$/u,'files.bulkDelete',200]];
/** The operation a fixture request addresses, or undefined. */
export const policyOperation=request=>{const pathname=new URL(request.url,'http://x').pathname;
 return publicPaths[pathname]??policyRoutes.find(([method,pattern])=>method===request.method&&pattern.test(pathname))?.[2];};
/** Answers the public reads, the policy operations and, for `files.bulkDelete`,
 * per-path results that fail every path named in `failing`. */
export const respondPolicy=(failing=[])=>(request,response,record)=>{
 const pathname=new URL(request.url,'http://x').pathname;
 if(publicPaths[pathname]!==undefined)return respondPublic(request,response,record);
 const route=policyRoutes.find(([method,pattern])=>method===request.method&&pattern.test(pathname));
 let body=route===undefined?{}:policyBodies[route[2]];
 if(route?.[2]==='files.bulkDelete')body={results:JSON.parse(record.body).paths.map(path=>failing.includes(path)?{path,ok:false,error:'Delete failed'}:{path,ok:true})};
 response.writeHead(route===undefined?404:route[3],{'content-type':'application/json','set-cookie':'sid='+tokenSentinel+'; Path=/'});
 response.end(JSON.stringify(body));
};

/**
 * The installed-package policy smoke (verify): an operator policy that
 * enables only `opt-in` with `write`, narrowed to the `auth` domain, lists
 * exactly `auth.requestPasswordReset`; one call reaches the fixture with no
 * credential; hidden tools are unknown with no fetch; the check tool names
 * the refusals; and a never-enableable risk refuses startup value-free.
 */
export async function policySmoke(entry=binary) {
 const fixture=await loopback(respondPolicy());const {file,cleanup}=await portSentinel(fixture.port);
 try {
  const env=executionEnvironment({FILESTOR_BASE_URL:fixture.baseUrl,FILESTOR_ALLOW_LOCALHOST_HTTP:'1',FILESTOR_API_TOKEN:tokenSentinel,
   FILESTOR_MCP_EXPOSURE:'opt-in',FILESTOR_MCP_RISKS:'write',FILESTOR_MCP_OPERATIONS:'auth'});
  const session=await connectClient(env,file,entry);let settled;
  try {
   const {tools}=await session.client.listTools();
   assert.deepEqual(tools.map(x=>x.name),['filestor_operations_list','filestor_operations_describe','filestor_operations_check','filestor_auth_requestPasswordReset']);
   assert.deepEqual(tools[3].annotations,{title:'auth.requestPasswordReset',readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true});
   const reset=executionEnvelope(await session.client.callTool({name:'filestor_auth_requestPasswordReset',arguments:{body:{email:'policy-smoke@example.com'}}}));
   assert.deepEqual(reset.result,{kind:'data',status:200,data:policyBodies['auth.requestPasswordReset'],headers:{}});
   assert.equal(fixture.requests.length,1);assert.equal(fixture.requests[0].url,'/api/auth/request-password-reset');
   assert.equal(fixture.requests[0].headers.authorization,undefined);assert.equal(fixture.requests[0].headers.cookie,undefined);
   for(const name of ['filestor_system_health','filestor_publish_getPublicPageBySlug']){
    const hidden=await session.client.callTool({name,arguments:{}});assert.equal(hidden.structuredContent.error.code,'UNKNOWN_TOOL');
   }
   assert.equal(fixture.requests.length,1);
   const check=async operationId=>(await session.client.callTool({name:'filestor_operations_check',arguments:{operationId}})).structuredContent;
   assert.deepEqual((await check('system.health')).refusal,{code:'EXPOSURE_NOT_ENABLED'});
   const slug=await check('publish.getPublicPageBySlug');assert.deepEqual([slug.refusal,slug.allowlisted],[{code:'NOT_IN_ALLOWLIST'},false]);
   assert.deepEqual((await check('auth.revokeSessions')).risksNotEnabled,['access-control']);
   assert(!JSON.stringify([tools,reset]).includes(tokenSentinel));
  } finally {settled=await session.close();}
  assert.deepEqual(settled,{code:0,signal:null});assert.equal(session.stderr(),'');
  const refused=await raw('',{entry,preload:file,env:executionEnvironment({FILESTOR_BASE_URL:fixture.baseUrl,FILESTOR_ALLOW_LOCALHOST_HTTP:'1',FILESTOR_MCP_RISKS:'write,secret-output'})});
  assert.deepEqual([refused.code,refused.stdout,refused.stderr],[1,'','MCP_CONFIG_INVALID FILESTOR_MCP_RISKS\n']);
  assert.equal(fixture.requests.length,1);
 } finally {await fixture.close();await cleanup();}
}

/**
 * The installed-package file-tool smoke (verify): operator roots in a real
 * directory whose path contains spaces and a non-ASCII name are accepted;
 * with a token, both released file tools are listed before the released
 * `files` operations and the check tool admits them; without a token
 * (`none` mode) neither is listed, the check tool reports
 * `API_TOKEN_REQUIRED` and a hidden file tool is unknown with no fetch;
 * and a missing root refuses startup value-free.
 */
export async function fileSmoke(entry=binary) {
 const fixture=await loopback();const {file,cleanup}=await portSentinel(fixture.port);
 const directory=await realpath(await mkdtemp(path.join(tmpdir(),'mcp file smoke ü ')));
 const fixed=['filestor_operations_list','filestor_operations_describe','filestor_operations_check'];
 const fileTools=['filestor_upload_local_file','filestor_download_to_local_file'];
 try {
  const values={FILESTOR_BASE_URL:fixture.baseUrl,FILESTOR_ALLOW_LOCALHOST_HTTP:'1',FILESTOR_MCP_EXPOSURE:'opt-in',
   FILESTOR_MCP_RISKS:'write,destructive',FILESTOR_MCP_OPERATIONS:'files',FILESTOR_MCP_ROOTS:directory};
  const session=await connectClient(executionEnvironment({...values,FILESTOR_API_TOKEN:validToken}),file,entry);let settled;
  try {
   const {tools}=await session.client.listTools();
   assert.deepEqual(tools.map(x=>x.name),[...fixed,...fileTools,...['files.bulkDelete','files.copy','files.create','files.delete','files.move','files.rename',
    'files.restoreVersion','files.undelete','files.updateText'].map(toolNameOf)]);
   for(const [operationId,name] of [['files.upload',fileTools[0]],['files.content',fileTools[1]]]){
    const check=await session.client.callTool({name:'filestor_operations_check',arguments:{operationId}});
    assert.deepEqual(check.structuredContent.fileTool,{tool:name,refusal:null});
    assert(!JSON.stringify(check).includes(directory)&&!JSON.stringify(check).includes(validToken));
   }
  } finally {settled=await session.close();}
  assert.deepEqual(settled,{code:0,signal:null});assert.equal(session.stderr(),'');
  const none=await connectClient(executionEnvironment(values),file,entry);
  try {
   assert.deepEqual((await none.client.listTools()).tools.map(x=>x.name),fixed);
   for(const operationId of ['files.upload','files.content']){
    const check=await none.client.callTool({name:'filestor_operations_check',arguments:{operationId}});
    assert.deepEqual(check.structuredContent.fileTool,{tool:null,refusal:{code:'API_TOKEN_REQUIRED',tokenConfigured:false}});
   }
   const hidden=await none.client.callTool({name:'filestor_download_to_local_file',arguments:{path:'/a',localPath:path.join(directory,'a.txt')}});
   assert.equal(hidden.structuredContent.error.code,'UNKNOWN_TOOL');
  } finally {settled=await none.close();}
  assert.deepEqual(settled,{code:0,signal:null});assert.equal(none.stderr(),'');
  const refused=await raw('',{entry,preload:file,env:executionEnvironment({...values,FILESTOR_API_TOKEN:validToken,FILESTOR_MCP_ROOTS:path.join(directory,'missing '+tokenSentinel)})});
  assert.deepEqual([refused.code,refused.stdout,refused.stderr],[1,'','MCP_CONFIG_INVALID FILESTOR_MCP_ROOTS\n']);
  assert.equal(fixture.requests.length,0);
 } finally {await fixture.close();await cleanup();await rm(directory,{recursive:true,force:true});}
}

/**
 * The installed-package Board work-context smoke (verify;
 * docs/design/board-agent-workflow.md section 3): with a token and a policy
 * that admits every Board read, `filestor_board_work_context` is listed and
 * composes the issue and comment reads (a native issue reads no pull
 * requests), with the bearer token and untrusted text; with an allowlist that
 * leaves out one read the tool is absent and unknown, with no fetch.
 */
export async function boardSmoke(entry=binary) {
 const at='2026-11-20T10:00:00.000Z';
 const issue={id:'i1',boardId:'b1',number:'1',key:'OPS-1',title:'Smoke issue',description:'',state:'todo',priority:0,assignee:null,assigneeUnavailable:false,
  dueDate:null,archivedAt:null,createdAt:at,updatedAt:at,revisions:{title:'1',description:'1',state:'1',priority:'1',assignee:'1',dueDate:'1',order:'1',archive:'1'},
  stateChangedAt:null,lastWork:null,openQuestion:null,source:null,pullRequests:null};
 const comments={items:[{id:'c1',issueId:'i1',body:'Smoke comment',redactedAt:null,author:null,bodyRev:'1',createdAt:at,updatedAt:at,intent:'comment',
  origin:'session',clientLabel:null,question:null}],nextCursor:null};
 const fixture=await loopback((request,response)=>{
  const pathname=new URL(request.url,'http://x').pathname;
  const body=pathname==='/api/boards/b1/issues/i1'?issue:pathname==='/api/boards/b1/issues/i1/comments'?comments:undefined;
  response.writeHead(body===undefined?404:200,{'content-type':'application/json','cache-control':'no-store'});
  response.end(JSON.stringify(body??{error:'Not found',code:'BOARD_ISSUE_NOT_FOUND'}));
 });
 const {file,cleanup}=await portSentinel(fixture.port);
 try {
  const env=operations=>executionEnvironment({FILESTOR_BASE_URL:fixture.baseUrl,FILESTOR_ALLOW_LOCALHOST_HTTP:'1',FILESTOR_API_TOKEN:validToken,
   FILESTOR_MCP_EXPOSURE:'read-sensitive',FILESTOR_MCP_OPERATIONS:operations});
  const listed=await connectClient(env('boardIssues,boardComments,boardPullRequests'),file,entry);let settled;
  try {
   const {tools}=await listed.client.listTools();
   assert.equal(tools[3].name,'filestor_board_work_context');assert.equal(tools[3].annotations.readOnlyHint,true);
   const context=executionEnvelope(await listed.client.callTool({name:'filestor_board_work_context',arguments:{boardId:'b1',issueId:'i1'}}));
   assert.deepEqual([context.operationId,context.result.kind,context.result.issue.title,context.result.comments[0].body],
    ['boardIssues.get','boardWorkContext',{untrusted:'Smoke issue'},{untrusted:'Smoke comment'}]);
   assert.deepEqual(fixture.requests.map(x=>x.url),['/api/boards/b1/issues/i1','/api/boards/b1/issues/i1/comments?limit=20&order=desc']);
   for(const request of fixture.requests){assert.equal(request.headers.authorization,'Bearer '+validToken);assert.equal(request.headers.cookie,undefined);}
  } finally {settled=await listed.close();}
  assert.deepEqual(settled,{code:0,signal:null});assert.equal(listed.stderr(),'');
  const absent=await connectClient(env('boardIssues,boardComments'),file,entry);
  try {
   const {tools}=await absent.client.listTools();
   assert(!tools.some(x=>x.name==='filestor_board_work_context'));
   const hidden=await absent.client.callTool({name:'filestor_board_work_context',arguments:{boardId:'b1',issueId:'i1'}});
   assert.equal(hidden.structuredContent.error.code,'UNKNOWN_TOOL');
  } finally {settled=await absent.close();}
  assert.deepEqual(settled,{code:0,signal:null});
  assert.equal(fixture.requests.length,2);
 } finally {await fixture.close();await cleanup();}
}
