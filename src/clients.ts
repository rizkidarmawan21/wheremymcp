export const clientKinds=['codex','claude','cursor','gemini','hermes','opencode','pi','other'] as const;
export type ClientKind=typeof clientKinds[number];

const json=(value:unknown)=>JSON.stringify(value,null,2);
/** One POSIX shell word; bash and zsh read it back unchanged. */
export const shellWord=(value:string)=>/^[A-Za-z0-9_./:-]+$/.test(value)?value:`'${value.replaceAll("'",`'\\''`)}'`;

/** Hermes reads its header token from a variable named after the server. */
const tokenVariable=(kind:ClientKind)=>kind==='hermes'?'MCP_WHEREMYMCP_API_KEY':'WHEREMYMCP_TOKEN';

const geminiWarning='Warning: if you later run gemini mcp add or gemini mcp remove for any server while WHEREMYMCP_TOKEN is set, Gemini CLI writes the token itself into ~/.gemini/settings.json. Run unset WHEREMYMCP_TOKEN in that shell first. An export line in your shell profile sets the variable in every new shell, so unset it each time.';

/** Steps for bash or zsh. None of them contains the token. */
export interface ClientCommand{setToken:string;persist:string;run:string;runNote:string|null;check:string;checkNote:string|null;reload:string}

const profile=(variable:string)=>`To keep it, open ~/.bashrc (bash) or ~/.zshrc (zsh) in an editor and add the line export ${variable}='…' with your token between the quotes. Typed in an editor, it does not reach the shell history. The file then holds the token as plain text, so keep it private.`;

function clientCommand(kind:ClientKind,url:string):ClientCommand|null{
 const variable=tokenVariable(kind),name=shellWord('wheremymcp'),address=shellWord(url);
 const steps=(run:string,check:string,reload:string,more:Partial<ClientCommand>={}):ClientCommand=>({setToken:`read -rs ${variable} && export ${variable}`,persist:profile(variable),run,runNote:null,check,checkNote:null,reload,...more});
 switch(kind){
  case 'claude':return steps(`claude mcp add --transport http --scope user ${name} ${address} --header ${shellWord('Authorization: Bearer ${WHEREMYMCP_TOKEN}')}`,'claude mcp list',
   'Quit any running Claude Code session and start it again from a shell that has the variable.',{runNote:`If it says the server already exists, run claude mcp remove --scope user ${name} first.`});
  case 'codex':return steps(`codex mcp add ${name} --url ${address} --bearer-token-env-var WHEREMYMCP_TOKEN`,'codex mcp list',
   'Quit any running Codex session and start it again from a shell that has the variable.',{checkNote:'This lists the entry without connecting. In a Codex session, /mcp shows the connection.'});
  case 'gemini':return steps(`gemini mcp add --scope user --transport http --header ${shellWord('Authorization: Bearer ${WHEREMYMCP_TOKEN}')} ${name} ${address}`,'gemini mcp list',
   'Quit any running Gemini CLI session and start it again from a shell that has the variable.',{checkNote:'Run it in a trusted folder. Gemini CLI shows the server as Disabled elsewhere.',
    runNote:geminiWarning});
  case 'hermes':return steps(`: "\${MCP_WHEREMYMCP_API_KEY:?set the token first}" && hermes mcp add ${name} --url ${address} --auth header`,`hermes mcp test ${name}`,
   'Restart Hermes, and its gateway if you run one, so they start with the variable.',{
    persist:'To keep it, open ~/.hermes/.env in an editor and add the line MCP_WHEREMYMCP_API_KEY=… with your token. Typed in an editor, it does not reach the shell history. The file then holds the token as plain text, so keep it private.',
    runNote:'Answer Y when it asks if the server needs authentication, then choose the tools. It stores the variable name, not the token.'});
  case 'opencode':return steps(`opencode mcp add ${name} --url ${address} --header ${shellWord('Authorization=Bearer {env:WHEREMYMCP_TOKEN}')}`,'opencode mcp list',
   'Quit any running OpenCode session and start it again from a shell that has the variable.',{runNote:'This is the OpenCode 1.x command, which saves to your global configuration.'});
  case 'pi':return steps(`pi mcp add ${name} --url ${address} --bearer-token-env-var WHEREMYMCP_TOKEN`,'pi mcp list',
   'Quit any running Pi session and start it again from a shell that has the variable.');
  default:return null;
 }
}

const noCommand:Partial<Record<ClientKind,string>>={
 cursor:'Cursor has no command for adding a server, so use the configuration file.',
 other:'There is no standard command for other clients, so use these details in their configuration.',
};

export function clientConfig(kind:ClientKind,url:string):{snippet:string;path:string|null;instructions:string;command:ClientCommand|null;noCommand:string|null}{
 const variable=tokenVariable(kind);
 const bearer=(token:string)=>({Authorization:`Bearer ${token}`});
 const formats:Record<ClientKind,[string|null,string]>={
  codex:['~/.codex/config.toml',`[mcp_servers.wheremymcp]\nurl = ${JSON.stringify(url)}\nbearer_token_env_var = "WHEREMYMCP_TOKEN"`],
  claude:['.mcp.json',json({mcpServers:{wheremymcp:{type:'http',url,headers:bearer('${WHEREMYMCP_TOKEN}')}}})],
  cursor:['~/.cursor/mcp.json',json({mcpServers:{wheremymcp:{url,headers:bearer('${env:WHEREMYMCP_TOKEN}')}}})],
  gemini:['~/.gemini/settings.json',json({mcpServers:{wheremymcp:{httpUrl:url,headers:bearer('${WHEREMYMCP_TOKEN}')}}})],
  hermes:['~/.hermes/config.yaml',`mcp_servers:\n  wheremymcp:\n    url: ${JSON.stringify(url)}\n    headers:\n      Authorization: "Bearer \${${variable}}"`],
  opencode:['~/.config/opencode/opencode.json',json({$schema:'https://opencode.ai/config.json',mcp:{servers:{wheremymcp:{type:'remote',url,oauth:false,headers:bearer('{env:WHEREMYMCP_TOKEN}')}}}})],
  pi:['~/.pi/agent/mcp.json',json({mcpServers:{wheremymcp:{url,headers:bearer('${WHEREMYMCP_TOKEN}')}}})],
  other:[null,json({url,authorization_env:'WHEREMYMCP_TOKEN'})],
 };
 const [path,snippet]=formats[kind];
 const environment=`Set ${variable} in the client environment using the token shown at creation or rotation. Restart or reload MCP configuration.`;
 return {snippet,path,instructions:environment+(kind==='other'?' This output is transport guidance, not a native config.':' Compatibility with your installed client version must be verified.')+(kind==='gemini'?` ${geminiWarning}`:''),command:clientCommand(kind,url),noCommand:noCommand[kind]??null};
}
