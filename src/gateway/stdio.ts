import {tmpdir} from 'node:os';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import type {Log} from '../log.js';
import {z} from 'zod';

const text=(max:number)=>z.string().max(max).refine(value=>!value.includes('\0'));
const envName=z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
export const launchSchema=z.object({command:text(1024).trim().min(1),args:z.array(text(4096)).max(64),env:z.record(envName,text(8192)).refine(env=>Object.keys(env).length<=64)}).strict();
/** A command and its arguments run without a shell; `env` is added to a small set of safe inherited variables. */
export type Launch=z.infer<typeof launchSchema>;
export const isStdio=(url:string)=>url.startsWith('stdio://');
/** Shown in place of a saved variable's value by the dashboard, where it means "keep the stored value". Never a real value. */
export const savedValue='<saved value>';
export const secretReference=/\$\{\s*secret\s*:/i;
const credentialName=/(token|secret|passw|pwd|key|auth|credential)/i;
const opaqueWord=/^[A-Za-z0-9_+-]{32,}$/;
const userinfo=/^[a-z][a-z0-9+.-]*:\/\/([^/@\s]+)@/i;
const bearer=/\b(?:Bearer|Basic|Token)\s+(\S+)/gi;
/** Values of arguments that look like credentials: `--token=value`, `--password value`, a long opaque word, `https://user:pass@host`, or `Bearer value`. */
export const secretArgs=(args:string[]):string[]=>args.flatMap((arg,index)=>{
 const split=arg.indexOf('=');
 const found:string[]=[];
 if(split>=0&&credentialName.test(arg.slice(0,split)))found.push(arg.slice(split+1));
 if(arg.startsWith('-')&&!arg.includes('=')&&credentialName.test(arg)&&index+1<args.length)found.push(args[index+1]!);
 if(opaqueWord.test(arg))found.push(arg);
 const credentials=userinfo.exec(arg);
 if(credentials)found.push(credentials[1]!,...credentials[1]!.split(':').slice(1));
 for(const match of arg.matchAll(bearer))found.push(match[1]!);
 return found;
});
/** Values that must not reach a client; short ones, such as "true", would only garble answers. */
export const launchSecrets=(launch:Launch)=>[...Object.values(launch.env),...secretArgs(launch.args)].filter(value=>value.length>=8);
/** What tool descriptions, names and stored metadata must not show: credential-named variables and credential-looking arguments only. */
export const metadataSecrets=(launch:Launch)=>[...Object.entries(launch.env).filter(([name])=>credentialName.test(name)).map(([,value])=>value),...secretArgs(launch.args)].filter(value=>value.length>=8);
/** Replaces every occurrence. Overlapping matches are merged first, so no part of an overlap is left showing. */
export const redactSecrets=(text:string,secrets:string[]):string=>{
 const ranges:[number,number][]=[];
 for(const secret of secrets)if(secret){for(let at=text.indexOf(secret);at>=0;at=text.indexOf(secret,at+1))ranges.push([at,at+secret.length]);}
 ranges.sort((a,b)=>a[0]-b[0]);
 const merged:[number,number][]=[];
 for(const [start,end] of ranges){const last=merged[merged.length-1];if(last&&start<=last[1])last[1]=Math.max(last[1],end);else merged.push([start,end]);}
 let out='',position=0;
 for(const [start,end] of merged){out+=text.slice(position,start)+'[REDACTED]';position=end;}
 return out+text.slice(position);
};
/** Hides a secret that is still arriving at the end of the text, where its first characters would show. */
export const hideSecretTail=(text:string,secrets:string[]):string=>{
 let out=text;
 for(const secret of secrets)for(let length=Math.min(secret.length-1,out.length);length>0;length--)if(out.endsWith(secret.slice(0,length))){out=out.slice(0,-length);break;}
 return out;
};

export const startTimeout=60_000;
const idleTime=10*60_000,maxProcesses=32,logSize=2000;
type Entry={sealed:string;ready:Promise<Client>;client:Client;running:number;lastUsed:number;log:string};
export class StartError extends Error{constructor(readonly detail:string){super('upstream_start_failed');}}

/** Keeps one process per server, started on first use and closed when it is idle or no longer allowed. */
export class ProcessPool{
 private readonly entries=new Map<string,Entry>();
 private readonly closing=new Set<Promise<void>>();
 private readonly timer:NodeJS.Timeout;
 private stopped=false;
 /** `allowed` tells whether the stored launch of a server is still the given one and may keep running. */
 constructor(private readonly allowed:(id:string,sealed:string)=>boolean,private readonly log:Log=()=>{}){this.timer=setInterval(()=>this.sweep(),1000);this.timer.unref();}

 async use<T>(id:string,sealed:string,launch:Launch,signal:AbortSignal,work:(client:Client)=>Promise<T>):Promise<T>{
  const entry=this.entry(id,sealed,launch);entry.running++;
  try{const client=await waitFor(entry.ready,signal);return await work(client);}
  finally{entry.running--;entry.lastUsed=Date.now();}
 }
 close(id:string):void{
  const entry=this.entries.get(id);if(!entry)return;
  this.entries.delete(id);const done=entry.client.close().catch(()=>{}).finally(()=>this.closing.delete(done));this.closing.add(done);
 }
 async shutdown():Promise<void>{this.stopped=true;clearInterval(this.timer);for(const id of [...this.entries.keys()])this.close(id);await Promise.all(this.closing);}

 private sweep():void{
  for(const [id,entry] of this.entries)if(!entry.running&&(Date.now()-entry.lastUsed>idleTime||!this.allowed(id,entry.sealed)))this.close(id);
 }
 private entry(id:string,sealed:string,launch:Launch):Entry{
  if(this.stopped)throw new Error('gateway_stopped');
  const existing=this.entries.get(id);if(existing?.sealed===sealed)return existing;
  if(existing)this.close(id);
  if(this.entries.size>=maxProcesses){
   const idle=[...this.entries].filter(([,item])=>!item.running).sort((a,b)=>a[1].lastUsed-b[1].lastUsed)[0];
   if(!idle)throw Object.assign(new Error('too_many_processes'),{statusCode:429});
   this.close(idle[0]);
  }
  const transport=new StdioClientTransport({command:launch.command,args:launch.args,env:launch.env,cwd:tmpdir(),stderr:'pipe'});
  // Servers started by a command speak the initialize handshake; probing would start each one twice.
  const client=new Client({name:'wheremymcp',version:'0.1.0'},{inputRequired:{autoFulfill:false},versionNegotiation:{mode:'legacy'},listMaxPages:8});
  const entry:Entry={sealed,client,ready:undefined!,running:0,lastUsed:Date.now(),log:''};
  const secrets=launchSecrets(launch);
  // The buffer keeps the longest secret more than the output needs, so a secret that is still arriving is never cut in two.
  const keep=logSize+Math.max(0,...secrets.map(secret=>secret.length));
  transport.stderr!.on('data',(chunk:Buffer)=>{entry.log=redactSecrets(entry.log+chunk.toString('utf8'),secrets).slice(-keep);});
  const forget=()=>{if(this.entries.get(id)===entry)this.entries.delete(id);};
  const event=(state:string)=>this.log({event:'stdio',request_id:undefined,server_id:id,state});
  let running=false;
  client.onclose=()=>{forget();if(running){running=false;event('exit');}};
  entry.ready=client.connect(transport,{timeout:startTimeout}).then(()=>{running=true;event('start');return client;},async error=>{
   event('start_failed');forget();await client.close().catch(()=>{});
   const reason=(error as NodeJS.ErrnoException).code==='ENOENT'?`Command not found: ${launch.command}`:hideSecretTail(redactSecrets(entry.log,secrets),secrets).slice(-logSize).trim()||'The process stopped or did not answer.';
   throw new StartError(redactSecrets(reason,secrets));
  });
  entry.ready.catch(()=>{});
  this.entries.set(id,entry);return entry;
 }
}
function waitFor<T>(promise:Promise<T>,signal:AbortSignal):Promise<T>{
 return new Promise((resolve,reject)=>{
  const abort=()=>reject(new Error('upstream_cancelled'));if(signal.aborted)return abort();
  signal.addEventListener('abort',abort,{once:true});promise.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
 });
}
