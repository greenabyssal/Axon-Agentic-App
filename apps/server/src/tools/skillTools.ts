import type { SkillRecord } from '@agentapp/shared';
import type { SkillsManager } from '../skills/manager.js';
import type { ToolHandler } from './registry.js';

/**
 * Skills on demand (like Claude Code): the chat prompt only lists skill names and descriptions,
 * and the model loads a skill's full SKILL.md with use_skill when a task matches. The user can
 * run one directly with /<slug>.
 */

/** Full skill text handed to the model, plus the extra files it can load next. */
export function renderSkillForModel(skills: SkillsManager, skill: SkillRecord): string {
  let files: string[] = [];
  try {
    files = skills.listSkillFiles(skill.slug);
  } catch {
    files = [];
  }
  const filesLine =
    files.length > 0
      ? `\nOther files in this skill (load one with use_skill {"slug":"${skill.slug}","file":"<path>"}): ${files.join(', ')}`
      : '';
  return `<skill slug="${skill.slug}" name="${skill.name}">
${skill.body}
</skill>${filesLine}`;
}

function enabledList(skills: SkillsManager): string {
  return (
    skills
      .listSkills()
      .filter((s) => s.enabled)
      .map((s) => s.slug)
      .join(', ') || '(none)'
  );
}

export function buildSkillTools(skills: SkillsManager): ToolHandler[] {
  const useSkill: ToolHandler = {
    spec: {
      name: 'use_skill',
      description:
        'Load the full instructions of one installed skill (SKILL.md) by its slug from "Available Skills", or one extra file inside that skill with `file`. Call it before doing a task a skill matches, then follow what it says. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: 'Skill slug, e.g. "youtube-viral-clipper"' },
          file: { type: 'string', description: 'Optional relative path of an extra file listed by a previous use_skill call' },
        },
        required: ['slug'],
      },
    },
    textExample: '{"toolCall":{"name":"use_skill","slug":"youtube-viral-clipper"}}',
    async run(args, ctx) {
      const slug = String(args.slug ?? '').trim().replace(/^\//, '').toLowerCase();
      const file = typeof args.file === 'string' ? args.file.trim() : '';
      const skill = skills.getSkill(slug);
      if (!skill) {
        return {
          observation: `No skill "${slug}" is installed. Enabled skills: ${enabledList(skills)}.`,
          isError: true,
        };
      }
      if (!skill.enabled) {
        return {
          observation: `Skill "${slug}" is installed but disabled. The user can enable it in Settings -> Skills.`,
          isError: true,
        };
      }
      const started = Date.now();
      if (file) {
        try {
          const text = skills.readSkillFile(slug, file);
          ctx.recordToolStep({
            signalId: ctx.signalId,
            stepName: 'skill_use',
            status: 'success',
            inputObj: { slug, file },
            outputObj: { chars: text.length },
            durationMs: Date.now() - started,
          });
          return { observation: `<skill_file slug="${slug}" path="${file}">\n${text}\n</skill_file>` };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { observation: `Cannot load "${file}" from skill "${slug}": ${msg}`, isError: true };
        }
      }
      ctx.recordToolStep({
        signalId: ctx.signalId,
        stepName: 'skill_use',
        status: 'success',
        inputObj: { slug },
        outputObj: { name: skill.name },
        durationMs: Date.now() - started,
      });
      return {
        observation: `${renderSkillForModel(skills, skill)}\n\nFollow these skill instructions for the user's current request.`,
      };
    },
  };
  return [useSkill];
}

export type SlashSkillInvocation =
  | { kind: 'skill'; skill: SkillRecord; args: string }
  | { kind: 'disabled'; slug: string }
  | { kind: 'unknown'; slug: string };

/**
 * "/slug rest of message" -> the skill to run. Returns null for anything that is not a
 * slash command (normal text, or a path like /usr/bin).
 */
export function parseSlashSkill(skills: SkillsManager, message: string): SlashSkillInvocation | null {
  const m = /^\/([a-z0-9][a-z0-9-]{0,63})(?:\s+([\s\S]*))?$/i.exec(message.trim());
  if (!m) return null;
  const slug = m[1].toLowerCase();
  const skill = skills.getSkill(slug);
  if (!skill) return { kind: 'unknown', slug };
  if (!skill.enabled) return { kind: 'disabled', slug };
  return { kind: 'skill', skill, args: (m[2] ?? '').trim() };
}
