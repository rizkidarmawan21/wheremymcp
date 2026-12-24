// Blocked calls that wait for the owner. Memory only: a restart forgets them and the next call asks again.
export type PendingRequest={id:string;key:string;clientId:string;toolId:string;argumentsHash:string;stamp:string;view:string;redacted:boolean;rejected:boolean;createdAt:number;expiresAt:number};
export const pendingLifetime=10*60_000;
// Rejected requests stay in their slot until they expire, so an agent that varies the arguments cannot keep refilling the page.
export const pendingPerClient=10,pendingTotal=50;
// The owner sees every character of what they approve, so larger calls are not offered for one-click approval.
export const pendingMaxBytes=16_384;

export class PendingApprovals{
 private readonly entries=new Map<string,PendingRequest>();
 private live():PendingRequest[]{const now=Date.now();for(const[key,entry]of this.entries)if(entry.expiresAt<=now)this.entries.delete(key);return [...this.entries.values()];}
 find(key:string):PendingRequest|undefined{this.live();return this.entries.get(key);}
 byId(id:string):PendingRequest|undefined{return this.live().find(entry=>entry.id===id&&!entry.rejected);}
 waiting():PendingRequest[]{return this.live().filter(entry=>!entry.rejected);}
 /** False when the client or the gateway already holds as many requests as allowed. */
 add(entry:PendingRequest):boolean{
  const held=this.live();
  if(held.length>=pendingTotal||held.filter(item=>item.clientId===entry.clientId).length>=pendingPerClient)return false;
  this.entries.set(entry.key,entry);return true;
 }
 remove(key:string):void{this.entries.delete(key);}
 clearWaiting():void{for(const entry of this.waiting())this.entries.delete(entry.key);}
}
const stores=new WeakMap<object,PendingApprovals>();
export function pendingApprovals(hub:object):PendingApprovals{let store=stores.get(hub);if(!store){store=new PendingApprovals();stores.set(hub,store);}return store;}

const hidden='[HIDDEN]';
// Argument names, without separators, whose values are credentials. Names that only point at one, such as tokenId, stay readable.
const secretName=/secret|passw|passphrase|pwd$|token(?!s)|apikey|privatekey|accesskey|credential|authorization|cookie|^auth$/;
const referenceName=/(id|ids|name|names|url|uri|type|path|file|count|limit)$/;
const isSecretName=(name:string)=>{const flat=name.toLowerCase().replace(/[^a-z0-9]/g,'');return secretName.test(flat)&&!referenceName.test(flat);};
// Variable names in `NAME=value` lines and in {name, value} pairs.
const secretVariable=/secret|passw|passphrase|pwd|token|key|auth|credential/i;
const patterns:[RegExp,string][]=[
 [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g,hidden],
 [/\b([a-z][a-z0-9+.-]{0,30}:\/\/[^/\s:@]{0,200}:)[^/\s@]{1,500}@/gi,`$1${hidden}@`],
 [/\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi,`$1 ${hidden}`],
 [/([?&](?:access_token|refresh_token|token|api_?key|key|secret|password|signature)=)[^&\s"']+/gi,`$1${hidden}`],
 [/\b(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-|umcp_|wmm_|AKIA)[A-Za-z0-9_-]{10,}/g,hidden],
 [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,hidden],
];
function redactText(text:string):string{
 let out=text;for(const[pattern,replacement]of patterns)out=out.replace(pattern,replacement);
 return out.replace(/^([ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]{0,127})[ \t]*=[ \t]*)(.+)$/gm,(line,start:string,name:string)=>secretVariable.test(name)?start+hidden:line);
}
/** A copy of the arguments for the owner's screen, with credential-looking values replaced. */
export function redactArguments(args:unknown):{value:unknown;redacted:boolean}{
 let redacted=false;
 const visit=(value:unknown,secret:boolean):unknown=>{
  if(typeof value==='string'||typeof value==='number'){
   if(secret&&value!==''){redacted=true;return hidden;}
   if(typeof value==='number')return value;
   const text=redactText(value);if(text!==value)redacted=true;return text;
  }
  if(Array.isArray(value))return value.map(item=>visit(item,secret));
  if(!value||typeof value!=='object')return value;
  const entries=Object.entries(value);
  const namesSecret=entries.some(([key,item])=>/^(name|key)$/i.test(key)&&typeof item==='string'&&secretVariable.test(item));
  return Object.fromEntries(entries.map(([key,item])=>[key,visit(item,secret||isSecretName(key)||(namesSecret&&/^value$/i.test(key)))]));
 };
 return {value:visit(args,false),redacted};
}
