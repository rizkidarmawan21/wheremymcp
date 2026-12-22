import {tmpdir} from 'node:os';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {z} from 'zod';

const text=(max:number)=>z.string().max(max).refine(value=>!value.includes('\0'));
const envName=z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
export const launchSchema=z.object({command:text(1024).trim().min(1),args:z.array(text(4096)).max(64),env:z.record(envName,text(8192)).refine(env=>Object.keys(env).length<=64)}).strict();
/** A command and its arguments run without a shell; `env` is added to a small set of safe inherited variables. */
export type Launch=z.infer<typeof launchSchema>;
export const isStdio=(url:string)=>url.startsWith('stdio://');
/** Values that must not reach a client; short ones, such as "true", would only garble answers. */
export const launchSecrets=(launch:Launch)=>Object.values(launch.env).filter(value=>value.length>=8);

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
 constructor(private readonly allowed:(id:string,sealed:string)=>boolean){this.timer=setInterval(()=>this.sweep(),1000);this.timer.unref();}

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
  transport.stderr!.on('data',(chunk:Buffer)=>{entry.log=(entry.log+chunk.toString('utf8')).slice(-logSize);});
  const forget=()=>{if(this.entries.get(id)===entry)this.entries.delete(id);};
  client.onclose=forget;
  entry.ready=client.connect(transport,{timeout:startTimeout}).then(()=>client,async error=>{
   forget();await client.close().catch(()=>{});
   const reason=(error as NodeJS.ErrnoException).code==='ENOENT'?`Command not found: ${launch.command}`:entry.log.trim()||'The process stopped or did not answer.';
   throw new StartError(launchSecrets(launch).reduce((message,secret)=>message.split(secret).join('[REDACTED]'),reason));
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
