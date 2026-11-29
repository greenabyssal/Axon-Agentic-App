import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SkillSourceSchema } from '@agentapp/shared';
import type { SkillsManager } from '../skills/manager.js';

const SaveSkillBodySchema = z.object({
  slug: z.string().min(1),
  rawMarkdown: z.string().min(1),
  source: SkillSourceSchema.optional(),
  enabled: z.boolean().optional(),
});

const PatchSkillBodySchema = z.object({
  enabled: z.boolean().optional(),
  rawMarkdown: z.string().min(1).optional(),
});

export async function registerSkillsRoutes(
  app: FastifyInstance,
  skillsManager: SkillsManager
): Promise<void> {
  app.get('/api/skills', async () => {
    return skillsManager.listSkills();
  });

  app.post('/api/skills', async (req, reply) => {
    try {
      if (req.isMultipart()) {
        const file = await req.file();
        if (!file) {
          return reply.code(400).send({ error: 'Missing markdown file' });
        }
        const buf = await file.toBuffer();
        const rawMarkdown = buf.toString('utf8');
        const baseName = file.filename.replace(/\.md$/i, '') || 'uploaded-skill';
        const slugField = file.fields?.slug;
        const rawSlug =
          slugField && 'value' in slugField && typeof slugField.value === 'string'
            ? slugField.value
            : baseName;
        const saved = skillsManager.saveSkill({
          slug: rawSlug.trim().toLowerCase(),
          rawMarkdown,
          source: 'imported',
          enabled: true,
        });
        return reply.code(201).send(saved);
      }

      const parsed = SaveSkillBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid skill' });
      }
      const saved = skillsManager.saveSkill(parsed.data);
      return reply.code(201).send(saved);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.patch<{ Params: { slug: string } }>('/api/skills/:slug', async (req, reply) => {
    const parsed = PatchSkillBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid update' });
    }
    try {
      const existing = skillsManager.listSkills().find((s) => s.slug === req.params.slug);
      if (!existing) {
        return reply.code(404).send({ error: 'Skill not found' });
      }
      if (parsed.data.rawMarkdown !== undefined) {
        return skillsManager.saveSkill({
          slug: req.params.slug,
          rawMarkdown: parsed.data.rawMarkdown,
          source: existing.source,
          enabled: parsed.data.enabled ?? existing.enabled,
        });
      }
      if (parsed.data.enabled !== undefined) {
        return skillsManager.setEnabled(req.params.slug, parsed.data.enabled);
      }
      return existing;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete<{ Params: { slug: string } }>('/api/skills/:slug', async (req, reply) => {
    try {
      const deleted = skillsManager.deleteSkill(req.params.slug);
      if (!deleted) return reply.code(404).send({ error: 'Skill not found' });
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/skills/import-url', async (req, reply) => {
    const parsed = z.object({ url: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Valid URL required' });
    }
    try {
      const saved = await skillsManager.importFromUrl(parsed.data.url);
      return reply.code(201).send(saved);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/skills/draft', async (req, reply) => {
    const parsed = z.object({ prompt: z.string().trim().min(3) }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Describe the skill you want the AI to draft' });
    }
    try {
      return await skillsManager.draftSkillWithAi(parsed.data.prompt);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
