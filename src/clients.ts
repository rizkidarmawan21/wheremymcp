export const clientKinds=['codex','claude','cursor','gemini','hermes','opencode','pi','other'] as const;
export type ClientKind=typeof clientKinds[number];

const json=(value:unknown)=>JSON.stringify(value,null,2);
const environment='Set WHEREMYMCP_TOKEN in the client environment using the token shown at creation or rotation. Restart or reload MCP configuration.';

export function clientConfig(kind:ClientKind,url:string):{snippet:string;path:string|null;instructions:string}{
 const bearer=(token:string)=>({Authorization:`Bearer ${token}`});
 const formats:Record<ClientKind,[string|null,string]>={
  codex:['~/.codex/config.toml',`[mcp_servers.wheremymcp]\nurl = ${JSON.stringify(url)}\nbearer_token_env_var = "WHEREMYMCP_TOKEN"`],
  claude:['.mcp.json',json({mcpServers:{wheremymcp:{type:'http',url,headers:bearer('${WHEREMYMCP_TOKEN}')}}})],
  cursor:['~/.cursor/mcp.json',json({mcpServers:{wheremymcp:{url,headers:bearer('${env:WHEREMYMCP_TOKEN}')}}})],
  gemini:['~/.gemini/settings.json',json({mcpServers:{wheremymcp:{httpUrl:url,headers:bearer('${WHEREMYMCP_TOKEN}')}}})],
  hermes:['~/.hermes/config.yaml',`mcp_servers:\n  wheremymcp:\n    url: ${JSON.stringify(url)}\n    headers:\n      Authorization: "Bearer \${WHEREMYMCP_TOKEN}"`],
  opencode:['~/.config/opencode/opencode.json',json({$schema:'https://opencode.ai/config.json',mcp:{servers:{wheremymcp:{type:'remote',url,oauth:false,headers:bearer('{env:WHEREMYMCP_TOKEN}')}}}})],
  pi:['~/.pi/agent/mcp.json',json({mcpServers:{wheremymcp:{url,headers:bearer('${WHEREMYMCP_TOKEN}')}}})],
  other:[null,json({url,authorization_env:'WHEREMYMCP_TOKEN'})],
 };
 const [path,snippet]=formats[kind];
 return {snippet,path,instructions:environment+(kind==='other'?' This output is transport guidance, not a native config.':' Compatibility with your installed client version must be verified.')};
}
