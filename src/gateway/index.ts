import { createHash, randomUUID } from 'node:crypto';
import type {FastifyInstance,FastifyRequest,preHandlerHookHandler} from 'fastify';
import {Server,createMcpHandler,ProtocolError,inputRequired,type Tool,type CallToolResult,type InputRequiredResult} from '@modelcontextprotocol/server';
import {Client,StreamableHTTPClientTransport,ProtocolError as UpstreamProtocolError,SdkError,SdkErrorCode} from '@modelcontextprotocol/client';
import {Ajv,type ValidateFunction} from 'ajv';
import {Ajv2020} from 'ajv/dist/2020.js';
import safeRegex from 'safe-regex2';
import {z} from 'zod';
import type {Hub} from '../core.js';
import {safeFetch,validateTarget} from './network.js';
import {setGrantRequired,grantRequired,grantReason,managedChanges,recordManagedChanges,clearManagedChanges} from '../grant-mark.js';
import {listManagementTools,callManagementTool,isManagementTool,isDelegated,verifyOwnerStepUp,assertDelegation,assertManagementApproved,managementApprovals} from '../management.js';
import {isStdio,launchSchema,launchSecrets,metadataSecrets,ProcessPool,redactSecrets,savedValue,secretReference,StartError,startTimeout,type Launch} from './stdio.js';
import {gatewayToolName} from '../names.js';
import {pendingApprovals,pendingLifetime,pendingMaxBytes,redactArguments,type PendingRequest} from './pending.js';
import {safeReason,type Log} from '../log.js';
import {writePolicyOf,setWritePolicy,needsApprovalFor,writesDirect,markReviewed,reviewed,unmarkReviewed,markListed,moveGrants,type WritePolicy} from './write-policy.js';
import {acceptedToken,chatConfirmOn,setChatConfirm,chatQuestions,questionText,questionLifetime,managementBucketFull,ownerToken,tokenOrigin,tokenVersion} from './chat-confirm.js';
export {safeFetch,validateTarget} from './network.js';

type Upstream={id:string;name:string;url:string;connection_id:string|null;status:string;allowed_private_ips:string;timeout_ms:number;created_at:number;write_policy:'approve'|'allow';launch?:string|null};
type ToolRow={id:string;upstream_id:string;name:string;gateway_name:string;description:string;input_schema:string;annotations:string;fingerprint:string;approved_fingerprint:string|null;risk:string;enabled:number;previous_metadata:string|null};
type NativeHub=Hub & {nativeTools?:(connectionId:string)=>Promise<Tool[]>;nativeCall?:(connectionId:string,name:string,args:Record<string,unknown>,signal?:AbortSignal)=>Promise<CallToolResult>};
function cancellable<T>(promise:Promise<T>,signal:AbortSignal):Promise<T>{signal.throwIfAborted();return new Promise((resolve,reject)=>{const abort=()=>reject(new Error('upstream_cancelled'));signal.addEventListener('abort',abort,{once:true});promise.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));});}
type ClientRow={id:string;profile_id:string;status:string;expires_at:number|null};
// What a call carries about the client's own dialog: whether it can show one, and the answer on a repeat.
type ChatReply={capable:boolean;state?:unknown;answer?:unknown};
let ajv:Ajv,ajv2020:Ajv2020;
function newValidators(){
 ajv=new Ajv({allErrors:false,strict:false,validateFormats:false,ownProperties:true,addUsedSchema:false});
 ajv2020=new Ajv2020({allErrors:false,strict:false,validateFormats:false,ownProperties:true,addUsedSchema:false});
}
newValidators();
function schemaValidator(schema:Record<string,unknown>){return typeof schema.$schema==='string'&&/^https:\/\/json-schema\.org\/draft\/2020-12\/schema#?$/.test(schema.$schema)?ajv2020:ajv;}
// Ajv keeps every schema object it compiles, so compiling a fresh parse per call would grow memory without bound.
// Validators are reused by schema text instead, with a small bound.
const compiledSchemas=new Map<string,ValidateFunction>();
function sameMetadata(row:ToolRow,metadata:{description:string;input_schema:unknown;annotations:unknown}):boolean{
 return row.description===metadata.description&&row.input_schema===JSON.stringify(metadata.input_schema)&&row.annotations===JSON.stringify(metadata.annotations);
}
export function compileSchema(schema:Record<string,unknown>):ValidateFunction{
 const key=JSON.stringify(schema),cached=compiledSchemas.get(key);if(cached)return cached;
 if(compiledSchemas.size>=256){compiledSchemas.clear();newValidators();}
 let validate:ValidateFunction;
 try{validate=schemaValidator(schema).compile(schema);}catch(error){newValidators();throw error;}
 compiledSchemas.set(key,validate);return validate;
}
// Entries held by the map and by both Ajv instances, for tests of the bound.
export function compiledSchemaEntries():number{return compiledSchemas.size+(ajv as unknown as {_cache:Map<unknown,unknown>})._cache.size+(ajv2020 as unknown as {_cache:Map<unknown,unknown>})._cache.size;}
export const maxTools=256;
function safeSchema(schema:unknown):void {
 let nodes=0;
 const visit=(value:unknown):void=>{if(++nodes>2048)fail('schema_too_complex');if(value&&typeof value==='object')for(const[key,item]of Object.entries(value)){if((key==='pattern'&&typeof item==='string'&&(!safeRegex(item,{limit:16})||item.length>256))||key==='patternProperties')fail('unsafe_schema_pattern');visit(item);}};visit(schema);
}
function redact(value:unknown,secrets:string[]):unknown {
 if(typeof value==='string')return redactSecrets(value,secrets);
 if(Array.isArray(value))return value.map(item=>redact(item,secrets));
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[redact(key,secrets) as string,redact(item,secrets)]));return value;
}
// `context` is for the server log only, which tells apart the causes behind one message.
function fail(code:string,statusCode=400,context?:{upstreamId:string;logReason?:string}):never {throw Object.assign(new Error(code),{statusCode},context);}
// The write policy a request asks for: write_policy by name, or allow_writes as allow or approve (auto-approve).
// The tools the owner saw when choosing deletes only, each with the fingerprint the owner saw.
function reviewedList(b:Record<string,unknown>):{id:string;fingerprint:string}[]{
 if(b.reviewed_tools===undefined)return [];
 if(!Array.isArray(b.reviewed_tools)||b.reviewed_tools.length>500||b.reviewed_tools.some(item=>!item||typeof item!=='object'||typeof (item as {id?:unknown}).id!=='string'||typeof (item as {fingerprint?:unknown}).fingerprint!=='string'))fail('invalid_reviewed_tools');
 return b.reviewed_tools as {id:string;fingerprint:string}[];
}
function requestedPolicy(b:Record<string,unknown>):WritePolicy|undefined{
 if(b.write_policy!==undefined){if(b.write_policy==='approve'||b.write_policy==='deletes_only'||b.write_policy==='allow')return b.write_policy;fail('invalid_write_policy');}
 if(b.allow_writes!==undefined){if(typeof b.allow_writes!=='boolean')fail('invalid_write_policy');return b.allow_writes?'allow':'approve';}
 return undefined;
}
const callMessages={
 tool_unavailable:'This tool is unknown, disabled or not granted to this client. Reload the tool list; the owner can change access in the dashboard.',
 approval_required:'The owner must approve this exact call. Ask the owner to approve it under Approvals in the dashboard, then repeat the same call with the same arguments.',
 approval_rejected:'The owner rejected this call. Do not repeat it; ask the owner what to do instead.',
 invalid_arguments:'The arguments do not match the tool schema.',
 server_busy:'Too many calls are running on this MCP server. Retry shortly.',
 server_unavailable:'The MCP server is temporarily unavailable. Retry later.',
 server_auth_required:'The account for this MCP server is missing, expired or rejected. The owner must update it under Accounts.',
 timeout:'The MCP server did not answer in time.',
 response_too_large:'The MCP server returned more data than the gateway allows. Narrow the request.',
 outcome_unknown:'The call was sent but its result is unknown. It may have taken effect: check the current state before retrying.',
 gateway_stopped:'The owner has stopped the gateway.',
 upstream_error:'The MCP server returned an error.',
 cancelled:'The call was cancelled.',
};
type CallCode=keyof typeof callMessages;
class CallError extends Error{constructor(readonly code:CallCode,message:string=callMessages[code]){super(message);}}
const destructiveWords=new Set(['delete','remove','destroy','drop','purge','erase','wipe','truncate','terminate','kill','uninstall','revoke']);
export function classifyRisk(name:string,hints:Record<string,unknown>):'read'|'write'|'delete'{
 if(hints.destructiveHint===true)return 'delete';if(hints.readOnlyHint===true)return 'read';if(hints.destructiveHint===false)return 'write';
 const words=name.replace(/([a-z0-9])([A-Z])/g,'$1_$2').replace(/([A-Z])([A-Z][a-z])/g,'$1_$2').toLowerCase().split(/[_\-.:]+/);
 return words.some(word=>destructiveWords.has(word))?'delete':'write';
}
// An approval given from the page lasts long enough to tell the agent to repeat its call.
const approvedLifetime=300_000;
const maxCalls=32,maxServerCalls=8,breakerFailures=5,breakerPause=30_000;
function canonical(value:unknown):string {
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical((value as Record<string,unknown>)[k])).join(',')+'}';
 return JSON.stringify(value)??'null';
}
export function argumentHash(value:unknown):string{return createHash('sha256').update(canonical(value)).digest('hex');}
function bounded(value:unknown,maxBytes=65536,depth=0):void {
 if(depth===0 && Buffer.byteLength(JSON.stringify(value)??'')>maxBytes)fail('payload_too_large',413);
 if(depth>24)fail('payload_too_deep');
 if(value&&typeof value==='object')for(const item of Object.values(value))bounded(item,maxBytes,depth+1);
}
function body(req:FastifyRequest):Record<string,unknown>{if(!req.body||typeof req.body!=='object'||Array.isArray(req.body))fail('invalid_body');bounded(req.body);return req.body as Record<string,unknown>;}
function identifier(req:FastifyRequest):string{return (req.params as {id:string}).id;}
function parseTool(tool:ToolRow){return {...tool,input_schema:JSON.parse(tool.input_schema),annotations:JSON.parse(tool.annotations),previous_metadata:tool.previous_metadata?JSON.parse(tool.previous_metadata):null};}
function toolDefinition(tool:ToolRow):Tool{return {name:tool.gateway_name,description:tool.description,inputSchema:JSON.parse(tool.input_schema),annotations:JSON.parse(tool.annotations)};}

export async function registerGateway(app:FastifyInstance,hub:Hub,requireOwner:preHandlerHookHandler,log:Log=()=>{}):Promise<void>{
 const locks=new Set<string>();let active=0;
 const calls=new Map<string,number>();let totalCalls=0;
 const launchOf=(u:Upstream):Launch=>launchSchema.parse(JSON.parse(hub.open(u.launch!,'launch:'+u.id)));
 const pool=new ProcessPool((id,sealed)=>{const row=hub.db.prepare('SELECT status,launch FROM upstream WHERE id=?').get(id) as Pick<Upstream,'status'|'launch'>|undefined;return !stopped()&&!!row&&row.status!=='disabled'&&row.launch===sealed;},log);
 app.addHook('onClose',()=>pool.shutdown());
 // Never returns values of environment variables; a management client sees no arguments either, since they can hold secrets.
 const publicUpstream=(u:Upstream,req:FastifyRequest)=>{
  const {launch:sealed,...stored}=u,row={...stored,write_policy:writePolicyOf(hub,u),chat_confirm:chatConfirmOn(hub,u.id),grant_required:grantRequired(hub,u.id),grant_reason:grantReason(hub,u.id),managed_changes:managedChanges(hub,u.id)},allowed_private_ips=JSON.parse(u.allowed_private_ips) as string[];if(!sealed)return {...row,allowed_private_ips};
  const launch=launchOf(u);return {...row,allowed_private_ips,launch:isDelegated(req)?{command:launch.command}:{command:launch.command,args:launch.args,env:Object.keys(launch.env)}};
 };
 const sameBinding=(a:Upstream,b:Upstream)=>a.url===b.url&&a.connection_id===b.connection_id&&a.allowed_private_ips===b.allowed_private_ips&&(a.launch??null)===(b.launch??null);
 const launchDenials:number[]=[];
 // A command runs with the rights of the gateway, so only the owner may set one, and only with the password again.
 async function ownerLaunch(req:FastifyRequest,b:Record<string,unknown>,old?:Launch):Promise<Launch>{
  if(isDelegated(req))fail('owner_required_for_command',403);
  // The route also serves requests without a password, so failed ones are limited here, as on other password routes.
  const now=Date.now();while(launchDenials[0]!==undefined&&launchDenials[0]<=now-60_000)launchDenials.shift();
  if(launchDenials.length>=8)fail('too_many_password_attempts',429);
  try{await verifyOwnerStepUp(hub,req,{password:typeof b.password==='string'?b.password:undefined,totp:typeof b.totp==='string'?b.totp:undefined});}
  catch(error){launchDenials.push(now);throw error;}
  let env=b.env??old?.env??{};
  // Secret references are not supported yet: refuse them rather than store or run them literally.
  const texts=[b.command,...(Array.isArray(b.args)?b.args:[]),...(env&&typeof env==='object'&&!Array.isArray(env)?Object.values(env):[])];
  if(texts.some(text=>typeof text==='string'&&secretReference.test(text)))fail('secret_reference_unsupported');
  // The dashboard's placeholder for a saved variable is never a command or an argument.
  if(b.command===savedValue||(Array.isArray(b.args)&&b.args.includes(savedValue)))fail('saved_value_placeholder');
  // On an edit, null or the saved-value placeholder keeps the stored value of a variable; neither is ever stored as a value.
  if(env&&typeof env==='object'&&!Array.isArray(env))env=Object.fromEntries(Object.entries(env).map(([name,value])=>{
   if(value===null||value===savedValue){if(old&&Object.hasOwn(old.env,name))return [name,old.env[name]];fail('invalid_env');}
   return [name,value];
  }));
  const launch=launchSchema.safeParse({command:b.command??old?.command,args:b.args??old?.args??[],env});if(!launch.success)fail('invalid_command');return launch.data;
 }
 const breakers=new Map<string,{failures:number;openUntil:number;trial:boolean}>();
 const audit=(action:string,resource:string,outcome='success',detail?:string,principal='owner',latency_ms?:number)=>hub.audit({action,resource,outcome,detail,principal,latency_ms});
 const stopped=()=>['true','1'].includes(hub.setting('emergency_stop')??'false');
 const getUpstream=(id:string):Upstream=>{const u=hub.db.prepare('SELECT * FROM upstream WHERE id=?').get(id) as Upstream|undefined;if(!u)fail('upstream_not_found',404);return u;};
 const getTool=(id:string):ToolRow=>{const tool=hub.db.prepare('SELECT * FROM tool WHERE id=?').get(id) as ToolRow|undefined;if(!tool)fail('tool_not_found',404);return tool;};
 // A delegated request may point a stored credential only at the origin the owner pinned on that connection.
 const assertPinnedOrigin=(connectionId:string,url:string):void=>{const row=hub.db.prepare('SELECT config FROM connection WHERE id=?').get(connectionId) as {config:string}|undefined;const pinned=row?JSON.parse(row.config).allowed_origin:undefined;if(typeof pinned!=='string'||pinned!==new URL(url).origin)fail('owner_required_for_connection',403);};
 const lock=(u:Upstream)=>{if(active>=8||locks.has(u.id))fail('upstream_busy',429);locks.add(u.id);active++;return ()=>{locks.delete(u.id);active--;};};
 const beginCall=(u:Upstream)=>{
  const breaker=breakers.get(u.id),trial=!!breaker&&breaker.failures>=breakerFailures;
  if(trial&&(breaker.trial||breaker.openUntil>Date.now()))throw new CallError('server_unavailable');
  const running=calls.get(u.id)??0;if(running>=maxServerCalls||totalCalls>=maxCalls)throw new CallError('server_busy');
  calls.set(u.id,running+1);totalCalls++;if(trial)breaker.trial=true;
  return ()=>{totalCalls--;const left=(calls.get(u.id)??1)-1;if(left)calls.set(u.id,left);else calls.delete(u.id);if(trial)breaker.trial=false;};
 };
 const serverFailed=(id:string)=>{
  const breaker=breakers.get(id)??{failures:0,openUntil:0,trial:false};breaker.failures++;breakers.set(id,breaker);
  if(breaker.failures>=breakerFailures){breaker.openUntil=Date.now()+breakerPause;pool.close(id);audit('upstream.circuit_open',id,'paused','repeated_failure','gateway');}
 };
 function authorization(client:ClientRow,tool:ToolRow):Upstream {
  if(stopped())fail('gateway_stopped',403);
  const fresh=hub.db.prepare('SELECT * FROM client WHERE id=?').get(client.id) as ClientRow|undefined;
  if(!fresh||fresh.status!=='active'||(fresh.expires_at!=null&&fresh.expires_at<=Date.now())||!hub.db.prepare('SELECT id FROM profile WHERE id=?').get(fresh.profile_id))fail('policy_denied',403);
  const current=getTool(tool.id);const u=getUpstream(current.upstream_id);
  if(hub.setting('import_requires_refresh:'+u.id)==='true'||u.status!=='active'||!current.enabled||current.fingerprint!==current.approved_fingerprint||current.fingerprint!==tool.fingerprint||current.risk!==tool.risk||!['read','write','delete'].includes(current.risk))fail('policy_denied',403);
  const grant=hub.db.prepare('SELECT * FROM profile_grant WHERE profile_id=? AND tool_id=? AND connection_id IS ? AND action_class=?').get(fresh.profile_id,current.id,u.connection_id,current.risk);
  if(!grant)fail('policy_denied',403);
  if(u.connection_id){const c=hub.db.prepare('SELECT status,expires_at FROM connection WHERE id=?').get(u.connection_id) as {status:string;expires_at:number|null}|undefined;if(!c||!['active','connected'].includes(c.status)||(c.expires_at!=null&&c.expires_at<=Date.now()))fail('connection_unavailable',403);}
  return u;
 }
 async function credentials(u:Upstream):Promise<{headers:Headers;secret:string;allowedOrigin?:string}>{
  const headers=new Headers();if(!u.connection_id)return {headers,secret:''};
  const c=hub.db.prepare('SELECT * FROM connection WHERE id=?').get(u.connection_id) as {id:string;provider:string;credential:string;config:string;status:string;expires_at:number|null}|undefined;
  if(!c||!['active','connected'].includes(c.status)||(c.expires_at!=null&&c.expires_at<=Date.now()))fail('connection_unavailable',403);
  const resolver=(hub as Hub & {resolveConnectionCredential?:(id:string)=>Promise<{secret?:string;access_token?:string}>}).resolveConnectionCredential;const secretData=resolver?await resolver.call(hub,c.id):JSON.parse(hub.open(c.credential,'connection:'+c.id)) as {secret?:string;access_token?:string};const config=JSON.parse(c.config||'{}') as {header_name?:string;allowed_origin?:string};const secret=secretData.secret??secretData.access_token;
  if(!secret||typeof secret!=='string'||/[\r\n]/.test(secret))fail('invalid_connection',403);
  if(c.provider==='api_key'){
   const name=config.header_name??'';if(!/^[a-zA-Z0-9_-]{1,80}$/.test(name)||/^(host|cookie|content-|mcp-|proxy-|connection|transfer-|accept|origin)/i.test(name))fail('invalid_credential_header');headers.set(name,secret);
  }else headers.set('authorization','Bearer '+secret);
  const origin=new URL(u.url).origin;if(config.allowed_origin&&config.allowed_origin!==origin)fail('credential_origin_mismatch',403);
  return {headers,secret,allowedOrigin:origin};
 }
 async function connected<T>(u:Upstream,signal:AbortSignal,work:(client:Client,secrets:string[])=>Promise<T>):Promise<T>{
  if(isStdio(u.url)){const launch=launchOf(u);return pool.use(u.id,u.launch!,launch,signal,client=>work(client,launchSecrets(launch)));}
  const auth=await credentials(u);const client=new Client({name:'wheremymcp',version:'0.1.0'},{inputRequired:{autoFulfill:false},versionNegotiation:{mode:'auto',probe:{timeoutMs:Math.min(u.timeout_ms,3000),maxRetries:0}},listMaxPages:8});
  const transport=new StreamableHTTPClientTransport(new URL(u.url),{requestInit:{headers:auth.headers,redirect:'manual'},onInsufficientScope:'throw',reconnectionOptions:{maxRetries:0,maxReconnectionDelay:1000,initialReconnectionDelay:1000,reconnectionDelayGrowFactor:1},fetch:(input,init)=>safeFetch(input, {...init,signal:AbortSignal.any([signal,...(init?.signal?[init.signal]:[])])},{allowedPrivateIps:JSON.parse(u.allowed_private_ips),timeoutMs:u.timeout_ms,maxResponseBytes:1_048_576,allowedOrigin:auth.allowedOrigin})});
  try{try{await client.connect(transport,{signal,timeout:u.timeout_ms});}catch(error){const status=(error as {status?:number;statusCode?:number}).status??(error as {statusCode?:number}).statusCode;if(status===401||status===403)fail('upstream_auth_required',403);throw Object.assign(new Error('upstream_connect_failure'),{upstream_id:u.id,logCause:error});}return await work(client,[auth.secret]);}finally{await client.close().catch(()=>{});}
 }
 // `reenable` is the owner's explicit enable of a disabled command server (auto-approve); a plain refresh does not start it.
async function refresh(u:Upstream,req:FastifyRequest,{reenable=false}:{reenable?:boolean}={}):Promise<{tools_count:number;names:string[]}>{
  // A command server is not started while the gateway is stopped, or while it is disabled and not explicitly enabled.
  if(isStdio(u.url)&&stopped())fail('gateway_stopped',403);
  if(isStdio(u.url)&&u.status==='disabled'&&!reenable)fail('upstream_disabled',403,{upstreamId:u.id});
  const release=lock(u);const signal=AbortSignal.timeout(isStdio(u.url)?startTimeout+u.timeout_ms:u.timeout_ms);let authorityLost=false;
  const started=Date.now(),outbound=(outcome:string,reason?:string)=>log({event:'upstream',operation:'discovery',server_id:u.id,outcome,reason,latency_ms:Date.now()-started});
  try{
   const native=(hub as NativeHub);
   const {tools,version,secrets}:{tools:Tool[];version:unknown;secrets:string[]}=u.url.startsWith('native://')?{tools:await cancellable(native.nativeTools!(u.connection_id!),signal) as Tool[],version:{name:'unifymcp-native',version:'1'},secrets:[]}:await connected(u,signal,async (client,known)=>{
    const tools:Tool[]=[];let cursor:string|undefined;const cursors=new Set<string>();
    for(let page=0;page<8;page++){
     const result=await client.listTools(cursor?{cursor}:undefined,{signal,timeout:u.timeout_ms,maxTotalTimeout:u.timeout_ms});
     tools.push(...result.tools);if(tools.length>maxTools)fail('too_many_tools');
     cursor=result.nextCursor;if(!cursor)break;if(cursors.has(cursor)||page===7)fail('invalid_pagination');cursors.add(cursor);
    }
    // Plain variables may be echoed by tools legitimately; only credentials are kept out of descriptions and names.
    return {tools,version:client.getServerVersion(),secrets:isStdio(u.url)?metadataSecrets(launchOf(u)):known.filter(secret=>secret.length>=8)};
   });
   if(tools.length>maxTools)fail('too_many_tools');
   const seen=new Set<string>();
   const validated=tools.map(raw=>{
    bounded(raw);if(secrets.some(secret=>raw.name.includes(secret)))fail('invalid_tool');
    // Descriptions and schemas can echo a value the server was given; the owner and agents see them, so they are stored redacted.
    const tool=redact(raw,secrets) as Tool;
    if(!/^[a-zA-Z0-9_.:-]{1,128}$/.test(tool.name)||seen.has(tool.name))fail('invalid_tool');seen.add(tool.name);
    if(tool.description&&tool.description.length>12000)fail('invalid_tool');
    safeSchema(tool.inputSchema);const validator=schemaValidator(tool.inputSchema);if(!validator.validateSchema(tool.inputSchema))fail('invalid_schema');compileSchema(tool.inputSchema);
    const metadata={description:tool.description??'',input_schema:tool.inputSchema,annotations:tool.annotations??{}};
    return {tool,metadata,fingerprint:argumentHash({...tool,server:version})};
   });
   const current=getUpstream(u.id);
   if(!sameBinding(current,u))fail('upstream_changed_during_discovery',409);
   hub.db.transaction(()=>{
    // A delegated caller whose manager was revoked during discovery must not write anything.
    try{assertDelegation(hub,req);}catch(error){authorityLost=true;throw error;}
    const existing=hub.db.prepare('SELECT * FROM tool WHERE upstream_id=?').all(u.id) as ToolRow[];
    // An imported file supplies metadata and risk that the owner never reviewed against the live server.
    const imported=hub.setting('import_pending:'+u.id)==='true';
    for(const {tool,metadata,fingerprint}of validated){
     const old=existing.find(t=>t.name===tool.name);
     if(!old){const id=randomUUID();const gatewayName=gatewayToolName(u.id,current.name,tool.name,name=>!!hub.db.prepare('SELECT 1 FROM tool WHERE gateway_name=?').get(name));hub.db.prepare('INSERT INTO tool(id,upstream_id,name,gateway_name,description,input_schema,annotations,fingerprint,approved_fingerprint,risk,enabled) VALUES(?,?,?,?,?,?,?,?,NULL,?,0)').run(id,u.id,tool.name,gatewayName,metadata.description,JSON.stringify(metadata.input_schema),JSON.stringify(metadata.annotations),fingerprint,'unreviewed');}
     else if(old.fingerprint!==fingerprint||(imported&&!sameMetadata(old,metadata))){const previousValue=old.approved_fingerprint===old.fingerprint?{description:old.description,input_schema:JSON.parse(old.input_schema),annotations:JSON.parse(old.annotations),fingerprint:old.fingerprint}:(old.previous_metadata==null?null:JSON.parse(old.previous_metadata));const previous=previousValue==null?null:JSON.stringify(redact(previousValue,secrets));hub.db.prepare('UPDATE tool SET description=?,input_schema=?,annotations=?,fingerprint=?,enabled=0,previous_metadata=? WHERE id=?').run(metadata.description,JSON.stringify(metadata.input_schema),JSON.stringify(metadata.annotations),fingerprint,previous,old.id);audit('tool.drift',old.id,'quarantined','metadata_changed');
      }
     // Whatever an imported file chose (risk, grants) is dropped on the first live refresh, even when the metadata matches.
     if(old&&imported){hub.db.prepare("UPDATE tool SET risk='unreviewed',approved_fingerprint=NULL,enabled=0 WHERE id=?").run(old.id);hub.db.prepare('DELETE FROM profile_grant WHERE tool_id=?').run(old.id);}
    }
    for(const old of existing)if(!seen.has(old.name)){
     if(imported){hub.db.prepare("UPDATE tool SET risk='unreviewed',fingerprint='',approved_fingerprint=NULL,enabled=0 WHERE id=?").run(old.id);hub.db.prepare('DELETE FROM profile_grant WHERE tool_id=?').run(old.id);}
     else hub.db.prepare('UPDATE tool SET enabled=0,approved_fingerprint=NULL WHERE id=?').run(old.id);
    }
    hub.setSetting('import_requires_refresh:'+u.id,'false');hub.setSetting('import_pending:'+u.id,'false');breakers.delete(u.id);if(u.status==='error')hub.db.prepare("UPDATE upstream SET status='pending_review' WHERE id=? AND status='error'").run(u.id);
   })();audit('upstream.refresh',u.id);outbound('success');return {tools_count:tools.length,names:tools.map(tool=>tool.name)};
  }catch(error){const reason=error instanceof StartError?(signal.aborted?'timeout':'start_failed'):safeReason(error,signal);outbound('failure',authorityLost?'authority_lost':reason);if(authorityLost)throw error;const status=(error as {statusCode?:number}).statusCode;
   // An outage or rejected account must not take a working server out of service; bad metadata still does.
   const outage=status===undefined||status===401||status===403;
   hub.db.prepare("UPDATE upstream SET status='error' WHERE id=? AND status!='disabled' AND NOT(? AND status='active')").run(u.id,outage?1:0);if(status===401||status===403){audit('upstream.refresh',u.id,'failure','authentication_required');fail('upstream_auth_required',403,{upstreamId:u.id,logReason:'authentication_required'});}audit('upstream.refresh',u.id,'failure','discovery_failed');const cause={upstreamId:u.id,logReason:reason};if((error as Error).message==='too_many_tools')fail('too_many_tools',502,cause);if(error instanceof StartError)throw Object.assign(new Error(error.message),{statusCode:502,detail:isDelegated(req)?undefined:error.detail},cause);fail('upstream_discovery_failed',502,cause);}finally{release();}
 }
 app.get('/api/v1/upstreams',{preHandler:requireOwner},async req=>({upstreams:(hub.db.prepare('SELECT * FROM upstream ORDER BY created_at,id').all() as Upstream[]).map(u=>publicUpstream(u,req))}));
 app.post('/api/v1/upstreams',{preHandler:requireOwner},async req=>{
  const b=body(req);if(typeof b.name!=='string'||!b.name.trim()||b.name.length>120||(typeof b.url!=='string')===(b.command===undefined))fail('invalid_upstream');
  if(b.transport&&b.transport!==(b.command===undefined?'streamable_http':'stdio'))fail('unsupported_transport');
  if(Number((hub.db.prepare('SELECT COUNT(*) AS n FROM upstream').get() as {n:number}).n)>=128)fail('upstream_limit',429);
  const timeout=Number(b.timeout_ms??15_000);if(!Number.isInteger(timeout)||timeout<100||timeout>60_000)fail('invalid_timeout');
  const id=randomUUID();
  if(b.command!==undefined){
   if(b.connection_id!=null||b.allowed_private_ips!==undefined)fail('invalid_upstream');
   const launch=await ownerLaunch(req,b);
   hub.db.prepare('INSERT INTO upstream(id,name,url,status,timeout_ms,created_at,launch) VALUES(?,?,?,?,?,?,?)').run(id,b.name.trim(),'stdio://'+id,'pending_review',timeout,Date.now(),hub.seal(JSON.stringify(launch),'launch:'+id));
   audit('upstream.create',id);audit('upstream.command',id);return {upstream:publicUpstream(getUpstream(id),req)};
  }
  const allowed=b.allowed_private_ips??[];if(!Array.isArray(allowed)||allowed.some(ip=>typeof ip!=='string'))fail('invalid_private_exception');
  if(allowed.length&&isDelegated(req))fail('owner_required_for_private_exception',403);
  try{await validateTarget(b.url as string,allowed);}catch{fail('invalid_or_blocked_target');}
  if(b.connection_id!=null&&(typeof b.connection_id!=='string'||!hub.db.prepare("SELECT id FROM connection WHERE id=? AND status IN ('active','connected')").get(b.connection_id)))fail('invalid_connection');
  if(b.connection_id!=null&&isDelegated(req))assertPinnedOrigin(b.connection_id as string,b.url as string);
  assertDelegation(hub,req);
  hub.db.prepare('INSERT INTO upstream(id,name,url,connection_id,status,allowed_private_ips,timeout_ms,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,b.name.trim(),b.url,b.connection_id??null,'pending_review',JSON.stringify(allowed),timeout,Date.now());audit('upstream.create',id);if(allowed.length)audit('upstream.private_exception',id,'success','exact_ip_allowlist');return {upstream:publicUpstream(getUpstream(id),req)};
 });
 app.post('/api/v1/upstreams/:id/refresh',{preHandler:requireOwner},async req=>({tools_count:(await refresh(getUpstream(identifier(req)),req)).tools_count}));
 app.post('/api/v1/upstreams/:id/auto-approve-tools',{preHandler:requireOwner},async req=>{
  const {trust_server}=body(req);if(trust_server!==true)fail('explicit_server_trust_required');
  const policy=requestedPolicy(body(req));if(policy&&policy!=='approve'&&isDelegated(req))fail('owner_required_for_write_policy',403);
  const original=getUpstream(identifier(req));
  // A delegated caller cannot turn a server the owner disabled back on.
  if(original.status==='disabled'&&isDelegated(req))fail('owner_required_for_disabled_server',403);
  const discovery=await refresh(original,req,{reenable:!isDelegated(req)});
  if(!discovery.names.length)fail('no_current_tools_discovered',409);
  const names=new Set(discovery.names),riskCounts={read:0,write:0,delete:0};let approved=0;
  hub.db.transaction(()=>{
   assertDelegation(hub,req);
   const current=getUpstream(original.id);
   if(!sameBinding(current,original)||(current.status!==original.status&&!(original.status==='error'&&current.status==='pending_review')))fail('upstream_changed_during_review',409);
   const tools=hub.db.prepare('SELECT * FROM tool WHERE upstream_id=?').all(original.id) as ToolRow[];
   for(const tool of tools){
    if(!names.has(tool.name))continue;
    // The class the owner raised stays: the classified one can only raise it. Management may not lower it.
    const order:string[]=['read','write','delete'],classified=order.indexOf(classifyRisk(tool.name,JSON.parse(tool.annotations)));
    if(isDelegated(req)&&classified<order.indexOf(tool.risk))fail('owner_required_for_lower_risk',403);
    const risk=order[Math.max(classified,order.indexOf(tool.risk))]!;
    if(!isDelegated(req))moveGrants(hub,tool,risk);
    hub.db.prepare('UPDATE tool SET risk=?,enabled=1,approved_fingerprint=fingerprint,previous_metadata=NULL WHERE id=?').run(risk,tool.id);
    hub.db.prepare('DELETE FROM approval WHERE tool_id=?').run(tool.id);
    // Enabling in bulk is not a review: an owner's enable leaves the marks alone, and a delegated one removes them.
    if(isDelegated(req))unmarkReviewed(hub,tool.id);riskCounts[risk as keyof typeof riskCounts]++;approved++;audit('tool.approve',tool.id,'success','trusted_server_annotations');
   }
   if(policy!==undefined){const before=writePolicyOf(hub,current);setWritePolicy(hub,original.id,policy);if(policy==='deletes_only'&&!isDelegated(req))setChatConfirm(hub,original.id,false);if(policy!==before){audit('upstream.write_policy',original.id,'success',policy);endWaiting(original.id);}}
   hub.db.prepare("UPDATE upstream SET status='active' WHERE id=?").run(original.id);audit('upstream.tools.auto_approve',original.id,'success','explicit_server_trust');
  })();return {approved,risk_counts:riskCounts};
 });
 app.post('/api/v1/upstreams/:id/approve',{preHandler:requireOwner},async req=>{const u=getUpstream(identifier(req));if(hub.setting('import_requires_refresh:'+u.id)==='true')fail('live_refresh_required',403,{upstreamId:u.id});if(u.status==='error')fail('refresh_required');hub.db.prepare("UPDATE upstream SET status='active' WHERE id=?").run(u.id);audit('upstream.approve',u.id);return {upstream:publicUpstream(getUpstream(u.id),req)};});
 app.post('/api/v1/upstreams/:id/disable',{preHandler:requireOwner},async req=>{const u=getUpstream(identifier(req));hub.db.prepare("UPDATE upstream SET status='disabled' WHERE id=?").run(u.id);audit('upstream.disable',u.id);return {upstream:publicUpstream(getUpstream(u.id),req)};});
 app.patch('/api/v1/upstreams/:id',{preHandler:requireOwner},async req=>{
  const u=getUpstream(identifier(req));const b=body(req);
  const name=typeof b.name==='string'&&b.name.trim()?(b.name.trim() as string).slice(0,120):u.name;
  const url=typeof b.url==='string'?b.url:u.url;
  const allowed=b.allowed_private_ips??JSON.parse(u.allowed_private_ips||'[]');
  if(!Array.isArray(allowed)||allowed.some((ip:any)=>typeof ip!=='string'))fail('invalid_private_exception');
  const connectionId=b.connection_id===undefined?u.connection_id:b.connection_id;
  const connectionChanged=(connectionId??null)!==u.connection_id;
  if(connectionChanged&&connectionId!=null&&(typeof connectionId!=='string'||!hub.db.prepare("SELECT id FROM connection WHERE id=? AND status IN ('active','connected')").get(connectionId)))fail('invalid_connection');
  if(isDelegated(req)&&connectionId!=null&&(connectionChanged||url!==u.url))assertPinnedOrigin(connectionId as string,url);
  const timeout=Number(b.timeout_ms??u.timeout_ms);if(!Number.isInteger(timeout)||timeout<100||timeout>60_000)fail('invalid_timeout');
  const urlChanged=url!==u.url,allowedChanged=JSON.stringify(allowed)!==JSON.stringify(JSON.parse(u.allowed_private_ips||'[]'));
  if(allowedChanged&&isDelegated(req))fail('owner_required_for_private_exception',403);
  // A delegated URL change keeps the exact-IP exceptions, so it could reach another loopback port or path.
  if(urlChanged&&isDelegated(req)&&allowed.length)fail('owner_required_for_url_with_private_exception',403);
  if(u.url.startsWith('native://')?(urlChanged||allowedChanged||connectionChanged):false)fail('native_server_binding_is_fixed');
  if(isStdio(u.url)&&(urlChanged||allowedChanged||connectionChanged))fail('command_server_has_no_url');
  if(urlChanged||allowedChanged)try{await validateTarget(url,allowed as string[]);}catch{fail('invalid_or_blocked_target');}
  const requested=requestedPolicy(b);if(requested&&requested!=='approve'&&isDelegated(req))fail('owner_required_for_write_policy',403);
  const listed=reviewedList(b);
  if(b.chat_confirm!==undefined&&isDelegated(req))fail('owner_required_for_chat_confirm',403);
  if(b.chat_confirm!==undefined&&typeof b.chat_confirm!=='boolean')fail('invalid_chat_confirm');
  const launchChanged=b.command!==undefined||b.args!==undefined||b.env!==undefined;if(launchChanged&&!isStdio(u.url))fail('http_server_has_no_command');
  const launch=launchChanged?hub.seal(JSON.stringify(await ownerLaunch(req,b,launchOf(u))),'launch:'+u.id):u.launch;
  const rebound=urlChanged||connectionChanged||launchChanged;
  // Trust covers one endpoint and account, or one command; a new one starts with approvals again.
  const before=writePolicyOf(hub,u),mode:WritePolicy=requested??(rebound?'approve':before);
  // A disabled server stays disabled through an edit; only its owner enables it again.
  const status=u.status==='disabled'?'disabled':rebound||allowedChanged?'registered':getUpstream(u.id).status;
  assertDelegation(hub,req);
  hub.db.prepare('UPDATE upstream SET name=?,url=?,connection_id=?,status=?,allowed_private_ips=?,timeout_ms=? WHERE id=?').run(name,url,connectionId??null,status,JSON.stringify(allowed),timeout,u.id);
  setWritePolicy(hub,u.id,mode);
  // Only the owner's switch to deletes only marks tools, and only the ones listed in this save.
  if(!isDelegated(req)&&requested==='deletes_only'&&before!=='deletes_only'&&!rebound)markListed(hub,u.id,listed);
  // A management change of endpoint or account leaves the profiles' grants behind, so a repointed server gets no calls until the owner grants it again.
  if(isDelegated(req)&&(name!==u.name||urlChanged||connectionChanged)){
    const accountName=(id:string|null)=>id?(hub.db.prepare('SELECT alias FROM connection WHERE id=?').pluck().get(id) as string|undefined)??'(removed)':'none';
    recordManagedChanges(hub,u.id,[...(name!==u.name?[{field:'name' as const,from:u.name}]:[]),...(urlChanged?[{field:'URL' as const,from:u.url}]:[]),...(connectionChanged?[{field:'account' as const,from:accountName(u.connection_id)}]:[])]);
  }
  if(isDelegated(req)&&(urlChanged||connectionChanged)){hub.db.prepare('DELETE FROM profile_grant WHERE tool_id IN (SELECT id FROM tool WHERE upstream_id=?)').run(u.id);setGrantRequired(hub,u.id,true);audit('upstream.grants_dropped',u.id,'success','endpoint_or_account_changed_by_management');}
  if(launchChanged){hub.db.prepare('UPDATE upstream SET launch=? WHERE id=?').run(launch,u.id);audit('upstream.command',u.id);}
  if(urlChanged||allowedChanged||launchChanged)hub.setSetting('import_requires_refresh:'+u.id,'true');
  if(rebound)breakers.delete(u.id);
  // A new endpoint, account or command starts with the switch off, whatever the same request asks for. So does a name
  // a management client chose, since the owner reads it in the dialog.
  const chatWas=chatConfirmOn(hub,u.id),chat=rebound||allowedChanged||mode==='deletes_only'||(isDelegated(req)&&name!==u.name)?false:(b.chat_confirm as boolean|undefined)??chatWas;
  if(chat!==chatWas){setChatConfirm(hub,u.id,chat);audit('upstream.chat_confirm',u.id,'success',chat?'on':'off');}
  // An approval was given for the old endpoint, account or command.
  if(rebound||allowedChanged)hub.db.prepare('DELETE FROM approval WHERE tool_id IN (SELECT id FROM tool WHERE upstream_id=?)').run(u.id);
  audit('upstream.update',u.id,'success',urlChanged||connectionChanged?'endpoint_or_account':undefined);if(mode!==before){audit('upstream.write_policy',u.id,'success',mode);endWaiting(u.id);}if(allowedChanged&&(allowed as string[]).length)audit('upstream.private_exception',u.id,'success','exact_ip_allowlist');
  return {upstream:publicUpstream(getUpstream(u.id),req)};
 });
 // The clients that can use this server and lack the owner's mark, plus those marked by an accept. A management client never appears.
 app.get('/api/v1/upstreams/:id/chat-confirm-clients',{preHandler:requireOwner},async req=>{
  if(isDelegated(req))fail('owner_required_for_chat_confirm',403);
  const u=getUpstream(identifier(req));
  const rows=hub.db.prepare("SELECT DISTINCT c.id,c.name,c.kind,c.token_hash,c.management_scopes FROM client c JOIN profile_grant g ON g.profile_id=c.profile_id JOIN tool t ON t.id=g.tool_id WHERE t.upstream_id=? AND c.status='active' AND (c.expires_at IS NULL OR c.expires_at>?) ORDER BY c.name,c.id").all(u.id,Date.now()) as {id:string;name:string;kind:string;token_hash:string;management_scopes:string}[];
  // An accepted mark covers every server with the switch on that the client can use, now or later: these are named per row.
  const managementFull=managementBucketFull(hub);
  const covered=hub.db.prepare("SELECT DISTINCT u.name FROM upstream u JOIN tool t ON t.upstream_id=u.id JOIN profile_grant g ON g.tool_id=t.id JOIN client c ON c.profile_id=g.profile_id WHERE c.id=? AND u.write_policy<>'allow' AND EXISTS(SELECT 1 FROM settings s WHERE s.key='chat_confirm:'||u.id AND s.value='true') ORDER BY u.name").pluck();
  return {clients:rows.filter(c=>!JSON.parse(c.management_scopes).length).filter(c=>!ownerToken(hub,c.id,c.token_hash)||acceptedToken(hub,c.id,c.token_hash)).map(c=>({id:c.id,name:c.name,kind:c.kind,token_version:tokenVersion(c.token_hash),accepted:acceptedToken(hub,c.id,c.token_hash),origin:tokenOrigin(hub,c.id,c.token_hash,managementFull),servers:covered.all(c.id) as string[]}))};
 });
 app.delete('/api/v1/upstreams/:id',{preHandler:requireOwner},async req=>{
  assertManagementApproved(req);const u=getUpstream(identifier(req));
  setChatConfirm(hub,u.id,false);setGrantRequired(hub,u.id,false);clearManagedChanges(hub,u.id);
  hub.db.prepare('DELETE FROM upstream WHERE id=?').run(u.id);
  hub.db.prepare('DELETE FROM settings WHERE key IN (?,?)').run(`import_requires_refresh:${u.id}`,`import_pending:${u.id}`);
  breakers.delete(u.id);hub.audit({action:'upstream.delete',resource:u.id,principal:'owner',label:u.name});return {deleted:true};
 });
 app.get('/api/v1/tools',{preHandler:requireOwner},async req=>{
  if((req.query as any).limit===undefined)return {tools:(hub.db.prepare('SELECT tool.*,upstream.connection_id,upstream.name AS upstream_name,upstream.status AS upstream_status FROM tool JOIN upstream ON upstream.id=tool.upstream_id ORDER BY gateway_name').all() as ToolRow[]).map(row=>({...parseTool(row),reviewed:reviewed(hub,row)}))};
  const q=z.object({limit:z.coerce.number().int().min(1).max(100),offset:z.coerce.number().int().min(0).max(100000).default(0),server_id:z.string().uuid().optional(),search:z.string().max(200).optional(),include_metadata:z.enum(['true','false']).default('false')}).strict().parse(req.query);
  const where:string[]=[],values:string[]=[];
  if(q.server_id){where.push('tool.upstream_id=?');values.push(q.server_id);}
  if(q.search){where.push("instr(lower(tool.name||' '||tool.description),lower(?))>0");values.push(q.search);}
  const source=' FROM tool JOIN upstream ON upstream.id=tool.upstream_id'+(where.length?' WHERE '+where.join(' AND '):'');
  const total=hub.db.prepare('SELECT count(*)'+source).pluck().get(...values) as number;
  const columns=q.include_metadata==='true'?'tool.*,upstream.connection_id,upstream.name AS upstream_name,upstream.status AS upstream_status':'tool.id,tool.name,tool.upstream_id AS server_id,upstream.name AS server,upstream.connection_id,tool.risk,tool.enabled,substr(tool.description,1,240) AS description';
  const rows=hub.db.prepare('SELECT '+columns+source+' ORDER BY tool.gateway_name LIMIT ? OFFSET ?').all(...values,q.limit,q.offset) as ToolRow[];
  return {items:rows.map(row=>q.include_metadata==='true'?parseTool(row):{...row,enabled:!!row.enabled}),total,next_offset:q.offset+q.limit<total?q.offset+q.limit:null};
 });
 app.post('/api/v1/tools/:id/approve',{preHandler:requireOwner},async req=>{const tool=getTool(identifier(req));if(hub.setting('import_requires_refresh:'+tool.upstream_id)==='true')fail('live_refresh_required',403,{upstreamId:tool.upstream_id});const b=body(req);if(!['read','write','delete'].includes(String(b.risk))||typeof b.enabled!=='boolean')fail('invalid_tool_approval');
  // The reviewer approves the version it saw. A refresh since then changed the metadata, so the review must be repeated.
  if(b.fingerprint!==undefined&&b.fingerprint!==tool.fingerprint)fail('tool_changed_since_review',409);
  const order:string[]=['read','write','delete'];if(isDelegated(req)&&order.indexOf(String(b.risk))<Math.max(order.indexOf(tool.risk),order.indexOf(classifyRisk(tool.name,JSON.parse(tool.annotations)))))fail('owner_required_for_lower_risk',403);
  if(!isDelegated(req))moveGrants(hub,tool,String(b.risk));
  hub.db.prepare('UPDATE tool SET risk=?,enabled=?,approved_fingerprint=fingerprint,previous_metadata=NULL WHERE id=?').run(b.risk,b.enabled?1:0,tool.id);hub.db.prepare('DELETE FROM approval WHERE tool_id=?').run(tool.id);if(!isDelegated(req)&&b.enabled===true)markReviewed(hub,tool);else unmarkReviewed(hub,tool.id);audit('tool.approve',tool.id);return {tool:parseTool(getTool(tool.id))};});
 app.post('/api/v1/approvals',{preHandler:requireOwner},async req=>{ownerOnly(req);const b=body(req);if(typeof b.client_id!=='string'||typeof b.tool_id!=='string'||!b.arguments||typeof b.arguments!=='object'||Array.isArray(b.arguments))fail('invalid_approval');const tool=getTool(b.tool_id);const c=hub.db.prepare('SELECT * FROM client WHERE id=?').get(b.client_id) as ClientRow|undefined;if(!c)fail('invalid_client');const u=authorization(c,tool);if(!needsApprovalFor(hub,tool,u))fail('approval_not_required');const schema=JSON.parse(tool.input_schema),validate=compileSchema(schema);if(!validate(b.arguments)){const given=b.arguments as Record<string,unknown>,missing=(Array.isArray(schema.required)?schema.required as string[]:[]).filter(name=>!Object.hasOwn(given,name));fail(missing.length?`Missing required arguments: ${missing.join(', ')}`.slice(0,500):`The arguments do not match the tool schema: ${(validate.errors??[]).slice(0,3).map(error=>`${error.instancePath||'/'} ${error.message}`).join('; ')}`.slice(0,500));}const ttl=Number(b.ttl_seconds??120);if(!Number.isInteger(ttl)||ttl<1||ttl>300)fail('invalid_approval_ttl');const id=randomUUID();hub.db.prepare('INSERT INTO approval VALUES(?,?,?,?,?,NULL)').run(id,c.id,tool.id,argumentHash(b.arguments),Date.now()+ttl*1000);pending.remove(requestKey(c.id,tool.id,argumentHash(b.arguments)));audit('approval.create',id);return {approval_id:id};});

 const pending=pendingApprovals(hub),questions=chatQuestions(hub);
 // A write policy change ends what waited under the old policy: unused approvals, waiting requests, open chat questions
 // and chat answers not yet sent. So an old approval or a cancelled question can never run the call later.
 function endWaiting(upstreamId:string):void{
  const ids=new Set(hub.db.prepare('SELECT id FROM tool WHERE upstream_id=?').pluck().all(upstreamId) as string[]);
  for(const id of ids)hub.db.prepare('DELETE FROM approval WHERE tool_id=? AND used_at IS NULL').run(id);
  pending.dropTools(ids);questions.dropTools(ids);
  for(const [key,calls] of accepted)if(ids.has(key.split('\n')[1]??''))for(const call of calls)call.cancelled=true;
 }
 const requestKey=(clientId:string,toolId:string,hash:string)=>[clientId,toolId,hash].join('\n');
 // What the owner is asked about. A request whose client, tool or server changed since is dropped, not approved.
 const stampOf=(client:ClientRow&{token_hash?:string},tool:ToolRow,u:Upstream)=>canonical([client.token_hash??null,client.profile_id,tool.fingerprint,tool.risk,u.url,u.connection_id,u.allowed_private_ips,u.launch??null]);
 function review(entry:PendingRequest){
  try{
   const client=hub.db.prepare('SELECT * FROM client WHERE id=?').get(entry.clientId) as ClientRow&{name:string},tool=getTool(entry.toolId),u=authorization(client,tool);
   if(needsApprovalFor(hub,tool,u)&&stampOf(client,tool,u)===entry.stamp)return {client,tool,u};
  }catch{/* Access was withdrawn. */}
  pending.remove(entry.key);return undefined;
 }
 const approvedExists=(clientId:string,toolId:string,hash:string)=>!!hub.db.prepare('SELECT 1 FROM approval WHERE client_id=? AND tool_id=? AND arguments_hash=? AND expires_at>? AND used_at IS NULL').get(clientId,toolId,hash,Date.now());
 // Uses one approval: the named one, or without an ID any unused one for exactly this call. One statement, so it cannot be used twice.
 // Calls accepted in the chat and not yet sent. A dashboard approval used for the same call meanwhile cancels them.
 const accepted=new Map<string,Set<{cancelled:boolean}>>();
 function consumeApproval(clientId:string,toolId:string,hash:string,approval:unknown):boolean{
  const now=Date.now();
  const changes=typeof approval==='string'
   ?hub.db.prepare('UPDATE approval SET used_at=? WHERE id=? AND client_id=? AND tool_id=? AND arguments_hash=? AND expires_at>? AND used_at IS NULL').run(now,approval,clientId,toolId,hash,now).changes
   :hub.db.prepare('UPDATE approval SET used_at=? WHERE used_at IS NULL AND id=(SELECT id FROM approval WHERE client_id=? AND tool_id=? AND arguments_hash=? AND expires_at>? AND used_at IS NULL LIMIT 1)').run(now,clientId,toolId,hash,now).changes;
  if(changes===1){pending.remove(requestKey(clientId,toolId,hash));questions.drop(requestKey(clientId,toolId,hash));for(const call of accepted.get(requestKey(clientId,toolId,hash))??[])call.cancelled=true;}
  return changes===1;
 }
 // A delete is not approved from a view with something hidden in it.
 const needsForm=(risk:string,redacted:boolean)=>risk==='delete'&&redacted;
 const byHand='The owner must approve this exact call. It has hidden values, so ask the owner to approve it by hand under Approvals in the dashboard, then repeat the same call.';
 // Records the blocked call for the owner, once per client, tool and arguments, and returns the error for the agent.
 function blocked(client:ClientRow,tool:ToolRow,u:Upstream,args:Record<string,unknown>,incoming:string):CallError{
  const hash=argumentHash(args),key=requestKey(client.id,tool.id,hash),held=pending.find(key);
  if(approvedExists(client.id,tool.id,hash))return new CallError('approval_required','That approval ID is not valid for this call, and an approval for it exists already: repeat the same call without an ID.');
  if(held?.rejected)return new CallError('approval_rejected');
  if(held&&review(held))return needsForm(tool.risk,held.redacted)?new CallError('approval_required',byHand):new CallError('approval_required');
  if(Buffer.byteLength(JSON.stringify(args))>pendingMaxBytes)return new CallError('approval_required','The owner must approve this exact call. Its arguments are too large to show for one-click approval: ask the owner to approve it by hand under Approvals in the dashboard, then repeat the same call.');
  const view=redactArguments(args),now=Date.now();
  if(incoming&&JSON.stringify(view.value).includes(incoming))view.redacted=true;
  const fresh=hub.db.prepare('SELECT * FROM client WHERE id=?').get(client.id) as ClientRow;
  const added=pending.add({id:randomUUID(),key,clientId:client.id,toolId:tool.id,argumentsHash:hash,stamp:stampOf(fresh,tool,u),view:redactSecrets(JSON.stringify(view.value,null,2),[incoming]),redacted:view.redacted,rejected:false,createdAt:now,expiresAt:now+pendingLifetime});
  if(!added)return new CallError('approval_required','The owner must approve this call, but too many calls are already waiting. Ask the owner to decide on them under Approvals in the dashboard, then repeat the same call later.');
  audit('approval.request',tool.id,'success',undefined,client.id);return needsForm(tool.risk,view.redacted)?new CallError('approval_required',byHand):new CallError('approval_required');
 }
 const freshClient=(id:string)=>hub.db.prepare('SELECT * FROM client WHERE id=?').get(id) as ClientRow&{token_hash?:string;management_scopes?:string};
 // Management clients keep the dashboard approval.
 const chatAllowed=(req:FastifyRequest,client:ClientRow,tool:ToolRow,u:Upstream)=>tool.risk==='delete'&&chatConfirmOn(hub,u.id)&&!writesDirect(hub,u.id)&&!isDelegated(req)&&ownerToken(hub,client.id,freshClient(client.id).token_hash)&&!JSON.parse(freshClient(client.id).management_scopes??'[]').length;
 // A question for the client's dialog, about a call that already waits on the Approvals page.
 function ask(client:ClientRow,tool:ToolRow,u:Upstream,key:string):InputRequiredResult|undefined{
  const entry=pending.find(key);if(!entry||entry.rejected||entry.redacted||entry.chatClosed)return undefined;
  const message=questionText(u.name,tool.name,entry.view);if(!message)return undefined;
  const requestState=questions.issue({key,clientId:client.id,toolId:tool.id,argumentsHash:entry.argumentsHash,stamp:stampOf(freshClient(client.id),tool,u),expiresAt:Date.now()+questionLifetime});
  if(!requestState)return undefined;
  audit('approval.ask',tool.id,'success',undefined,client.id);
  return inputRequired({inputRequests:{confirm:inputRequired.elicit({message,requestedSchema:{type:'object',properties:{}}})},requestState});
 }
 // Reads the answer to a question of this gateway. Returns the stamp it was asked under when the answer is accept.
 function answered(client:ClientRow,tool:ToolRow,u:Upstream,args:Record<string,unknown>,incoming:string,reply:ChatReply):string|undefined{
  const hash=argumentHash(args),key=requestKey(client.id,tool.id,hash),question=questions.take(reply.state);
  if(!question||question.key!==key||question.stamp!==stampOf(freshClient(client.id),tool,u))return undefined;
  const action=(reply.answer as {action?:unknown}|undefined)?.action;
  if(action==='accept')return pending.find(key)?.rejected?undefined:question.stamp;
  if(action==='decline'){
   // The same as Reject on the Approvals page, and it also withdraws an approval given there meanwhile.
   hub.db.prepare('DELETE FROM approval WHERE client_id=? AND tool_id=? AND arguments_hash=? AND used_at IS NULL').run(client.id,tool.id,hash);
   if(!pending.find(key))blocked(client,tool,u,args,incoming);
   const entry=pending.find(key);if(entry){entry.rejected=true;entry.expiresAt=Date.now()+pendingLifetime;}
   audit('approval.reject',tool.id,'success','declined_in_chat',client.id);throw new CallError('approval_rejected');
  }
  // Cancel: the call waits on the Approvals page, and the same call is not asked about again while it waits.
  if(!pending.find(key))blocked(client,tool,u,args,incoming);
  const entry=pending.find(key);if(entry)entry.chatClosed=true;
  return undefined;
 }
 // Deciding is for the signed-in owner only, never for a management client.
 const ownerOnly=(req:FastifyRequest)=>{if(isDelegated(req))fail('owner_session_required',403);};
 // The page polls this, which must not keep an idle owner session alive.
 app.get('/api/v1/approvals/pending',{preHandler:requireOwner,config:{passiveSession:true}},async req=>{
  ownerOnly(req);
  return {requests:pending.waiting().flatMap(entry=>{const now=review(entry);return now?[{id:entry.id,client:now.client.name,server:now.u.name,tool:now.tool.name,risk:now.tool.risk,arguments:entry.view,redacted:entry.redacted,by_hand:needsForm(now.tool.risk,entry.redacted),created_at:entry.createdAt,expires_at:entry.expiresAt}]:[];}),
   management:managementApprovals(hub).map(entry=>({id:entry.id,requester:entry.requesterName,operation:entry.operation,target:entry.target,target_id:entry.targetId,details:entry.details,status:entry.status,changed:entry.changed,current_details:entry.currentDetails,created_at:entry.createdAt,expires_at:entry.expiresAt}))};
 });
 const waitingRequest=(req:FastifyRequest)=>{ownerOnly(req);const entry=pending.byId(identifier(req));if(!entry||!review(entry))fail('This request is no longer waiting. It expired, or access changed since the call.',404);return entry;};
 // The request body is ignored: the approval holds only what the gateway recorded from the agent's call.
 app.post('/api/v1/approvals/pending/:id/approve',{preHandler:requireOwner},async req=>{
  const entry=waitingRequest(req),id=randomUUID();
  if(needsForm(getTool(entry.toolId).risk,entry.redacted))fail('This delete call has hidden values. Approve it by hand, or reject it.',409);
  hub.db.prepare('INSERT INTO approval VALUES(?,?,?,?,?,NULL)').run(id,entry.clientId,entry.toolId,entry.argumentsHash,Date.now()+approvedLifetime);
  pending.remove(entry.key);audit('approval.create',id);return {approved:true};
 });
 app.post('/api/v1/approvals/pending/:id/reject',{preHandler:requireOwner},async req=>{
  const entry=waitingRequest(req);entry.rejected=true;entry.expiresAt=Date.now()+pendingLifetime;audit('approval.reject',entry.toolId);return {rejected:true};
 });

 async function invoke(req:FastifyRequest,name:string,args:Record<string,unknown>,approval:unknown,cancel:AbortSignal,chat:ChatReply):Promise<CallToolResult|InputRequiredResult>{
  const start=Date.now();let principal='client',resource='unknown';let release:(()=>void)|undefined,timer:NodeJS.Timeout|undefined;
  let u:Upstream|undefined,tool:ToolRow|undefined,denied:unknown,contacted=false,dispatched=false,forget:(()=>void)|undefined;const secrets:string[]=[];
  const deadline=new AbortController(),revoked=new AbortController();
  const outbound=(outcome:string,reason?:string)=>{if(u&&(contacted||dispatched))log({event:'upstream',operation:'tool_call',server_id:u.id,tool:tool!.name,outcome,reason,latency_ms:Date.now()-start});};
  try{
   const c=hub.requireClient(req);principal=c.id;const row=hub.db.prepare('SELECT * FROM tool WHERE gateway_name=?').get(name) as ToolRow|undefined;if(!row)throw new CallError('tool_unavailable');tool=row;resource=row.id;
   bounded(args);const server=authorization(c,row);const schema=JSON.parse(row.input_schema),validate=compileSchema(schema);
   if(!validate(args)){const detail=(validate.errors??[]).slice(0,3).map(error=>`${error.instancePath||'/'} ${error.message}`).join('; ').slice(0,300);throw new CallError('invalid_arguments',`${callMessages.invalid_arguments} ${detail}`.trim());}
   const incomingToken=req.headers.authorization?.replace(/^Bearer /i,'')??'',hash=argumentHash(args);
   const key=requestKey(c.id,row.id,hash),inChat=typeof approval!=='string'&&chatAllowed(req,c,row,server),replied=chat.state!==undefined||chat.answer!==undefined;
   // Set only by an accept that matches a question of this gateway for exactly this call.
   const chatStamp=inChat&&replied?answered(c,row,server,args,incomingToken,chat):undefined;
   const mine={cancelled:false};
   if(chatStamp){
    const calls=accepted.get(key)??new Set();accepted.set(key,calls.add(mine));
    forget=()=>{calls.delete(mine);if(!calls.size)accepted.delete(key);};
   }
   // Any chat answer other than accept never runs the call: not after the question was dropped, not under allow, not with an approval.
   const answerAction=(chat.answer as {action?:unknown}|undefined)?.action;
   if(replied&&!chatStamp&&answerAction!=='accept')throw needsApprovalFor(hub,row,server)?blocked(c,row,server,args,incomingToken):new CallError('approval_required','The owner runs this server\'s tools directly, so a chat answer does not decide the call. Repeat the call.');
   if(needsApprovalFor(hub,row,server)&&typeof approval!=='string'&&!chatStamp&&!approvedExists(c.id,row.id,hash)){
    const refusal=blocked(c,row,server,args,incomingToken);
    const question=inChat&&!replied&&chat.capable?ask(c,row,server,key):undefined;
    if(question)return question;
    throw refusal;
   }
   release=beginCall(server);u=server;
   timer=setInterval(()=>{try{authorization(c,row);}catch(error){denied=error;revoked.abort();}},50);timer.unref();
   // Starting a process has its own time limit, so that a cold start does not use up the time of the call.
   if(isStdio(server.url)){contacted=true;await connected(server,AbortSignal.any([cancel,revoked.signal]),async()=>{});}
   const deadlineTimer=setTimeout(()=>deadline.abort(),server.timeout_ms);
   const signal=AbortSignal.any([cancel,revoked.signal,deadline.signal]);
   const execute=async(call:()=>Promise<CallToolResult>,known:string[]):Promise<CallToolResult>=>{
    secrets.push(...known);const fresh=authorization(hub.requireClient(req),row);signal.throwIfAborted();
    if(needsApprovalFor(hub,row,fresh)){
     if(chatStamp&&!mine.cancelled&&chatAllowed(req,c,row,fresh)&&chatStamp===stampOf(freshClient(c.id),row,fresh)&&!pending.find(key)?.rejected){
      // An approval given on the page for the same call is used up too, so it cannot run it a second time.
      consumeApproval(c.id,row.id,hash,undefined);pending.remove(key);audit('approval.use',row.id,'success','approved_in_chat',c.id);
     }else{
      if(!consumeApproval(c.id,row.id,hash,approval))throw blocked(c,row,fresh,args,incomingToken);
      audit('approval.use',row.id,'success','approved_in_dashboard',c.id);
     }
    }else if(row.risk==='delete')audit('tool.run_direct',row.id,'success','write_policy_allow',c.id);
    dispatched=true;const output=await cancellable(call(),signal);
    authorization(hub.requireClient(req),row);signal.throwIfAborted();bounded(output,1_048_576);
    const incoming=req.headers.authorization?.replace(/^Bearer /i,'')??'';
    return redact(output,[...secrets,incoming]) as CallToolResult;
   };
   try{
    const native=hub as NativeHub;let result:CallToolResult;
    if(server.url.startsWith('native://')){const resolver=(hub as Hub & {resolveConnectionCredential?:(id:string)=>Promise<Record<string,unknown>>}).resolveConnectionCredential;const connection=hub.db.prepare('SELECT credential FROM connection WHERE id=?').get(server.connection_id) as {credential:string};const data=resolver?await cancellable(resolver.call(hub,server.connection_id!),signal):JSON.parse(hub.open(connection.credential,'connection:'+server.connection_id));const known=[data.secret,data.access_token,data.refresh_token].filter((value):value is string=>typeof value==='string');result=await execute(()=>native.nativeCall!(server.connection_id!,row.name,args,signal),known);}
    else{contacted=true;result=await connected(server,signal,(client,known)=>execute(()=>client.callTool({name:row.name,arguments:args},{signal,timeout:server.timeout_ms,maxTotalTimeout:server.timeout_ms,toolDefinition:{...toolDefinition(row),name:row.name}}),known));}
    breakers.delete(server.id);audit('tool.call',resource,'success',undefined,principal,Date.now()-start);outbound('isError' in result&&result.isError?'tool_error':'success');return result;
   }finally{clearTimeout(deadlineTimer);}
  }catch(error){
   const {code,message,failed,alive}=describe(error,{cancelled:cancel.aborted,denied,late:deadline.signal.aborted,contacted,dispatched,risk:tool?.risk});
   if(u&&failed)serverFailed(u.id);else if(u&&alive)breakers.delete(u.id);
   audit('tool.call',resource,dispatched||failed?'failure':'denied',code,principal,Date.now()-start);outbound('failure',code);
   const incoming=req.headers.authorization?.replace(/^Bearer /i,'')??'';
   // Redacted before the cut, so a secret split by the cut never shows.
   throw new ProtocolError(-32000,(redact(message,[...secrets,incoming]) as string).slice(0,500),{code});
  }finally{if(timer)clearInterval(timer);release?.();forget?.();}
 }
 // Turns any failure into a controlled code; `failed` counts against the server, `alive` clears its failure count.
 function describe(error:unknown,state:{cancelled:boolean;denied:unknown;late:boolean;contacted:boolean;dispatched:boolean;risk?:string}):{code:CallCode;message:string;failed:boolean;alive:boolean}{
  const result=(code:CallCode,failed=false,alive=false,message:string=callMessages[code])=>({code,message,failed,alive});
  if(error instanceof CallError)return result(error.code,false,false,error.message);
  const unsure=state.dispatched&&state.risk!=='read';
  if(UpstreamProtocolError.isInstance(error))return result('upstream_error',false,true,error.message||callMessages.upstream_error);
  if(state.cancelled)return result(unsure?'outcome_unknown':'cancelled');
  const cause=(state.denied??error) as {message?:string;statusCode?:number;status?:number;cause?:{message?:string}};
  if(cause.message==='gateway_stopped')return result(unsure?'outcome_unknown':'gateway_stopped');
  if(state.denied||cause.message==='policy_denied')return result(unsure?'outcome_unknown':'tool_unavailable');
  if(['payload_too_large','response_too_large'].includes(cause.message??'')||cause.cause?.message==='response_too_large')return result(unsure?'outcome_unknown':state.dispatched?'response_too_large':'invalid_arguments',false,state.dispatched);
  if(state.late||(SdkError.isInstance(error)&&error.code===SdkErrorCode.RequestTimeout))return result(unsure?'outcome_unknown':'timeout',true);
  const status=cause.statusCode??cause.status;
  if(status===401||status===403||['connection_unavailable','invalid_connection','upstream_auth_required','credential_origin_mismatch'].includes(cause.message??''))return result(!state.contacted&&!state.dispatched&&status===401?'tool_unavailable':'server_auth_required');
  if(cause.message==='payload_too_deep')return result(unsure?'outcome_unknown':state.dispatched?'upstream_error':'invalid_arguments');
  // Native providers answered with a client error, such as a missing repository.
  if(status!==undefined&&status>=400&&status<500&&state.dispatched)return result('upstream_error',false,true);
  return result(unsure?'outcome_unknown':'server_unavailable',true);
 }
 app.route({method:['GET','POST','DELETE'],url:'/mcp',handler:async(req,reply)=>{
  const gatewayClient=()=>{const client=hub.requireClient(req,{allowEmergencyStop:true});if(stopped()&&!JSON.parse(client.management_scopes??'[]').length)hub.requireClient(req);return client;};
  gatewayClient();if(req.headers.origin&&req.headers.origin!==hub.config.origin)fail('invalid_origin',403);
  if(req.method!=='POST')return reply.code(405).send({error:'method_not_allowed'});
  bounded(req.body,hub.config.maxBodyBytes);
  const disconnect=new AbortController();const abort=()=>{if(!reply.raw.writableEnded)disconnect.abort();};reply.raw.once('close',abort);
  const handler=createMcpHandler(()=>{
   const server=new Server({name:'wheremymcp',version:'0.1.0'},{capabilities:{tools:{}},cacheHints:{'tools/list':{ttlMs:0,cacheScope:'private'}}});
   server.setRequestHandler('tools/list',request=>{
    const client=gatewayClient(),now=Date.now();
    const candidates=hub.db.prepare(`SELECT t.* FROM client cl JOIN profile p ON p.id=cl.profile_id
      JOIN profile_grant g ON g.profile_id=p.id JOIN tool t ON t.id=g.tool_id JOIN upstream u ON u.id=t.upstream_id
      LEFT JOIN connection c ON c.id=u.connection_id
      WHERE cl.id=? AND cl.status='active' AND (cl.expires_at IS NULL OR cl.expires_at>?)
      AND t.enabled=1 AND t.fingerprint=t.approved_fingerprint AND t.risk IN ('read','write','delete')
      AND u.status='active' AND g.connection_id IS u.connection_id AND g.action_class=t.risk
      AND (u.connection_id IS NULL OR (c.status IN ('active','connected') AND (c.expires_at IS NULL OR c.expires_at>?)))
      ORDER BY t.gateway_name`).all(client.id,now,now) as ToolRow[];
    const refreshRequired=new Map<string,boolean>();
    const providerTools=stopped()?[]:candidates.filter(tool=>{if(!refreshRequired.has(tool.upstream_id))refreshRequired.set(tool.upstream_id,hub.setting('import_requires_refresh:'+tool.upstream_id)==='true');return !refreshRequired.get(tool.upstream_id);});
    const tools=[...(JSON.parse(client.management_scopes??'[]').length?listManagementTools(hub,req,'client'):[]),...providerTools.map(toolDefinition)];
    const cursor=request.params?.cursor;const offset=cursor?Number(cursor):0;if(!Number.isSafeInteger(offset)||offset<0||offset>tools.length)throw new ProtocolError(-32602,'Invalid cursor');const page=tools.slice(offset,offset+64);return {tools:page,...(offset+64<tools.length?{nextCursor:String(offset+64)}:{})};
   });
   server.setRequestHandler('tools/call',(request,ctx)=>{
    if(isManagementTool(hub,request.params.name))return callManagementTool(app,hub,req,request.params.name,request.params.arguments,'client');
    // Only a request of protocol 2026-07-28 names its capabilities; older clients cannot be asked by a stateless gateway.
    const elicitation=(ctx.mcpReq.envelope as Record<string,{elicitation?:{form?:unknown;url?:unknown}}>|undefined)?.['io.modelcontextprotocol/clientCapabilities']?.elicitation;
    const chat:ChatReply={capable:!!elicitation&&(!!elicitation.form||!elicitation.url),state:ctx.mcpReq.requestState(),answer:ctx.mcpReq.inputResponses?.confirm};
    return invoke(req,request.params.name,request.params.arguments??{},ctx.mcpReq._meta?.wheremymcp_approval_id??ctx.mcpReq._meta?.unifymcp_approval_id,AbortSignal.any([ctx.mcpReq.signal,disconnect.signal]),chat);
   });
   return server;
  },{legacy:'stateless',maxRequestBodySize:hub.config.maxBodyBytes,maxSubscriptions:0,onerror:()=>{}});
  try{
   const headers=new Headers();for(const[k,v]of Object.entries(req.headers))if(v)headers.set(k,Array.isArray(v)?v.join(','):v);
   const response=await handler.fetch(new Request(hub.config.origin+'/mcp',{method:req.method,headers,body:JSON.stringify(req.body),signal:disconnect.signal}),{parsedBody:req.body});
   reply.code(response.status);response.headers.forEach((value,key)=>reply.header(key,value));return reply.send(Buffer.from(await response.arrayBuffer()));
  }finally{reply.raw.off('close',abort);await handler.close();}
 }});
}
