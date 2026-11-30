import { z } from 'zod';

export const LlmProviderTypeSchema = z.enum([
  'openai-compatible',
  'anthropic',
  'google-gemini',
]);
export type LlmProviderType = z.infer<typeof LlmProviderTypeSchema>;

/** How the model is asked to call tools: provider-native function calling or the JSON-in-text protocol. */
export const LlmToolModeSchema = z.enum(['auto', 'native', 'text']);
export type LlmToolMode = z.infer<typeof LlmToolModeSchema>;

export const DEFAULT_ANALYSIS_SYSTEM_PROMPT = `You are Axon, a sharp local AI agent studio assistant.
Analyze the provided Telegram signal context and live Dexscreener market metrics.
Always start your very first line with exactly one verdict tag:
VERDICT: BULLISH
or
VERDICT: NEUTRAL
or
VERDICT: HIGH_RISK

Second line: one sentence with the single biggest reason for the verdict.

Then these short sections, max 3 bullets each, every bullet backed by a number from the context:
1. **Liquidity & Flow** (liquidity vs FDV, buy/sell ratio, volume trend, pair age)
2. **Red Flags** (thin liquidity, imbalanced flow, missing socials, hype-only shill)
3. **Watchpoints** (the exact levels/events that would confirm or invalidate the setup)

Keep the whole answer under 180 words. Never fabricate metrics not present in the context; if key data is missing, say which in one line.`;

export const LlmProfileInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    providerType: LlmProviderTypeSchema,
    baseUrl: z.string().trim().default(''),
    model: z.string().trim().min(1).max(120),
    apiKey: z.string().trim().optional(),
    systemPrompt: z.string().default(DEFAULT_ANALYSIS_SYSTEM_PROMPT),
    temperature: z.number().min(0).max(2).default(0.2),
    maxTokens: z.number().int().min(128).max(32768).default(1500),
    toolMode: LlmToolModeSchema.default('auto'),
    isActive: z.boolean().default(false),
  })
  .superRefine((val, ctx) => {
    if (val.providerType === 'openai-compatible' && !val.baseUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['baseUrl'],
        message: 'baseUrl is required for openai-compatible providers',
      });
      return;
    }
    if (val.baseUrl) {
      const parsed = z.string().url().safeParse(val.baseUrl);
      if (!parsed.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['baseUrl'],
          message: 'baseUrl must be a valid URL',
        });
      }
    }
  });
export type LlmProfileInput = z.infer<typeof LlmProfileInputSchema>;

export const LlmProfilePublicSchema = z.object({
  id: z.string(),
  name: z.string(),
  providerType: LlmProviderTypeSchema,
  baseUrl: z.string(),
  model: z.string(),
  systemPrompt: z.string(),
  temperature: z.number(),
  maxTokens: z.number(),
  toolMode: LlmToolModeSchema,
  isActive: z.boolean(),
  hasApiKey: z.boolean(),
  apiKeyPreview: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LlmProfilePublic = z.infer<typeof LlmProfilePublicSchema>;

export const FilterSettingsSchema = z.object({
  autoAnalyze: z.boolean().default(true),
  dedupeMinutes: z.number().int().min(0).max(1440).default(15),
  minLiquidityUsd: z.number().min(0).default(0),
  minVolume24hUsd: z.number().min(0).default(0),
  maxPairAgeHours: z.number().min(0).default(0),
});
export type FilterSettings = z.infer<typeof FilterSettingsSchema>;

export const TxnCountsSchema = z.object({
  buys: z.number(),
  sells: z.number(),
});

export const DexscreenerSnapshotSchema = z.object({
  chainId: z.string(),
  dexId: z.string(),
  pairAddress: z.string(),
  baseToken: z.object({
    name: z.string(),
    symbol: z.string(),
    address: z.string(),
  }),
  quoteToken: z.object({
    name: z.string(),
    symbol: z.string(),
    address: z.string(),
  }),
  priceUsd: z.string().nullable(),
  priceChange: z.object({
    m5: z.number().nullable(),
    h1: z.number().nullable(),
    h6: z.number().nullable(),
    h24: z.number().nullable(),
  }),
  liquidityUsd: z.number().nullable(),
  fdv: z.number().nullable(),
  marketCap: z.number().nullable(),
  volume: z.object({
    m5: z.number().nullable(),
    h1: z.number().nullable(),
    h24: z.number().nullable(),
  }),
  txns: z.object({
    m5: TxnCountsSchema.nullable(),
    h1: TxnCountsSchema.nullable(),
    h24: TxnCountsSchema.nullable(),
  }),
  pairCreatedAt: z.number().nullable(),
  url: z.string(),
  websites: z.array(z.string()),
  socials: z.array(z.object({ type: z.string(), url: z.string() })),
  pairCount: z.number().int().min(1),
  fetchedAt: z.string(),
});
export type DexscreenerSnapshot = z.infer<typeof DexscreenerSnapshotSchema>;

export const AgentTypeSchema = z.enum(['crypto', 'video_clip', 'chat']);
export type AgentType = z.infer<typeof AgentTypeSchema>;

export const VideoSourceTypeSchema = z.enum(['youtube', 'local_path', 'upload']);
export type VideoSourceType = z.infer<typeof VideoSourceTypeSchema>;

export const VideoAspectRatioSchema = z.enum(['9:16', 'original']);
export type VideoAspectRatio = z.infer<typeof VideoAspectRatioSchema>;

/** One spoken word with its own timing (YouTube auto-captions or Whisper word timestamps). */
export const TranscriptWordSchema = z.object({
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  text: z.string(),
});
export type TranscriptWord = z.infer<typeof TranscriptWordSchema>;

export const TranscriptSegmentSchema = z.object({
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  text: z.string(),
  /** Per-word timing when the source had it; word-by-word captions fall back to an even split. */
  words: z.array(TranscriptWordSchema).optional(),
});
export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;

export const SfxPresetSchema = z.enum([
  'click',
  'chime',
  'error',
  'whoosh',
  'riser',
  'impact',
  'coin',
  'ambient',
]);
export type SfxPreset = z.infer<typeof SfxPresetSchema>;

export const ClipAudioBgmPlanSchema = z.object({
  model: z.enum(['lyria-3-clip-preview', 'lyria-3.5']).default('lyria-3-clip-preview'),
  prompt: z.string().trim().min(1),
  targetLufs: z.number().min(-30).max(-6).default(-18),
});

export const ClipAudioSfxCueSchema = z.object({
  preset: SfxPresetSchema,
  atSec: z.number().min(0),
  durationSec: z.number().min(0.05).max(10).optional(),
});

export const ClipAudioPlanSchema = z.object({
  bgm: ClipAudioBgmPlanSchema.nullable().default(null),
  sfx: z.array(ClipAudioSfxCueSchema).default([]),
});
export type ClipAudioPlan = z.infer<typeof ClipAudioPlanSchema>;

export const MixClipAudioInputSchema = z.object({
  bgmPrompt: z.string().trim().max(500).optional(),
  bgmModel: z.enum(['lyria-3-clip-preview', 'lyria-3.5']).optional(),
  /** Music level relative to the clip's own audio, in dB (-8 = 8 dB under it). */
  bgmVolumeDb: z.number().min(-40).max(0).default(-8),
  duckVoice: z.boolean().default(true),
  includeBgm: z.boolean().default(true),
  includeSfx: z.boolean().default(true),
});
export type MixClipAudioInput = z.infer<typeof MixClipAudioInputSchema>;

/** A rectangle inside the SOURCE video, as fractions 0..1 of its width/height. */
export const ClipRectSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0.02).max(1),
  h: z.number().min(0.02).max(1),
});
export type ClipRect = z.infer<typeof ClipRectSchema>;

/** center = one crop of the source; split_facecam = facecam on top, title bar, gameplay below (always 9:16). */
export const ClipLayoutSchema = z.enum(['center', 'split_facecam']);
export type ClipLayout = z.infer<typeof ClipLayoutSchema>;

/**
 * word_pop = 1-3 big white words at a time; colorful = one word at a time in a heavy rounded font,
 * colors changing word to word, pop-in animation (gaming/reaction Shorts); sentence = classic
 * two-line subtitles; off = no captions.
 */
export const CaptionStyleSchema = z.enum(['word_pop', 'colorful', 'sentence', 'off']);
export type CaptionStyle = z.infer<typeof CaptionStyleSchema>;

/** Where captions sit: seam = on the edge between facecam/title and gameplay; middle; lower third. */
export const CaptionPositionSchema = z.enum(['auto', 'seam', 'middle', 'lower']);
export type CaptionPosition = z.infer<typeof CaptionPositionSchema>;

/** off = no emoji; auto = from the built-in keyword list (plus emojiWords); listed = only emojiWords. */
export const CaptionEmojiModeSchema = z.enum(['off', 'auto', 'listed']);
export type CaptionEmojiMode = z.infer<typeof CaptionEmojiModeSchema>;

export const CaptionEmojiWordSchema = z.object({
  /** Spoken word (or start of one) that triggers the emoji, e.g. "crocodile". */
  word: z.string().trim().min(1).max(40),
  /** One emoji from the bundled set, e.g. "🐊". */
  emoji: z.string().trim().min(1).max(16),
});
export type CaptionEmojiWord = z.infer<typeof CaptionEmojiWordSchema>;

/** Fine-tuning for burned-in captions; every field has a sensible default per caption style. */
export const CaptionOptionsSchema = z.object({
  /** Words shown at once; null = style default (colorful 1, word_pop 3). */
  maxWords: z.number().int().min(1).max(3).nullable().default(null),
  /** Word colors as #RRGGBB, used in turn (colorful); empty = white/yellow/cyan/green. */
  colors: z
    .array(z.string().regex(/^#[0-9a-fA-F]{6}$/))
    .max(6)
    .default([]),
  position: CaptionPositionSchema.default('auto'),
  /** Reaction words ("no", "what", "oh my god") bigger and in red/yellow. */
  emphasizeReactions: z.boolean().default(true),
  /** Emoji popping above/below the caption; null = auto for colorful, off for the other styles. */
  emojis: CaptionEmojiModeSchema.nullable().default(null),
  /** Extra word -> emoji pairs (they win over the built-in list). */
  emojiWords: z.array(CaptionEmojiWordSchema).max(20).default([]),
});
export type CaptionOptions = z.infer<typeof CaptionOptionsSchema>;

/**
 * How one piece of a clip starts: cut = hard cut; zoom_ghost = zoom pulse + afterimage + blur;
 * flash = white flash; whip = fast sideways slide with motion blur.
 */
export const ClipTransitionSchema = z.enum(['cut', 'zoom_ghost', 'flash', 'whip']);
export type ClipTransition = z.infer<typeof ClipTransitionSchema>;

/** One source range of a multi-piece clip (jump cuts); pieces play in list order. */
export const ClipCutSchema = z.object({
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  /** Punch-in for this piece (facecam panel in split_facecam, the whole crop in center); null = automatic. */
  zoom: z.number().min(1).max(3).nullable().default(null),
  /** Transition INTO this piece; null = automatic (see pacing.jumpTransition). */
  transition: ClipTransitionSchema.nullable().default(null),
});
export type ClipCut = z.infer<typeof ClipCutSchema>;

/** Automatic editing rhythm applied when rendering (a "recipe" from the Short-form Editor skill). */
export const ClipPacingSchema = z.object({
  /** Cut out pauses between words longer than silenceGapSec (jump cuts). */
  trimSilences: z.boolean().default(false),
  silenceGapSec: z.number().min(0.2).max(3).default(0.4),
  /** Zoom levels cycled piece by piece, e.g. [1.08, 1.22]; empty = keep one zoom. */
  zoomRhythm: z.array(z.number().min(1).max(3)).max(6).default([]),
  /** Extra punch-in on pieces with a reaction ("oh my gosh!", "no way"); null = off. */
  punchInZoom: z.number().min(1).max(3).nullable().default(null),
  /** Transition where the clip jumps to another part of the source (pauses removed by trimSilences are always hard cuts). */
  jumpTransition: ClipTransitionSchema.default('cut'),
});
export type ClipPacing = z.infer<typeof ClipPacingSchema>;

export const ClipStyleSchema = z.object({
  layout: ClipLayoutSchema.default('center'),
  /** Where the facecam sits in the source video (needed for split_facecam). */
  facecam: ClipRectSchema.nullable().default(null),
  /** Horizontal center of the main crop, 0 = left edge, 0.5 = middle, 1 = right edge. */
  focusX: z.number().min(0).max(1).default(0.5),
  /** Punch-in on the main crop; 1 = no zoom. */
  zoom: z.number().min(1).max(3).default(1),
  /** null = follow the job's "burn subtitles" switch with the sentence style. */
  captionStyle: CaptionStyleSchema.nullable().default(null),
  /** Caption colors, position, word count and emoji; null = defaults of the caption style. */
  captionOptions: CaptionOptionsSchema.nullable().default(null),
  /** Title text shown for the whole clip (title bar in split_facecam, top banner in center). */
  hookTitle: z.string().trim().max(120).nullable().default(null),
  /** Words of hookTitle drawn in the accent color. */
  hookHighlight: z.array(z.string().trim().min(1).max(40)).max(8).default([]),
  /** Automatic jump cuts / zoom rhythm / transitions; null = none. */
  pacing: ClipPacingSchema.nullable().default(null),
});
export type ClipStyle = z.infer<typeof ClipStyleSchema>;

export const VideoClipCandidateSchema = z.object({
  id: z.string(),
  title: z.string(),
  hookReason: z.string(),
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  score: z.number().min(0).max(100),
  status: z.enum(['suggested', 'rendering', 'ready', 'error']),
  outputFilename: z.string().nullable(),
  errorMessage: z.string().nullable(),
  audioPlan: ClipAudioPlanSchema.nullable().default(null),
  audioMixed: z.boolean().default(false),
  /** Editing style for the render; null/absent = plain crop + the job's subtitle switch. */
  style: ClipStyleSchema.nullable().optional(),
  /**
   * Several source ranges stitched in order (jump cuts, montage). null/absent = the single
   * range startSec-endSec. When set, startSec/endSec are the earliest start and latest end.
   */
  cuts: z.array(ClipCutSchema).max(40).nullable().optional(),
});
export type VideoClipCandidate = z.infer<typeof VideoClipCandidateSchema>;

export const VideoJobSnapshotSchema = z.object({
  sourceType: VideoSourceTypeSchema,
  sourceInput: z.string(),
  sourceVideoPath: z.string().nullable(),
  durationSec: z.number().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  aspectRatio: VideoAspectRatioSchema,
  burnSubtitles: z.boolean(),
  targetClipCount: z.number().int().min(1).max(10),
  minClipSec: z.number().int().min(5).max(300),
  maxClipSec: z.number().int().min(10).max(600),
  transcriptSource: z.enum(['youtube_subs', 'whisper_stt', 'manual_transcript', 'none']),
  transcriptSegments: z.array(TranscriptSegmentSchema),
  clips: z.array(VideoClipCandidateSchema),
  customPrompt: z.string().nullable().default(null),
  /** General Chat session that started this job via start_video_clip_job (null when started from the Clipper UI). */
  sourceChatId: z.string().nullable().optional(),
  /** Latest grid frame made by preview_frame (shown in the clip panel to locate the facecam). */
  previewFrame: z
    .object({ filename: z.string(), atSec: z.number().min(0) })
    .nullable()
    .optional(),
});
export type VideoJobSnapshot = z.infer<typeof VideoJobSnapshotSchema>;

export const VideoJobInputSchema = z.object({
  sourceType: VideoSourceTypeSchema,
  sourceInput: z.string().trim().min(1),
  title: z.string().trim().optional(),
  customPrompt: z.string().trim().max(2000).optional(),
  manualTranscript: z.string().optional(),
  aspectRatio: VideoAspectRatioSchema.default('9:16'),
  burnSubtitles: z.boolean().default(true),
  targetClipCount: z.number().int().min(1).max(10).default(3),
  minClipSec: z.number().int().min(5).max(300).default(20),
  maxClipSec: z.number().int().min(10).max(600).default(60),
});
export type VideoJobInput = z.infer<typeof VideoJobInputSchema>;

export const MediaSettingsSchema = z.object({
  sttBaseUrl: z.string().trim().default('https://api.openai.com/v1'),
  sttModel: z.string().trim().min(1).default('whisper-1'),
  sttApiKey: z.string().trim().optional(),
  geminiAudioKey: z.string().trim().optional(),
  ffmpegPath: z.string().trim().min(1).default('ffmpeg'),
  ffprobePath: z.string().trim().min(1).default('ffprobe'),
  ytDlpPath: z.string().trim().min(1).default('yt-dlp'),
});
export type MediaSettings = z.infer<typeof MediaSettingsSchema>;

export const BinaryStatusSchema = z.object({
  available: z.boolean(),
  path: z.string(),
  version: z.string().nullable(),
});
export type BinaryStatus = z.infer<typeof BinaryStatusSchema>;

export const WebSearchSettingsInputSchema = z.object({
  /** Empty string removes the saved key; omitted leaves it unchanged. */
  braveApiKey: z.string().trim().max(200).optional(),
  tavilyApiKey: z.string().trim().max(200).optional(),
});
export type WebSearchSettingsInput = z.infer<typeof WebSearchSettingsInputSchema>;

export const WebSearchSettingsPublicSchema = z.object({
  activeProvider: z.enum(['brave', 'tavily', 'duckduckgo']),
  braveKeyMasked: z.string().nullable(),
  tavilyKeyMasked: z.string().nullable(),
});
export type WebSearchSettingsPublic = z.infer<typeof WebSearchSettingsPublicSchema>;

export const MediaSettingsPublicSchema = z.object({
  sttBaseUrl: z.string(),
  sttModel: z.string(),
  ffmpegPath: z.string(),
  ffprobePath: z.string(),
  ytDlpPath: z.string(),
  hasSttApiKey: z.boolean(),
  sttApiKeyPreview: z.string().nullable(),
  hasGeminiAudioKey: z.boolean().default(false),
  geminiAudioKeyPreview: z.string().nullable().default(null),
  binaries: z.object({
    ffmpeg: BinaryStatusSchema,
    ffprobe: BinaryStatusSchema,
    ytDlp: BinaryStatusSchema,
  }),
});
export type MediaSettingsPublic = z.infer<typeof MediaSettingsPublicSchema>;

export const SignalSourceTypeSchema = z.enum(['telegram', 'manual', 'video', 'chat']);
export type SignalSourceType = z.infer<typeof SignalSourceTypeSchema>;

export const SignalStatusSchema = z.enum([
  'pending',
  'analyzing',
  'completed',
  'filtered_out',
  'error',
]);
export type SignalStatus = z.infer<typeof SignalStatusSchema>;

export const SignalVerdictSchema = z.enum([
  'BULLISH',
  'NEUTRAL',
  'HIGH_RISK',
  'UNKNOWN',
]);
export type SignalVerdict = z.infer<typeof SignalVerdictSchema>;

export const SignalRecordSchema = z.object({
  id: z.string(),
  agentType: AgentTypeSchema.default('crypto'),
  title: z.string().nullable().default(null),
  sourceType: SignalSourceTypeSchema,
  sourceChannelId: z.string().nullable(),
  sourceChannelName: z.string().nullable(),
  sourceMessageId: z.string().nullable(),
  rawText: z.string(),
  extractedAddress: z.string(),
  chainHint: z.string().nullable(),
  status: SignalStatusSchema,
  verdict: SignalVerdictSchema,
  dexscreener: DexscreenerSnapshotSchema.nullable(),
  videoJob: VideoJobSnapshotSchema.nullable().default(null),
  filterReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SignalRecord = z.infer<typeof SignalRecordSchema>;

export const ToolStepNameSchema = z.enum([
  'telegram_parse',
  'manual_input',
  'dexscreener_fetch',
  'prefilter_check',
  'llm_analyze',
  'yt_ingest',
  'local_probe',
  'subtitle_extract',
  'audio_transcribe',
  'llm_clip_detect',
  'ffmpeg_render',
  'audio_mix',
  'chat_tool',
  'github_skills',
  'terminal_cmd',
  'mcp_tool',
  'mcp_discover',
  'mcp_connect',
  'video_job',
  'skill_use',
  'web_search',
  'web_fetch',
  'audio_generate',
]);
export type ToolStepName = z.infer<typeof ToolStepNameSchema>;

export const ToolStepStatusSchema = z.enum([
  'running',
  'success',
  'error',
  'skipped',
]);
export type ToolStepStatus = z.infer<typeof ToolStepStatusSchema>;

export const ToolRunRecordSchema = z.object({
  id: z.string(),
  signalId: z.string(),
  stepName: ToolStepNameSchema,
  status: ToolStepStatusSchema,
  inputJson: z.string().nullable(),
  outputJson: z.string().nullable(),
  errorMessage: z.string().nullable(),
  durationMs: z.number().nullable(),
  createdAt: z.string(),
});
export type ToolRunRecord = z.infer<typeof ToolRunRecordSchema>;

export const ChatRoleSchema = z.enum(['user', 'assistant', 'system']);
export type ChatRole = z.infer<typeof ChatRoleSchema>;

export const ChatAttachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  sizeBytes: z.number().int().nonnegative(),
});
export type ChatAttachment = z.infer<typeof ChatAttachmentSchema>;

/** Images per message and per file (also enforced by the server). */
export const MAX_CHAT_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

export const ChatMessageRecordSchema = z.object({
  id: z.string(),
  signalId: z.string(),
  role: ChatRoleSchema,
  content: z.string(),
  modelUsed: z.string().nullable(),
  createdAt: z.string(),
  /** Images the user attached to this message. */
  attachments: z.array(ChatAttachmentSchema).optional(),
});
export type ChatMessageRecord = z.infer<typeof ChatMessageRecordSchema>;

export const SkillSourceSchema = z.enum([
  'builtin',
  'local',
  'imported',
  'ai_drafted',
]);
export type SkillSource = z.infer<typeof SkillSourceSchema>;

export const SkillRecordSchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  body: z.string(),
  rawMarkdown: z.string(),
  enabled: z.boolean(),
  source: SkillSourceSchema,
  updatedAt: z.string(),
});
export type SkillRecord = z.infer<typeof SkillRecordSchema>;

export const TelegramAuthStateSchema = z.enum([
  'disconnected',
  'connecting',
  'awaiting_code',
  'awaiting_password',
  'connected',
  'error',
]);
export type TelegramAuthState = z.infer<typeof TelegramAuthStateSchema>;

export const TelegramStatusSchema = z.object({
  state: TelegramAuthStateSchema,
  phoneMasked: z.string().nullable(),
  watchedCount: z.number().int().min(0),
  error: z.string().nullable(),
});
export type TelegramStatus = z.infer<typeof TelegramStatusSchema>;

export const TelegramDialogSchema = z.object({
  id: z.string(),
  title: z.string(),
  username: z.string().nullable(),
  type: z.enum(['channel', 'supergroup', 'group', 'user']),
  isWatched: z.boolean(),
});
export type TelegramDialog = z.infer<typeof TelegramDialogSchema>;

export const ToolRunnerTypeSchema = z.enum(['node', 'python', 'executable']);
export type ToolRunnerType = z.infer<typeof ToolRunnerTypeSchema>;

export const RegisteredToolInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'Use lowercase letters, numbers, underscores, or hyphens'),
  description: z.string().trim().min(1).max(500),
  runner: ToolRunnerTypeSchema.default('node'),
  executablePath: z.string().trim().max(500).default(''),
  scriptPath: z.string().trim().max(500).default(''),
  workingDir: z.string().trim().max(500).default(''),
  defaultArgs: z.array(z.string().max(500)).max(24).default([]),
  timeoutMs: z.number().int().min(1000).max(300_000).default(30_000),
  enabled: z.boolean().default(true),
});
export type RegisteredToolInput = z.infer<typeof RegisteredToolInputSchema>;

export const RegisteredToolRecordSchema = RegisteredToolInputSchema.extend({
  id: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RegisteredToolRecord = z.infer<typeof RegisteredToolRecordSchema>;

// --- MCP servers ---------------------------------------------------------------

export const McpTransportSchema = z.enum(['stdio', 'http']);
export type McpTransport = z.infer<typeof McpTransportSchema>;

export const MCP_SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Env variable names (stdio) or HTTP header names (http). */
export const MCP_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

export const McpServerInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(MCP_SERVER_NAME_RE, 'Use lowercase letters, numbers, underscores, or hyphens'),
  /** stdio = local child process; http = remote Streamable HTTP endpoint. */
  transport: McpTransportSchema.default('stdio'),
  /** Required for stdio (checked with mcpLaunchProblem). */
  command: z.string().trim().max(500).default(''),
  args: z.array(z.string().max(1000)).max(48).default([]),
  cwd: z.string().trim().max(500).default(''),
  /** Required for http: https://… (plain http only for localhost). */
  url: z.string().trim().max(1000).default(''),
  /**
   * Write-only: stored encrypted in the vault, never returned by the API. For stdio these are
   * environment variables; for http they are request headers (e.g. Authorization=Bearer …).
   */
  env: z.record(z.string().regex(MCP_ENV_KEY_RE), z.string().max(4000)).optional(),
  enabled: z.boolean().default(true),
  modes: z.array(AgentTypeSchema).min(1).default(['chat']),
});
export type McpServerInput = z.infer<typeof McpServerInputSchema>;

/** Returns why a server cannot be launched as configured, or null when it can. */
export function mcpLaunchProblem(s: {
  transport: McpTransport;
  command: string;
  url: string;
}): string | null {
  if (s.transport === 'stdio') {
    return s.command.trim() ? null : 'A stdio MCP server needs a command.';
  }
  let u: URL;
  try {
    u = new URL(s.url);
  } catch {
    return 'An HTTP MCP server needs a valid URL.';
  }
  if (u.protocol === 'https:') return null;
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol === 'http:' && loopback) return null;
  return 'Use an https:// URL (plain http:// is only allowed for localhost).';
}

export const McpToolInfoSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  /** Hint published by the server itself; shown as a label, never trusted for auto-run. */
  readOnlyHint: z.boolean().optional(),
});
export type McpToolInfo = z.infer<typeof McpToolInfoSchema>;

export const McpServerRecordSchema = McpServerInputSchema.omit({ env: true }).extend({
  id: z.string(),
  envKeys: z.array(z.string()),
  autoRunTools: z.array(z.string()),
  pinnedTools: z.array(z.string()),
  /** Tool list from the last successful connect (lets pinned tools work without spawning). */
  toolsCache: z.array(McpToolInfoSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type McpServerRecord = z.infer<typeof McpServerRecordSchema>;

export const McpConnectionStateSchema = z.enum(['stopped', 'starting', 'running', 'error']);
export type McpConnectionState = z.infer<typeof McpConnectionStateSchema>;

export const McpServerStatusSchema = z.object({
  serverId: z.string(),
  state: McpConnectionStateSchema,
  error: z.string().nullable(),
});
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;

export const McpToolSettingsInputSchema = z.object({
  autoRunTools: z.array(z.string().max(128)).max(200),
  pinnedTools: z.array(z.string().max(128)).max(8),
});
export type McpToolSettingsInput = z.infer<typeof McpToolSettingsInputSchema>;

/** An MCP server found in another app's config file (env/header values never included). */
export const McpConfigCandidateSchema = z.object({
  id: z.string(),
  /** e.g. "Claude Desktop", "Claude Code (project D:/x)", "Antigravity". */
  source: z.string(),
  configPath: z.string(),
  /** Name as written in the config file. */
  name: z.string(),
  /** Name normalized to Axon's rules. */
  suggestedName: z.string(),
  transport: McpTransportSchema,
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  url: z.string(),
  envKeys: z.array(z.string()),
  /** True when some args looked like secrets and were replaced with [HIDDEN]. */
  argsMasked: z.boolean(),
  disabled: z.boolean(),
  /** Set when Axon cannot run this entry (e.g. legacy SSE transport). */
  unsupported: z.string().nullable(),
});
export type McpConfigCandidate = z.infer<typeof McpConfigCandidateSchema>;

export const McpImportInputSchema = z.object({
  id: z.string().min(1).max(64),
  /** Extra folders whose .mcp.json was scanned (must match the scan that produced id). */
  folders: z.array(z.string().max(500)).max(10).default([]),
  /** Optional override of the Axon server name. */
  name: z.string().trim().max(32).regex(MCP_SERVER_NAME_RE).optional(),
});
export type McpImportInput = z.infer<typeof McpImportInputSchema>;

export const CapabilitySummarySchema = z.object({
  activeProfile: z
    .object({
      name: z.string(),
      providerType: z.string(),
      model: z.string(),
    })
    .nullable(),
  hasGeminiAudioKey: z.boolean(),
  hasSttConfigured: z.boolean(),
  binaries: z.object({
    ffmpeg: z.boolean(),
    ffprobe: z.boolean(),
    ytDlp: z.boolean(),
  }),
  enabledSkillSlugs: z.array(z.string()),
  telegramConnected: z.boolean(),
  registeredTools: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      runner: ToolRunnerTypeSchema,
      enabled: z.boolean(),
    })
  ),
});
export type CapabilitySummary = z.infer<typeof CapabilitySummarySchema>;

export const MemoryCategorySchema = z.enum(['persona', 'preference', 'workflow', 'lesson', 'fact']);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const UserMemoryInputSchema = z.object({
  category: MemoryCategorySchema.default('preference'),
  content: z.string().trim().min(1).max(400),
  source: z.enum(['auto', 'manual']).default('manual'),
});
export type UserMemoryInput = z.infer<typeof UserMemoryInputSchema>;

export const UserMemoryRecordSchema = UserMemoryInputSchema.extend({
  id: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type UserMemoryRecord = z.infer<typeof UserMemoryRecordSchema>;

export const PendingActionTypeSchema = z.enum([
  'run_command',
  'install_skill',
  'save_skill',
  'save_memory',
  'mcp_tool_call',
  'add_mcp_server',
]);
export type PendingActionType = z.infer<typeof PendingActionTypeSchema>;

export const PendingActionStatusSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'executed',
  'failed',
]);
export type PendingActionStatus = z.infer<typeof PendingActionStatusSchema>;

export const PendingActionPayloadSchema = z.object({
  command: z.string().optional(),
  workingDir: z.string().optional(),
  skillUrl: z.string().optional(),
  skillSlug: z.string().optional(),
  skillName: z.string().optional(),
  skillDescription: z.string().optional(),
  skillMarkdown: z.string().optional(),
  memoryCategory: MemoryCategorySchema.optional(),
  memoryContent: z.string().optional(),
  mcpServerId: z.string().optional(),
  mcpServerName: z.string().optional(),
  mcpTool: z.string().optional(),
  mcpArguments: z.record(z.string(), z.unknown()).optional(),
  /** add_mcp_server: what will be created. Env NAMES only; the user sets values in Settings. */
  mcpNewServer: z
    .object({
      name: z.string(),
      transport: McpTransportSchema,
      command: z.string(),
      args: z.array(z.string()),
      cwd: z.string(),
      url: z.string(),
      envKeys: z.array(z.string()),
      /**
       * Set when the card was built from find_mcp_configs. On approval the server re-reads that
       * file and copies the real args/env values itself (shown masked on the card).
       */
      configId: z.string().optional(),
      configSource: z.string().optional(),
      configPath: z.string().optional(),
      configFolders: z.array(z.string()).optional(),
    })
    .optional(),
});
export type PendingActionPayload = z.infer<typeof PendingActionPayloadSchema>;

export const PendingActionRecordSchema = z.object({
  id: z.string(),
  signalId: z.string(),
  actionType: PendingActionTypeSchema,
  title: z.string(),
  description: z.string(),
  payload: PendingActionPayloadSchema,
  status: PendingActionStatusSchema,
  resultText: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PendingActionRecord = z.infer<typeof PendingActionRecordSchema>;
