import fs from 'node:fs';
import path from 'node:path';
import { CaptionStyleSchema, ClipLayoutSchema, ClipPacingSchema } from '@agentapp/shared';
import type { VideoClipOrchestrator } from '../media/clipOrchestrator.js';
import type { ReferenceStyleReport } from '../media/styleAnalyzer.js';
import type { SkillsManager } from '../skills/manager.js';
import { isUserProvidedFile, type LocalVideoProvenance } from './localVideoTools.js';
import type { ToolHandler } from './registry.js';

/**
 * Long-term editing skill: measure the style of a reference video and keep it as a recipe in
 * the Short-form Editor skill, so later clips can be edited "like that video" without redoing
 * the analysis. Both tools only read video files the user gave / a tool found, and only write
 * inside that skill's recipes/ folder.
 */

export const EDITOR_SKILL_SLUG = 'short-form-editor';

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function recipeSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'recipe'
  );
}

/** Plain-language summary of a measurement, plus the recipe it suggests. */
export function describeReport(r: ReferenceStyleReport, fileLabel: string): string {
  const s = r.suggested;
  const layout =
    r.layout.kind === 'split_bar'
      ? `split: top panel 0-${Math.round(r.layout.barTop * 100)}%, white title bar ${Math.round(r.layout.barTop * 100)}-${Math.round(r.layout.barBottom * 100)}%, bottom panel below (= layout split_facecam)`
      : 'full frame (no title bar found; = layout center)';
  const lines = [
    `Reference style of ${fileLabel} (${r.width}x${r.height}, ${r.durationSec}s${r.analyzedSec < r.durationSec ? `, first ${r.analyzedSec}s measured` : ''}):`,
    `- Layout: ${layout}`,
    `- Cuts: ${r.cutTimes.length} (one every ${r.avgShotSec}s on average)${r.cutTimes.length ? ` at ${r.cutTimes.slice(0, 20).join(', ')}s` : ''}`,
    r.panelCuts ? `- Top panel changed ${r.panelCuts.top}x, bottom panel ${r.panelCuts.bottom}x${s.pacing.zoomRhythm.length ? ' (the top panel jumps with the cuts: a zoom change per jump cut)' : ''}` : '',
    `- White flashes: ${r.flashes.length ? r.flashes.join(', ') + 's' : 'none'}; motion-blur transitions: ${r.blurs.length ? r.blurs.join(', ') + 's' : 'none'}`,
    '- Not measurable from the pixels: afterimage/ghost blends, caption style, music. Ask the user or keep the recipe default for those.',
    '',
    `Suggested recipe: layout ${s.layout}, pacing ${JSON.stringify(s.pacing)}`,
    'Apply it with set_clip_style (layout + pacing, plus captionStyle/hookTitle you choose). Keep it for later with save_edit_recipe when the user likes the look.',
  ];
  return lines.filter(Boolean).join('\n');
}

export function buildEditStyleTools(deps: {
  video: VideoClipOrchestrator;
  skills: SkillsManager;
  provenance?: LocalVideoProvenance;
}): ToolHandler[] {
  const { video, skills, provenance } = deps;

  const analyzeTool: ToolHandler = {
    spec: {
      name: 'analyze_reference_style',
      description:
        'Measure the editing style of a reference video file ("tiru gaya video ini", "cek editan video ini"): layout (facecam/title bar/gameplay split), how fast it cuts, zoom per jump cut, flashes and blur transitions. Returns a ready pacing recipe for set_clip_style. Use a path the user gave, from a "📎 Video:" line, or from download_youtube_video / find_local_videos. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path of the reference video file' },
        },
        required: ['path'],
      },
    },
    textExample: '{"toolCall":{"name":"analyze_reference_style","path":"D:/Axon/data/media/downloads/abc/short.mp4"}}',
    async run(args, ctx) {
      const filePath = String(args.path ?? '').trim().replace(/^["']|["']$/g, '');
      if (!filePath) return { observation: 'analyze_reference_style needs a path.', isError: true };
      if (!isUserProvidedFile(ctx, filePath, provenance, video.getMediaDir())) {
        return {
          observation:
            'That path did not come from the user or from find_local_videos / download_youtube_video in this session, so it was not opened. Ask the user for the file, or find it with find_local_videos.',
          isError: true,
        };
      }
      const bins = ctx.capability?.binaries;
      if (bins && (!bins.ffmpeg || !bins.ffprobe)) {
        return { observation: 'ffmpeg/ffprobe is not available on this machine (winget install Gyan.FFmpeg).', isError: true };
      }
      const started = Date.now();
      try {
        const report = await video.analyzeReference(path.resolve(filePath));
        ctx.recordToolStep({
          signalId: ctx.signalId,
          stepName: 'chat_tool',
          status: 'success',
          inputObj: { tool: 'analyze_reference_style', file: path.basename(filePath) },
          outputObj: { cuts: report.cutTimes.length, layout: report.layout.kind, suggested: report.suggested },
          durationMs: Date.now() - started,
        });
        return { observation: describeReport(report, path.basename(filePath)) };
      } catch (err) {
        return { observation: `analyze_reference_style failed: ${errText(err)}`, isError: true };
      }
    },
  };

  const saveRecipeTool: ToolHandler = {
    spec: {
      name: 'save_edit_recipe',
      description:
        `Keep an editing look as a named recipe in the "${EDITOR_SKILL_SLUG}" skill (recipes/<name>.md), so it can be reused on any later video ("simpan gaya ini", "jadikan preset"). Only when the user wants to keep it. Saving the same name again updates it.`,
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Short recipe name, e.g. "GTA reaction short"' },
          whenToUse: { type: 'string', description: 'One line: what kind of video this recipe fits' },
          layout: { type: 'string', enum: ['center', 'split_facecam'] },
          captionStyle: { type: 'string', enum: ['word_pop', 'sentence', 'off'] },
          pacing: {
            type: 'object',
            description: 'Same fields as set_clip_style pacing',
            properties: {
              trimSilences: { type: 'boolean' },
              silenceGapSec: { type: 'number' },
              zoomRhythm: { type: 'array', items: { type: 'number' } },
              punchInZoom: { type: 'number' },
              jumpTransition: { type: 'string', enum: ['cut', 'zoom_ghost', 'flash', 'whip'] },
            },
          },
          notes: { type: 'string', description: 'Extra advice: title style, music, where to put SFX (max 800 chars)' },
          learnedFrom: { type: 'string', description: 'Reference video name or link, if any' },
        },
        required: ['name', 'pacing'],
      },
    },
    textExample: '{"toolCall":{"name":"save_edit_recipe","name":"GTA reaction short","layout":"split_facecam","captionStyle":"word_pop","pacing":{"trimSilences":true,"zoomRhythm":[1.08,1.22],"punchInZoom":1.32,"jumpTransition":"zoom_ghost"}}}',
    async run(args) {
      const name = String(args.name ?? '').trim().slice(0, 60);
      if (!name) return { observation: 'save_edit_recipe needs a name.', isError: true };
      const skill = skills.getSkill(EDITOR_SKILL_SLUG);
      if (!skill) {
        return {
          observation: `The "${EDITOR_SKILL_SLUG}" skill is not installed, so there is nowhere to keep recipes. The user can add it back in Settings -> Skills.`,
          isError: true,
        };
      }
      const pacingRaw = (args.pacing && typeof args.pacing === 'object' ? args.pacing : {}) as Record<string, unknown>;
      if (pacingRaw.punchInZoom !== undefined && (pacingRaw.punchInZoom === null || Number(pacingRaw.punchInZoom) < 1)) pacingRaw.punchInZoom = null;
      const pacing = ClipPacingSchema.safeParse(pacingRaw);
      if (!pacing.success) {
        const issue = pacing.error.issues[0];
        return { observation: `Invalid pacing ${issue.path.join('.')}: ${issue.message}`, isError: true };
      }
      const layout = ClipLayoutSchema.safeParse(args.layout);
      const caption = CaptionStyleSchema.safeParse(args.captionStyle);
      const look: Record<string, unknown> = {};
      if (layout.success) look.layout = layout.data;
      if (caption.success) look.captionStyle = caption.data;
      look.pacing = pacing.data;
      const oneLine = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
      const slug = recipeSlug(name);
      const body = [
        `# Recipe: ${name}`,
        '',
        oneLine(args.whenToUse, 200) ? `Use for: ${oneLine(args.whenToUse, 200)}` : '',
        '',
        'Apply with set_clip_style (add hookTitle/hookHighlight per clip; split_facecam also needs facecam):',
        '```json',
        JSON.stringify(look, null, 2),
        '```',
        oneLine(args.notes, 800) ? `\nNotes: ${oneLine(args.notes, 800)}` : '',
        oneLine(args.learnedFrom, 200) ? `\nLearned from: ${oneLine(args.learnedFrom, 200)}` : '',
        `\nSaved: ${new Date().toISOString().slice(0, 10)}`,
        '',
      ]
        .filter((l, i, a) => !(l === '' && a[i - 1] === ''))
        .join('\n');
      try {
        const dir = path.join(skills.getSkillsDir(), EDITOR_SKILL_SLUG, 'recipes');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${slug}.md`);
        const existed = fs.existsSync(file);
        fs.writeFileSync(file, body, 'utf8');
        return {
          observation: `${existed ? 'Updated' : 'Saved'} recipe "${name}" as ${EDITOR_SKILL_SLUG}/recipes/${slug}.md. Load it later with use_skill {"slug":"${EDITOR_SKILL_SLUG}","file":"recipes/${slug}.md"}.`,
        };
      } catch (err) {
        return { observation: `save_edit_recipe failed: ${errText(err)}`, isError: true };
      }
    },
  };

  return [analyzeTool, saveRecipeTool];
}
