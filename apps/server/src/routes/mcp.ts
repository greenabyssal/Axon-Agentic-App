import type { FastifyInstance } from 'fastify';
import { McpServerInputSchema, McpToolSettingsInputSchema } from '@agentapp/shared';
import type { AppDatabase } from '../storage/db.js';
import type { SecretVault } from '../storage/vault.js';
import type { McpManager } from '../mcp/manager.js';

/**
 * MCP server management. Adding or editing a server means running a program on this machine,
 * so these routes are only reachable from the local UI (Host/Origin check + session token on
 * every mutating request, see security.ts). The model can never call them.
 */
export async function registerMcpRoutes(
  app: FastifyInstance,
  deps: { db: AppDatabase; vault: SecretVault; manager: McpManager }
): Promise<void> {
  const { db, vault, manager } = deps;

  const withStatus = (id: string) => {
    const server = db.getMcpServer(id);
    return server ? { ...server, status: manager.status(id) } : null;
  };

  app.get('/api/mcp/servers', async () => {
    return db.listMcpServers().map((s) => ({ ...s, status: manager.status(s.id) }));
  });

  app.post('/api/mcp/servers', async (req, reply) => {
    const parsed = McpServerInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid MCP server' });
    }
    if (db.getMcpServerByName(parsed.data.name)) {
      return reply.code(409).send({ error: `An MCP server named "${parsed.data.name}" already exists.` });
    }
    const { env, ...rest } = parsed.data;
    const created = db.createMcpServer({ ...rest, envKeys: Object.keys(env ?? {}) });
    if (env && Object.keys(env).length > 0) vault.setMcpEnv(created.id, env);
    return reply.code(201).send(withStatus(created.id));
  });

  app.patch<{ Params: { id: string } }>('/api/mcp/servers/:id', async (req, reply) => {
    const existing = db.getMcpServer(req.params.id);
    if (!existing) return reply.code(404).send({ error: 'MCP server not found' });
    const parsed = McpServerInputSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid MCP server update' });
    }
    const { env, ...rest } = parsed.data;
    if (rest.name && rest.name !== existing.name && db.getMcpServerByName(rest.name)) {
      return reply.code(409).send({ error: `An MCP server named "${rest.name}" already exists.` });
    }
    const launchChanged =
      env !== undefined ||
      (rest.command !== undefined && rest.command !== existing.command) ||
      (rest.cwd !== undefined && rest.cwd !== existing.cwd) ||
      (rest.args !== undefined && JSON.stringify(rest.args) !== JSON.stringify(existing.args)) ||
      rest.enabled === false;
    if (env !== undefined) {
      // Empty value keeps the stored secret so the UI never has to echo it back.
      const current = vault.getMcpEnv(existing.id);
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(env)) next[k] = v === '' ? (current[k] ?? '') : v;
      vault.setMcpEnv(existing.id, next);
    }
    db.updateMcpServer(existing.id, {
      ...rest,
      ...(env !== undefined ? { envKeys: Object.keys(env) } : {}),
    });
    if (launchChanged) await manager.disconnect(existing.id);
    return withStatus(existing.id);
  });

  app.delete<{ Params: { id: string } }>('/api/mcp/servers/:id', async (req, reply) => {
    const existing = db.getMcpServer(req.params.id);
    if (!existing) return reply.code(404).send({ error: 'MCP server not found' });
    await manager.disconnect(existing.id);
    vault.deleteMcpEnv(existing.id);
    db.deleteMcpServer(existing.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/mcp/servers/:id/connect', async (req, reply) => {
    const existing = db.getMcpServer(req.params.id);
    if (!existing) return reply.code(404).send({ error: 'MCP server not found' });
    try {
      const tools = await manager.connect(existing.id);
      return { ...withStatus(existing.id), tools };
    } catch (err) {
      return reply.code(502).send({
        error: err instanceof Error ? err.message : String(err),
        status: manager.status(existing.id),
      });
    }
  });

  app.post<{ Params: { id: string } }>('/api/mcp/servers/:id/disconnect', async (req, reply) => {
    const existing = db.getMcpServer(req.params.id);
    if (!existing) return reply.code(404).send({ error: 'MCP server not found' });
    await manager.disconnect(existing.id);
    return withStatus(existing.id);
  });

  app.put<{ Params: { id: string } }>('/api/mcp/servers/:id/tools', async (req, reply) => {
    const existing = db.getMcpServer(req.params.id);
    if (!existing) return reply.code(404).send({ error: 'MCP server not found' });
    const parsed = McpToolSettingsInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid tool settings' });
    }
    db.updateMcpServer(existing.id, parsed.data);
    return withStatus(existing.id);
  });
}
