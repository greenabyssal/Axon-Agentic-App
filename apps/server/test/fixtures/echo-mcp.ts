// Tiny stdio MCP server used by mcp.test.ts.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'echo-fixture', version: '1.0.0' });

server.registerTool(
  'echo',
  {
    description: 'Echo the given text back',
    inputSchema: { text: z.string() },
    annotations: { readOnlyHint: true },
  },
  async ({ text }) => ({
    content: [{ type: 'text', text: `echo:${text} secret=${process.env.ECHO_SECRET ?? 'none'}` }],
  })
);

server.registerTool(
  'crash',
  { description: 'Exit the server process immediately' },
  async () => {
    process.exit(1);
  }
);

await server.connect(new StdioServerTransport());
