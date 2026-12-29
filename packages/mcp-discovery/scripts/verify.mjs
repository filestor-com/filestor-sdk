/** Dependency setup precedes a strictly offline, fresh-consumer installation. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp,readFile,writeFile,mkdir,rm,realpath,stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const companion=fileURLToPath(new URL('../',import.meta.url)),root=path.resolve(companion,'../..');
assert(process.env.npm_execpath,'Invoke through npm run verify');
const npmCli=await realpath(process.env.npm_execpath);assert.equal(path.basename(npmCli),'npm-cli.js');assert((await stat(npmCli)).isFile());
const temporary=await mkdtemp(path.join(tmpdir(),'filestor mcp verification ')),cache=path.join(temporary,'locked cache');
const npm=(args,cwd,offline=false,selectedCache=cache)=>execFileSync(process.execPath,[npmCli,...args,'--cache',selectedCache],{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:8*1024*1024,env:{...process.env,npm_config_offline:String(offline),npm_config_ignore_scripts:'true',npm_config_audit:'false',npm_config_fund:'false',npm_config_update_notifier:'false'}});
try {
 const lockBefore=await readFile(path.join(companion,'package-lock.json'));
 // Only this locked bootstrap may fetch dependencies. It does not validate peers.
 npm(['ci','--legacy-peer-deps','--ignore-scripts','--no-audit','--no-fund'],companion);
 const locked = JSON.parse(lockBefore).packages;
 const specs = [...new Set(Object.entries(locked).filter(([key,row])=>key.startsWith('node_modules/') && row.version).map(([key,row])=>key.split('node_modules/').at(-1)+'@'+row.version))];
 // ci caches tarballs but not registry resolution metadata. Warm exact locked
 // package specs before sealing all subsequent package installation offline.
 npm(['cache','add',...specs],companion);
 // npm 10/11 print an array; npm 12 keys pack results by package name.
 const pack=(dir,destination=temporary)=>{const json=JSON.parse(npm(['pack','--json','--offline','--ignore-scripts','--pack-destination',destination],dir,true));const rows=Array.isArray(json)?json:Object.values(json);assert.equal(rows.length,1);return rows[0];};
 const sdk=pack(root),sdkTar=path.join(temporary,sdk.filename);
 // Resolve the companion's own dependencies from its lockfile: without it, offline
 // resolution picks the newest version in the warmed registry metadata, which a
 // later upstream publish can put outside the locked cache (ENOTCACHED).
 npm(['install',sdkTar,'--no-save','--ignore-scripts','--offline'],companion,true);
 assert.equal(JSON.parse(await readFile(path.join(companion,'node_modules/@filestor/sdk/package.json'),'utf8')).version,'0.1.0');
 execFileSync(process.execPath,[npmCli,'run','check'],{cwd:companion,stdio:'inherit',env:{...process.env,npm_config_cache:cache,npm_config_update_notifier:'false'}});
 const adapter=pack(companion),adapterTar=path.join(temporary,adapter.filename);
 assert(adapter.files.some(x=>x.path==='bin/filestor-mcp.mjs'));assert(adapter.files.some(x=>x.path==='dist/server.js'));
 assert(!adapter.files.some(x=>/^(tests|scripts|src)\//.test(x.path)));
 const runtime=Object.entries(locked).filter(([key,row])=>key.startsWith('node_modules/') && !row.dev);
 assert.deepEqual(new Set(adapter.bundled),new Set(runtime.map(([key])=>key.split('node_modules/').at(-1))),'bundle must contain the complete runtime closure and no dev-only or SDK peer packages');
 const consumer=path.join(temporary,'fresh installed consumer');await mkdir(consumer);await writeFile(path.join(consumer,'package.json'),'{"private":true,"type":"module"}\n');
 // Normal peer resolution, no legacy option; both exact local tarballs supplied.
 const consumerCache=path.join(temporary,'empty consumer cache');
 npm(['install',sdkTar,adapterTar,'--offline','--ignore-scripts','--package-lock=true','--no-audit','--no-fund'],consumer,true,consumerCache);
 const consumerLock=JSON.parse(await readFile(path.join(consumer,'package-lock.json'),'utf8'));
 const allowed=new Set(runtime.map(([key,row])=>JSON.stringify([key.split('node_modules/').at(-1),row.version])));
 const actual=new Set(),actualPaths=new Set();
 for(const [key,row] of Object.entries(consumerLock.packages)) {
  if(!key || key==='node_modules/@filestor/sdk' || key==='node_modules/@filestor/mcp-discovery')continue;
  actualPaths.add(key);
  const identity=JSON.stringify([key.split('node_modules/').at(-1),row.version]);actual.add(identity);assert.equal(row.inBundle,true,'runtime package must come from the verified bundle');
  assert(allowed.has(identity),'Installed dependency differs from companion runtime lock: '+key);
 }
 assert.deepEqual(actual,allowed,'consumer must install the exact runtime graph, without dev-only dependencies');
 assert.deepEqual(actualPaths,new Set(runtime.map(([key])=>'node_modules/@filestor/mcp-discovery/'+key)),'consumer must retain the exact bundled dependency layout');
 const installed=path.join(consumer,'node_modules/@filestor/mcp-discovery');
 assert.equal(consumerLock.packages['node_modules/@filestor/mcp-discovery'].integrity,adapter.integrity,'consumer must bind the complete bundled tarball integrity');
 assert.equal(consumerLock.packages['node_modules/@filestor/sdk'].integrity,sdk.integrity,'SDK peer must come from its separate tarball');
 const manifest=JSON.parse(await readFile(path.join(installed,'package.json'),'utf8'));
 assert.equal(manifest.license,'SEE LICENSE IN LICENSE.md');
 assert.deepEqual(await readFile(path.join(installed,'LICENSE.md')),await readFile(path.join(root,'LICENSE.md')),'installed MCP license must match the SDK license');
 assert.deepEqual(manifest.bin,{'filestor-mcp':'bin/filestor-mcp.mjs'});
 assert.deepEqual(manifest.peerDependencies,{'@filestor/sdk':'0.1.0'});
 assert.deepEqual(manifest.dependencies,{'@modelcontextprotocol/sdk':'1.31.0'});assert.deepEqual(manifest.bundleDependencies,['@modelcontextprotocol/sdk']);
 execFileSync(process.execPath,['--input-type=module','-e',"import assert from 'node:assert/strict';import {operationCatalog} from '@filestor/sdk/contract';assert.equal(Object.keys(operationCatalog).length,230);assert(Object.isFrozen(operationCatalog));"],{cwd:consumer});
 const {protocolSmoke,executionSmoke,policySmoke,fileSmoke,boardSmoke,raw,lines,initialize,initialized,call}=await import('../tests/protocol-helper.mjs');
 const entry=path.join(installed,'bin/filestor-mcp.mjs');await protocolSmoke(entry);
 // Execution through the installed binary and its installed SDK peer: the default read-safe table with a token, a public read with no credential,
 // a released token read carrying exactly the bearer token, refusals, a check report and a malformed token refused before any request.
 await executionSmoke(entry);
 // The operator exposure policy through the installed binary: an opt-in write call, hidden tools, check reports and a never-enableable refusal.
 await policySmoke(entry);
 // File tools through the installed binary: operator roots accepted, both released file tools listed with a token and API_TOKEN_REQUIRED without one, a missing root refused.
 await fileSmoke(entry);
 await boardSmoke(entry);
 const final=await raw(lines(initialize,initialized,call),{entry});assert.equal(final.code,0);assert.equal(final.stderr,'');assert.equal(final.stdout.trim().split('\n').map(JSON.parse).find(x=>x.id===2).result.structuredContent.operations.length,230);
 const partial=await raw(lines(initialize,initialized,call)+'{"PRIVATE_TRAILING":',{entry});assert.equal(partial.code,1);assert.equal(partial.stderr,'MCP_DISCOVERY_FAILED\n');const admitted=partial.stdout.trim().split('\n').map(JSON.parse);assert.deepEqual(admitted.map(x=>x.id).sort(),[1,2]);assert.equal(admitted.find(x=>x.id===2).result.structuredContent.operations.length,230);assert(!partial.stdout.includes('PRIVATE_TRAILING'));
 // Without the bundled graph, the identical offline workflow must fail.
 const unbundled=path.join(temporary,'unbundled package'),refused=path.join(temporary,'refused consumer');
 await mkdir(unbundled);await mkdir(refused);await writeFile(path.join(refused,'package.json'),'{"private":true,"type":"module"}\n');
 const negativeManifest=JSON.parse(await readFile(path.join(companion,'package.json'),'utf8'));delete negativeManifest.bundleDependencies;
 await writeFile(path.join(unbundled,'package.json'),JSON.stringify(negativeManifest,null,2)+'\n');
 const bad=pack(unbundled,unbundled);
 assert.equal(bad.bundled.length,0);
 assert.throws(()=>npm(['install',sdkTar,path.join(unbundled,bad.filename),'--offline','--ignore-scripts','--package-lock=true'],refused,true,consumerCache),error=>error.status!==0 && /ENOTCACHED/.test(String(error.stderr)),'unbundled runtime must not resolve from the empty offline consumer cache');
 assert.deepEqual(await readFile(path.join(companion,'package-lock.json')),lockBefore,'verification must not rewrite lock');
 console.log('Installed MCP verified: discovery-only three tools, 230 metadata operations, a default read-safe execution against a loopback fixture (18 tools with a token, a released read with exactly the bearer token, a malformed token refused before any request), refusals and a check report, an operator policy (opt-in write, allowlist, never-enableable refusal), released file tools with operator roots and a token (API_TOKEN_REQUIRED without one) and a refused missing root, the Board work-context tool under a policy admitting every Board read (absent when one is left out), exact peer, bundled runtime, empty-cache offline consumer, paths with spaces, sticky no-network, EOF completion.');
} finally {await rm(temporary,{recursive:true,force:true});}
