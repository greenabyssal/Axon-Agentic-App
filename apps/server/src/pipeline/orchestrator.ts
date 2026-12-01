import crypto from 'node:crypto';
import {
  MAX_CHAT_ATTACHMENTS,
  THINK_CLOSE,
  THINK_OPEN,
  stripThinking,
  withThinking,
  type ChatMessageRecord,
  type DexscreenerSnapshot,
  type FilterSettings,
  type PendingActionRecord,
  type SignalRecord,
  type SignalVerdict,
  type ToolRunRecord,
  type ToolStepName,
  type ToolStepStatus,
} from '@agentapp/shared';
import type { AppDatabase } from '../storage/db.js';
import { redactSecrets, type SecretVault } from '../storage/vault.js';
import type { WsHub } from '../ws/hub.js';
import type { SkillsManager } from '../skills/manager.js';
import { extractPrimaryTokenTarget } from '../crypto/extractor.js';
import { fetchDexscreenerSnapshot } from '../crypto/dexscreener.js';
import {
  isToolsUnsupportedError,
  streamCompletion,
  type StreamCompletionResult,
} from '../llm/client.js';
import type { LlmChatMessage, LlmImage } from '../llm/adapters.js';
import { AttachmentError, type AttachmentStore } from '../storage/attachments.js';
import type { MediaRunner } from '../media/runner.js';
import { parseClipsFromLlm, type VideoClipOrchestrator } from '../media/clipOrchestrator.js';
import { buildClipperTools } from '../tools/clipperTools.js';
import { buildVideoJobBridgeTools } from '../tools/videoJobBridge.js';
import { buildLocalVideoTools, LocalVideoProvenance } from '../tools/localVideoTools.js';
import { buildEditStyleTools, EDITOR_SKILL_SLUG } from '../tools/editStyleTools.js';
import { buildSkillTools, parseSlashSkill, renderSkillForModel } from '../tools/skillTools.js';
import { buildWebTools, WebProvenance } from '../tools/webTools.js';
import { buildChatAudioTools, type ChatAudioDeps } from '../tools/audioTools.js';
import type { WebClient } from '../web/safeHttp.js';
import { buildChatStateBlock, buildClipperStateBlock } from './groundTruth.js';
import { runApprovedShellCommand } from '../tools/builtinChatTools.js';
import {
  BUILTIN_CHAT_TOOLS,
  registeredToolHandler,
  renderTextToolProtocol,
  runToolCall,
  type ToolContext,
  type ToolHandler,
  type ToolOutcome,
} from '../tools/registry.js';
import type { ParsedToolCall } from '../llm/toolTypes.js';
import type { McpManager } from '../mcp/manager.js';
import { buildMcpToolHandlers, wrapMcpOutput } from '../mcp/tools.js';
import { buildMcpConnectTools } from '../mcp/connectTools.js';
import { addMcpServerFromAction } from '../mcp/addServer.js';
import type { DiscoveryEnv } from '../mcp/discovery.js';
import {
  adviseOnError,
  buildCapabilityGuidance,
  collectCapabilitySnapshot,
} from './capabilityAdvisor.js';
import {
  extractAndStripMemoryTags,
  extractDirectMemoryFromUserMessage,
  formatMemoriesForPrompt,
  resolveAiAssistantName,
  selectRelevantMemories,
} from './memory.js';
import {
  GROUNDING_RULES,
  buildDateContext,
  RESPONSE_STYLE_RULES,
  VERSATILE_ASSISTANT_ROLE,
} from './responseStyle.js';
import {
  buildLanguageRule,
  fenceRaw,
  languageReminder as buildLanguageReminder,
  resolveSignalLanguage,
  summaryLanguage,
  toUiLang,
  uiText,
  type DetectedLanguage,
} from './replyLanguage.js';

export function sanitizeLeakedToolCallText(text: string): {
  cleaned: string;
  hadTruncatedToolCall: boolean;
} {
  const raw = text ?? '';
  const hasLeakedTag =
    /\]<>\]\s*minimax|\[\s*<tool_call>|<\s*\/?\s*tool_call\s*>|<\|tool_call/i.test(raw) ||
    /^\s*(?:```(?:json)?\s*)?\{\s*"toolCall"\s*:/i.test(raw);
  if (!hasLeakedTag) {
    return { cleaned: raw, hadTruncatedToolCall: false };
  }
  const stripped = raw
    .replace(/\]<>\]\s*minimax[\s\S]*?(?=\n|$)/gi, '')
    .replace(/\[?\s*<\s*\/?\s*tool_call\s*>\s*\]?/gi, '')
    .replace(/<\|tool_call[^|]*\|>/gi, '')
    .replace(/```(?:json)?\s*\{\s*"toolCall"[\s\S]*?(?:```|$)/gi, '')
    .replace(/\{\s*"toolCall"[\s\S]*$/i, '')
    .trim();
  return { cleaned: stripped, hadTruncatedToolCall: true };
}

export function extractFallbackTerminalCommand(text: string): string | null {
  const mentionsApproval =
    /approve\s*&\s*run|terminal\s+approval|kartu\s+terminal/i.test(text);
  if (!mentionsApproval) return null;
  const match =
    /```(?:powershell|pwsh|ps1|bash|sh|cmd|shell)?\s*\r?\n([\s\S]*?)```/i.exec(text);
  if (!match) return null;
  const cmd = match[1].trim();
  if (!cmd || cmd.startsWith('{')) return null;
  return cmd.slice(0, 4000);
}

function extractToolCallObject(text: string): Record<string, unknown> | null {
  let candidate: string | null = null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced) {
    candidate = fenced[1].trim();
  } else {
    const trimmed = text.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      candidate = trimmed;
    } else {
      const startIdx = text.search(/\{\s*"toolCall"\s*:/);
      const endIdx = text.lastIndexOf('}');
      if (startIdx >= 0 && endIdx > startIdx) {
        candidate = text.slice(startIdx, endIdx + 1).trim();
      }
    }
  }
  if (!candidate) return null;
  try {
    const parsed = JSON.parse(candidate) as { toolCall?: unknown };
    const tc = parsed?.toolCall;
    return tc && typeof tc === 'object' && !Array.isArray(tc) ? (tc as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function parseToolCallDetails(text: string): {
  name: string;
  args: string[];
  params: Record<string, string>;
} | null {
  const tc = extractToolCallObject(text);
  if (!tc) return null;
  {
    const name = tc.name;
    if (typeof name !== 'string' || !name.trim()) return null;
    const rawArgs = tc.args;
    const args = Array.isArray(rawArgs) ? rawArgs.map((a) => String(a)) : [];
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(tc)) {
      if (k !== 'name' && k !== 'args' && v !== undefined && v !== null) {
        params[k] = String(v);
      }
    }
    return { name: name.trim(), args, params };
  }
}

/**
 * Text-protocol tool call -> ParsedToolCall. Accepts the new `"arguments": {...}` shape as well as
 * the legacy flat shape (`{"toolCall":{"name":"x","query":"..."}}`) and `"args": [...]`.
 */
export function parseTextToolCall(text: string): ParsedToolCall | null {
  const details = parseToolCallDetails(text);
  if (!details) return null;
  const raw = extractToolCallObject(text);
  let args: Record<string, unknown> = {};
  if (raw && raw.arguments && typeof raw.arguments === 'object' && !Array.isArray(raw.arguments)) {
    args = { ...(raw.arguments as Record<string, unknown>) };
  } else if (raw) {
    for (const [k, v] of Object.entries(raw)) {
      if (k !== 'name' && v !== undefined && v !== null) args[k] = v;
    }
  }
  return {
    id: `text_${crypto.randomUUID().slice(0, 8)}`,
    name: details.name,
    arguments: args,
  };
}

export function parseToolCallFromLlm(text: string): { name: string; args: string[] } | null {
  const details = parseToolCallDetails(text);
  if (!details) return null;
  return { name: details.name, args: details.args };
}

export function parseVerdict(text: string): SignalVerdict {
  const head = text.slice(0, 300);
  const match = /VERDICT\s*:\s*(BULLISH|NEUTRAL|HIGH_RISK)/i.exec(head);
  if (!match) return 'NEUTRAL';
  return match[1].toUpperCase() as SignalVerdict;
}

export function evaluatePrefilters(
  snapshot: DexscreenerSnapshot | null,
  filters: FilterSettings
): string | null {
  if (!snapshot) {
    if (filters.minLiquidityUsd > 0 || filters.minVolume24hUsd > 0 || filters.maxPairAgeHours > 0) {
      return 'Token pair not found on Dexscreener';
    }
    return null;
  }
  if (filters.minLiquidityUsd > 0) {
    const liq = snapshot.liquidityUsd ?? 0;
    if (liq < filters.minLiquidityUsd) {
      return `Liquidity \$${Math.round(liq).toLocaleString('en-US')} below min \$${filters.minLiquidityUsd.toLocaleString('en-US')}`;
    }
  }
  if (filters.minVolume24hUsd > 0) {
    const vol = snapshot.volume.h24 ?? 0;
    if (vol < filters.minVolume24hUsd) {
      return `24h volume \$${Math.round(vol).toLocaleString('en-US')} below min \$${filters.minVolume24hUsd.toLocaleString('en-US')}`;
    }
  }
  if (filters.maxPairAgeHours > 0 && snapshot.pairCreatedAt) {
    const ageHours = (Date.now() - snapshot.pairCreatedAt) / 3600000;
    if (ageHours > filters.maxPairAgeHours) {
      return `Pair age ${ageHours.toFixed(1)}h exceeds max ${filters.maxPairAgeHours}h`;
    }
  }
  return null;
}

function formatSignalContext(signal: SignalRecord): string {
  if (signal.agentType === 'chat') {
    return `General Axon Chat Session: ${signal.title ?? 'New Chat'}
Assist the user directly using active skills, runtime capabilities, and registered external tools when needed.`;
  }

  if (signal.agentType === 'video_clip' && signal.videoJob) {
    const vj = signal.videoJob;
    const transcriptExcerpt = vj.transcriptSegments
      .slice(0, 120)
      .map((s) => `[${Math.floor(s.startSec)}s-${Math.floor(s.endSec)}s] ${s.text}`)
      .join('\n');
    const customBrief = vj.customPrompt ? `\nCustom Brief: ${vj.customPrompt}` : '';
    return `Video Clip Job: ${signal.title ?? vj.sourceInput}
Source: ${vj.sourceType} (${vj.sourceInput})
Duration: ${vj.durationSec ?? 'unknown'}s | Aspect Ratio: ${vj.aspectRatio} | Target: ${vj.targetClipCount} clips (${vj.minClipSec}-${vj.maxClipSec}s) | Transcript Source: ${vj.transcriptSource}${customBrief}

Clips: ${vj.clips.length} — live ids, statuses and files are in CLIPPER STATE (system prompt).

Transcript Excerpt:
${transcriptExcerpt}`;
  }

  const sourceDesc =
    signal.sourceType === 'telegram'
      ? `Telegram channel: ${signal.sourceChannelName ?? signal.sourceChannelId ?? 'Unknown'}`
      : 'Manual user scan';

  const dexText = signal.dexscreener
    ? JSON.stringify(
        {
          chainId: signal.dexscreener.chainId,
          dexId: signal.dexscreener.dexId,
          token: signal.dexscreener.baseToken,
          quote: signal.dexscreener.quoteToken.symbol,
          priceUsd: signal.dexscreener.priceUsd,
          liquidityUsd: signal.dexscreener.liquidityUsd,
          fdv: signal.dexscreener.fdv,
          marketCap: signal.dexscreener.marketCap,
          volume: signal.dexscreener.volume,
          priceChange: signal.dexscreener.priceChange,
          txns: signal.dexscreener.txns,
          pairCreatedAt: signal.dexscreener.pairCreatedAt
            ? new Date(signal.dexscreener.pairCreatedAt).toISOString()
            : null,
          websites: signal.dexscreener.websites,
          socials: signal.dexscreener.socials,
          pairCount: signal.dexscreener.pairCount,
        },
        null,
        2
      )
    : 'No Dexscreener pair data found.';

  return `${sourceDesc}
Extracted target address: ${signal.extractedAddress}
Raw message:
"""
${signal.rawText}
"""

Live Dexscreener snapshot:
${dexText}`;
}

export class AnalysisOrchestrator {
  private readonly db: AppDatabase;
  private readonly vault: SecretVault;
  private readonly wsHub: WsHub;
  private readonly skillsManager: SkillsManager;
  private readonly runner?: MediaRunner;
  private readonly fetchImpl?: typeof fetch;
  private readonly mcpManager?: McpManager;
  private readonly videoOrchestrator?: VideoClipOrchestrator;
  private readonly webClient?: WebClient;
  private readonly videoSearchRoots?: string[];
  private readonly audioSearchRoots?: string[];
  private readonly attachments?: AttachmentStore;
  private readonly mcpDiscoveryEnv?: DiscoveryEnv;
  private readonly chatAudio?: ChatAudioDeps;
  private readonly webProvenance = new WebProvenance();
  private readonly localVideoProvenance = new LocalVideoProvenance();
  private readonly activeAborts = new Map<string, AbortController>();

  constructor(deps: {
    db: AppDatabase;
    vault: SecretVault;
    wsHub: WsHub;
    skillsManager: SkillsManager;
    runner?: MediaRunner;
    fetchImpl?: typeof fetch;
    mcpManager?: McpManager;
    videoOrchestrator?: VideoClipOrchestrator;
    /** Overrides the guarded HTTP client used by web_search / fetch_url (tests). */
    webClient?: WebClient;
    /** Folders find_local_videos scans (default: Downloads, Videos, Desktop, Axon media). */
    videoSearchRoots?: string[];
    /** Folders find_local_audio scans (default: Music, Downloads, Desktop, Axon audio). */
    audioSearchRoots?: string[];
    /** Chat image storage; without it, image attachments are refused. */
    attachments?: AttachmentStore;
    /** Overrides where find_mcp_configs looks (tests). */
    mcpDiscoveryEnv?: DiscoveryEnv;
    /** General Chat generate_bgm / generate_sfx (folder + generator; tests pass a fake bridge). */
    chatAudio?: ChatAudioDeps;
  }) {
    this.db = deps.db;
    this.vault = deps.vault;
    this.wsHub = deps.wsHub;
    this.skillsManager = deps.skillsManager;
    this.runner = deps.runner;
    this.fetchImpl = deps.fetchImpl;
    this.mcpManager = deps.mcpManager;
    this.videoOrchestrator = deps.videoOrchestrator;
    this.webClient = deps.webClient;
    this.videoSearchRoots = deps.videoSearchRoots;
    this.audioSearchRoots = deps.audioSearchRoots;
    this.attachments = deps.attachments;
    this.mcpDiscoveryEnv = deps.mcpDiscoveryEnv;
    this.chatAudio = deps.chatAudio;
  }

  private recordToolStep(input: {
    signalId: string;
    stepName: ToolStepName;
    status: ToolStepStatus;
    inputObj?: unknown;
    outputObj?: unknown;
    errorMessage?: string | null;
    durationMs?: number | null;
  }): ToolRunRecord {
    const toolRun = this.db.upsertToolRun({
      signalId: input.signalId,
      stepName: input.stepName,
      status: input.status,
      inputJson: input.inputObj !== undefined ? JSON.stringify(input.inputObj) : null,
      outputJson: input.outputObj !== undefined ? JSON.stringify(input.outputObj) : null,
      errorMessage: input.errorMessage ?? null,
      durationMs: input.durationMs ?? null,
    });
    this.wsHub.broadcast({ type: 'tool:step', payload: { toolRun } });
    return toolRun;
  }

  async ingestTelegramMessage(input: {
    channelId: string;
    channelName: string;
    messageId: string;
    rawText: string;
  }): Promise<SignalRecord | null> {
    const target = extractPrimaryTokenTarget(input.rawText);
    if (!target) return null;

    const filters = this.db.getFilterSettings();
    if (filters.dedupeMinutes > 0) {
      const since = new Date(Date.now() - filters.dedupeMinutes * 60_000).toISOString();
      if (this.db.hasRecentAddressSignal(target.address, since)) {
        return null;
      }
    }

    let signal: SignalRecord;
    try {
      signal = this.db.createSignal({
        sourceType: 'telegram',
        sourceChannelId: input.channelId,
        sourceChannelName: input.channelName,
        sourceMessageId: input.messageId,
        rawText: input.rawText,
        extractedAddress: target.address,
        chainHint: target.chainHint,
        status: 'pending',
      });
    } catch {
      return null; // Duplicate telegram (channelId, messageId)
    }

    this.wsHub.broadcast({ type: 'signal:created', payload: { signal } });
    this.recordToolStep({
      signalId: signal.id,
      stepName: 'telegram_parse',
      status: 'success',
      inputObj: { channel: input.channelName, messageId: input.messageId },
      outputObj: target,
      durationMs: 1,
    });

    signal = await this.enrichWithDexscreener(signal, target);

    const activeProfile = this.db.getActiveProfile();
    if (!filters.autoAnalyze || !activeProfile) {
      const reason = !filters.autoAnalyze
        ? 'Auto-Analyze is OFF'
        : 'No active LLM profile configured';
      this.recordToolStep({
        signalId: signal.id,
        stepName: 'prefilter_check',
        status: 'skipped',
        outputObj: { reason },
        durationMs: 0,
      });
      return signal;
    }

    const rejectReason = evaluatePrefilters(signal.dexscreener, filters);
    if (rejectReason) {
      this.recordToolStep({
        signalId: signal.id,
        stepName: 'prefilter_check',
        status: 'skipped',
        inputObj: filters,
        outputObj: { passed: false, reason: rejectReason },
        durationMs: 1,
      });
      const updated = this.db.updateSignal(signal.id, {
        status: 'filtered_out',
        filterReason: rejectReason,
      })!;
      this.wsHub.broadcast({ type: 'signal:updated', payload: { signal: updated } });
      return updated;
    }

    this.recordToolStep({
      signalId: signal.id,
      stepName: 'prefilter_check',
      status: 'success',
      inputObj: filters,
      outputObj: { passed: true },
      durationMs: 1,
    });

    return this.analyzeSignal(signal.id, { force: false });
  }

  async runManualScan(rawInput: string): Promise<SignalRecord> {
    const target = extractPrimaryTokenTarget(rawInput);
    if (!target) {
      throw new Error('Could not find a valid EVM/Solana address or Dexscreener URL');
    }

    let signal = this.db.createSignal({
      sourceType: 'manual',
      sourceChannelId: null,
      sourceChannelName: 'Manual Scan',
      sourceMessageId: null,
      rawText: rawInput.trim(),
      extractedAddress: target.address,
      chainHint: target.chainHint,
      status: 'pending',
    });
    this.wsHub.broadcast({ type: 'signal:created', payload: { signal } });

    this.recordToolStep({
      signalId: signal.id,
      stepName: 'manual_input',
      status: 'success',
      inputObj: { input: rawInput.trim() },
      outputObj: target,
      durationMs: 1,
    });

    signal = await this.enrichWithDexscreener(signal, target);

    this.recordToolStep({
      signalId: signal.id,
      stepName: 'prefilter_check',
      status: 'skipped',
      outputObj: { reason: 'Manual scan bypasses pre-filters' },
      durationMs: 0,
    });

    const activeProfile = this.db.getActiveProfile();
    if (!activeProfile) {
      return signal;
    }
    return this.analyzeSignal(signal.id, { force: true });
  }

  private async enrichWithDexscreener(
    signal: SignalRecord,
    target: { kind: 'pair' | 'token'; chainHint: string | null; address: string }
  ): Promise<SignalRecord> {
    const started = Date.now();
    this.recordToolStep({
      signalId: signal.id,
      stepName: 'dexscreener_fetch',
      status: 'running',
      inputObj: target,
    });
    try {
      const snapshot = await fetchDexscreenerSnapshot(target, this.fetchImpl);
      const durationMs = Date.now() - started;
      const updated = this.db.updateSignal(signal.id, {
        dexscreener: snapshot,
        chainHint: snapshot?.chainId ?? signal.chainHint,
      })!;
      this.recordToolStep({
        signalId: signal.id,
        stepName: 'dexscreener_fetch',
        status: 'success',
        inputObj: target,
        outputObj: snapshot
          ? {
              symbol: snapshot.baseToken.symbol,
              chainId: snapshot.chainId,
              liquidityUsd: snapshot.liquidityUsd,
              volume24h: snapshot.volume.h24,
              pairCount: snapshot.pairCount,
            }
          : { found: false },
        durationMs,
      });
      this.wsHub.broadcast({ type: 'signal:updated', payload: { signal: updated } });
      return updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.recordToolStep({
        signalId: signal.id,
        stepName: 'dexscreener_fetch',
        status: 'error',
        inputObj: target,
        errorMessage: msg,
        durationMs: Date.now() - started,
      });
      return signal;
    }
  }

  async refreshMetrics(signalId: string): Promise<SignalRecord> {
    const signal = this.db.getSignal(signalId);
    if (!signal) throw new Error('Signal not found');
    const target = extractPrimaryTokenTarget(signal.rawText) ?? {
      kind: 'token' as const,
      chainHint: signal.chainHint,
      address: signal.extractedAddress,
    };
    return this.enrichWithDexscreener(signal, target);
  }

  abortSignal(signalId: string): boolean {
    const ctrl = this.activeAborts.get(signalId);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  async analyzeSignal(
    signalId: string,
    _opts: { force?: boolean } = {}
  ): Promise<SignalRecord> {
    let signal = this.db.getSignal(signalId);
    if (!signal) throw new Error('Signal not found');
    if (this.activeAborts.has(signalId)) {
      throw new Error('Analysis already in progress for this signal');
    }

    const profile = this.db.getActiveProfile();
    if (!profile) {
      throw new Error('No active LLM profile configured. Add and activate one in Settings.');
    }

    const apiKey = this.vault.getLlmKey(profile.id) ?? '';
    const memPrompt = formatMemoriesForPrompt(this.db.listMemories(15));
    const analysisLang = resolveSignalLanguage(this.db, signalId);
    const langLine = analysisLang
      ? `\n\nWrite the analysis in ${analysisLang.name} (the user's language), whatever language the Telegram post is in.`
      : '';
    const systemPrompt = this.skillsManager.buildSystemPrompt(
      `${profile.systemPrompt}\n\n${RESPONSE_STYLE_RULES}\n\n${buildDateContext(new Date()).replace(/ When the user mentions[\s\S]*$/, '')}${langLine}${memPrompt}`,
      {
        excludeSlugs: new Set(['youtube-viral-clipper', 'bgm-sfx-generator']),
      }
    );
    const contextPrompt = formatSignalContext(signal);

    signal = this.db.updateSignal(signalId, { status: 'analyzing', filterReason: null })!;
    this.wsHub.broadcast({ type: 'signal:updated', payload: { signal } });

    const started = Date.now();
    this.recordToolStep({
      signalId,
      stepName: 'llm_analyze',
      status: 'running',
      inputObj: { profile: profile.name, model: profile.model },
    });

    const assistantMsg = this.db.createChatMessage({
      signalId,
      role: 'assistant',
      content: '',
      modelUsed: profile.model,
    });
    this.wsHub.broadcast({ type: 'chat:start', payload: { message: assistantMsg } });

    const controller = new AbortController();
    this.activeAborts.set(signalId, controller);
    let streamedText = '';

    try {
      const { fullText } = await streamCompletion({
        profile,
        apiKey,
        systemPrompt,
        messages: [{ role: 'user', content: contextPrompt }],
        signal: controller.signal,
        onChunk: (chunk) => {
          streamedText += chunk;
          this.wsHub.broadcast({
            type: 'chat:chunk',
            payload: { signalId, messageId: assistantMsg.id, chunk },
          });
        },
        fetchImpl: this.fetchImpl,
      });

      const verdict = parseVerdict(fullText);
      this.db.updateChatMessageContent(assistantMsg.id, fullText);
      this.recordToolStep({
        signalId,
        stepName: 'llm_analyze',
        status: 'success',
        inputObj: { profile: profile.name, model: profile.model },
        outputObj: { verdict, chars: fullText.length },
        durationMs: Date.now() - started,
      });
      const doneSignal = this.db.updateSignal(signalId, {
        status: 'completed',
        verdict,
      })!;
      this.wsHub.broadcast({
        type: 'chat:done',
        payload: { signalId, messageId: assistantMsg.id, content: fullText, verdict },
      });
      this.wsHub.broadcast({ type: 'signal:updated', payload: { signal: doneSignal } });
      return doneSignal;
    } catch (err) {
      if (controller.signal.aborted) {
        const partial = streamedText.trim()
          ? `${streamedText}\n\n_[Stopped by user]_`
          : '_[Stopped by user]_';
        const verdict = streamedText.trim() ? parseVerdict(streamedText) : signal.verdict;
        const nextStatus = streamedText.trim() ? 'completed' : 'pending';
        this.db.updateChatMessageContent(assistantMsg.id, partial);
        this.recordToolStep({
          signalId,
          stepName: 'llm_analyze',
          status: 'skipped',
          inputObj: { profile: profile.name, model: profile.model },
          outputObj: { reason: 'Stopped by user', chars: streamedText.length },
          durationMs: Date.now() - started,
        });
        const stoppedSignal = this.db.updateSignal(signalId, {
          status: nextStatus,
          verdict,
        })!;
        this.wsHub.broadcast({
          type: 'chat:done',
          payload: { signalId, messageId: assistantMsg.id, content: partial, verdict },
        });
        this.wsHub.broadcast({ type: 'signal:updated', payload: { signal: stoppedSignal } });
        return stoppedSignal;
      }

      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeError = redactSecrets(rawMsg, this.vault.getAllKnownSecrets());
      this.db.updateChatMessageContent(
        assistantMsg.id,
        `⚠️ Analysis failed: ${safeError}`
      );
      this.recordToolStep({
        signalId,
        stepName: 'llm_analyze',
        status: 'error',
        inputObj: { profile: profile.name, model: profile.model },
        errorMessage: safeError,
        durationMs: Date.now() - started,
      });
      const errSignal = this.db.updateSignal(signalId, { status: 'error' })!;
      this.wsHub.broadcast({
        type: 'chat:error',
        payload: { signalId, messageId: assistantMsg.id, error: safeError },
      });
      this.wsHub.broadcast({ type: 'signal:updated', payload: { signal: errSignal } });
      return errSignal;
    } finally {
      if (this.activeAborts.get(signalId) === controller) {
        this.activeAborts.delete(signalId);
      }
    }
  }

  async startGeneralChat(
    userMessage: string,
    opts: { attachmentIds?: string[] } = {}
  ): Promise<{ signal: SignalRecord; message: ChatMessageRecord }> {
    const trimmed = userMessage.trim();
    const attachmentIds = opts.attachmentIds ?? [];
    if (!trimmed && attachmentIds.length === 0) {
      throw new Error('Message cannot be empty');
    }
    if (attachmentIds.length > 0) {
      if (!this.attachments) throw new AttachmentError('Image attachments are not available');
      this.attachments.assertClaimable(attachmentIds, '');
    }
    const profile = this.db.getActiveProfile();
    if (!profile) {
      throw new Error(adviseOnError('No active LLM profile configured'));
    }

    const title =
      trimmed.replace(/\s+/g, ' ').slice(0, 60) || (attachmentIds.length ? 'Image chat' : 'New Chat');
    const signal = this.db.createSignal({
      agentType: 'chat',
      title,
      sourceType: 'chat',
      sourceChannelId: null,
      sourceChannelName: 'General Chat',
      sourceMessageId: null,
      rawText: trimmed,
      extractedAddress: `chat:${crypto.randomUUID().slice(0, 8)}`,
      chainHint: null,
      status: 'completed',
      verdict: 'NEUTRAL',
    });
    this.wsHub.broadcast({ type: 'signal:created', payload: { signal } });
    const message = await this.sendFollowUpChat(signal.id, trimmed, { attachmentIds });
    const updated = this.db.getSignal(signal.id) ?? signal;
    return { signal: updated, message };
  }

  async sendFollowUpChat(
    signalId: string,
    userMessage: string,
    opts: {
      /** Continue the conversation with this model-only context instead of a new user message. */
      internalContext?: string;
      /** Uploaded images (POST /api/attachments) to send with this message. */
      attachmentIds?: string[];
    } = {}
  ): Promise<ChatMessageRecord> {
    const signal = this.db.getSignal(signalId);
    if (!signal) throw new Error('Signal not found');
    if (this.activeAborts.has(signalId)) {
      throw new Error('Analysis or chat already in progress for this signal');
    }

    const profile = this.db.getActiveProfile();
    if (!profile) {
      throw new Error(adviseOnError('No active LLM profile configured'));
    }

    const trimmedInput = userMessage.trim();
    const internal = opts.internalContext !== undefined;
    const attachmentIds = internal ? [] : [...new Set(opts.attachmentIds ?? [])];
    if (attachmentIds.length > MAX_CHAT_ATTACHMENTS) {
      throw new AttachmentError(`At most ${MAX_CHAT_ATTACHMENTS} images per message`);
    }
    if (attachmentIds.length > 0) {
      if (!this.attachments) throw new AttachmentError('Image attachments are not available');
      this.attachments.assertClaimable(attachmentIds, signalId);
    } else if (!internal && !trimmedInput) {
      throw new Error('Message cannot be empty');
    }
    if (!internal && /^\/compact\b/i.test(trimmedInput)) {
      const res = await this.compactSession(signalId);
      return res.message;
    }
    if (!internal && /^\/handoff\b/i.test(trimmedInput)) {
      const spawnNewChat = /\bnew\b/i.test(trimmedInput);
      const res = await this.handoffSession(signalId, { spawnNewChat });
      return (
        res.message ??
        this.db.createChatMessage({
          signalId,
          role: 'assistant',
          content: res.handoffMarkdown,
          modelUsed: profile.model,
        })
      );
    }

    if (!internal) {
      const userMsg = this.db.createChatMessage({
        signalId,
        role: 'user',
        content: trimmedInput,
        modelUsed: null,
      });
      if (attachmentIds.length > 0) {
        userMsg.attachments = this.db.claimAttachments(attachmentIds, signalId, userMsg.id).map(
          ({ id, filename, mimeType, sizeBytes }) => ({ id, filename, mimeType, sizeBytes })
        );
      }
      this.wsHub.broadcast({ type: 'chat:start', payload: { message: userMsg } });

      // Learn explicit nicknames or persistent preferences immediately so this turn already uses them
      const directMem = extractDirectMemoryFromUserMessage(userMessage);
      if (directMem) {
        this.db.upsertMemory(directMem);
      }
    }

    // Only what the user typed decides the reply language: resume context is not stored and
    // "Send Result to Chat" messages are skipped, so English tool output cannot flip it.
    const userLang: DetectedLanguage | null = resolveSignalLanguage(this.db, signalId);
    const ui = toUiLang(userLang);

    const slash = internal ? null : parseSlashSkill(this.skillsManager, trimmedInput);
    if (slash && slash.kind !== 'skill') {
      const enabled = this.skillsManager
        .listSkills()
        .filter((s) => s.enabled)
        .map((s) => `\`/${s.slug}\``)
        .join(', ');
      const content =
        slash.kind === 'disabled'
          ? uiText('skillDisabled', ui, { slug: slash.slug })
          : uiText('skillMissing', ui, { slug: slash.slug, enabled });
      const reply = this.db.createChatMessage({ signalId, role: 'assistant', content, modelUsed: null });
      this.wsHub.broadcast({ type: 'chat:start', payload: { message: reply } });
      this.wsHub.broadcast({ type: 'chat:done', payload: { signalId, messageId: reply.id, content } });
      return reply;
    }
    let invokedSkillBlock = '';
    if (slash?.kind === 'skill') {
      invokedSkillBlock = `\n\n## Skill run by the user: /${slash.skill.slug}\nThe user typed /${slash.skill.slug} to run this skill now. Follow its instructions for this turn${slash.args ? '' : ', applied to the current conversation'}.\n${renderSkillForModel(this.skillsManager, slash.skill)}`;
      this.recordToolStep({
        signalId,
        stepName: 'skill_use',
        status: 'success',
        inputObj: { slug: slash.skill.slug, via: 'slash' },
        outputObj: { name: slash.skill.name },
        durationMs: 0,
      });
    }

    const history = this.db
      .listChatMessages(signalId)
      .filter(
        (m) =>
          (m.role === 'user' || m.role === 'assistant') &&
          (m.content.trim().length > 0 || (m.attachments?.length ?? 0) > 0) &&
          !m.content.startsWith('⚠️ ')
      );

    // Images go to the model only with the newest user message; older ones become a text note so
    // a long chat does not resend every screenshot. The note is also there for the newest images,
    // so a router that silently drops images cannot make the model believe there were none.
    const lastUserWithImages = [...history].reverse().find((m) => m.role === 'user');
    const turnImages =
      this.attachments && lastUserWithImages?.attachments?.length
        ? this.attachments.loadForModel(lastUserWithImages.attachments)
        : [];
    const imageNote = (m: ChatMessageRecord): string => {
      const names = (m.attachments ?? []).map((a) => a.filename).join(', ');
      if (!names) return '';
      return m === lastUserWithImages && turnImages.length > 0
        ? `[The user attached ${m.attachments!.length} image(s): ${names}]`
        : `[Earlier image(s), not resent: ${names}]`;
    };
    const toRaw = (m: ChatMessageRecord): { role: 'user' | 'assistant'; content: string; images?: LlmImage[] } => {
      const note = m.role === 'user' ? imageNote(m) : '';
      return {
        role: m.role as 'user' | 'assistant',
        content: note
          ? `${m.content}${m.content ? '\n\n' : ''}${note}`
          : m.role === 'assistant'
            ? stripThinking(m.content)
            : m.content,
        ...(m === lastUserWithImages && turnImages.length > 0 ? { images: turnImages } : {}),
      };
    };

    const rawMessages: Array<{ role: 'user' | 'assistant'; content: string; images?: LlmImage[] }> =
      signal.agentType === 'chat'
        ? history.map(toRaw)
        : [{ role: 'user', content: formatSignalContext(signal) }, ...history.map(toRaw)];

    const llmMessages: LlmChatMessage[] = [];
    for (const msg of rawMessages) {
      const prev = llmMessages.at(-1);
      if (prev && prev.role === msg.role) {
        prev.content = `${prev.content}\n\n${msg.content}`;
        if (msg.images) prev.images = [...(prev.images ?? []), ...msg.images];
      } else {
        llmMessages.push({ ...msg });
      }
    }
    if (internal) {
      // Result of an approved action, shown to the model but not stored as a user bubble.
      const context = `${opts.internalContext ?? ''}\n\n${buildLanguageReminder(userLang)}`;
      const prev = llmMessages.at(-1);
      if (prev && prev.role === 'user') {
        prev.content = `${prev.content}\n\n${context}`;
      } else {
        llmMessages.push({ role: 'user', content: context });
      }
    }

    const assistantMsg = this.db.createChatMessage({
      signalId,
      role: 'assistant',
      content: '',
      modelUsed: profile.model,
    });
    this.wsHub.broadcast({ type: 'chat:start', payload: { message: assistantMsg } });

    const apiKey = this.vault.getLlmKey(profile.id) ?? '';
    const cap = await collectCapabilitySnapshot({
      db: this.db,
      vault: this.vault,
      skillsManager: this.skillsManager,
      runner: this.runner,
    }).catch(() => null);
    const capGuidance = cap ? `\n\n${buildCapabilityGuidance(cap)}` : '';
    const enabledTools = this.db.listTools().filter((t) => t.enabled);
    // Clipper jobs started from this session (via start_video_clip_job): its tools may act on them.
    const linkedClipJobs = this.db
      .listSignals(200)
      .filter((s) => s.agentType === 'video_clip' && s.videoJob?.sourceChatId === signal.id);
    const toolHandlers: ToolHandler[] = [
      ...(signal.agentType === 'chat' ? BUILTIN_CHAT_TOOLS : []),
      ...(signal.agentType === 'chat' || signal.agentType === 'video_clip' ? buildSkillTools(this.skillsManager) : []),
      ...(signal.agentType === 'chat' && this.mcpManager ? buildMcpConnectTools(this.mcpDiscoveryEnv) : []),
      ...((signal.agentType === 'chat' || signal.agentType === 'video_clip') && this.videoOrchestrator
        ? [
            ...buildVideoJobBridgeTools(this.videoOrchestrator, this.localVideoProvenance),
            ...buildLocalVideoTools({
              video: this.videoOrchestrator,
              provenance: this.localVideoProvenance,
              roots: this.videoSearchRoots,
              audioRoots: this.audioSearchRoots,
            }),
            ...buildEditStyleTools({
              video: this.videoOrchestrator,
              skills: this.skillsManager,
              provenance: this.localVideoProvenance,
            }),
          ]
        : []),
      ...(signal.agentType === 'chat' && this.chatAudio ? buildChatAudioTools(this.chatAudio) : []),
      ...(((signal.agentType === 'video_clip' && signal.videoJob) ||
        (signal.agentType === 'chat' && linkedClipJobs.length > 0)) &&
      this.videoOrchestrator
        ? buildClipperTools(this.videoOrchestrator, this.localVideoProvenance)
        : []),
      ...buildWebTools({ provenance: this.webProvenance, client: this.webClient }),
      ...enabledTools.map(registeredToolHandler),
      ...(this.mcpManager
        ? buildMcpToolHandlers({ db: this.db, manager: this.mcpManager, mode: signal.agentType })
        : []),
    ];
    const handlerMap = new Map(toolHandlers.map((h) => [h.spec.name, h]));
    const video = this.videoOrchestrator;
    const stateBlock =
      signal.agentType === 'video_clip' && signal.videoJob
        ? buildClipperStateBlock({
            signal,
            capability: cap,
            clipsDir: video?.getClipsDir(signal.id),
            isClipBusy: video ? (clipId) => video.isClipBusy(signal.id, clipId) : undefined,
            canRender: handlerMap.has('render_clips'),
            linkedClipJobs,
          })
        : signal.agentType === 'chat'
          ? buildChatStateBlock({
              skillsDir: this.skillsManager.getSkillsDir(),
              pendingActions: this.db.listPendingActions(signal.id),
              linkedClipJobs,
            })
          : '';
    const stateGuidance = stateBlock ? `\n\n${stateBlock}` : '';
    const toolRules =
      signal.agentType === 'chat'
        ? `\n\nTOOL RULES:
1. NEVER tell the user an approval card was created (or tell them to click "Approve & Run") unless you actually called the tool and its result confirmed the card exists.
2. DO NOT spam terminal commands when you already have enough context to give a practical, direct answer. Only propose a terminal command when a CLI install/check is genuinely necessary.${
            handlerMap.has('start_video_clip_job')
              ? `
3. When the user sends a YouTube link or a local video path (or a "📎 Video:" attachment line) and wants clips, highlights, or a clip proposal, call start_video_clip_job right away. When they name a video file without its path ("cek file Foltyn di Downloads"), call find_local_videos first. To study a reference video they linked ("cek video ini"), call download_youtube_video. Never use terminal yt-dlp/ffmpeg for this and never invent timestamps before the tool returns. Then summarize the returned clips. When the user wants edits, a look/style, a render or audio for that job, keep working here with the Clipper tools (edit_clip, set_clip_style, preview_frame, render_clips, mix_clip_audio) and pass the job's jobId from AXON STATE; mention the "Open in Clipper →" card only for previewing. For an edited Short look (jump cuts, zoom per cut, transitions, "tiru gaya video ini") load use_skill {"slug":"${EDITOR_SKILL_SLUG}"} first; analyze a reference video with analyze_reference_style.`
              : ''
          }${
            handlerMap.has('propose_add_mcp_server')
              ? `
4. When the user asks to connect/add an MCP server ("connect ke MCP Blender-ku"), call find_mcp_configs first, then propose_add_mcp_server with the configId it returned. Only invent a command when nothing was found and the user told you what to run. Never write env/secret values yourself.`
              : ''
          }${
            handlerMap.has('generate_bgm')
              ? `
5. When the user asks to generate/make music, BGM, a beat, a backsound or a sound effect ("generate bgm random tema lofi", "bikin sfx whoosh"), call generate_bgm (music) or generate_sfx (effects) right away; pick a sensible prompt yourself when they say "random". Never say chat has no audio tool, never send them to Clipper for this, and never use the terminal for it. At most 2 generations per message.`
              : ''
          }`
        : signal.agentType === 'video_clip' && handlerMap.has('render_clips')
          ? `\n\nCLIPPER TOOL RULES:
1. When the user asks to render ("render", "klik render", "render semua", "render clip 2"), call render_clips right away; for SFX/BGM on a rendered clip call mix_clip_audio. Never answer that you cannot click buttons.
2. Report only what the tool result says (file names, errors). If it failed, give the fix from the error in one line.
3. Do not output the clip JSON array in the same reply as a render unless the user also asked to change clips.
4. To change clips use the tools, not the JSON array: edit_clip (start/end/title), add_clip, remove_clip. Find real timestamps with search_transcript first; never invent them.
5. For the look of a clip ("bikin kayak Shorts gaming", "facecam di atas", "caption per kata", "sub warna-warni", "kasih emoji", "kasih judul", "zoom") call set_clip_style (captionStyle "colorful" + captionOptions for multi-colored one-word captions and emoji). split_facecam needs the facecam box: call detect_facecam first; if it finds none or the user says the box is wrong, ask them to drag a box around the facecam in the clip panel (preview_frame shows a frame there). Never guess the box yourself. After style or timing changes, call render_clips when the user wants the video.
6. To clip a different video from here, call start_video_clip_job with the link, the "📎 Video:" path, or a path from find_local_videos; it opens as its own Clipper session. Find a video file the user names with find_local_videos (never say you cannot see their folders), and download/study a reference YouTube video with download_youtube_video. A job you start appears under "Jobs started from this session" in CLIPPER STATE: continue on it in the same reply by passing its jobId to edit_clip / set_clip_style / preview_frame / render_clips / mix_clip_audio. Never ask the user to open that other session to continue.
7. For the user's OWN music or sound effects ("pakai lagu di folder Music", "pakai sfx boom.wav", a "📎 Audio:" attachment) call find_local_audio when you need the path, then mix_clip_audio with bgmFile / sfxFiles (atSec counted from the clip start). Never generate Lyria BGM when they gave their own song. Each mix starts from the clean render, so include every sound the clip should keep.
8. Editing like a Short (jump cuts, zoom per cut, punch-ins, transitions "zoom_ghost" / "flash" / "whip", stitching several moments into one clip): first call use_skill {"slug":"${EDITOR_SKILL_SLUG}"} and follow its recipes. Stitch moments with edit_clip/add_clip \`cuts\`; set the rhythm with set_clip_style \`pacing\` (trimSilences, zoomRhythm, punchInZoom, jumpTransition); the renderer does the cutting and zooming itself. To copy a reference video's look ("tiru gaya video ini"), call analyze_reference_style on its file, apply the suggested layout + pacing, and offer save_edit_recipe so the look can be reused later.
9. Only claim abilities your tools have. Emoji are static pictures that pop in over the captions (from a bundled set), not animated stickers. You cannot add B-roll, animated stickers/GIFs, speed ramps or motion-tracked zooms yet: say so plainly instead of promising them.`
          : '';
    let useNativeTools = toolHandlers.length > 0 && profile.toolMode !== 'text';
    const toolProtocolFor = (native: boolean) =>
      toolHandlers.length === 0
        ? ''
        : `${native ? '' : renderTextToolProtocol(toolHandlers)}${toolRules}`;

    const looksLikeCryptoTemplate =
      /VERDICT\s*:\s*BULLISH/i.test(profile.systemPrompt) ||
      /Always start your very first line/i.test(profile.systemPrompt);

    const allMemories = this.db.listMemories(60);
    const aiName = resolveAiAssistantName(allMemories);
    const relevantMemories = selectRelevantMemories({
      memories: allMemories,
      queryText: userMessage,
      agentType: signal.agentType,
      limit: 12,
    });
    const memBlock = formatMemoriesForPrompt(relevantMemories);
    const memoryLearnRule =
      signal.agentType === 'chat'
        ? `\n\nADAPTIVE SELF-LEARNING RULE: Remember the difference between YOUR identity (AI assistant = "${aiName}") and the human user. When the user gives you a correction, praises a specific style/result, teaches a recurring rule, or confirms a winning workflow, append [[MEMORY:lesson|<concise actionable takeaway>]], [[MEMORY:workflow|<reusable workflow rule>]], [[MEMORY:preference|<preference>]], or [[MEMORY:persona|AI assistant name is <Name>]] at the very end. If a reusable multi-step playbook emerges and the user wants to keep it permanently, call propose_save_skill to create/update a SKILL.md.`
        : '';

    const languageLockRule = `\n\n${buildLanguageRule(userLang)} Prefer answering from what you already know over extra terminal verification.\n\n${RESPONSE_STYLE_RULES}\n\n${GROUNDING_RULES}\n\n${buildDateContext(new Date())}`;

    const chatPersonaPrompt = looksLikeCryptoTemplate
      ? `${VERSATILE_ASSISTANT_ROLE(aiName)}
Reply to simple greetings with one short friendly line in the user's language.${languageLockRule}${memBlock}${memoryLearnRule}`
      : `Your name as the AI assistant is "${aiName}".${languageLockRule}\n${profile.systemPrompt}${memBlock}${memoryLearnRule}`;

    const videoPersonaPrompt = looksLikeCryptoTemplate
      ? `You are ${aiName}, a sharp short-form video editor and audio planning assistant.${languageLockRule}${memBlock}`
      : `Your name as the AI assistant is "${aiName}".${languageLockRule}\n${profile.systemPrompt}${memBlock}`;

    const composeSystemPrompt = (toolCallingProtocol: string): string =>
      `${composeBasePrompt(toolCallingProtocol)}${invokedSkillBlock}${
        turnImages.length > 0
          ? `\n\nIMAGES: The newest user message carries ${turnImages.length} image(s). Describe only what you actually see in them. If you received no image content (only the "[The user attached ...]" note), say plainly that you cannot see the image and that the active model may not support images — never guess or invent what it shows.`
          : ''
      }`;
    const composeBasePrompt = (toolCallingProtocol: string): string => {
      const baseSystemPrompt =
        signal.agentType === 'chat'
          ? `${chatPersonaPrompt}${capGuidance}${stateGuidance}${toolCallingProtocol}`
          : signal.agentType === 'video_clip'
            ? `${videoPersonaPrompt}${capGuidance}${stateGuidance}${toolCallingProtocol}\n\nYou are assisting with a short-form video clipping & audio job. Prefer the edit_clip / add_clip / remove_clip / set_clip_style tools for clip changes when they are available. Only for a full rewrite of the list, or to update BGM/SFX plans, include a fenced \`\`\`json\`\`\` array representing the FULL updated clip list (each item: {"title": string, "startSec": number, "endSec": number, "score": number, "hookReason": string, "audioPlan"?: {"bgm": {"model": "lyria-3-clip-preview"|"lyria-3.5", "prompt": string, "targetLufs": -18} | null, "sfx": [{"preset": "whoosh"|"impact"|"riser"|"chime"|"click"|"coin"|"error"|"ambient", "atSec": number, "durationSec"?: number}]}}) followed by a concise explanation. The array is saved the moment you send it: there is no draft or save step. If the user is only asking a question without requesting clip/audio changes, do NOT output a JSON array.`
            : `${profile.systemPrompt}${languageLockRule}${memBlock}${capGuidance}${toolCallingProtocol}`;

      return (
        signal.agentType === 'chat'
          ? this.skillsManager.buildSystemPrompt(baseSystemPrompt, { summaryOnly: true })
          : signal.agentType === 'video_clip'
            ? this.skillsManager.buildSystemPrompt(baseSystemPrompt, {
                excludeSlugs: new Set(['memecoin-momentum', 'rug-risk-checklist']),
              })
            : this.skillsManager.buildSystemPrompt(baseSystemPrompt, {
                excludeSlugs: new Set(['youtube-viral-clipper', 'bgm-sfx-generator']),
              })
      );
    };
    const controller = new AbortController();
    this.activeAborts.set(signalId, controller);
    let streamedText = '';

    try {
      const MAX_TOOL_STEPS = 6;
      const MAX_CALLS_PER_STEP = 4;
      let createdActionThisTurn = false;
      let finalFullText = '';
      let lastFailedCallKey: string | null = null;
      let repeatedFailure = false;
      let toolStepsUsed = 0;
      let systemPrompt = composeSystemPrompt(toolProtocolFor(useNativeTools));
      // Raised once when a thinking model spends its whole output budget before answering.
      let turnProfile = profile;
      let reasoningRetried = false;
      // The model's thinking: streamed live inside <think> ... </think>, saved folded on top.
      let thinkingLog = '';
      let thinkOpen = false;
      const emitRaw = (chunk: string) => {
        streamedText += chunk;
        this.wsHub.broadcast({ type: 'chat:chunk', payload: { signalId, messageId: assistantMsg.id, chunk } });
      };
      const closeThink = () => {
        if (!thinkOpen) return;
        thinkOpen = false;
        emitRaw(`\n${THINK_CLOSE}\n\n`);
      };
      const toolCtx: ToolContext = {
        signalId,
        abortSignal: controller.signal,
        db: this.db,
        vault: this.vault,
        wsHub: this.wsHub,
        fetchImpl: this.fetchImpl,
        capability: cap ?? undefined,
        recordToolStep: (input) => this.recordToolStep(input),
      };

      for (let step = 0; step <= MAX_TOOL_STEPS; step++) {
        const canCallTool = toolHandlers.length > 0 && step < MAX_TOOL_STEPS && !repeatedFailure;
        // Native tool specs stay attached once offered: providers reject tool_use history without them.
        const offerNative = useNativeTools && toolHandlers.length > 0;
        let turnBuffer = '';
        let flushed = !canCallTool;

        let completion: StreamCompletionResult;
        try {
          completion = await streamCompletion({
            profile: turnProfile,
            apiKey,
            systemPrompt,
            messages: llmMessages,
            signal: controller.signal,
            tools: offerNative ? toolHandlers.map((h) => h.spec) : undefined,
            onReasoning: (r) => {
              if (!thinkOpen) {
                thinkOpen = true;
                if (thinkingLog) thinkingLog += '\n\n';
                emitRaw(`${THINK_OPEN}\n`);
              }
              thinkingLog += r;
              emitRaw(r);
            },
            onChunk: (chunk) => {
              closeThink();
              turnBuffer += chunk;
              if (!flushed) {
                const trimmedStart = turnBuffer.trimStart();
                if (!trimmedStart) return;
                const looksLikeToolStart =
                  trimmedStart.startsWith('{') ||
                  trimmedStart.startsWith('```') ||
                  trimmedStart.startsWith(']<>]') ||
                  trimmedStart.startsWith('<tool_call') ||
                  trimmedStart.startsWith('<|tool') ||
                  /^\[\s*<tool_call/i.test(trimmedStart);
                if (!looksLikeToolStart || (trimmedStart.length >= 120 && !/toolCall|tool_call|minimax/i.test(trimmedStart))) {
                  flushed = true;
                  streamedText += turnBuffer;
                  this.wsHub.broadcast({
                    type: 'chat:chunk',
                    payload: { signalId, messageId: assistantMsg.id, chunk: turnBuffer },
                  });
                  turnBuffer = '';
                }
                return;
              }
              streamedText += chunk;
              this.wsHub.broadcast({
                type: 'chat:chunk',
                payload: { signalId, messageId: assistantMsg.id, chunk },
              });
            },
            fetchImpl: this.fetchImpl,
          });
        } catch (err) {
          const nothingStreamed = turnBuffer === '' && toolStepsUsed === 0;
          if (
            offerNative &&
            profile.toolMode === 'auto' &&
            nothingStreamed &&
            isToolsUnsupportedError(err)
          ) {
            // Provider/router refuses the `tools` parameter: remember it and retry in text mode.
            useNativeTools = false;
            this.db.setProfileToolMode(profile.id, 'text');
            systemPrompt = composeSystemPrompt(toolProtocolFor(false));
            step--;
            continue;
          }
          throw err;
        }

        closeThink();
        // Only thinking, no answer and no tool call: never show the thinking as the reply.
        if (completion.reasoningOnly && !controller.signal.aborted && !reasoningRetried) {
          reasoningRetried = true;
          turnProfile = {
            ...turnProfile,
            maxTokens: Math.min(32768, Math.max(turnProfile.maxTokens * 2, 8192)),
          };
          systemPrompt += `\n\nOUTPUT BUDGET: Your previous attempt spent its whole output budget thinking and produced no reply. Think briefly. Then act: call the one tool you need, or answer in a few sentences. If something is unclear, state your assumption in one line and proceed.`;
          step--;
          continue;
        }
        const fullText =
          completion.reasoningOnly && completion.truncated
            ? uiText('reasoningOnly', ui, {
                model: profile.model,
                maxTokens: profile.maxTokens,
                suggested: Math.min(32768, Math.max(profile.maxTokens * 4, 16384)),
              })
            : completion.fullText;
        let calls: ParsedToolCall[] = [];
        let viaNative = false;
        if (canCallTool) {
          if (completion.toolCalls.length > 0) {
            calls = completion.toolCalls.slice(0, MAX_CALLS_PER_STEP);
            viaNative = true;
          } else if (!completion.reasoningOnly) {
            // A tool call written inside the model's thinking is a plan, not a request.
            const textCall = parseTextToolCall(fullText);
            if (textCall) calls = [textCall];
          }
        }

        if (calls.length > 0 && !controller.signal.aborted) {
          toolStepsUsed++;
          const results: Array<{ call: ParsedToolCall; outcome: ToolOutcome }> = [];
          for (const call of calls) {
            const outcome = await runToolCall(call, handlerMap, toolCtx);
            if (outcome.createdApprovalCard) createdActionThisTurn = true;
            results.push({ call, outcome });
          }

          const languageReminder = `Provide a clear, practical response. ${buildLanguageReminder(userLang)}`;
          if (viaNative) {
            llmMessages.push({ role: 'assistant', content: fullText, toolCalls: calls });
            results.forEach((r, idx) => {
              llmMessages.push({
                role: 'tool',
                toolCallId: r.call.id,
                toolName: r.call.name,
                content:
                  idx === results.length - 1
                    ? `${r.outcome.observation}\n\n${languageReminder}`
                    : r.outcome.observation,
              });
            });
          } else {
            llmMessages.push({ role: 'assistant', content: fullText });
            llmMessages.push({
              role: 'user',
              content: `${results[0].outcome.observation}\n\n${languageReminder}`,
            });
          }

          // Stop offering tools when the model repeats the exact call that just failed.
          for (const r of results) {
            if (r.outcome.isError) {
              const key = `${r.call.name}:${JSON.stringify(r.call.arguments)}`;
              if (key === lastFailedCallKey) repeatedFailure = true;
              lastFailedCallKey = key;
            } else {
              lastFailedCallKey = null;
            }
          }
          continue;
        }

        const sanitized = sanitizeLeakedToolCallText(fullText);
        let safeText = sanitized.hadTruncatedToolCall
          ? sanitized.cleaned || uiText('toolCallTruncated', ui, { model: profile.model })
          : fullText;
        if (!safeText.trim() && completion.toolCalls.length > 0) {
          safeText = repeatedFailure
            ? uiText('repeatedToolFailure', ui)
            : uiText('toolStepLimit', ui, { max: MAX_TOOL_STEPS });
        }

        if (!flushed && safeText) {
          streamedText += safeText;
          this.wsHub.broadcast({
            type: 'chat:chunk',
            payload: { signalId, messageId: assistantMsg.id, chunk: safeText },
          });
        } else if (flushed && safeText && !fullText.trim()) {
          streamedText += safeText;
          this.wsHub.broadcast({
            type: 'chat:chunk',
            payload: { signalId, messageId: assistantMsg.id, chunk: safeText },
          });
        }
        finalFullText = safeText;
        break;
      }

      const { cleanText, extracted } = extractAndStripMemoryTags(finalFullText);
      // Memory tags come from model output, which can be steered by untrusted content
      // (Telegram posts, transcripts, GitHub skills, tool output). Anything saved here is
      // injected into every future system prompt, so it needs the user's approval first.
      const knownMemories = new Set(
        this.db.listMemories(200).map((m) => m.content.trim().toLowerCase())
      );
      for (const mem of extracted.slice(0, 3)) {
        if (knownMemories.has(mem.content.trim().toLowerCase())) continue;
        const action = this.db.createPendingAction({
          signalId,
          actionType: 'save_memory',
          title: `Save Memory (${mem.category})`,
          description: 'The assistant wants to remember this in every future session.',
          payload: { memoryCategory: mem.category, memoryContent: mem.content },
        });
        this.wsHub.broadcast({ type: 'action:updated', payload: { action } });
      }
      finalFullText = cleanText || finalFullText;

      // Saved and shown with the thinking folded on top; the history sent to the model strips it.
      const savedText = withThinking(thinkingLog, finalFullText);
      this.db.updateChatMessageContent(assistantMsg.id, savedText);
      if (signal.agentType === 'chat' && !createdActionThisTurn) {
        const fallbackCmd = extractFallbackTerminalCommand(finalFullText);
        if (fallbackCmd) {
          const action = this.db.createPendingAction({
            signalId,
            actionType: 'run_command',
            title: 'Run Terminal Command',
            description: 'Extracted from assistant message for your review & approval',
            payload: { command: fallbackCmd },
          });
          this.wsHub.broadcast({ type: 'action:updated', payload: { action } });
          this.recordToolStep({
            signalId,
            stepName: 'terminal_cmd',
            status: 'success',
            inputObj: { command: fallbackCmd, fallbackExtracted: true },
            outputObj: { actionId: action.id, status: 'pending_approval' },
            durationMs: 0,
          });
        }
      }
      // Re-read: tools (render_clips / mix_clip_audio) or the UI may have changed the job during
      // this turn, and merging into the copy read at turn start would erase those results.
      const freshJob =
        signal.agentType === 'video_clip' ? this.db.getSignal(signalId)?.videoJob ?? null : null;
      if (freshJob) {
        const parsedClips = parseClipsFromLlm(finalFullText, freshJob.durationSec, {
          minClipSec: freshJob.minClipSec,
          maxClipSec: freshJob.maxClipSec,
        });
        if (parsedClips.length > 0) {
          const existingByKey = new Map(
            freshJob.clips.map((c) => [`${c.startSec}:${c.endSec}:${c.title}`, c])
          );
          // Keep each clip's editing style across a JSON rewrite: same clip, else same title,
          // else the style the job already uses.
          const byTitle = new Map(freshJob.clips.map((c) => [c.title.trim().toLowerCase(), c]));
          const jobStyle = freshJob.clips.find((c) => c.style)?.style ?? null;
          const mergedClips = parsedClips.map((parsed) => {
            const prev = existingByKey.get(`${parsed.startSec}:${parsed.endSec}:${parsed.title}`);
            const styleFrom = prev ?? byTitle.get(parsed.title.trim().toLowerCase());
            const c = {
              ...parsed,
              style: styleFrom ? styleFrom.style ?? null : jobStyle ? { ...jobStyle, hookTitle: null, hookHighlight: [] } : null,
              // Pieces only survive when the JSON kept the clip's exact span (a retimed clip is one range).
              cuts: prev?.cuts ?? null,
            };
            const keepRender =
              prev &&
              ((prev.status === 'ready' && prev.outputFilename) ||
                this.videoOrchestrator?.isClipBusy(signalId, prev.id));
            return prev && keepRender
              ? {
                  ...c,
                  id: prev.id,
                  status: prev.status,
                  outputFilename: prev.outputFilename,
                  audioMixed: prev.audioMixed,
                  audioPlan: c.audioPlan ?? prev.audioPlan,
                }
              : c;
          });
          const updated = this.db.updateSignal(signalId, {
            verdict: 'BULLISH',
            videoJob: { ...freshJob, clips: mergedClips },
          });
          if (updated) {
            this.wsHub.broadcast({ type: 'signal:updated', payload: { signal: updated } });
          }
        }
      }
      this.wsHub.broadcast({
        type: 'chat:done',
        payload: { signalId, messageId: assistantMsg.id, content: savedText },
      });
      return { ...assistantMsg, content: savedText };
    } catch (err) {
      if (controller.signal.aborted) {
        const partial = streamedText.trim()
          ? `${streamedText}\n\n_[Stopped by user]_`
          : '_[Stopped by user]_';
        this.db.updateChatMessageContent(assistantMsg.id, partial);
        this.wsHub.broadcast({
          type: 'chat:done',
          payload: { signalId, messageId: assistantMsg.id, content: partial },
        });
        return { ...assistantMsg, content: partial };
      }

      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeError = redactSecrets(rawMsg, this.vault.getAllKnownSecrets());
      const imageRejected = turnImages.length > 0 && /LLM HTTP (400|404|413|415|422)/.test(safeError);
      const advisedError = imageRejected
        ? uiText('imageRejected', ui, { model: profile.model, detail: safeError })
        : adviseOnError(safeError, cap ?? undefined, ui);
      const content = uiText('chatFailed', ui, { error: advisedError });
      this.db.updateChatMessageContent(assistantMsg.id, content);
      this.wsHub.broadcast({
        type: 'chat:error',
        payload: { signalId, messageId: assistantMsg.id, error: advisedError },
      });
      return { ...assistantMsg, content };
    } finally {
      if (this.activeAborts.get(signalId) === controller) {
        this.activeAborts.delete(signalId);
      }
    }
  }

  async approveAction(actionId: string): Promise<PendingActionRecord> {
    const existing = this.db.getPendingAction(actionId);
    if (!existing) throw new Error('Pending action not found');
    if (existing.status !== 'pending') return existing;

    let current = this.db.updatePendingAction(actionId, { status: 'approved' })!;
    this.wsHub.broadcast({ type: 'action:updated', payload: { action: current } });

    const started = Date.now();
    try {
      if (existing.actionType === 'install_skill') {
        const url = existing.payload.skillUrl ?? '';
        this.recordToolStep({
          signalId: existing.signalId,
          stepName: 'github_skills',
          status: 'running',
          inputObj: { url },
        });
        const imported = await this.skillsManager.importFromUrl(url, this.fetchImpl);
        const resultText = `Installed skill "${imported.name}" (${imported.slug})`;
        current = this.db.updatePendingAction(actionId, {
          status: 'executed',
          resultText,
        })!;
        this.recordToolStep({
          signalId: existing.signalId,
          stepName: 'github_skills',
          status: 'success',
          inputObj: { url },
          outputObj: { slug: imported.slug, name: imported.name },
          durationMs: Date.now() - started,
        });
      } else if (existing.actionType === 'mcp_tool_call') {
        if (!this.mcpManager) throw new Error('MCP is not available in this Axon build');
        const serverId = existing.payload.mcpServerId ?? '';
        const serverName = existing.payload.mcpServerName ?? serverId;
        const toolName = existing.payload.mcpTool ?? '';
        const args = existing.payload.mcpArguments ?? {};
        const inputObj = { server: serverName, tool: toolName, arguments: args };
        this.recordToolStep({
          signalId: existing.signalId,
          stepName: 'mcp_tool',
          status: 'running',
          inputObj,
        });
        const res = await this.mcpManager.callTool(serverId, toolName, args);
        current = this.db.updatePendingAction(actionId, {
          status: res.isError ? 'failed' : 'executed',
          resultText: res.text,
        })!;
        this.recordToolStep({
          signalId: existing.signalId,
          stepName: 'mcp_tool',
          status: res.isError ? 'error' : 'success',
          inputObj,
          outputObj: { preview: res.text.slice(0, 1000) },
          errorMessage: res.isError ? res.text.slice(0, 500) : null,
          durationMs: Date.now() - started,
        });
        this.wsHub.broadcast({ type: 'action:updated', payload: { action: current } });
        this.resumeAfterAction(
          existing.signalId,
          `${res.isError ? 'The approved MCP tool call failed.' : 'The user approved the MCP tool call and it ran.'}\n${wrapMcpOutput(serverName, toolName, res.text)}\nUse this result to finish answering the user's last request directly.`
        );
        return current;
      } else if (existing.actionType === 'add_mcp_server') {
        if (!this.mcpManager) throw new Error('MCP is not available in this Axon build');
        const res = await addMcpServerFromAction({
          action: existing,
          db: this.db,
          vault: this.vault,
          manager: this.mcpManager,
          discoveryEnv: this.mcpDiscoveryEnv,
        });
        current = this.db.updatePendingAction(actionId, {
          status: res.ok ? 'executed' : 'failed',
          resultText: res.resultText,
        })!;
        this.recordToolStep({
          signalId: existing.signalId,
          stepName: 'mcp_connect',
          status: res.ok ? 'success' : 'error',
          inputObj: { name: existing.payload.mcpNewServer?.name },
          outputObj: { serverId: res.serverId, tools: res.toolNames.slice(0, 50) },
          errorMessage: res.ok ? null : res.resultText.slice(0, 500),
          durationMs: Date.now() - started,
        });
        this.wsHub.broadcast({ type: 'action:updated', payload: { action: current } });
        this.resumeAfterAction(existing.signalId, res.modelContext);
        return current;
      } else if (existing.actionType === 'save_memory') {
        const content = (existing.payload.memoryContent ?? '').trim();
        if (!content) throw new Error('Memory content is empty');
        const saved = this.db.upsertMemory({
          category: existing.payload.memoryCategory ?? 'preference',
          content,
          source: 'auto',
        });
        current = this.db.updatePendingAction(actionId, {
          status: 'executed',
          resultText: `Saved memory (${saved.category}): ${saved.content}`,
        })!;
      } else if (existing.actionType === 'save_skill') {
        const slug = existing.payload.skillSlug ?? '';
        const rawMarkdown = existing.payload.skillMarkdown ?? '';
        this.recordToolStep({
          signalId: existing.signalId,
          stepName: 'github_skills',
          status: 'running',
          inputObj: { action: 'save_skill', slug },
        });
        const saved = this.skillsManager.saveSkill({
          slug,
          rawMarkdown,
          source: 'ai_drafted',
          enabled: true,
        });
        const resultText = `Saved permanent skill "${saved.name}" (${saved.slug}) and enabled it.`;
        current = this.db.updatePendingAction(actionId, {
          status: 'executed',
          resultText,
        })!;
        this.recordToolStep({
          signalId: existing.signalId,
          stepName: 'github_skills',
          status: 'success',
          inputObj: { action: 'save_skill', slug },
          outputObj: { slug: saved.slug, name: saved.name },
          durationMs: Date.now() - started,
        });
      } else {
        const command = existing.payload.command ?? '';
        this.recordToolStep({
          signalId: existing.signalId,
          stepName: 'terminal_cmd',
          status: 'running',
          inputObj: { command, workingDir: existing.payload.workingDir },
        });
        const res = await runApprovedShellCommand({
          command,
          workingDir: existing.payload.workingDir,
          knownSecrets: this.vault.getAllKnownSecrets(),
        });
        const resultText =
          [
            res.stdout ? `STDOUT:\n${res.stdout}` : '',
            res.stderr ? `STDERR:\n${res.stderr}` : '',
          ]
            .filter(Boolean)
            .join('\n\n') || `(Completed with no output in ${res.durationMs}ms)`;
        current = this.db.updatePendingAction(actionId, {
          status: 'executed',
          resultText,
        })!;
        this.recordToolStep({
          signalId: existing.signalId,
          stepName: 'terminal_cmd',
          status: 'success',
          inputObj: { command },
          outputObj: { preview: resultText.slice(0, 1000) },
          durationMs: res.durationMs,
        });
      }
      this.wsHub.broadcast({ type: 'action:updated', payload: { action: current } });
      return current;
    } catch (err) {
      const rawErr = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.vault.getAllKnownSecrets()
      );
      const advised = adviseOnError(rawErr, undefined, resolveSignalLanguage(this.db, existing.signalId));
      current = this.db.updatePendingAction(actionId, {
        status: 'failed',
        resultText: advised,
      })!;
      this.recordToolStep({
        signalId: existing.signalId,
        stepName:
          existing.actionType === 'install_skill'
            ? 'github_skills'
            : existing.actionType === 'mcp_tool_call'
              ? 'mcp_tool'
              : existing.actionType === 'add_mcp_server'
                ? 'mcp_connect'
                : 'terminal_cmd',
        status: 'error',
        errorMessage: advised,
        durationMs: Date.now() - started,
      });
      this.wsHub.broadcast({ type: 'action:updated', payload: { action: current } });
      return current;
    }
  }

  /** Lets the assistant answer with an approved action's result, without blocking the approve request. */
  private resumeAfterAction(signalId: string, internalContext: string): void {
    if (this.activeAborts.has(signalId)) return; // a turn is already running; the card shows the result
    void this.sendFollowUpChat(signalId, '', { internalContext }).catch(() => {});
  }

  /**
   * "Send Result to Chat": posts an executed action's output as a user message. The wrapper is
   * written in the user's language and the raw output is fenced, and language detection skips
   * these messages, so English terminal output never becomes "the user's language".
   */
  async sendActionResultToChat(actionId: string): Promise<ChatMessageRecord> {
    const action = this.db.getPendingAction(actionId);
    if (!action) throw new Error('Pending action not found');
    if (action.status !== 'executed' && action.status !== 'failed') {
      throw new Error('Only executed or failed actions have a result to send');
    }
    const content = uiText('actionResult', toUiLang(resolveSignalLanguage(this.db, action.signalId)), {
      title: action.title,
      status: action.status,
      output: fenceRaw(action.resultText?.trim() || '(no output)'),
    });
    return this.sendFollowUpChat(action.signalId, content);
  }

  /** Resolves once no turn is running for this signal (used by tests and the resume flow). */
  async waitForIdle(signalId: string, timeoutMs = 10_000): Promise<void> {
    const started = Date.now();
    while (this.activeAborts.has(signalId) && Date.now() - started < timeoutMs) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  rejectAction(actionId: string): PendingActionRecord {
    const existing = this.db.getPendingAction(actionId);
    if (!existing) throw new Error('Pending action not found');
    if (existing.status !== 'pending') return existing;
    const updated = this.db.updatePendingAction(actionId, {
      status: 'rejected',
      resultText: 'Rejected by user',
    })!;
    this.wsHub.broadcast({ type: 'action:updated', payload: { action: updated } });
    return updated;
  }

  private formatTranscriptForSummary(signalId: string): string {
    const messages = this.db.listChatMessages(signalId);
    return messages
      .map((m) => `[${m.role.toUpperCase()}]: ${stripThinking(m.content).slice(0, 1800)}`)
      .join('\n\n')
      .slice(0, 24_000);
  }

  async compactSession(signalId: string): Promise<{
    ok: true;
    message: ChatMessageRecord;
    removedCount: number;
  }> {
    const signal = this.db.getSignal(signalId);
    if (!signal) throw new Error('Session not found');
    if (this.activeAborts.has(signalId)) {
      throw new Error('Wait until the current reply finishes before compacting.');
    }
    const existing = this.db.listChatMessages(signalId);
    if (existing.length < 2) {
      throw new Error('Session is already short — send a few messages before compacting.');
    }

    const profile = this.db.getActiveProfile();
    if (!profile) {
      throw new Error(adviseOnError('No active LLM profile configured'));
    }
    const apiKey = this.vault.getLlmKey(profile.id) ?? '';
    const transcript = this.formatTranscriptForSummary(signalId);

    const { fullText } = await streamCompletion({
      profile,
      apiKey,
      systemPrompt:
        `You compact a chat transcript into a concise, lossless working context summary in ${summaryLanguage(this.db, signalId)}. Output clean markdown with sections: **Goal**, **Decisions & Key Facts**, **Completed Work**, and **Active Context / Next**. Keep it tight and actionable.`,
      messages: [
        {
          role: 'user',
          content: `Compact this session transcript (${existing.length} messages) into a single crisp context summary:\n\n${transcript}`,
        },
      ],
      onChunk: () => {},
      fetchImpl: this.fetchImpl,
    });

    const summaryBody = `📦 **Compacted Session Summary** (${existing.length} messages condensed)\n\n${fullText.trim()}`;
    const { message, removedCount } = this.db.replaceChatMessagesWithSummary(
      signalId,
      summaryBody,
      profile.model
    );
    this.wsHub.broadcast({ type: 'signal:updated', payload: { signal } });
    return { ok: true, message, removedCount };
  }

  async handoffSession(
    signalId: string,
    opts: { spawnNewChat?: boolean } = {}
  ): Promise<{
    ok: true;
    handoffMarkdown: string;
    message?: ChatMessageRecord;
    newSignal?: SignalRecord;
  }> {
    const signal = this.db.getSignal(signalId);
    if (!signal) throw new Error('Session not found');
    if (this.activeAborts.has(signalId)) {
      throw new Error('Wait until the current reply finishes before generating a handoff.');
    }
    const existing = this.db.listChatMessages(signalId);
    if (existing.length === 0) {
      throw new Error('No messages in this session to hand off yet.');
    }

    const profile = this.db.getActiveProfile();
    if (!profile) {
      throw new Error(adviseOnError('No active LLM profile configured'));
    }
    const apiKey = this.vault.getLlmKey(profile.id) ?? '';
    const transcript = this.formatTranscriptForSummary(signalId);

    const { fullText } = await streamCompletion({
      profile,
      apiKey,
      systemPrompt:
        `You write a crisp, structured session HANDOFF note in ${summaryLanguage(this.db, signalId)} so a fresh session can resume immediately with zero lost context. Use markdown headings: ## Goal, ## Done, ## Key Decisions, ## Open Questions, ## Next Steps.`,
      messages: [
        {
          role: 'user',
          content: `Create a structured session handoff from this conversation:\n\n${transcript}`,
        },
      ],
      onChunk: () => {},
      fetchImpl: this.fetchImpl,
    });

    const handoffMarkdown = `🤝 **Session Handoff**\n\n${fullText.trim()}`;

    if (opts.spawnNewChat) {
      const baseTitle = (signal.title ?? 'Chat').replace(/^Handoff:\s*/i, '').slice(0, 48);
      const newSignal = this.db.createSignal({
        agentType: 'chat',
        title: `Handoff: ${baseTitle}`,
        sourceType: 'chat',
        sourceChannelId: null,
        sourceChannelName: null,
        sourceMessageId: null,
        rawText: handoffMarkdown.slice(0, 240),
        extractedAddress: `chat:${crypto.randomUUID().slice(0, 8)}`,
        chainHint: null,
        status: 'completed',
        verdict: 'NEUTRAL',
      });
      const seededMsg = this.db.createChatMessage({
        signalId: newSignal.id,
        role: 'assistant',
        content: `${handoffMarkdown}\n\n---\n_Ready to continue from **Next Steps** whenever you are!_`,
        modelUsed: profile.model,
      });
      this.wsHub.broadcast({ type: 'signal:created', payload: { signal: newSignal } });
      return { ok: true, handoffMarkdown, message: seededMsg, newSignal };
    }

    const msg = this.db.createChatMessage({
      signalId,
      role: 'assistant',
      content: handoffMarkdown,
      modelUsed: profile.model,
    });
    this.wsHub.broadcast({ type: 'chat:start', payload: { message: msg } });
    this.wsHub.broadcast({
      type: 'chat:done',
      payload: { signalId, messageId: msg.id, content: handoffMarkdown },
    });
    return { ok: true, handoffMarkdown, message: msg };
  }
}
