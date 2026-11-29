import crypto from 'node:crypto';
import {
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
import { streamCompletion } from '../llm/client.js';
import type { MediaRunner } from '../media/runner.js';
import { parseClipsFromLlm } from '../media/clipOrchestrator.js';
import { executeRegisteredTool } from '../tools/executor.js';
import {
  browseGithubSkills,
  parseGithubSkillsTarget,
  runApprovedShellCommand,
  searchGithubSkills,
} from '../tools/builtinChatTools.js';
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
import { RESPONSE_STYLE_RULES, VERSATILE_ASSISTANT_ROLE } from './responseStyle.js';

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

export function parseToolCallDetails(text: string): {
  name: string;
  args: string[];
  params: Record<string, string>;
} | null {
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
    const parsed = JSON.parse(candidate) as {
      toolCall?: Record<string, unknown>;
    };
    const tc = parsed?.toolCall;
    if (!tc || typeof tc !== 'object') return null;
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
  } catch {
    return null;
  }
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
    const clipsJson = JSON.stringify(
      vj.clips.map((c) => ({
        title: c.title,
        startSec: c.startSec,
        endSec: c.endSec,
        score: c.score,
        hookReason: c.hookReason,
        status: c.status,
      })),
      null,
      2
    );
    const transcriptExcerpt = vj.transcriptSegments
      .slice(0, 120)
      .map((s) => `[${Math.floor(s.startSec)}s-${Math.floor(s.endSec)}s] ${s.text}`)
      .join('\n');
    const customBrief = vj.customPrompt ? `\nCustom Brief: ${vj.customPrompt}` : '';
    return `Video Clip Job: ${signal.title ?? vj.sourceInput}
Source: ${vj.sourceType} (${vj.sourceInput})
Duration: ${vj.durationSec ?? 'unknown'}s | Aspect Ratio: ${vj.aspectRatio} | Target: ${vj.targetClipCount} clips (${vj.minClipSec}-${vj.maxClipSec}s) | Transcript Source: ${vj.transcriptSource}${customBrief}

Current Suggested Clips:
${clipsJson}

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
  private readonly activeAborts = new Map<string, AbortController>();

  constructor(deps: {
    db: AppDatabase;
    vault: SecretVault;
    wsHub: WsHub;
    skillsManager: SkillsManager;
    runner?: MediaRunner;
    fetchImpl?: typeof fetch;
  }) {
    this.db = deps.db;
    this.vault = deps.vault;
    this.wsHub = deps.wsHub;
    this.skillsManager = deps.skillsManager;
    this.runner = deps.runner;
    this.fetchImpl = deps.fetchImpl;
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
    const systemPrompt = this.skillsManager.buildSystemPrompt(
      `${profile.systemPrompt}\n\n${RESPONSE_STYLE_RULES}${memPrompt}`,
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
    userMessage: string
  ): Promise<{ signal: SignalRecord; message: ChatMessageRecord }> {
    const trimmed = userMessage.trim();
    if (!trimmed) {
      throw new Error('Message cannot be empty');
    }
    const profile = this.db.getActiveProfile();
    if (!profile) {
      throw new Error(adviseOnError('No active LLM profile configured'));
    }

    const title = trimmed.replace(/\s+/g, ' ').slice(0, 60) || 'New Chat';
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
    const message = await this.sendFollowUpChat(signal.id, trimmed);
    const updated = this.db.getSignal(signal.id) ?? signal;
    return { signal: updated, message };
  }

  async sendFollowUpChat(signalId: string, userMessage: string): Promise<ChatMessageRecord> {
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
    if (/^\/compact\b/i.test(trimmedInput)) {
      const res = await this.compactSession(signalId);
      return res.message;
    }
    if (/^\/handoff\b/i.test(trimmedInput)) {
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

    const userMsg = this.db.createChatMessage({
      signalId,
      role: 'user',
      content: trimmedInput,
      modelUsed: null,
    });
    this.wsHub.broadcast({ type: 'chat:start', payload: { message: userMsg } });

    // Learn explicit nicknames or persistent preferences immediately so this turn already uses them
    const directMem = extractDirectMemoryFromUserMessage(userMessage);
    if (directMem) {
      this.db.upsertMemory(directMem);
    }

    const history = this.db
      .listChatMessages(signalId)
      .filter(
        (m) =>
          (m.role === 'user' || m.role === 'assistant') &&
          m.content.trim().length > 0 &&
          !m.content.startsWith('⚠️ ')
      );

    const rawMessages: Array<{ role: 'user' | 'assistant'; content: string }> =
      signal.agentType === 'chat'
        ? history.map((m) => ({
            role: m.role as 'user' | 'assistant',
            content: m.content,
          }))
        : [
            { role: 'user', content: formatSignalContext(signal) },
            ...history.map((m) => ({
              role: m.role as 'user' | 'assistant',
              content: m.content,
            })),
          ];

    const llmMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    for (const msg of rawMessages) {
      const prev = llmMessages.at(-1);
      if (prev && prev.role === msg.role) {
        prev.content = `${prev.content}\n\n${msg.content}`;
      } else {
        llmMessages.push({ ...msg });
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
    const builtinChatToolsDoc =
      signal.agentType === 'chat'
        ? `\n\nBUILT-IN CHAT TOOLS (call ONLY via plain \`\`\`json\\n{"toolCall": ...}\\n\`\`\` with NO XML/model tags):
- search_github_skills: Search GitHub repositories for agent SKILL.md packs or useful CLI tools by keyword (read-only). Format: {"toolCall":{"name":"search_github_skills","query":"video editing ffmpeg"}}
- browse_github_skills: Inspect SKILL.md files inside a specific GitHub repo/folder URL (read-only). Format: {"toolCall":{"name":"browse_github_skills","url":"https://github.com/owner/repo"}}
- propose_install_skill: Propose installing a specific SKILL.md HTTPS raw URL with user approval button. Format: {"toolCall":{"name":"propose_install_skill","url":"https://raw.githubusercontent.com/...","slug":"skill-slug","reason":"why it fits"}}
- propose_save_skill: Promote a proven workflow, recipe, or lesson into a permanent local SKILL.md with user approval button. Format: {"toolCall":{"name":"propose_save_skill","slug":"my-skill-slug","skillName":"Readable Skill Name","description":"When to trigger this skill","body":"## Steps\\n1. ...","reason":"Why saving this as a permanent skill helps"}}
- propose_run_command: Propose a PowerShell terminal command with user approval button (e.g. installing yt-dlp or running checks). Format: {"toolCall":{"name":"propose_run_command","command":"winget install yt-dlp","reason":"Install yt-dlp for YouTube downloads"}}
STRICT RULES:
1. NEVER tell the user a Terminal Approval Card or Skill Approval Card was created (or tell them to click "Approve & Run") unless you FIRST emitted the JSON {"toolCall": ...} block and received a tool observation confirming the card exists.
2. DO NOT spam terminal commands when you already have enough context to give a practical, direct answer. If the user pastes a YouTube URL in General Chat wanting clips or video analysis, point them to Axon's built-in **Clipper** tab in the top bar (1-click auto-clipping with yt-dlp + captions + ffmpeg) instead of repeatedly running manual CLI checks—only propose a terminal command when a CLI install/check is genuinely necessary.`
        : '';

    const registeredToolsDoc =
      enabledTools.length > 0
        ? `\n\nREGISTERED EXTERNAL TOOLS PROTOCOL:
To run one of the registered external tools above, respond ONLY with a fenced \`\`\`json\`\`\` block:
\`\`\`json
{ "toolCall": { "name": "<registered_tool_name>", "args": ["arg1", "arg2"] } }
\`\`\`
After output returns, summarize cleanly for the user.`
        : '';

    const toolCallingProtocol = `${builtinChatToolsDoc}${registeredToolsDoc}`;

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

    const languageLockRule = `\n\nLANGUAGE RULE: ALWAYS reply in the exact same language as the human user's conversation (e.g. casual Indonesian if the user writes in Indonesian), EVEN WHEN terminal STDOUT/STDERR or internal tool observations are in English. Prefer answering from what you already know over extra terminal verification.\n\n${RESPONSE_STYLE_RULES}`;

    const chatPersonaPrompt = looksLikeCryptoTemplate
      ? `${VERSATILE_ASSISTANT_ROLE(aiName)}
Reply to simple greetings with one short friendly line in the user's language.${languageLockRule}${memBlock}${memoryLearnRule}`
      : `Your name as the AI assistant is "${aiName}".${languageLockRule}\n${profile.systemPrompt}${memBlock}${memoryLearnRule}`;

    const videoPersonaPrompt = looksLikeCryptoTemplate
      ? `You are ${aiName}, a sharp short-form video editor and audio planning assistant.${languageLockRule}${memBlock}`
      : `Your name as the AI assistant is "${aiName}".${languageLockRule}\n${profile.systemPrompt}${memBlock}`;

    const baseSystemPrompt =
      signal.agentType === 'chat'
        ? `${chatPersonaPrompt}${capGuidance}${toolCallingProtocol}`
        : signal.agentType === 'video_clip'
          ? `${videoPersonaPrompt}${capGuidance}${toolCallingProtocol}\n\nYou are assisting with a short-form video clipping & audio job. If the user asks to revise timestamps, add/remove/reorder clips, or update BGM/SFX plans, include a fenced \`\`\`json\`\`\` array representing the FULL updated clip list (each item: {"title": string, "startSec": number, "endSec": number, "score": number, "hookReason": string, "audioPlan"?: {"bgm": {"model": "lyria-3-clip-preview"|"lyria-3.5", "prompt": string, "targetLufs": -18} | null, "sfx": [{"preset": "whoosh"|"impact"|"riser"|"chime"|"click"|"coin"|"error"|"ambient", "atSec": number, "durationSec"?: number}]}}) followed by a concise explanation. If the user is only asking a question without requesting clip/audio changes, do NOT output a JSON array.`
          : `${profile.systemPrompt}${languageLockRule}${memBlock}${capGuidance}${toolCallingProtocol}`;

    const systemPrompt =
      signal.agentType === 'chat'
        ? this.skillsManager.buildSystemPrompt(baseSystemPrompt, { summaryOnly: true })
        : signal.agentType === 'video_clip'
          ? this.skillsManager.buildSystemPrompt(baseSystemPrompt, {
              excludeSlugs: new Set(['memecoin-momentum', 'rug-risk-checklist']),
            })
          : this.skillsManager.buildSystemPrompt(baseSystemPrompt, {
              excludeSlugs: new Set(['youtube-viral-clipper', 'bgm-sfx-generator']),
            });
    const controller = new AbortController();
    this.activeAborts.set(signalId, controller);
    let streamedText = '';

    try {
      const MAX_TOOL_STEPS = 4;
      let createdActionThisTurn = false;
      const toolHistory: Array<{
        tool: string;
        args: string[];
        status: 'success' | 'error';
        durationMs: number;
      }> = [];
      let finalFullText = '';

      for (let step = 0; step <= MAX_TOOL_STEPS; step++) {
        const canCallTool =
          (enabledTools.length > 0 || signal.agentType === 'chat') && step < MAX_TOOL_STEPS;
        let turnBuffer = '';
        let flushed = !canCallTool;

        const { fullText } = await streamCompletion({
          profile,
          apiKey,
          systemPrompt,
          messages: llmMessages,
          signal: controller.signal,
          onChunk: (chunk) => {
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

        const toolCall = canCallTool ? parseToolCallDetails(fullText) : null;
        if (toolCall && !controller.signal.aborted) {
          const startedAt = Date.now();
          let observation = '';

          if (toolCall.name === 'search_github_skills') {
            const query = toolCall.params.query || toolCall.args[0] || '';
            this.recordToolStep({
              signalId,
              stepName: 'github_skills',
              status: 'running',
              inputObj: { action: 'search_github_skills', query },
            });
            try {
              const found = await searchGithubSkills({
                query,
                fetchImpl: this.fetchImpl,
                signal: controller.signal,
              });
              this.recordToolStep({
                signalId,
                stepName: 'github_skills',
                status: 'success',
                inputObj: { action: 'search_github_skills', query },
                outputObj: {
                  count: found.repos.length,
                  repos: found.repos.map((r) => r.fullName),
                },
                durationMs: Date.now() - startedAt,
              });
              observation =
                found.repos.length === 0
                  ? `Searched GitHub for "${found.query}" — no matching repositories found.`
                  : `Found ${found.repos.length} GitHub repositories for "${found.query}":\n` +
                    found.repos
                      .map(
                        (r, idx) =>
                          `${idx + 1}. **${r.fullName}** (★ ${r.stars}${r.language ? `, ${r.language}` : ''})\n   - URL: ${r.url}\n   - Description: ${r.description || '(no description)'}${r.topics.length ? `\n   - Topics: ${r.topics.join(', ')}` : ''}`
                      )
                      .join('\n') +
                    `\n\nIf a repo likely contains SKILL.md files, you may call browse_github_skills on its URL to inspect them, or recommend the best options clearly to the user.`;
            } catch (ghErr) {
              const errMsg = adviseOnError(
                ghErr instanceof Error ? ghErr.message : String(ghErr),
                cap ?? undefined
              );
              this.recordToolStep({
                signalId,
                stepName: 'github_skills',
                status: 'error',
                inputObj: { action: 'search_github_skills', query },
                errorMessage: errMsg,
                durationMs: Date.now() - startedAt,
              });
              observation = `Failed to search GitHub skills for "${query}":\n${errMsg}`;
            }
          } else if (toolCall.name === 'browse_github_skills') {
            const url = toolCall.params.url || toolCall.args[0] || '';
            this.recordToolStep({
              signalId,
              stepName: 'github_skills',
              status: 'running',
              inputObj: { url },
            });
            try {
              const found = await browseGithubSkills({
                url,
                fetchImpl: this.fetchImpl,
                signal: controller.signal,
              });
              this.recordToolStep({
                signalId,
                stepName: 'github_skills',
                status: 'success',
                inputObj: { url },
                outputObj: {
                  repo: found.repoLabel,
                  count: found.skills.length,
                  names: found.skills.map((s) => s.name),
                },
                durationMs: Date.now() - startedAt,
              });
              observation =
                found.skills.length === 0
                  ? `Inspected ${found.repoLabel} — no SKILL.md files found.`
                  : `Found ${found.skills.length} skill(s) in ${found.repoLabel}:\n` +
                    found.skills
                      .map(
                        (s, idx) =>
                          `${idx + 1}. **${s.name}** (${s.path})\n   - Description: ${s.description}\n   - Raw URL: ${s.rawUrl}\n   - Excerpt: ${s.preview.replace(/\s+/g, ' ').slice(0, 180)}`
                      )
                      .join('\n') +
                    `\n\nRecommend which skill(s) fit best. If the user wants to install one (or asked you to prepare one), you may call propose_install_skill with its rawUrl or wait for their pick.`;
            } catch (ghErr) {
              const errMsg = adviseOnError(
                ghErr instanceof Error ? ghErr.message : String(ghErr),
                cap ?? undefined
              );
              this.recordToolStep({
                signalId,
                stepName: 'github_skills',
                status: 'error',
                inputObj: { url },
                errorMessage: errMsg,
                durationMs: Date.now() - startedAt,
              });
              observation = `Failed to inspect GitHub skills at "${url}":\n${errMsg}`;
            }
          } else if (toolCall.name === 'propose_install_skill') {
            const rawUrl = toolCall.params.url || toolCall.args[0] || '';
            const slug = toolCall.params.slug || toolCall.args[1] || '';
            const reason = toolCall.params.reason || 'Install skill from GitHub/HTTPS URL';
            try {
              const target = parseGithubSkillsTarget(rawUrl);
              const installUrl = target.kind === 'raw' ? target.rawUrl : rawUrl.trim();
              const action = this.db.createPendingAction({
                signalId,
                actionType: 'install_skill',
                title: `Install Skill${slug ? `: ${slug}` : ''}`,
                description: reason,
                payload: { skillUrl: installUrl, skillSlug: slug || undefined },
              });
              this.wsHub.broadcast({ type: 'action:updated', payload: { action } });
              this.recordToolStep({
                signalId,
                stepName: 'github_skills',
                status: 'success',
                inputObj: { action: 'propose_install_skill', skillUrl: installUrl },
                outputObj: { actionId: action.id, status: 'pending_approval' },
                durationMs: Date.now() - startedAt,
              });
              observation = `Created an interactive Approval Card ("${action.title}") for URL ${installUrl}. Tell the user clearly to review and click "Approve & Install" on the card below.`;
            } catch (propErr) {
              const errMsg = adviseOnError(
                propErr instanceof Error ? propErr.message : String(propErr),
                cap ?? undefined
              );
              observation = `Could not create skill install proposal:\n${errMsg}`;
            }
          } else if (toolCall.name === 'propose_save_skill') {
            const rawSlug = (toolCall.params.slug || toolCall.params.skillName || toolCall.args[0] || '')
              .toLowerCase()
              .replace(/[^a-z0-9-]+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 64);
            const skillName = (toolCall.params.skillName || rawSlug || 'Custom Skill').trim();
            const description = (
              toolCall.params.description ||
              toolCall.params.reason ||
              'Self-learned workflow skill saved from Axon chat'
            ).trim();
            const rawBodyOrMd = (
              toolCall.params.markdown ||
              toolCall.params.body ||
              toolCall.args[1] ||
              ''
            ).trim();
            const reason = (toolCall.params.reason || `Save "${skillName}" as a permanent SKILL.md`).trim();

            if (!rawSlug || !rawBodyOrMd) {
              observation =
                'Cannot propose saving skill: provide a valid lowercase slug (e.g. "clip-subtitle-polish") and markdown/body content.';
            } else {
              const safeYamlName = skillName.replace(/[\r\n"]+/g, ' ').trim();
              const safeYamlDesc = description.replace(/[\r\n"]+/g, ' ').trim();
              const skillMarkdown = rawBodyOrMd.startsWith('---')
                ? rawBodyOrMd
                : `---\nname: "${safeYamlName}"\ndescription: "${safeYamlDesc}"\n---\n\n${rawBodyOrMd}\n`;

              const action = this.db.createPendingAction({
                signalId,
                actionType: 'save_skill',
                title: `Save Skill: ${skillName}`,
                description: reason,
                payload: {
                  skillSlug: rawSlug,
                  skillName,
                  skillDescription: description,
                  skillMarkdown,
                },
              });
              this.wsHub.broadcast({ type: 'action:updated', payload: { action } });
              this.recordToolStep({
                signalId,
                stepName: 'github_skills',
                status: 'success',
                inputObj: { action: 'propose_save_skill', slug: rawSlug },
                outputObj: { actionId: action.id, status: 'pending_approval' },
                durationMs: Date.now() - startedAt,
              });
              observation = `Created an interactive Approval Card ("${action.title}") to save permanent skill \`${rawSlug}\`. Tell the user to review the SKILL.md preview and click "Approve & Save Skill" on the card below.`;
            }
          } else if (toolCall.name === 'propose_run_command') {
            const command = toolCall.params.command || toolCall.args[0] || '';
            const workingDir = toolCall.params.workingDir || toolCall.args[1] || '';
            const reason = toolCall.params.reason || 'Run terminal command in local PowerShell';
            if (!command.trim()) {
              observation = 'Cannot propose an empty terminal command.';
            } else {
              const action = this.db.createPendingAction({
                signalId,
                actionType: 'run_command',
                title: `Run Terminal Command`,
                description: reason,
                payload: {
                  command: command.trim(),
                  workingDir: workingDir.trim() || undefined,
                },
              });
              this.wsHub.broadcast({ type: 'action:updated', payload: { action } });
              createdActionThisTurn = true;
              this.recordToolStep({
                signalId,
                stepName: 'terminal_cmd',
                status: 'success',
                inputObj: { command: command.trim(), workingDir: workingDir.trim() || undefined },
                outputObj: { actionId: action.id, status: 'pending_approval' },
                durationMs: Date.now() - startedAt,
              });
              observation = `Created a Terminal Approval Card for command: \`${command.trim()}\`. Tell the user to review the command and click "Approve & Run" on the card below before execution.`;
            }
          } else {
            this.recordToolStep({
              signalId,
              stepName: 'chat_tool',
              status: 'running',
              inputObj: { tool: toolCall.name, args: toolCall.args },
            });

            const registered = this.db.getToolByName(toolCall.name);
            if (!registered || !registered.enabled) {
              const errMsg = adviseOnError(
                registered
                  ? `Registered tool "${toolCall.name}" is disabled.`
                  : `Tool "${toolCall.name}" is not registered in Axon.`,
                cap ?? undefined
              );
              toolHistory.push({
                tool: toolCall.name,
                args: toolCall.args,
                status: 'error',
                durationMs: Date.now() - startedAt,
              });
              this.recordToolStep({
                signalId,
                stepName: 'chat_tool',
                status: 'error',
                inputObj: { tool: toolCall.name, args: toolCall.args },
                outputObj: { history: toolHistory },
                errorMessage: errMsg,
                durationMs: Date.now() - startedAt,
              });
              observation = `Tool "${toolCall.name}" could not run:\n${errMsg}`;
            } else {
              try {
                const execRes = await executeRegisteredTool({
                  tool: registered,
                  callArgs: toolCall.args,
                  knownSecrets: this.vault.getAllKnownSecrets(),
                  signal: controller.signal,
                });
                toolHistory.push({
                  tool: toolCall.name,
                  args: toolCall.args,
                  status: 'success',
                  durationMs: execRes.durationMs,
                });
                this.recordToolStep({
                  signalId,
                  stepName: 'chat_tool',
                  status: 'success',
                  inputObj: { tool: toolCall.name, args: execRes.args },
                  outputObj: {
                    stdout: execRes.stdout.slice(0, 1500),
                    stderr: execRes.stderr.slice(0, 500),
                    history: toolHistory,
                  },
                  durationMs: execRes.durationMs,
                });
                observation = `Tool "${toolCall.name}" executed successfully (${execRes.durationMs}ms):\nSTDOUT:\n${execRes.stdout || '(empty)'}${execRes.stderr ? `\nSTDERR:\n${execRes.stderr}` : ''}`;
              } catch (toolErr) {
                const rawErr = redactSecrets(
                  toolErr instanceof Error ? toolErr.message : String(toolErr),
                  this.vault.getAllKnownSecrets()
                );
                const advisedToolErr = adviseOnError(rawErr, cap ?? undefined);
                toolHistory.push({
                  tool: toolCall.name,
                  args: toolCall.args,
                  status: 'error',
                  durationMs: Date.now() - startedAt,
                });
                this.recordToolStep({
                  signalId,
                  stepName: 'chat_tool',
                  status: 'error',
                  inputObj: { tool: toolCall.name, args: toolCall.args },
                  outputObj: { history: toolHistory },
                  errorMessage: advisedToolErr,
                  durationMs: Date.now() - startedAt,
                });
                observation = `Tool "${toolCall.name}" failed:\n${advisedToolErr}`;
              }
            }
          }

          llmMessages.push({ role: 'assistant', content: fullText });
          llmMessages.push({
            role: 'user',
            content: `${observation}\n\nProvide a clear, practical response in the user's conversation language (NOT English if the user spoke Indonesian).`,
          });
          continue;
        }

        const sanitized = sanitizeLeakedToolCallText(fullText);
        const safeText = sanitized.hadTruncatedToolCall
          ? sanitized.cleaned ||
            `Model \`${profile.model}\` memotong respons tool-call sebelum selesai (output terpotong di tengah JSON).\n\n**Solusi:**\n- Kirim ulang pertanyaanmu sekali lagi, atau\n- Ganti ke model spesifik (non-\`auto\`) yang stabil untuk tool-calling di **Settings → LLM Providers**.`
          : fullText;

        if (!flushed && safeText) {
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

      this.db.updateChatMessageContent(assistantMsg.id, finalFullText);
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
      if (signal.agentType === 'video_clip' && signal.videoJob) {
        const parsedClips = parseClipsFromLlm(finalFullText, signal.videoJob.durationSec, {
          minClipSec: signal.videoJob.minClipSec,
          maxClipSec: signal.videoJob.maxClipSec,
        });
        if (parsedClips.length > 0) {
          const existingByKey = new Map(
            signal.videoJob.clips.map((c) => [`${c.startSec}:${c.endSec}:${c.title}`, c])
          );
          const mergedClips = parsedClips.map((c) => {
            const prev = existingByKey.get(`${c.startSec}:${c.endSec}:${c.title}`);
            return prev && prev.status === 'ready' && prev.outputFilename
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
            videoJob: { ...signal.videoJob, clips: mergedClips },
          });
          if (updated) {
            this.wsHub.broadcast({ type: 'signal:updated', payload: { signal: updated } });
          }
        }
      }
      this.wsHub.broadcast({
        type: 'chat:done',
        payload: { signalId, messageId: assistantMsg.id, content: finalFullText },
      });
      return { ...assistantMsg, content: finalFullText };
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
      const advisedError = adviseOnError(safeError, cap ?? undefined);
      const content = `⚠️ Chat failed: ${advisedError}`;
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
      const advised = adviseOnError(rawErr);
      current = this.db.updatePendingAction(actionId, {
        status: 'failed',
        resultText: advised,
      })!;
      this.recordToolStep({
        signalId: existing.signalId,
        stepName: existing.actionType === 'install_skill' ? 'github_skills' : 'terminal_cmd',
        status: 'error',
        errorMessage: advised,
        durationMs: Date.now() - started,
      });
      this.wsHub.broadcast({ type: 'action:updated', payload: { action: current } });
      return current;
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
      .map((m) => `[${m.role.toUpperCase()}]: ${m.content.slice(0, 1800)}`)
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
        'You compact a chat transcript into a concise, lossless working context summary in the same language as the user. Output clean markdown with sections: **Goal**, **Decisions & Key Facts**, **Completed Work**, and **Active Context / Next**. Keep it tight and actionable.',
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
        'You write a crisp, structured session HANDOFF note in the same language as the user so a fresh session can resume immediately with zero lost context. Use markdown headings: ## Goal, ## Done, ## Key Decisions, ## Open Questions, ## Next Steps.',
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
