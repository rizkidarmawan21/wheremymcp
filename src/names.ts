import {createHash} from 'node:crypto';

// Clients prefix tools with `mcp__wheremymcp__` (17 characters) and OpenAI-style clients cap names at 64.
export const MAX_GATEWAY_NAME=47;
export const LEGACY_GATEWAY_NAME=/^u_[a-f0-9]{32}__[a-f0-9]{64}$/;

export function gatewayToolName(upstreamId:string,server:string,tool:string,taken:(name:string)=>boolean):string{
 const slug=server.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'_').slice(0,20).replace(/^_+|_+$/g,'')||'server';
 const plain=`${slug}__${tool.replace(/[^A-Za-z0-9_-]/g,'_')}`;
 // Built-in management tools own these prefixes.
 const base=/^(wheremymcp|unifymcp)_manage_/.test(plain)?`s_${plain}`:plain;
 if(base.length<=MAX_GATEWAY_NAME&&!taken(base))return base;
 for(let attempt=0;;attempt++){
  const suffix=createHash('sha256').update(`${upstreamId}\0${tool}${attempt?`\0${attempt}`:''}`).digest('hex').slice(0,6);
  const name=`${base.slice(0,MAX_GATEWAY_NAME-7)}_${suffix}`;if(!taken(name))return name;
 }
}
