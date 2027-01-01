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
