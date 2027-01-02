import type {Hub} from '../core.js';

// Write policy per server (D-014, D-018). 'approve' asks for writes and deletes, 'allow' runs both at once, and
// 'deletes_only' runs writes at once but asks for deletes. 'deletes_only' is stored as write_policy 'approve' plus the
// setting writes_direct:<server>, so no schema change is needed. SQLite triggers in core.ts clear that setting on every
// reset path (endpoint, account, command, policy change, server or connection removal), so an old release cannot keep it.
export type WritePolicy='approve'|'deletes_only'|'allow';
const directKey=(upstreamId:string)=>'writes_direct:'+upstreamId;
// A tool the owner reviewed, with the metadata fingerprint it was reviewed at. Any change of metadata asks again.
const reviewKey=(toolId:string)=>'reviewed_tool:'+toolId;

export const writesDirect=(hub:Hub,upstreamId:string):boolean=>hub.setting(directKey(upstreamId))==='true';
export function writePolicyOf(hub:Hub,upstream:{id:string;write_policy:string}):WritePolicy{
 if(upstream.write_policy==='allow')return 'allow';
 return writesDirect(hub,upstream.id)?'deletes_only':'approve';
}
export function setWritePolicy(hub:Hub,upstreamId:string,policy:WritePolicy):void{
 hub.db.prepare('UPDATE upstream SET write_policy=? WHERE id=?').run(policy==='allow'?'allow':'approve',upstreamId);
 hub.setSetting(directKey(upstreamId),policy==='deletes_only'?'true':'false');
}
export const markReviewed=(hub:Hub,tool:{id:string;fingerprint:string}):void=>hub.setSetting(reviewKey(tool.id),tool.fingerprint);
export const reviewed=(hub:Hub,tool:{id:string;fingerprint:string}):boolean=>hub.setting(reviewKey(tool.id))===tool.fingerprint;
// The owner confirms the enabled tools of a server as they are now, when the owner sets the mode in the dashboard.
export function markEnabledReviewed(hub:Hub,upstreamId:string):void{
 for(const tool of hub.db.prepare('SELECT id,fingerprint FROM tool WHERE upstream_id=? AND enabled=1').all(upstreamId) as {id:string;fingerprint:string}[])markReviewed(hub,tool);
}

// Whether a call to this tool waits for the owner. Under 'deletes_only' a write runs only if the owner reviewed it;
// a write enabled by management (which is not review) asks.
export function needsApprovalFor(hub:Hub,tool:{id:string;risk:string;fingerprint:string},upstream:{id:string;write_policy:string}):boolean{
 if(tool.risk==='read'||upstream.write_policy==='allow')return false;
 if(!writesDirect(hub,upstream.id))return true;
 return tool.risk==='delete'||!reviewed(hub,tool);
}
