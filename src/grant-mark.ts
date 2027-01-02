import type {Hub} from './core.js';

// A server whose endpoint or account a management client changed keeps no grants until the owner grants it again.
// The mark is a setting, so it needs no schema change and it survives a restart.
const prefix='grant_required:';
export const grantRequired=(hub:Hub,upstreamId:string):boolean=>hub.setting(prefix+upstreamId)==='true';
export function setGrantRequired(hub:Hub,upstreamId:string,on:boolean):void{
 if(on)hub.setSetting(prefix+upstreamId,'true');
 else hub.db.prepare('DELETE FROM settings WHERE key=?').run(prefix+upstreamId);
}
// Upstream IDs that a delegated grant must not touch. Used as a SQL subquery.
export const grantRequiredSql="SELECT substr(key,16) FROM settings WHERE substr(key,1,15)='grant_required:'";

// What management changed on a server, with the value before the change. The owner reads it on a request about that server.
export type ManagedChange={field:'name'|'URL'|'account';from:string;at:number};
const changesKey=(upstreamId:string)=>'managed_change:'+upstreamId;
export function managedChanges(hub:Hub,upstreamId:string):ManagedChange[]{return JSON.parse(hub.setting(changesKey(upstreamId))??'[]') as ManagedChange[];}
export function recordManagedChanges(hub:Hub,upstreamId:string,changes:Array<Omit<ManagedChange,'at'>>):void{
 // One entry per field, holding the value before management's first change of it, so the owner sees the original.
 const at=Date.now(),kept=managedChanges(hub,upstreamId);
 for(const change of changes)if(!kept.some(item=>item.field===change.field))kept.push({...change,at});
 hub.setSetting(changesKey(upstreamId),JSON.stringify(kept));
}
export function clearManagedChanges(hub:Hub,upstreamId:string):void{hub.db.prepare('DELETE FROM settings WHERE key=?').run(changesKey(upstreamId));}
