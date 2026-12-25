import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {auditRowsManagement,type Hub} from '../core.js';

// "Confirm deletes in chat": the client program shows the question and reports the answer. The gateway cannot check
// that a person gave it, so the switch is off unless the owner turns it on for a server.
const settingKey=(upstreamId:string)=>'chat_confirm:'+upstreamId;
export const chatConfirmOn=(hub:Hub,upstreamId:string):boolean=>hub.setting(settingKey(upstreamId))==='true';
export function setChatConfirm(hub:Hub,upstreamId:string,on:boolean):void{
 if(on){hub.setSetting(settingKey(upstreamId),'true');return;}
 hub.db.prepare('DELETE FROM settings WHERE key=?').run(settingKey(upstreamId));
 chatQuestions(hub).dropTools(new Set(hub.db.prepare('SELECT id FROM tool WHERE upstream_id=?').pluck().all(upstreamId) as string[]));
}

// Whoever holds a client token can answer a question about that client's calls. So only a token the owner issued is
// asked about: not one a management client created or rotated, and not one whose issuer is not on record. The mark
// holds the token hash, so it does not carry over to any later token.
const ownerKey=(clientId:string)=>'owner_token:'+clientId;
// A mark the owner gave to a token issued before the mark existed. It holds the same hash as the mark.
const acceptedKey=(clientId:string)=>'owner_token_accepted:'+clientId;
// The hash of a token a management client created or rotated. The owner cannot accept such a token.
const delegatedKey=(clientId:string)=>'delegated_token:'+clientId;
export function markClientToken(hub:Hub,clientId:string,tokenHash:string,byOwner:boolean):void{
 hub.db.prepare('DELETE FROM settings WHERE key IN (?,?,?)').run(ownerKey(clientId),acceptedKey(clientId),delegatedKey(clientId));
 if(byOwner)hub.setSetting(ownerKey(clientId),tokenHash);
 else hub.setSetting(delegatedKey(clientId),tokenHash);
}
export const ownerToken=(hub:Hub,clientId:string,tokenHash:string|undefined):boolean=>!!tokenHash&&hub.setting(ownerKey(clientId))===tokenHash;
// The version the owner sees and sends back when accepting. It is derived from the hash, so the hash stays on the server.
export const tokenVersion=(tokenHash:string):string=>createHash('sha256').update('chat-confirm-version:'+tokenHash).digest('base64url').slice(0,16);
export const acceptedToken=(hub:Hub,clientId:string,tokenHash:string|undefined):boolean=>!!tokenHash&&hub.setting(acceptedKey(clientId))===tokenHash;
export function acceptClientToken(hub:Hub,clientId:string,tokenHash:string):void{
 hub.setSetting(ownerKey(clientId),tokenHash);hub.setSetting(acceptedKey(clientId),tokenHash);
}
export type TokenOrigin='owner'|'management'|'unknown';
// Who issued the current token. A token from before the marker has no marker: the latest create or rotate row of the
// client says who issued it, and when no such row survives the origin is unknown.
// At its cap the management group of the audit log drops its oldest rows (core.ts prune). Then an older management rotate
// may be gone, so an owner row found behind it proves nothing.
export const managementBucketFull=(hub:Hub,cap:number=auditRowsManagement):boolean=>
 (hub.db.prepare("SELECT count(*) FROM (SELECT 1 FROM audit_event WHERE substr(principal,1,11)='management:' LIMIT ?)").pluck().get(cap) as number)>=cap;
export function tokenOrigin(hub:Hub,clientId:string,tokenHash:string,managementFull:boolean=managementBucketFull(hub)):TokenOrigin{
 if(hub.setting(delegatedKey(clientId))===tokenHash)return 'management';
 if(ownerToken(hub,clientId,tokenHash))return 'owner';
 const principal=hub.db.prepare("SELECT principal FROM audit_event WHERE resource=? AND action IN ('client.create','client.rotate') ORDER BY ts DESC,rowid DESC LIMIT 1").pluck().get(clientId) as string|undefined;
 if(principal===undefined)return 'unknown';
 if(principal.startsWith('management:'))return 'management';
 return managementFull?'unknown':'owner';
}
export function undoClientToken(hub:Hub,clientId:string):void{
 hub.db.prepare('DELETE FROM settings WHERE key IN (?,?)').run(ownerKey(clientId),acceptedKey(clientId));
 chatQuestions(hub).dropClient(clientId);
}

export const questionLifetime=10*60_000;
export const questionsPerClient=10,questionsTotal=50;
// Claude Code 2.1.358 shows three rows of a question and folds the rest away, and in a phone terminal of 40 columns it
// cuts a row off after 33 characters. So the whole question fits in three shorter rows, or the call goes to the
// Approvals page. The gateway breaks the rows itself.
export const rowWidth=32,maxRows=3;

export type Question={key:string;clientId:string;toolId:string;argumentsHash:string;stamp:string;expiresAt:number};

// Open questions, in memory only: a restart forgets them.
export class ChatQuestions{
 private readonly secret=randomBytes(32);
 private readonly entries=new Map<string,Question>();
 private sign(nonce:string,q:Question):Buffer{return createHmac('sha256',this.secret).update(JSON.stringify([nonce,q.clientId,q.toolId,q.argumentsHash,q.expiresAt])).digest();}
 private prune():void{const now=Date.now();for(const[nonce,q]of this.entries)if(q.expiresAt<=now)this.entries.delete(nonce);}
 /** The requestState for a new question, or undefined at a cap. A newer question replaces the older one for the same call. */
 issue(question:Question):string|undefined{
  this.prune();this.drop(question.key);
  const held=[...this.entries.values()];
  if(held.length>=questionsTotal||held.filter(q=>q.clientId===question.clientId).length>=questionsPerClient)return undefined;
  const nonce=randomBytes(32).toString('base64url');this.entries.set(nonce,question);
  return nonce+'.'+this.sign(nonce,question).toString('base64url');
 }
 /** The question behind a requestState, once. */
 take(state:unknown):Question|undefined{
  this.prune();
  if(typeof state!=='string'||state.length>200)return undefined;
  const [nonce='',mac='']=state.split('.'),question=this.entries.get(nonce);if(!question)return undefined;
  const expected=this.sign(nonce,question),given=Buffer.from(mac,'base64url');
  if(given.length!==expected.length||!timingSafeEqual(given,expected))return undefined;
  this.entries.delete(nonce);return question;
 }
 drop(key:string):void{for(const[nonce,q]of this.entries)if(q.key===key)this.entries.delete(nonce);}
 dropTools(toolIds:Set<string>):void{for(const[nonce,q]of this.entries)if(toolIds.has(q.toolId))this.entries.delete(nonce);}
 dropClient(clientId:string):void{for(const[nonce,q]of this.entries)if(q.clientId===clientId)this.entries.delete(nonce);}
 clear():void{this.entries.clear();}
}
const stores=new WeakMap<object,ChatQuestions>();
export function chatQuestions(hub:object):ChatQuestions{let store=stores.get(hub);if(!store){store=new ChatQuestions();stores.set(hub,store);}return store;}

// The same characters the review screens of the dashboard show as escapes.
const hiddenCharacters=/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const visible=(text:string)=>text.replace(hiddenCharacters,character=>`\\u{${character.codePointAt(0)!.toString(16).toUpperCase()}}`);
// Characters outside ASCII count as two columns, the most a terminal gives one.
function rows(text:string):string[]{
 const out=[''];let width=0;
 for(const character of text){
  const size=character.codePointAt(0)!<128?1:2;
  if(width+size>rowWidth){out.push('');width=0;}
  out[out.length-1]+=character;width+=size;
 }
 return out;
}
/** The dialog text, or undefined when it would not be shown whole. `args` is the JSON the Approvals page shows. */
export function questionText(server:string,tool:string,args:string):string|undefined{
 const all=[...rows(visible(`Delete: ${tool}`)),...rows(visible(`on ${JSON.stringify(server)} ${JSON.stringify(JSON.parse(args))}`))];
 return all.length<=maxRows?all.join('\n'):undefined;
}
