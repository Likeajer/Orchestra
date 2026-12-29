// Dedicated stdio capability set. The server never exposes enrollment, approval or execution.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { callPeer, peerTools } from './contract.mjs';
import { failure } from './common.mjs';
import { collaboration } from './collab.mjs';
import { callLiveCollab, collabTools } from './collab-contract.mjs';

export async function stdio(store) {
  const server = new Server({ name: 'orchestra-peer', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => {
    try {
      store.enabled();
      return { tools: collaboration(store).available() ? [...peerTools, ...collabTools] : peerTools };
    } catch {
      return { tools: [] };
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    let result;
    try {
      const method = params.name.startsWith('orchestra_collab_') ? callLiveCollab : callPeer;
      result = await method(store, params.name, params.arguments ?? {});
    } catch (e) {
      result = failure(e);
    }
    return {
      isError: !result.ok,
      structuredContent: result,
      content: [{ type: 'text', text: JSON.stringify(result) }],
    };
  });
  await server.connect(new StdioServerTransport());
  await new Promise((done) => {
    process.stdin.once('end', done);
    process.stdin.once('close', done);
  });
  await server.close();
}
