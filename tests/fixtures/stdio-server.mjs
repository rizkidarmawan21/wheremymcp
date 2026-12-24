import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

// A server that is started by its command. FIXTURE_LOG records every start.
if (process.env.FIXTURE_LOG) appendFileSync(process.env.FIXTURE_LOG, `${process.pid}\n`);
if (process.argv.includes('--noisy')) {
  // Long output with the secret across the point where the log view is cut.
  process.stderr.write(`${'x'.repeat(100)}${process.env.API_TOKEN}${'z'.repeat(1990)}`);
  process.exit(1);
}
if (process.argv.includes('--broken')) {
  process.stderr.write(`Cannot log in with ${process.env.API_TOKEN}`);
  process.exit(1);
}
const inputSchema = { type: 'object', properties: { text: { type: 'string' } } };
const server = new Server({ name: 'stdio-fixture', version: '1' }, { capabilities: { tools: {} } });
server.setRequestHandler('tools/list', () => ({ tools: process.argv.includes('--many')
  ? Array.from({ length: 257 }, (_, i) => ({ name: `tool_${i}`, inputSchema }))
  : [
  { name: 'inspect', description: 'Show the process', inputSchema, annotations: { readOnlyHint: true } },
  { name: 'save_note', description: 'Save a note', inputSchema },
  { name: 'crash', description: 'Stop the process', inputSchema, annotations: { readOnlyHint: true } },
  ] }));
server.setRequestHandler('tools/call', request => {
  if (request.params.name === 'crash') process.exit(1);
  return { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: process.env, text: request.params.arguments?.text }) }] };
});
await server.connect(new StdioServerTransport());
