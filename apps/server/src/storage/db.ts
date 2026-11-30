import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeMemoryOverlap } from '../pipeline/memory.js';
import {
  FilterSettingsSchema,
  MediaSettingsSchema,
  type AgentType,
  type ChatAttachment,
  type ChatMessageRecord,
  type ChatRole,
  type DexscreenerSnapshot,
  type FilterSettings,
  type LlmProviderType,
  type MediaSettings,
  type MemoryCategory,
  type PendingActionPayload,
  type PendingActionRecord,
  type PendingActionStatus,
  type PendingActionType,
  type RegisteredToolInput,
  type RegisteredToolRecord,
  type SignalRecord,
  type SignalSourceType,
  type SignalStatus,
  type SignalVerdict,
  type SkillSource,
  type ToolRunnerType,
  type ToolRunRecord,
  type UserMemoryInput,
  type UserMemoryRecord,
  type ToolStepName,
  type ToolStepStatus,
  type VideoJobSnapshot,
  type LlmToolMode,
  type McpServerInput,
  type McpServerRecord,
  type McpTransport,
  type McpToolInfo,
} from '@agentapp/shared';

export interface LlmProfileRow {
  id: string;
  name: string;
  providerType: LlmProviderType;
  baseUrl: string;
  model: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  toolMode: LlmToolMode;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TelegramConfigRow {
  apiId: number | null;
  phoneMasked: string | null;
  selectedDialogIds: string[];
  updatedAt: string;
}

export interface SkillStateRow {
  slug: string;
  enabled: boolean;
  source: SkillSource;
  updatedAt: string;
}

export class AppDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  }

  migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS llm_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider_type TEXT NOT NULL,
        base_url TEXT NOT NULL,
        model TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        temperature REAL NOT NULL,
        max_tokens INTEGER NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telegram_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        api_id INTEGER,
        phone_masked TEXT,
        selected_dialog_ids_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS filter_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        auto_analyze INTEGER NOT NULL DEFAULT 1,
        dedupe_minutes INTEGER NOT NULL DEFAULT 15,
        min_liquidity_usd REAL NOT NULL DEFAULT 0,
        min_volume_24h_usd REAL NOT NULL DEFAULT 0,
        max_pair_age_hours REAL NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS signals (
        id TEXT PRIMARY KEY,
        agent_type TEXT NOT NULL DEFAULT 'crypto',
        title TEXT,
        source_type TEXT NOT NULL,
        source_channel_id TEXT,
        source_channel_name TEXT,
        source_message_id TEXT,
        raw_text TEXT NOT NULL,
        extracted_address TEXT NOT NULL,
        chain_hint TEXT,
        status TEXT NOT NULL,
        verdict TEXT NOT NULL DEFAULT 'UNKNOWN',
        dexscreener_json TEXT,
        video_job_json TEXT,
        filter_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        stt_base_url TEXT NOT NULL DEFAULT 'https://api.openai.com/v1',
        stt_model TEXT NOT NULL DEFAULT 'whisper-1',
        ffmpeg_path TEXT NOT NULL DEFAULT 'ffmpeg',
        ffprobe_path TEXT NOT NULL DEFAULT 'ffprobe',
        yt_dlp_path TEXT NOT NULL DEFAULT 'yt-dlp'
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_signals_tg_unique
        ON signals(source_type, source_channel_id, source_message_id)
        WHERE source_type = 'telegram' AND source_channel_id IS NOT NULL AND source_message_id IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_signals_addr_created
        ON signals(extracted_address, created_at);

      CREATE TABLE IF NOT EXISTS tool_runs (
        id TEXT PRIMARY KEY,
        signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
        step_name TEXT NOT NULL,
        status TEXT NOT NULL,
        input_json TEXT,
        output_json TEXT,
        error_message TEXT,
        duration_ms INTEGER,
        created_at TEXT NOT NULL,
        UNIQUE(signal_id, step_name)
      );

      CREATE TABLE IF NOT EXISTS chat_attachments (
        id TEXT PRIMARY KEY,
        signal_id TEXT,
        message_id TEXT,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_attachments_signal ON chat_attachments(signal_id);

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        model_used TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS skill_states (
        slug TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL DEFAULT 'local',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS registered_tools (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL,
        runner TEXT NOT NULL DEFAULT 'node',
        executable_path TEXT NOT NULL DEFAULT '',
        script_path TEXT NOT NULL DEFAULT '',
        working_dir TEXT NOT NULL DEFAULT '',
        default_args_json TEXT NOT NULL DEFAULT '[]',
        timeout_ms INTEGER NOT NULL DEFAULT 30000,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL DEFAULT '[]',
        cwd TEXT NOT NULL DEFAULT '',
        env_keys_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        modes_json TEXT NOT NULL DEFAULT '["chat"]',
        auto_run_tools_json TEXT NOT NULL DEFAULT '[]',
        pinned_tools_json TEXT NOT NULL DEFAULT '[]',
        tools_cache_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_memories (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL DEFAULT 'preference',
        content TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'auto',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_actions (
        id TEXT PRIMARY KEY,
        signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
        action_type TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        result_text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const signalCols = new Set(
      (
        this.db.prepare('PRAGMA table_info(signals)').all() as Array<{ name: string }>
      ).map((c) => c.name)
    );
    if (!signalCols.has('agent_type')) {
      this.db.exec(`ALTER TABLE signals ADD COLUMN agent_type TEXT NOT NULL DEFAULT 'crypto'`);
    }
    if (!signalCols.has('title')) {
      this.db.exec(`ALTER TABLE signals ADD COLUMN title TEXT`);
    }
    if (!signalCols.has('video_job_json')) {
      this.db.exec(`ALTER TABLE signals ADD COLUMN video_job_json TEXT`);
    }

    const profileCols = new Set(
      (
        this.db.prepare('PRAGMA table_info(llm_profiles)').all() as Array<{ name: string }>
      ).map((c) => c.name)
    );
    if (!profileCols.has('tool_mode')) {
      this.db.exec(`ALTER TABLE llm_profiles ADD COLUMN tool_mode TEXT NOT NULL DEFAULT 'auto'`);
    }

    const mcpCols = new Set(
      (
        this.db.prepare('PRAGMA table_info(mcp_servers)').all() as Array<{ name: string }>
      ).map((c) => c.name)
    );
    if (!mcpCols.has('transport')) {
      this.db.exec(`ALTER TABLE mcp_servers ADD COLUMN transport TEXT NOT NULL DEFAULT 'stdio'`);
    }
    if (!mcpCols.has('url')) {
      this.db.exec(`ALTER TABLE mcp_servers ADD COLUMN url TEXT NOT NULL DEFAULT ''`);
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO telegram_config (id, api_id, phone_masked, selected_dialog_ids_json, updated_at)
         VALUES (1, NULL, NULL, '[]', ?)`
      )
      .run(now);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO filter_settings (id, auto_analyze, dedupe_minutes, min_liquidity_usd, min_volume_24h_usd, max_pair_age_hours)
         VALUES (1, 1, 15, 0, 0, 0)`
      )
      .run();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO media_settings (id, stt_base_url, stt_model, ffmpeg_path, ffprobe_path, yt_dlp_path)
         VALUES (1, 'https://api.openai.com/v1', 'whisper-1', 'ffmpeg', 'ffprobe', 'yt-dlp')`
      )
      .run();
  }

  close(): void {
    this.db.close();
  }

  // --- LLM Profiles ---

  listProfiles(): LlmProfileRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, provider_type, base_url, model, system_prompt, temperature, max_tokens, tool_mode, is_active, created_at, updated_at
         FROM llm_profiles ORDER BY created_at ASC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProfile(r));
  }

  getProfile(id: string): LlmProfileRow | null {
    const row = this.db
      .prepare(
        `SELECT id, name, provider_type, base_url, model, system_prompt, temperature, max_tokens, tool_mode, is_active, created_at, updated_at
         FROM llm_profiles WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProfile(row) : null;
  }

  getActiveProfile(): LlmProfileRow | null {
    const row = this.db
      .prepare(
        `SELECT id, name, provider_type, base_url, model, system_prompt, temperature, max_tokens, tool_mode, is_active, created_at, updated_at
         FROM llm_profiles WHERE is_active = 1 LIMIT 1`
      )
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapProfile(row) : null;
  }

  createProfile(input: {
    name: string;
    providerType: LlmProviderType;
    baseUrl: string;
    model: string;
    systemPrompt: string;
    temperature: number;
    maxTokens: number;
    toolMode?: LlmToolMode;
    isActive: boolean;
  }): LlmProfileRow {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    if (input.isActive) {
      this.db.prepare('UPDATE llm_profiles SET is_active = 0').run();
    }
    this.db
      .prepare(
        `INSERT INTO llm_profiles (id, name, provider_type, base_url, model, system_prompt, temperature, max_tokens, tool_mode, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.providerType,
        input.baseUrl,
        input.model,
        input.systemPrompt,
        input.temperature,
        input.maxTokens,
        input.toolMode ?? 'auto',
        input.isActive ? 1 : 0,
        now,
        now
      );
    return this.getProfile(id)!;
  }

  updateProfile(
    id: string,
    input: {
      name: string;
      providerType: LlmProviderType;
      baseUrl: string;
      model: string;
      systemPrompt: string;
      temperature: number;
      maxTokens: number;
      toolMode?: LlmToolMode;
      isActive: boolean;
    }
  ): LlmProfileRow | null {
    const existing = this.getProfile(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    if (input.isActive) {
      this.db.prepare('UPDATE llm_profiles SET is_active = 0').run();
    }
    this.db
      .prepare(
        `UPDATE llm_profiles
         SET name = ?, provider_type = ?, base_url = ?, model = ?, system_prompt = ?, temperature = ?, max_tokens = ?, tool_mode = ?, is_active = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        input.name,
        input.providerType,
        input.baseUrl,
        input.model,
        input.systemPrompt,
        input.temperature,
        input.maxTokens,
        input.toolMode ?? existing.toolMode,
        input.isActive ? 1 : 0,
        now,
        id
      );
    return this.getProfile(id);
  }

  activateProfile(id: string): LlmProfileRow | null {
    const existing = this.getProfile(id);
    if (!existing) return null;
    this.db.prepare('UPDATE llm_profiles SET is_active = 0').run();
    this.db
      .prepare('UPDATE llm_profiles SET is_active = 1, updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
    return this.getProfile(id);
  }

  /** Remember that this provider rejects native tool calling, so later turns go straight to text mode. */
  setProfileToolMode(id: string, toolMode: LlmToolMode): void {
    this.db
      .prepare('UPDATE llm_profiles SET tool_mode = ?, updated_at = ? WHERE id = ?')
      .run(toolMode, new Date().toISOString(), id);
  }

  deleteProfile(id: string): boolean {
    const res = this.db.prepare('DELETE FROM llm_profiles WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  private mapProfile(r: Record<string, unknown>): LlmProfileRow {
    return {
      id: String(r.id),
      name: String(r.name),
      providerType: r.provider_type as LlmProviderType,
      baseUrl: String(r.base_url),
      model: String(r.model),
      systemPrompt: String(r.system_prompt),
      temperature: Number(r.temperature),
      maxTokens: Number(r.max_tokens),
      toolMode: (['auto', 'native', 'text'].includes(String(r.tool_mode))
        ? String(r.tool_mode)
        : 'auto') as LlmToolMode,
      isActive: Number(r.is_active) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // --- Filter Settings ---

  getFilterSettings(): FilterSettings {
    const r = this.db
      .prepare(
        `SELECT auto_analyze, dedupe_minutes, min_liquidity_usd, min_volume_24h_usd, max_pair_age_hours
         FROM filter_settings WHERE id = 1`
      )
      .get() as Record<string, unknown>;
    return FilterSettingsSchema.parse({
      autoAnalyze: Number(r.auto_analyze) === 1,
      dedupeMinutes: Number(r.dedupe_minutes),
      minLiquidityUsd: Number(r.min_liquidity_usd),
      minVolume24hUsd: Number(r.min_volume_24h_usd),
      maxPairAgeHours: Number(r.max_pair_age_hours),
    });
  }

  updateFilterSettings(settings: FilterSettings): FilterSettings {
    const parsed = FilterSettingsSchema.parse(settings);
    this.db
      .prepare(
        `UPDATE filter_settings
         SET auto_analyze = ?, dedupe_minutes = ?, min_liquidity_usd = ?, min_volume_24h_usd = ?, max_pair_age_hours = ?
         WHERE id = 1`
      )
      .run(
        parsed.autoAnalyze ? 1 : 0,
        parsed.dedupeMinutes,
        parsed.minLiquidityUsd,
        parsed.minVolume24hUsd,
        parsed.maxPairAgeHours
      );
    return this.getFilterSettings();
  }

  // --- Telegram Config ---

  getTelegramConfig(): TelegramConfigRow {
    const r = this.db
      .prepare(
        `SELECT api_id, phone_masked, selected_dialog_ids_json, updated_at
         FROM telegram_config WHERE id = 1`
      )
      .get() as Record<string, unknown>;
    return {
      apiId: r.api_id === null ? null : Number(r.api_id),
      phoneMasked: r.phone_masked === null ? null : String(r.phone_masked),
      selectedDialogIds: JSON.parse(String(r.selected_dialog_ids_json)) as string[],
      updatedAt: String(r.updated_at),
    };
  }

  updateTelegramConfig(patch: {
    apiId?: number | null;
    phoneMasked?: string | null;
    selectedDialogIds?: string[];
  }): TelegramConfigRow {
    const current = this.getTelegramConfig();
    const apiId = patch.apiId !== undefined ? patch.apiId : current.apiId;
    const phoneMasked = patch.phoneMasked !== undefined ? patch.phoneMasked : current.phoneMasked;
    const selectedDialogIds =
      patch.selectedDialogIds !== undefined ? patch.selectedDialogIds : current.selectedDialogIds;
    this.db
      .prepare(
        `UPDATE telegram_config
         SET api_id = ?, phone_masked = ?, selected_dialog_ids_json = ?, updated_at = ?
         WHERE id = 1`
      )
      .run(apiId, phoneMasked, JSON.stringify(selectedDialogIds), new Date().toISOString());
    return this.getTelegramConfig();
  }

  // --- Media Settings ---

  getMediaSettings(): Omit<MediaSettings, 'sttApiKey'> {
    const r = this.db
      .prepare(
        `SELECT stt_base_url, stt_model, ffmpeg_path, ffprobe_path, yt_dlp_path
         FROM media_settings WHERE id = 1`
      )
      .get() as Record<string, unknown>;
    return {
      sttBaseUrl: String(r.stt_base_url),
      sttModel: String(r.stt_model),
      ffmpegPath: String(r.ffmpeg_path),
      ffprobePath: String(r.ffprobe_path),
      ytDlpPath: String(r.yt_dlp_path),
    };
  }

  updateMediaSettings(settings: Omit<MediaSettings, 'sttApiKey'>): Omit<MediaSettings, 'sttApiKey'> {
    const parsed = MediaSettingsSchema.parse(settings);
    this.db
      .prepare(
        `UPDATE media_settings
         SET stt_base_url = ?, stt_model = ?, ffmpeg_path = ?, ffprobe_path = ?, yt_dlp_path = ?
         WHERE id = 1`
      )
      .run(
        parsed.sttBaseUrl,
        parsed.sttModel,
        parsed.ffmpegPath,
        parsed.ffprobePath,
        parsed.ytDlpPath
      );
    return this.getMediaSettings();
  }

  // --- Signals ---

  createSignal(input: {
    agentType?: AgentType;
    title?: string | null;
    sourceType: SignalSourceType;
    sourceChannelId: string | null;
    sourceChannelName: string | null;
    sourceMessageId: string | null;
    rawText: string;
    extractedAddress: string;
    chainHint: string | null;
    status: SignalStatus;
    verdict?: SignalVerdict;
    dexscreener?: DexscreenerSnapshot | null;
    videoJob?: VideoJobSnapshot | null;
    filterReason?: string | null;
  }): SignalRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO signals (
          id, agent_type, title, source_type, source_channel_id, source_channel_name, source_message_id,
          raw_text, extracted_address, chain_hint, status, verdict, dexscreener_json,
          video_job_json, filter_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.agentType ?? 'crypto',
        input.title ?? null,
        input.sourceType,
        input.sourceChannelId,
        input.sourceChannelName,
        input.sourceMessageId,
        input.rawText,
        input.extractedAddress,
        input.chainHint,
        input.status,
        input.verdict ?? 'UNKNOWN',
        input.dexscreener ? JSON.stringify(input.dexscreener) : null,
        input.videoJob ? JSON.stringify(input.videoJob) : null,
        input.filterReason ?? null,
        now,
        now
      );
    return this.getSignal(id)!;
  }

  updateSignal(
    id: string,
    patch: {
      title?: string | null;
      status?: SignalStatus;
      verdict?: SignalVerdict;
      dexscreener?: DexscreenerSnapshot | null;
      videoJob?: VideoJobSnapshot | null;
      filterReason?: string | null;
      chainHint?: string | null;
    }
  ): SignalRecord | null {
    const cur = this.getSignal(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE signals
         SET title = ?, status = ?, verdict = ?, dexscreener_json = ?, video_job_json = ?, filter_reason = ?, chain_hint = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.title !== undefined ? patch.title : cur.title,
        patch.status ?? cur.status,
        patch.verdict ?? cur.verdict,
        patch.dexscreener !== undefined
          ? patch.dexscreener
            ? JSON.stringify(patch.dexscreener)
            : null
          : cur.dexscreener
            ? JSON.stringify(cur.dexscreener)
            : null,
        patch.videoJob !== undefined
          ? patch.videoJob
            ? JSON.stringify(patch.videoJob)
            : null
          : cur.videoJob
            ? JSON.stringify(cur.videoJob)
            : null,
        patch.filterReason !== undefined ? patch.filterReason : cur.filterReason,
        patch.chainHint !== undefined ? patch.chainHint : cur.chainHint,
        now,
        id
      );
    return this.getSignal(id);
  }

  /**
   * Run once at startup: work that was in progress when Axon last closed can never finish, so
   * it must not stay "analyzing" / "running" / "rendering" forever (it blocked the chat input
   * and showed a spinner with nothing behind it). Chats go back to completed; jobs and
   * analyses become errors the user can run again; clips mid-render become errors that
   * render_clips redoes.
   */
  recoverInterruptedWork(): { signals: number; toolRuns: number; clips: number } {
    const note = 'Interrupted: Axon was closed before this finished. Run it again.';
    const toolRuns = Number(
      this.db.prepare(`UPDATE tool_runs SET status = 'error', error_message = ? WHERE status = 'running'`).run(note).changes
    );
    let signals = 0;
    let clips = 0;
    const rows = this.db
      .prepare(`SELECT * FROM signals WHERE status = 'analyzing' OR video_job_json LIKE '%"status":"rendering"%'`)
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const s = this.mapSignal(row);
      const patch: Parameters<AppDatabase['updateSignal']>[1] = {};
      if (s.status === 'analyzing') {
        signals++;
        if (s.agentType === 'chat') patch.status = 'completed';
        else {
          patch.status = 'error';
          patch.filterReason = note;
        }
      }
      if (s.videoJob?.clips.some((c) => c.status === 'rendering')) {
        patch.videoJob = {
          ...s.videoJob,
          clips: s.videoJob.clips.map((c) => {
            if (c.status !== 'rendering') return c;
            clips++;
            return { ...c, status: 'error' as const, outputFilename: null, errorMessage: note };
          }),
        };
      }
      if (Object.keys(patch).length > 0) this.updateSignal(s.id, patch);
    }
    return { signals, toolRuns, clips };
  }

  getSignal(id: string): SignalRecord | null {
    const row = this.db.prepare('SELECT * FROM signals WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSignal(row) : null;
  }

  listSignals(limit = 100): SignalRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM signals ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSignal(r));
  }

  hasRecentAddressSignal(address: string, sinceIso: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM signals
         WHERE LOWER(extracted_address) = LOWER(?) AND created_at >= ?
         LIMIT 1`
      )
      .get(address, sinceIso);
    return Boolean(row);
  }

  private mapSignal(r: Record<string, unknown>): SignalRecord {
    return {
      id: String(r.id),
      agentType: (r.agent_type as AgentType) || 'crypto',
      title: r.title === null || r.title === undefined ? null : String(r.title),
      sourceType: r.source_type as SignalSourceType,
      sourceChannelId: r.source_channel_id === null ? null : String(r.source_channel_id),
      sourceChannelName: r.source_channel_name === null ? null : String(r.source_channel_name),
      sourceMessageId: r.source_message_id === null ? null : String(r.source_message_id),
      rawText: String(r.raw_text),
      extractedAddress: String(r.extracted_address),
      chainHint: r.chain_hint === null ? null : String(r.chain_hint),
      status: r.status as SignalStatus,
      verdict: r.verdict as SignalVerdict,
      dexscreener: r.dexscreener_json
        ? (JSON.parse(String(r.dexscreener_json)) as DexscreenerSnapshot)
        : null,
      videoJob: r.video_job_json
        ? (JSON.parse(String(r.video_job_json)) as VideoJobSnapshot)
        : null,
      filterReason: r.filter_reason === null ? null : String(r.filter_reason),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // --- Tool Runs ---

  upsertToolRun(input: {
    signalId: string;
    stepName: ToolStepName;
    status: ToolStepStatus;
    inputJson: string | null;
    outputJson: string | null;
    errorMessage: string | null;
    durationMs: number | null;
  }): ToolRunRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tool_runs (id, signal_id, step_name, status, input_json, output_json, error_message, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(signal_id, step_name) DO UPDATE SET
           status = excluded.status,
           input_json = excluded.input_json,
           output_json = excluded.output_json,
           error_message = excluded.error_message,
           duration_ms = excluded.duration_ms`
      )
      .run(
        id,
        input.signalId,
        input.stepName,
        input.status,
        input.inputJson,
        input.outputJson,
        input.errorMessage,
        input.durationMs,
        now
      );
    const row = this.db
      .prepare('SELECT * FROM tool_runs WHERE signal_id = ? AND step_name = ?')
      .get(input.signalId, input.stepName) as Record<string, unknown>;
    return {
      id: String(row.id),
      signalId: String(row.signal_id),
      stepName: row.step_name as ToolStepName,
      status: row.status as ToolStepStatus,
      inputJson: row.input_json === null ? null : String(row.input_json),
      outputJson: row.output_json === null ? null : String(row.output_json),
      errorMessage: row.error_message === null ? null : String(row.error_message),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      createdAt: String(row.created_at),
    };
  }

  listToolRuns(signalId: string): ToolRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tool_runs WHERE signal_id = ? ORDER BY created_at ASC')
      .all(signalId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      signalId: String(row.signal_id),
      stepName: row.step_name as ToolStepName,
      status: row.status as ToolStepStatus,
      inputJson: row.input_json === null ? null : String(row.input_json),
      outputJson: row.output_json === null ? null : String(row.output_json),
      errorMessage: row.error_message === null ? null : String(row.error_message),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      createdAt: String(row.created_at),
    }));
  }

  // --- Chat attachments (images) ---

  private rowToAttachment(row: Record<string, unknown>): ChatAttachment {
    return {
      id: String(row.id),
      filename: String(row.filename),
      mimeType: row.mime_type as ChatAttachment['mimeType'],
      sizeBytes: Number(row.size_bytes),
    };
  }

  insertAttachment(input: Omit<ChatAttachment, 'id'>): ChatAttachment {
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO chat_attachments (id, signal_id, message_id, filename, mime_type, size_bytes, created_at)
         VALUES (?, NULL, NULL, ?, ?, ?, ?)`
      )
      .run(id, input.filename, input.mimeType, input.sizeBytes, new Date().toISOString());
    return { id, ...input };
  }

  getAttachment(id: string): (ChatAttachment & { signalId: string | null; messageId: string | null }) | null {
    const row = this.db.prepare('SELECT * FROM chat_attachments WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      ...this.rowToAttachment(row),
      signalId: row.signal_id === null ? null : String(row.signal_id),
      messageId: row.message_id === null ? null : String(row.message_id),
    };
  }

  /** Links uploaded, not yet used attachments to one message. */
  claimAttachments(ids: string[], signalId: string, messageId: string): ChatAttachment[] {
    const stmt = this.db.prepare(
      'UPDATE chat_attachments SET signal_id = ?, message_id = ? WHERE id = ? AND message_id IS NULL'
    );
    for (const id of ids) stmt.run(signalId, messageId, id);
    return ids.map((id) => this.getAttachment(id)).filter((a): a is NonNullable<typeof a> => Boolean(a));
  }

  listAttachmentsBySignal(signalId: string): Map<string, ChatAttachment[]> {
    const rows = this.db
      .prepare('SELECT * FROM chat_attachments WHERE signal_id = ? ORDER BY created_at ASC')
      .all(signalId) as Array<Record<string, unknown>>;
    const byMessage = new Map<string, ChatAttachment[]>();
    for (const row of rows) {
      const key = String(row.message_id);
      byMessage.set(key, [...(byMessage.get(key) ?? []), this.rowToAttachment(row)]);
    }
    return byMessage;
  }

  /** Removes the rows and returns what was removed so the caller can delete the files. */
  deleteAttachmentsBySignal(signalId: string): ChatAttachment[] {
    const removed = [...this.listAttachmentsBySignal(signalId).values()].flat();
    this.db.prepare('DELETE FROM chat_attachments WHERE signal_id = ?').run(signalId);
    return removed;
  }

  /** Uploads that were never sent with a message, older than the cutoff. */
  deleteUnclaimedAttachments(olderThanIso: string): ChatAttachment[] {
    const rows = this.db
      .prepare('SELECT * FROM chat_attachments WHERE message_id IS NULL AND created_at < ?')
      .all(olderThanIso) as Array<Record<string, unknown>>;
    this.db.prepare('DELETE FROM chat_attachments WHERE message_id IS NULL AND created_at < ?').run(olderThanIso);
    return rows.map((r) => this.rowToAttachment(r));
  }

  // --- Chat Messages ---

  createChatMessage(input: {
    signalId: string;
    role: ChatRole;
    content: string;
    modelUsed: string | null;
  }): ChatMessageRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO chat_messages (id, signal_id, role, content, model_used, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.signalId, input.role, input.content, input.modelUsed, now);
    return {
      id,
      signalId: input.signalId,
      role: input.role,
      content: input.content,
      modelUsed: input.modelUsed,
      createdAt: now,
    };
  }

  updateChatMessageContent(id: string, content: string): void {
    this.db.prepare('UPDATE chat_messages SET content = ? WHERE id = ?').run(content, id);
  }

  replaceChatMessagesWithSummary(
    signalId: string,
    summaryContent: string,
    modelUsed: string | null
  ): { message: ChatMessageRecord; removedCount: number } {
    const existing = this.listChatMessages(signalId);
    this.db.prepare('DELETE FROM chat_messages WHERE signal_id = ?').run(signalId);
    const message = this.createChatMessage({
      signalId,
      role: 'assistant',
      content: summaryContent,
      modelUsed,
    });
    return { message, removedCount: existing.length };
  }

  listChatMessages(signalId: string): ChatMessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM chat_messages WHERE signal_id = ? ORDER BY created_at ASC')
      .all(signalId) as Array<Record<string, unknown>>;
    const attachments = this.listAttachmentsBySignal(signalId);
    return rows.map((row) => ({
      ...(attachments.has(String(row.id)) ? { attachments: attachments.get(String(row.id)) } : {}),
      id: String(row.id),
      signalId: String(row.signal_id),
      role: row.role as ChatRole,
      content: String(row.content),
      modelUsed: row.model_used === null ? null : String(row.model_used),
      createdAt: String(row.created_at),
    }));
  }

  // --- Skill States ---

  listSkillStates(): SkillStateRow[] {
    const rows = this.db.prepare('SELECT * FROM skill_states').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      slug: String(r.slug),
      enabled: Number(r.enabled) === 1,
      source: r.source as SkillSource,
      updatedAt: String(r.updated_at),
    }));
  }

  upsertSkillState(slug: string, enabled: boolean, source: SkillSource): SkillStateRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO skill_states (slug, enabled, source, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET enabled = excluded.enabled, source = excluded.source, updated_at = excluded.updated_at`
      )
      .run(slug, enabled ? 1 : 0, source, now);
    return { slug, enabled, source, updatedAt: now };
  }

  deleteSkillState(slug: string): void {
    this.db.prepare('DELETE FROM skill_states WHERE slug = ?').run(slug);
  }

  // --- Registered External Tools ---

  private rowToTool(row: Record<string, unknown>): RegisteredToolRecord {
    let defaultArgs: string[] = [];
    try {
      const parsed = JSON.parse(String(row.default_args_json ?? '[]'));
      if (Array.isArray(parsed)) defaultArgs = parsed.map((x) => String(x));
    } catch {
      defaultArgs = [];
    }
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description),
      runner: row.runner as ToolRunnerType,
      executablePath: String(row.executable_path ?? ''),
      scriptPath: String(row.script_path ?? ''),
      workingDir: String(row.working_dir ?? ''),
      defaultArgs,
      timeoutMs: Number(row.timeout_ms ?? 30000),
      enabled: Number(row.enabled) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listTools(): RegisteredToolRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM registered_tools ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToTool(r));
  }

  getTool(id: string): RegisteredToolRecord | null {
    const row = this.db
      .prepare('SELECT * FROM registered_tools WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToTool(row) : null;
  }

  getToolByName(name: string): RegisteredToolRecord | null {
    const row = this.db
      .prepare('SELECT * FROM registered_tools WHERE name = ?')
      .get(name) as Record<string, unknown> | undefined;
    return row ? this.rowToTool(row) : null;
  }

  createTool(input: RegisteredToolInput): RegisteredToolRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO registered_tools (
          id, name, description, runner, executable_path, script_path,
          working_dir, default_args_json, timeout_ms, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.description,
        input.runner,
        input.executablePath,
        input.scriptPath,
        input.workingDir,
        JSON.stringify(input.defaultArgs ?? []),
        input.timeoutMs,
        input.enabled ? 1 : 0,
        now,
        now
      );
    return this.getTool(id)!;
  }

  updateTool(id: string, patch: Partial<RegisteredToolInput>): RegisteredToolRecord | null {
    const existing = this.getTool(id);
    if (!existing) return null;
    const next: RegisteredToolInput = {
      name: patch.name ?? existing.name,
      description: patch.description ?? existing.description,
      runner: patch.runner ?? existing.runner,
      executablePath: patch.executablePath ?? existing.executablePath,
      scriptPath: patch.scriptPath ?? existing.scriptPath,
      workingDir: patch.workingDir ?? existing.workingDir,
      defaultArgs: patch.defaultArgs ?? existing.defaultArgs,
      timeoutMs: patch.timeoutMs ?? existing.timeoutMs,
      enabled: patch.enabled ?? existing.enabled,
    };
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE registered_tools SET
          name = ?, description = ?, runner = ?, executable_path = ?, script_path = ?,
          working_dir = ?, default_args_json = ?, timeout_ms = ?, enabled = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        next.name,
        next.description,
        next.runner,
        next.executablePath,
        next.scriptPath,
        next.workingDir,
        JSON.stringify(next.defaultArgs),
        next.timeoutMs,
        next.enabled ? 1 : 0,
        now,
        id
      );
    return this.getTool(id);
  }

  deleteTool(id: string): boolean {
    const res = this.db.prepare('DELETE FROM registered_tools WHERE id = ?').run(id);
    return res.changes > 0;
  }

  // --- MCP servers ---

  listMcpServers(): McpServerRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM mcp_servers ORDER BY created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMcpServer(r));
  }

  getMcpServer(id: string): McpServerRecord | null {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapMcpServer(row) : null;
  }

  getMcpServerByName(name: string): McpServerRecord | null {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE name = ?').get(name) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapMcpServer(row) : null;
  }

  createMcpServer(
    input: Omit<McpServerInput, 'env' | 'transport' | 'url'> & {
      envKeys: string[];
      transport?: McpTransport;
      url?: string;
    }
  ): McpServerRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO mcp_servers (id, name, transport, command, args_json, cwd, url, env_keys_json, enabled, modes_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.transport ?? 'stdio',
        input.command,
        JSON.stringify(input.args),
        input.cwd,
        input.url ?? '',
        JSON.stringify(input.envKeys),
        input.enabled ? 1 : 0,
        JSON.stringify(input.modes),
        now,
        now
      );
    return this.getMcpServer(id)!;
  }

  updateMcpServer(
    id: string,
    patch: Partial<Omit<McpServerInput, 'env'>> & {
      envKeys?: string[];
      autoRunTools?: string[];
      pinnedTools?: string[];
      toolsCache?: McpToolInfo[];
    }
  ): McpServerRecord | null {
    const existing = this.getMcpServer(id);
    if (!existing) return null;
    const next = { ...existing, ...patch };
    this.db
      .prepare(
        `UPDATE mcp_servers SET name = ?, transport = ?, command = ?, args_json = ?, cwd = ?, url = ?, env_keys_json = ?, enabled = ?,
           modes_json = ?, auto_run_tools_json = ?, pinned_tools_json = ?, tools_cache_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        next.name,
        next.transport,
        next.command,
        JSON.stringify(next.args),
        next.cwd,
        next.url,
        JSON.stringify(next.envKeys),
        next.enabled ? 1 : 0,
        JSON.stringify(next.modes),
        JSON.stringify(next.autoRunTools),
        JSON.stringify(next.pinnedTools),
        JSON.stringify(next.toolsCache),
        new Date().toISOString(),
        id
      );
    return this.getMcpServer(id);
  }

  deleteMcpServer(id: string): boolean {
    const res = this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
    return res.changes > 0;
  }

  private mapMcpServer(r: Record<string, unknown>): McpServerRecord {
    const arr = (raw: unknown): string[] => {
      try {
        const v = JSON.parse(String(raw ?? '[]'));
        return Array.isArray(v) ? v.map((x) => String(x)) : [];
      } catch {
        return [];
      }
    };
    let toolsCache: McpToolInfo[] = [];
    try {
      const v = JSON.parse(String(r.tools_cache_json ?? '[]'));
      toolsCache = Array.isArray(v) ? (v as McpToolInfo[]) : [];
    } catch {
      toolsCache = [];
    }
    return {
      id: String(r.id),
      name: String(r.name),
      transport: r.transport === 'http' ? 'http' : 'stdio',
      command: String(r.command),
      args: arr(r.args_json),
      cwd: String(r.cwd ?? ''),
      url: String(r.url ?? ''),
      envKeys: arr(r.env_keys_json),
      enabled: Number(r.enabled) === 1,
      modes: arr(r.modes_json).filter((m): m is AgentType =>
        m === 'chat' || m === 'video_clip' || m === 'crypto'
      ),
      autoRunTools: arr(r.auto_run_tools_json),
      pinnedTools: arr(r.pinned_tools_json),
      toolsCache,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // --- Persistent User Memories ---

  listMemories(limit = 50): UserMemoryRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM user_memories ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      category: r.category as MemoryCategory,
      content: String(r.content),
      source: (r.source === 'manual' ? 'manual' : 'auto') as 'auto' | 'manual',
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertMemory(input: UserMemoryInput): UserMemoryRecord {
    const cleanContent = input.content.trim();
    const now = new Date().toISOString();
    const existingAll = this.listMemories(200);

    // Replace existing persona naming rule, user naming rule, exact duplicate, or near-duplicate (>= 0.65 overlap)
    const isAiNameRule = (txt: string) => /nickname|panggilan|assistant name is/i.test(txt);
    const isUserNameRule = (txt: string) => /human user prefers to be called/i.test(txt);
    const match =
      input.category === 'persona' && isAiNameRule(cleanContent)
        ? existingAll.find((m) => m.category === 'persona' && isAiNameRule(m.content))
        : input.category === 'fact' && isUserNameRule(cleanContent)
          ? existingAll.find((m) => m.category === 'fact' && isUserNameRule(m.content))
          : existingAll.find(
              (m) =>
                m.category === input.category &&
                (m.content.toLowerCase() === cleanContent.toLowerCase() ||
                  computeMemoryOverlap(m.content, cleanContent) >= 0.65)
            );

    if (match) {
      this.db
        .prepare('UPDATE user_memories SET content = ?, source = ?, updated_at = ? WHERE id = ?')
        .run(cleanContent, input.source ?? 'auto', now, match.id);
      return {
        ...match,
        content: cleanContent,
        source: input.source ?? 'auto',
        updatedAt: now,
      };
    }

    const id = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO user_memories (id, category, content, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.category, cleanContent, input.source ?? 'auto', now, now);
    return {
      id,
      category: input.category,
      content: cleanContent,
      source: input.source ?? 'auto',
      createdAt: now,
      updatedAt: now,
    };
  }

  deleteMemory(id: string): boolean {
    const res = this.db.prepare('DELETE FROM user_memories WHERE id = ?').run(id);
    return res.changes > 0;
  }

  deleteSignal(id: string): boolean {
    const res = this.db.prepare('DELETE FROM signals WHERE id = ?').run(id);
    return res.changes > 0;
  }

  deletePendingAction(id: string): boolean {
    const res = this.db.prepare('DELETE FROM pending_actions WHERE id = ?').run(id);
    return res.changes > 0;
  }

  // --- Pending Approval Actions ---

  private rowToAction(row: Record<string, unknown>): PendingActionRecord {
    let payload: PendingActionPayload = {};
    try {
      payload = JSON.parse(String(row.payload_json ?? '{}')) as PendingActionPayload;
    } catch {
      payload = {};
    }
    return {
      id: String(row.id),
      signalId: String(row.signal_id),
      actionType: row.action_type as PendingActionType,
      title: String(row.title),
      description: String(row.description),
      payload,
      status: row.status as PendingActionStatus,
      resultText: row.result_text === null ? null : String(row.result_text),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listPendingActions(signalId: string): PendingActionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM pending_actions WHERE signal_id = ? ORDER BY created_at ASC')
      .all(signalId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToAction(r));
  }

  getPendingAction(id: string): PendingActionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM pending_actions WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToAction(row) : null;
  }

  createPendingAction(input: {
    signalId: string;
    actionType: PendingActionType;
    title: string;
    description: string;
    payload: PendingActionPayload;
  }): PendingActionRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO pending_actions (
          id, signal_id, action_type, title, description, payload_json, status, result_text, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`
      )
      .run(
        id,
        input.signalId,
        input.actionType,
        input.title,
        input.description,
        JSON.stringify(input.payload),
        now,
        now
      );
    return this.getPendingAction(id)!;
  }

  updatePendingAction(
    id: string,
    patch: { status: PendingActionStatus; resultText?: string | null }
  ): PendingActionRecord | null {
    const existing = this.getPendingAction(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextResult = patch.resultText !== undefined ? patch.resultText : existing.resultText;
    this.db
      .prepare('UPDATE pending_actions SET status = ?, result_text = ?, updated_at = ? WHERE id = ?')
      .run(patch.status, nextResult, now, id);
    return this.getPendingAction(id);
  }
}
