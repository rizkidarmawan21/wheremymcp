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
// Raising a tool's class keeps the grants of the profiles that had it: the grant's class follows the tool. Lowering moves
// nothing, so a grant of the higher class stops matching and the call is refused until the owner grants it again.
// Callers raise only for the owner; a delegated raise leaves the grants as they are, which also stops them matching.
const classes=['read','write','delete'];
export function moveGrants(hub:Hub,tool:{id:string;risk:string},risk:string):void{
 if(classes.indexOf(risk)<=classes.indexOf(tool.risk))return;
 hub.db.prepare('UPDATE profile_grant SET action_class=? WHERE tool_id=? AND action_class=?').run(risk,tool.id,tool.risk);
}
export const unmarkReviewed=(hub:Hub,toolId:string):void=>{hub.db.prepare('DELETE FROM settings WHERE key=?').run(reviewKey(toolId));};
// The owner's switch to deletes only marks the tools listed in that save, each at the fingerprint the owner saw. A tool
// that changed since, or is disabled, is not marked.
export function markListed(hub:Hub,upstreamId:string,listed:{id:string;fingerprint:string}[]):void{
 for(const item of listed){
  const tool=hub.db.prepare('SELECT id,fingerprint FROM tool WHERE id=? AND upstream_id=? AND enabled=1').get(item.id,upstreamId) as {id:string;fingerprint:string}|undefined;
  if(tool&&tool.fingerprint===item.fingerprint)markReviewed(hub,tool);
 }
}

// Whether a call to this tool waits for the owner. Under 'deletes_only' a write runs only if the owner reviewed it;
// a write enabled by management (which is not review) asks.
export function needsApprovalFor(hub:Hub,tool:{id:string;risk:string;fingerprint:string},upstream:{id:string;write_policy:string}):boolean{
 if(tool.risk==='read'||upstream.write_policy==='allow')return false;
 if(!writesDirect(hub,upstream.id))return true;
 return tool.risk==='delete'||!reviewed(hub,tool);
}
