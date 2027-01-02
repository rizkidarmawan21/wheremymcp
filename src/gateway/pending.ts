import type {Hub} from '../core.js';
import {setChatConfirm} from './chat-confirm.js';
import {setWritePolicy} from './write-policy.js';

// Blocked calls that wait for the owner. Memory only: a restart forgets them and the next call asks again.
export type PendingRequest={id:string;key:string;clientId:string;toolId:string;argumentsHash:string;stamp:string;view:string;redacted:boolean;rejected:boolean;createdAt:number;expiresAt:number;chatClosed?:boolean};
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
 dropTools(toolIds:Set<string>):void{for(const entry of this.waiting())if(toolIds.has(entry.toolId))this.entries.delete(entry.key);}
 clearWaiting():void{for(const entry of this.waiting())this.entries.delete(entry.key);}
}
const stores=new WeakMap<object,PendingApprovals>();
export function pendingApprovals(hub:object):PendingApprovals{let store=stores.get(hub);if(!store){store=new PendingApprovals();stores.set(hub,store);}return store;}
/** For a replaced secret or a new sign-in: the same connection may now be another account. A token refresh does not call this. */
// Returns the names of the servers that were on allow and are back at approve.
export function forgetConnectionApprovals(hub:Hub,connectionId:string):string[]{
 const ids=hub.db.prepare('SELECT t.id FROM tool t JOIN upstream u ON u.id=t.upstream_id WHERE u.connection_id=?').pluck().all(connectionId) as string[];
 const remove=hub.db.prepare('DELETE FROM approval WHERE tool_id=? AND used_at IS NULL');for(const id of ids)remove.run(id);
 pendingApprovals(hub).dropTools(new Set(ids));
 for(const id of hub.db.prepare('SELECT id FROM upstream WHERE connection_id=?').pluck().all(connectionId) as string[])setChatConfirm(hub,id,false);
 // A new secret or sign-in may be another account, so its servers start at approve again, as after a rebind.
 const reset=hub.db.prepare("SELECT id,name FROM upstream WHERE connection_id=? AND (write_policy='allow' OR id IN (SELECT substr(key,15) FROM settings WHERE substr(key,1,14)='writes_direct:' AND value='true'))").all(connectionId) as {id:string;name:string}[];
 for(const server of reset){setWritePolicy(hub,server.id,'approve');hub.audit({principal:'owner',action:'upstream.write_policy',resource:server.id,detail:'approve'});}
 return reset.map(server=>server.name);
}

// The owner must see what they approve, so only a single token that reads as a credential is ever hidden: no spaces, no
// shell or path characters, and never the rest of a line or string. A missed secret is the lesser harm.
const hidden='[HIDDEN]';
const looksSecret=(value:string)=>/^[A-Za-z0-9._~+=-]{8,4096}$/.test(value)&&/[A-Za-z]/.test(value)&&/\d/.test(value)
 &&!/^[A-Z0-9]*_[A-Z0-9_]*$/.test(value)&&!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
// The name must end with the credential word: secretsToDelete and tokenId name targets.
const secretName=/(?:password|passwd|passphrase|pwd|secret|token|apikey|privatekey|accesskey|secretkey|credential|authorization|cookie|auth)$/;
const isSecretName=(name:string)=>secretName.test(name.toLowerCase().replace(/[^a-z0-9]/g,''));
// Variable names in `NAME=value` lines and in {name, value} pairs.
const secretVariable=/(?:secret|password|passwd|passphrase|pwd|token|key|auth|credential)s?$/i;
const knownTokens=/\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255}|sk-(?:[a-z0-9]{1,12}-){0,3}(?=[A-Za-z0-9_-]{0,200}\d)(?=[A-Za-z0-9_-]{0,200}[A-Z])[A-Za-z0-9_-]{32,255}|xox[abprs]-\d{6,20}-[A-Za-z0-9-]{10,255}|(?:umcp|wmm)_[A-Za-z0-9_-]{43}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{5,4096}\.[A-Za-z0-9_-]{5,8192}\.[A-Za-z0-9_-]{5,4096})(?![A-Za-z0-9_-])/g;
// Only a complete key: both markers and base64 lines of the standard widths.
const privateKey=/(-----BEGIN ([A-Z ]{0,40}PRIVATE KEY)-----)(?:\r?\n(?:[A-Za-z0-9+/]{64}|[A-Za-z0-9+/]{70}|[A-Za-z0-9+/]{76}))+(?:\r?\n[A-Za-z0-9+][A-Za-z0-9+/]{0,74}={0,2})?(\r?\n-----END \2-----)/g;
// Each has the text before the token in group 1 and the token in group 2.
const inContext=[
 /\b((?:Bearer|Basic|bearer|basic)[ \t]+)([A-Za-z0-9._~+=-]+)(?=[\s"',]|$)/g,
 /\b([a-z][a-z0-9+.-]{0,30}:\/\/[A-Za-z0-9._~%+-]{0,200}:)([A-Za-z0-9._~+=-]{1,500})(?=@[A-Za-z0-9[])/g,
 /([?&](?:access_token|refresh_token|token|api_?key|key|secret|password|signature)=)([A-Za-z0-9._~+=-]+)(?=[&#\s"']|$)/gi,
];
function redactText(text:string):string{
 let out=text.replace(privateKey,`$1\n${hidden}$3`).replace(knownTokens,hidden);
 for(const pattern of inContext)out=out.replace(pattern,(match,before:string,token:string)=>looksSecret(token)?before+hidden:match);
 return out.replace(/^([ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]{0,127})=(["']?))([A-Za-z0-9._~+=-]+)\3(?=[ \t\r]*$)/gm,(match,before:string,name:string,quote:string,token:string)=>secretVariable.test(name)&&looksSecret(token)?before+hidden+quote:match);
}
/** A copy of the arguments for the owner's screen, with credential tokens replaced. */
export function redactArguments(args:unknown):{value:unknown;redacted:boolean}{
 let redacted=false;
 const visit=(value:unknown,secret:boolean):unknown=>{
  if(typeof value==='string'){
   const text=secret&&looksSecret(value)?hidden:redactText(value);if(text!==value)redacted=true;return text;
  }
  if(Array.isArray(value))return value.map(item=>visit(item,false));
  if(!value||typeof value!=='object')return value;
  const entries=Object.entries(value);
  const namesSecret=entries.some(([key,item])=>/^(name|key)$/i.test(key)&&typeof item==='string'&&secretVariable.test(item));
  return Object.fromEntries(entries.map(([key,item])=>[key,visit(item,isSecretName(key)||(namesSecret&&/^value$/i.test(key)))]));
 };
 return {value:visit(args,false),redacted};
}
