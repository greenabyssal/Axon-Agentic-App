import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertCircle,
  ArrowRightCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Film,
  Loader2,
  Minimize2,
  Pencil,
  Play,
  RotateCcw,
  Send,
  ShieldAlert,
  SkipForward,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ChatMessageRecord,
  PendingActionRecord,
  SignalRecord,
  SkillRecord,
  ToolRunRecord,
} from '@agentapp/shared';
import { splitThinking } from '@agentapp/shared';
import { AttachImageButton, ImageTray, MessageImages, useImageAttachments } from './ImageAttachments';
import { ClipJsonBlock, isClipJson, ThinkingBlock } from './FoldedBlocks';

interface AgentStreamProps {
  signal: SignalRecord | null;
  toolRuns: ToolRunRecord[];
  chatMessages: ChatMessageRecord[];
  pendingActions: PendingActionRecord[];
  streamingMessageId: string | null;
  onAnalyze: (signalId: string, force: boolean) => Promise<void>;
  onAbort: (signalId: string) => Promise<void>;
  onSendChat: (signalId: string, message: string, attachmentIds?: string[]) => Promise<void>;
  onSendActionResult: (actionId: string) => Promise<void>;
  onStartGeneralChat: (message: string, attachmentIds?: string[]) => Promise<void>;
  onApproveAction: (actionId: string) => Promise<void>;
  onRejectAction: (actionId: string) => Promise<void>;
  onDismissAction: (actionId: string) => Promise<void>;
  onDeleteSession: (signalId: string) => Promise<void>;
  onRenameSession: (signalId: string, title: string) => Promise<void>;
  onCompactSession: (signalId: string) => Promise<void>;
  onHandoffSession: (signalId: string) => Promise<void>;
  /** Clipper jobs this chat started via start_video_clip_job. */
  linkedJobs?: SignalRecord[];
  onOpenSignal?: (signalId: string) => void;
  /** Installed skills, offered as /slug commands in the chat input. */
  skills?: SkillRecord[];
}

const STEP_LABELS: Record<ToolRunRecord['stepName'], string> = {
  telegram_parse: 'Parse Telegram Signal',
  manual_input: 'Parse Manual Input',
  dexscreener_fetch: 'Fetch Dexscreener Metrics',
  prefilter_check: 'Pre-LLM Filter Check',
  llm_analyze: 'Run BYO LLM Analysis',
  yt_ingest: 'Ingest YouTube Video & Captions',
  local_probe: 'Probe Local Video Metadata',
  subtitle_extract: 'Parse Subtitles / Transcript',
  audio_transcribe: 'Transcribe Audio (Whisper STT)',
  llm_clip_detect: 'Detect Viral Clip Timestamps',
  ffmpeg_render: 'Render MP4 Clip (ffmpeg)',
  audio_mix: 'Mix BGM & SFX (ffmpeg + Lyria)',
  chat_tool: 'Execute Registered Tool',
  github_skills: 'Inspect / Install GitHub Skills',
  terminal_cmd: 'Run Approved Terminal Command',
  mcp_tool: 'Call MCP Tool',
  mcp_discover: 'Find MCP Configs',
  mcp_connect: 'Connect MCP Server',
  video_job: 'Start Clipper Job',
  skill_use: 'Load Skill',
  web_search: 'Search the Web',
  web_fetch: 'Read Web Page',
  audio_generate: 'Generate Audio',
};

function summarizeJson(raw: string | null): Array<[string, string]> {
  if (!raw) return [];
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    return Object.entries(obj).map(([k, v]) => [
      k,
      typeof v === 'object' ? JSON.stringify(v) : String(v),
    ]);
  } catch {
    return [['details', raw]];
  }
}

const CHAT_AUDIO_FILE_RE = /^(?:bgm|sfx)-[a-z0-9-]{1,80}\.(?:mp3|wav)$/;

/** Players + downloads for every file generate_bgm / generate_sfx made in this chat. */
function GeneratedAudio({ run }: { run: ToolRunRecord }) {
  if (run.stepName !== 'audio_generate' || !run.outputJson) return null;
  let files: Array<{ kind: string; fileName: string }> = [];
  try {
    const out = JSON.parse(run.outputJson) as { files?: unknown; fileName?: unknown; kind?: unknown };
    const list = Array.isArray(out.files) ? out.files : [out];
    files = list
      .map((f) => f as { kind?: unknown; fileName?: unknown })
      .filter((f) => typeof f.fileName === 'string' && CHAT_AUDIO_FILE_RE.test(f.fileName))
      .map((f) => ({ kind: f.kind === 'sfx' ? 'sfx' : 'bgm', fileName: f.fileName as string }));
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  return (
    <div className="space-y-1.5 border-t border-zinc-800 px-3 py-2">
      {files.map((f) => {
        const src = `/api/chat-audio/${encodeURIComponent(run.signalId)}/${encodeURIComponent(f.fileName)}`;
        return (
          <div key={f.fileName} className="flex flex-wrap items-center gap-2">
            <audio controls preload="metadata" src={src} className="h-9 min-w-0 flex-1" />
            <a
              href={`${src}?download=1`}
              download={f.fileName}
              title={f.fileName}
              className="inline-flex items-center gap-1 rounded-md border border-zinc-700 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-800"
            >
              <Download className="h-3.5 w-3.5" />
              Download {f.kind === 'sfx' ? 'SFX' : 'BGM'}
            </a>
          </div>
        );
      })}
    </div>
  );
}

function ToolCard({ run }: { run: ToolRunRecord }) {
  const [open, setOpen] = useState(run.status === 'error');
  const inputs = summarizeJson(run.inputJson);
  const outputs = summarizeJson(run.outputJson);

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/70 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-zinc-900"
      >
        <div className="flex items-center gap-2">
          {run.status === 'running' && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
          )}
          {run.status === 'success' && (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          )}
          {run.status === 'error' && (
            <AlertCircle className="h-3.5 w-3.5 text-rose-400" />
          )}
          {run.status === 'skipped' && (
            <SkipForward className="h-3.5 w-3.5 text-zinc-400" />
          )}
          <span className="font-medium text-zinc-200">
            {STEP_LABELS[run.stepName] ?? run.stepName}
          </span>
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400 uppercase">
            {run.status}
          </span>
        </div>
        <div className="flex items-center gap-2 text-zinc-500">
          {run.durationMs !== null && <span>{run.durationMs}ms</span>}
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </div>
      </button>

      <GeneratedAudio run={run} />

      {open && (
        <div className="space-y-2 border-t border-zinc-800 px-3 py-2 text-[11px] text-zinc-300">
          {run.errorMessage && (
            <p className="rounded bg-rose-950/60 px-2 py-1 text-rose-300">{run.errorMessage}</p>
          )}
          {inputs.length > 0 && (
            <div>
              <div className="mb-0.5 font-semibold text-zinc-500 uppercase">Input</div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                {inputs.map(([k, v]) => (
                  <div key={k} className="contents">
                    <dt className="text-zinc-500">{k}</dt>
                    <dd className="break-all text-zinc-300">{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {outputs.length > 0 && (
            <div>
              <div className="mb-0.5 font-semibold text-zinc-500 uppercase">Output</div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                {outputs.map(([k, v]) => (
                  <div key={k} className="contents">
                    <dt className="text-zinc-500">{k}</dt>
                    <dd className="break-all text-zinc-300">{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const JOB_BADGE: Record<SignalRecord['status'], { label: string; cls: string }> = {
  pending: { label: 'Queued', cls: 'bg-zinc-800 text-zinc-300' },
  analyzing: { label: 'Analyzing', cls: 'bg-amber-500/15 text-amber-300' },
  completed: { label: 'Ready', cls: 'bg-emerald-500/15 text-emerald-300' },
  filtered_out: { label: 'Filtered', cls: 'bg-zinc-800 text-zinc-300' },
  error: { label: 'Error', cls: 'bg-rose-500/15 text-rose-300' },
};

function LinkedJobCard({ job, onOpen }: { job: SignalRecord; onOpen?: (id: string) => void }) {
  const badge = JOB_BADGE[job.status];
  const clips = job.videoJob?.clips ?? [];
  const rendered = clips.filter((c) => c.status === 'ready').length;
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2.5 text-xs">
      <div className="flex min-w-0 items-center gap-2.5">
        {job.status === 'analyzing' ? (
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-400" />
        ) : (
          <Film className="h-4 w-4 shrink-0 text-emerald-400" />
        )}
        <div className="min-w-0">
          <div className="truncate font-medium text-zinc-200">{job.title ?? job.videoJob?.sourceInput}</div>
          <div className="mt-0.5 flex items-center gap-2 text-[11px] text-zinc-500">
            <span className={`rounded px-1.5 py-0.5 text-[10px] uppercase ${badge.cls}`}>{badge.label}</span>
            <span>
              {clips.length} clips{rendered > 0 ? `, ${rendered} rendered` : ''}
            </span>
          </div>
        </div>
      </div>
      {onOpen && (
        <button
          type="button"
          onClick={() => onOpen(job.id)}
          className="shrink-0 rounded-md bg-emerald-500/15 px-2.5 py-1.5 font-medium text-emerald-300 ring-1 ring-emerald-500/30 hover:bg-emerald-500/25"
        >
          Open in Clipper →
        </button>
      )}
    </div>
  );
}

interface SlashItem {
  command: string;
  description: string;
}

/** Suggestions while the user is still typing the command word ("/", "/cli", ...). */
function slashItemsFor(input: string, skills: SkillRecord[], withSessionCommands: boolean): SlashItem[] {
  const m = /^\/([a-z0-9-]*)$/i.exec(input);
  if (!m) return [];
  const q = m[1].toLowerCase();
  const items: SlashItem[] = [
    ...(withSessionCommands
      ? [
          { command: 'compact', description: 'Summarize this session to free up context' },
          { command: 'handoff', description: 'Write a handoff summary (add "new" to continue in a new chat)' },
        ]
      : []),
    ...skills.filter((s) => s.enabled).map((s) => ({ command: s.slug, description: s.description })),
  ];
  return items
    .filter((i) => i.command.includes(q))
    .sort((a, b) => Number(!a.command.startsWith(q)) - Number(!b.command.startsWith(q)))
    .slice(0, 8);
}

function SlashMenu({
  items,
  activeIndex,
  onPick,
}: {
  items: SlashItem[];
  activeIndex: number;
  onPick: (item: SlashItem) => void;
}) {
  return (
    <ul
      role="listbox"
      aria-label="Slash commands"
      className="mb-2 max-h-60 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900/95 py-1 text-xs shadow-xl"
    >
      {items.map((item, idx) => (
        <li key={item.command} role="option" aria-selected={idx === activeIndex}>
          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(item);
            }}
            className={`flex w-full items-baseline gap-2 px-3 py-1.5 text-left ${
              idx === activeIndex ? 'bg-emerald-500/15 text-emerald-200' : 'text-zinc-300 hover:bg-zinc-800'
            }`}
          >
            <span className="shrink-0 font-mono text-emerald-300">/{item.command}</span>
            <span className="truncate text-zinc-500">{item.description}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function CopyCodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative my-2 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
      <button
        type="button"
        onClick={() => {
          navigator.clipboard.writeText(code);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
        className="absolute top-2 right-2 inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800"
      >
        {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
        {copied ? 'Copied' : 'Copy'}
      </button>
      <pre className="overflow-x-auto p-3 text-xs text-zinc-200">
        <code>{code}</code>
      </pre>
    </div>
  );
}

// "Send Result to Chat" messages fence the raw output; show it as an output box, not as text.
const FENCED_RESULT_RE = /^([\s\S]*?)\n\n(`{3,})text\n([\s\S]*?)\n\2(?:\n\n([\s\S]*))?$/;

function UserMessageText({ content }: { content: string }) {
  const m = FENCED_RESULT_RE.exec(content);
  if (!m) return <p className="whitespace-pre-wrap">{content}</p>;
  return (
    <div className="space-y-2">
      <p className="whitespace-pre-wrap">{m[1]}</p>
      <pre className="max-h-60 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-zinc-300">
        {m[3]}
      </pre>
      {m[4] && <p className="whitespace-pre-wrap">{m[4]}</p>}
    </div>
  );
}

function ActionApprovalCard({
  act,
  busyActionId,
  sending,
  isStreaming,
  onApproveAction,
  onRejectAction,
  onDismissAction,
  onSendResult,
}: {
  act: PendingActionRecord;
  busyActionId: string | null;
  sending: boolean;
  isStreaming: boolean;
  onApproveAction: (actionId: string) => Promise<void>;
  onRejectAction: (actionId: string) => Promise<void>;
  onDismissAction: (actionId: string) => Promise<void>;
  onSendResult: (actionId: string) => Promise<void>;
}) {
  const isPending = act.status === 'pending' || act.status === 'approved';
  const [open, setOpen] = useState(isPending);
  const isRunCmd = act.actionType === 'run_command';
  const isSaveSkill = act.actionType === 'save_skill';
  const isSaveMemory = act.actionType === 'save_memory';
  const isMcp = act.actionType === 'mcp_tool_call';
  const isAddMcp = act.actionType === 'add_mcp_server';
  const newMcp = act.payload.mcpNewServer;
  const isBusy = busyActionId === act.id || act.status === 'approved';
  const summaryTarget = isAddMcp
    ? newMcp?.transport === 'http'
      ? newMcp.url
      : [newMcp?.command, ...(newMcp?.args ?? [])].join(' ')
    : isMcp
    ? `${act.payload.mcpServerName ?? ''}/${act.payload.mcpTool ?? ''}`
    : isRunCmd
    ? act.payload.command
    : isSaveSkill
      ? act.payload.skillSlug
      : isSaveMemory
        ? act.payload.memoryContent
        : act.payload.skillUrl;

  return (
    <div
      className={`rounded-xl border text-xs transition ${
        isPending
          ? 'border-amber-500/35 bg-zinc-900/90 shadow-lg'
          : 'border-zinc-800/90 bg-zinc-900/70'
      }`}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
          )}
          {isRunCmd || isMcp || isAddMcp ? (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          ) : (
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          )}
          <span className="shrink-0 font-semibold text-zinc-100">{act.title}</span>
          {!open && summaryTarget && (
            <span className="truncate font-mono text-[11px] text-zinc-400">{summaryTarget}</span>
          )}
        </button>

        <span
          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
            act.status === 'executed'
              ? 'bg-emerald-500/20 text-emerald-300'
              : act.status === 'failed'
                ? 'bg-rose-500/20 text-rose-300'
                : act.status === 'rejected'
                  ? 'bg-zinc-800 text-zinc-400'
                  : 'bg-amber-500/20 text-amber-300'
          }`}
        >
          {act.status}
        </span>

        {!isPending && (
          <button
            type="button"
            onClick={() => void onDismissAction(act.id)}
            aria-label={`Dismiss ${act.title}`}
            title="Close / remove card"
            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {open && (
        <div className="border-t border-zinc-800/80 px-3 pt-2.5 pb-3">
          <p className="mb-2 text-zinc-400">{act.description}</p>

          {isRunCmd && act.payload.command && (
            <pre className="mb-2.5 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-[11px] text-emerald-300">
              {`> ${act.payload.command}`}
            </pre>
          )}
          {isMcp && (
            <div className="mb-2.5 space-y-1.5">
              <div className="font-mono text-[11px] text-emerald-300">
                {act.payload.mcpServerName} → {act.payload.mcpTool}
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-zinc-300">
                {JSON.stringify(act.payload.mcpArguments ?? {}, null, 2)}
              </pre>
            </div>
          )}
          {isAddMcp && newMcp && (
            <div className="mb-2.5 space-y-1.5">
              <div className="font-mono text-[11px] text-emerald-300">
                {newMcp.name} · {newMcp.transport === 'http' ? 'remote (Streamable HTTP)' : 'local program (stdio)'}
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-zinc-300">
                {newMcp.transport === 'http'
                  ? newMcp.url
                  : `> ${[newMcp.command, ...newMcp.args].join(' ')}${newMcp.cwd ? `\n  (in ${newMcp.cwd})` : ''}`}
              </pre>
              {newMcp.configSource && (
                <div className="text-[11px] text-zinc-500">
                  From {newMcp.configSource}: <span className="font-mono">{newMcp.configPath}</span>
                </div>
              )}
              {newMcp.envKeys.length > 0 && (
                <div className="text-[11px] text-zinc-400">
                  {newMcp.transport === 'http' ? 'Headers' : 'Env'}:{' '}
                  <span className="font-mono text-zinc-200">{newMcp.envKeys.join(', ')}</span>
                  {' — '}
                  {newMcp.configId
                    ? 'values are copied from that config file (not shown to the AI).'
                    : 'fill in the values in Settings → MCP Servers after approving.'}
                </div>
              )}
              {isPending && <div className="text-[11px] text-amber-300/80">
                {newMcp.transport === 'http'
                  ? 'Approving lets Axon call tools on this remote server (each call still needs approval).'
                  : 'Approving runs this program on your computer now and whenever its tools are used.'}
              </div>}
            </div>
          )}
          {isSaveMemory && act.payload.memoryContent && (
            <div className="mb-2.5 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-[11px] whitespace-pre-wrap text-zinc-200">
              {act.payload.memoryContent}
            </div>
          )}
          {!isRunCmd && !isSaveSkill && !isSaveMemory && !isMcp && !isAddMcp && act.payload.skillUrl && (
            <div className="mb-2.5 truncate rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-[11px] text-zinc-300">
              {act.payload.skillUrl}
            </div>
          )}
          {isSaveSkill && act.payload.skillMarkdown && (
            <div className="mb-2.5 space-y-1.5">
              {act.payload.skillSlug && (
                <div className="font-mono text-[11px] text-emerald-300">
                  skills/{act.payload.skillSlug}/SKILL.md
                </div>
              )}
              <pre className="max-h-40 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-zinc-300">
                {act.payload.skillMarkdown}
              </pre>
            </div>
          )}

          {isPending ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={async () => {
                  await onApproveAction(act.id);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
              >
                {isBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : isRunCmd || isMcp || isAddMcp ? (
                  <Play className="h-3.5 w-3.5 fill-current" />
                ) : isSaveSkill || isSaveMemory ? (
                  <Sparkles className="h-3.5 w-3.5" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                {isBusy
                  ? isAddMcp
                    ? 'Connecting…'
                    : isRunCmd || isMcp
                    ? 'Running…'
                    : isSaveSkill || isSaveMemory
                      ? 'Saving…'
                      : 'Installing…'
                  : isAddMcp
                    ? 'Approve & Connect'
                    : isRunCmd || isMcp
                    ? 'Approve & Run'
                    : isSaveSkill
                      ? 'Approve & Save Skill'
                      : isSaveMemory
                        ? 'Approve & Remember'
                        : 'Approve & Install'}
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void onRejectAction(act.id)}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-zinc-300 hover:border-rose-500/50 hover:text-rose-300 disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" />
                Reject
              </button>
            </div>
          ) : act.resultText ? (
            <div className="space-y-2">
              <pre className="max-h-40 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-zinc-300">
                {act.resultText}
              </pre>
              {(act.status === 'executed' || act.status === 'failed') && (
                <button
                  type="button"
                  disabled={sending || isStreaming}
                  onClick={() => void onSendResult(act.id)}
                  className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                >
                  <Send className="h-3 w-3" />
                  Send Result to Chat
                </button>
              )}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function AgentStream({
  signal,
  toolRuns,
  chatMessages,
  pendingActions,
  streamingMessageId,
  onAnalyze,
  onAbort,
  onSendChat,
  onSendActionResult,
  onStartGeneralChat,
  onApproveAction,
  onRejectAction,
  onDismissAction,
  onDeleteSession,
  onRenameSession,
  onCompactSession,
  onHandoffSession,
  linkedJobs = [],
  onOpenSignal,
  skills = [],
}: AgentStreamProps) {
  const [chatInput, setChatInput] = useState('');
  const [sending, setSending] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [sessionOp, setSessionOp] = useState<'compact' | 'handoff' | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [chatError, setChatError] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setEditingTitle(false);
  }, [signal?.id]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages.length, pendingActions.length, streamingMessageId, chatMessages.at(-1)?.content]);

  const isChat = signal?.agentType === 'chat';
  const isVideo = signal?.agentType === 'video_clip';
  const isStreaming = Boolean(streamingMessageId) || signal?.status === 'analyzing';
  const imgs = useImageAttachments();
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const slashItems = slashDismissed ? [] : slashItemsFor(chatInput, skills, Boolean(signal));
  useEffect(() => {
    setSlashIndex(0);
    setSlashDismissed(false);
  }, [chatInput]);
  const pickSlash = (item: SlashItem) => setChatInput(`/${item.command} `);

  const submitChat = async (overrideMsg?: string) => {
    const typed = (overrideMsg ?? chatInput).trim();
    const attachmentIds = overrideMsg ? [] : imgs.readyIds;
    const videoNote = overrideMsg ? '' : imgs.videoNote;
    // Uploaded videos are named in the message itself, so Axon can clip or inspect them.
    const msg = [typed, videoNote].filter(Boolean).join('\n\n');
    if ((!msg && attachmentIds.length === 0) || sending || isStreaming || (!overrideMsg && imgs.uploading)) return;
    setSending(true);
    setChatError(null);
    if (!overrideMsg) setChatInput('');
    const hadVideo = Boolean(videoNote);
    try {
      if (signal) {
        await onSendChat(signal.id, msg, attachmentIds.length ? attachmentIds : undefined);
      } else {
        await onStartGeneralChat(msg, attachmentIds.length ? attachmentIds : undefined);
      }
      if (attachmentIds.length || hadVideo) imgs.clear();
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Failed to send message');
      if (!overrideMsg) setChatInput(typed);
    } finally {
      setSending(false);
    }
  };

  // The server builds this message so its wording follows the user's language, not the output's.
  const sendActionResult = async (actionId: string) => {
    if (sending || isStreaming) return;
    setSending(true);
    setChatError(null);
    try {
      await onSendActionResult(actionId);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Failed to send result');
    } finally {
      setSending(false);
    }
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitChat();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashItems.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setSlashIndex((i) => (i + step + slashItems.length) % slashItems.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        pickSlash(slashItems[Math.min(slashIndex, slashItems.length - 1)]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitChat();
    }
  };

  if (!signal) {
    const starters = [
      'Cek tools, binaries, dan skills apa saja yang aktif sekarang',
      'Tools eksternal apa saja yang terdaftar dan bisa dijalankan?',
      'Bantu aku buatkan playbook SKILL.md baru untuk workflow harianku',
    ];

    return (
      <main className="flex h-full min-w-0 flex-col bg-zinc-950/35 backdrop-blur-[1px]">
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
          <div className="max-w-lg space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30">
              <Terminal className="h-6 w-6" />
            </div>
            <h1 className="text-lg font-semibold text-zinc-100">Axon — Local AI Agent Studio</h1>
            <p className="text-sm text-zinc-400">
              Start chatting directly with Axon below, inspect active <code>SKILL.md</code>{' '}
              playbooks and external tools on the right, or switch to <strong>Crypto</strong> /{' '}
              <strong>Clipper</strong> mode in the top bar.
            </p>
            <div className="flex flex-wrap justify-center gap-2 pt-1">
              {starters.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={sending}
                  onClick={() => void submitChat(prompt)}
                  className="rounded-lg border border-zinc-800 bg-zinc-900/80 px-3 py-1.5 text-xs text-zinc-300 transition hover:border-emerald-500/40 hover:bg-zinc-900 hover:text-emerald-200 disabled:opacity-50"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        </div>

        <form
          onSubmit={handleFormSubmit}
          {...imgs.dropProps}
          className="border-t border-zinc-800/80 bg-zinc-950/80 p-3 backdrop-blur-md"
        >
          <ImageTray images={imgs.images} notice={imgs.notice} onRemove={imgs.remove} />
          {chatError && (
            <p className="mb-2 text-xs text-rose-400" role="alert">
              {chatError}
            </p>
          )}
          {slashItems.length > 0 && (
            <SlashMenu items={slashItems} activeIndex={slashIndex} onPick={pickSlash} />
          )}
          <div className="flex items-end gap-2">
            <AttachImageButton onFiles={imgs.addFiles} disabled={sending} />
            <textarea
              rows={2}
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={imgs.onPaste}
              placeholder="Ask Axon anything, or type / to run a skill... (Enter to send)"
              aria-label="Start new chat input"
              className="flex-1 resize-none rounded-lg border border-zinc-800 bg-zinc-900/90 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500/60 focus:outline-none"
            />
            <button
              type="submit"
              disabled={(!chatInput.trim() && imgs.readyIds.length === 0 && !imgs.videoNote) || imgs.uploading || sending}
              className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {sending ? 'Starting…' : 'Send'}
            </button>
          </div>
        </form>
      </main>
    );
  }

  return (
    <main className="flex h-full min-w-0 flex-col bg-zinc-950/35 backdrop-blur-[1px]">
      <div className="border-b border-zinc-800/80 bg-zinc-950/75 px-4 py-3 backdrop-blur-md">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            {editingTitle ? (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const next = titleDraft.trim();
                  setEditingTitle(false);
                  if (next && next !== (signal.title ?? '')) {
                    await onRenameSession(signal.id, next);
                  }
                }}
                className="flex items-center gap-1.5"
              >
                <input
                  type="text"
                  autoFocus
                  maxLength={120}
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setEditingTitle(false);
                  }}
                  onBlur={async () => {
                    const next = titleDraft.trim();
                    setEditingTitle(false);
                    if (next && next !== (signal.title ?? '')) {
                      await onRenameSession(signal.id, next);
                    }
                  }}
                  aria-label="Session title"
                  className="w-60 rounded border border-emerald-500/60 bg-zinc-900 px-2 py-0.5 text-sm font-semibold text-zinc-100 focus:outline-none"
                />
              </form>
            ) : (
              <div className="flex items-center gap-1.5">
                <h1
                  onDoubleClick={() => {
                    setTitleDraft(
                      signal.title ??
                        (isChat
                          ? 'General Chat'
                          : isVideo
                            ? 'Video Clip Job'
                            : signal.dexscreener?.baseToken.name ?? 'Token Signal')
                    );
                    setEditingTitle(true);
                  }}
                  title="Double-click or click pencil to rename session"
                  className="truncate text-sm font-semibold text-zinc-100"
                >
                  {isChat
                    ? signal.title ?? 'General Chat'
                    : isVideo
                      ? signal.title ?? 'Video Clip Job'
                      : signal.title ?? signal.dexscreener?.baseToken.name ?? 'Token Signal'}{' '}
                  {!isVideo && !isChat && signal.dexscreener && (
                    <span className="text-emerald-400">${signal.dexscreener.baseToken.symbol}</span>
                  )}
                </h1>
                <button
                  type="button"
                  onClick={() => {
                    setTitleDraft(
                      signal.title ??
                        (isChat
                          ? 'General Chat'
                          : isVideo
                            ? 'Video Clip Job'
                            : signal.dexscreener?.baseToken.name ?? 'Token Signal')
                    );
                    setEditingTitle(true);
                  }}
                  aria-label="Rename session"
                  title="Rename session"
                  className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-emerald-300"
                >
                  <Pencil className="h-3 w-3" />
                </button>
              </div>
            )}
            <p className="text-xs text-zinc-400">
              {isChat
                ? 'General Chat · Active Skills & Registered Tools'
                : isVideo
                  ? `Video Clipper · ${signal.videoJob?.sourceType === 'youtube' ? 'YouTube' : 'Local File'}`
                  : `Source: ${
                      signal.sourceType === 'telegram'
                        ? `Telegram · ${signal.sourceChannelName ?? signal.sourceChannelId}`
                        : 'Manual Scan'
                    }`}
              {signal.filterReason ? ` · ${signal.filterReason}` : ''}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {!isChat && (
              <button
                type="button"
                onClick={() => setShowRaw((v) => !v)}
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
              >
                {showRaw ? 'Hide Source' : 'View Source'}
              </button>
            )}

            {isStreaming ? (
              <button
                type="button"
                onClick={() => void onAbort(signal.id)}
                className="inline-flex items-center gap-1 rounded-md bg-rose-500/20 px-2.5 py-1 text-xs font-medium text-rose-300 ring-1 ring-rose-500/40 hover:bg-rose-500/30"
              >
                <Square className="h-3 w-3 fill-current" />
                Stop
              </button>
            ) : !isVideo && !isChat && (signal.status === 'pending' || signal.status === 'filtered_out') ? (
              <button
                type="button"
                onClick={() => void onAnalyze(signal.id, true)}
                className="inline-flex items-center gap-1 rounded-md bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-zinc-950 hover:bg-emerald-400"
              >
                <Play className="h-3 w-3 fill-current" />
                {signal.status === 'filtered_out' ? 'Force Analyze' : 'Analyze'}
              </button>
            ) : !isVideo && !isChat ? (
              <button
                type="button"
                onClick={() => void onAnalyze(signal.id, true)}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
              >
                <RotateCcw className="h-3 w-3" />
                Re-Analyze
              </button>
            ) : null}

            {chatMessages.length >= 2 && !isStreaming && (
              <>
                <button
                  type="button"
                  disabled={sessionOp !== null}
                  onClick={async () => {
                    setSessionOp('compact');
                    try {
                      await onCompactSession(signal.id);
                    } finally {
                      setSessionOp(null);
                    }
                  }}
                  title="Compact long chat history into 1 crisp summary (/compact)"
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 hover:border-emerald-500/40 hover:text-emerald-200 disabled:opacity-50"
                >
                  {sessionOp === 'compact' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Minimize2 className="h-3.5 w-3.5" />
                  )}
                  <span className="hidden sm:inline">Compact</span>
                </button>
                <button
                  type="button"
                  disabled={sessionOp !== null}
                  onClick={async () => {
                    setSessionOp('handoff');
                    try {
                      await onHandoffSession(signal.id);
                    } finally {
                      setSessionOp(null);
                    }
                  }}
                  title="Create structured handoff and continue in a fresh chat (/handoff)"
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 hover:border-emerald-500/40 hover:text-emerald-200 disabled:opacity-50"
                >
                  {sessionOp === 'handoff' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ArrowRightCircle className="h-3.5 w-3.5" />
                  )}
                  <span className="hidden sm:inline">Handoff</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => void onDeleteSession(signal.id)}
              aria-label="Delete session"
              title="Close / delete this session"
              className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-400 hover:border-rose-500/40 hover:bg-rose-950/50 hover:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {showRaw && (
          <pre className="mt-2 max-h-40 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900 p-2.5 text-xs whitespace-pre-wrap text-zinc-300">
            {signal.rawText}
          </pre>
        )}
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {toolRuns.length > 0 && (
          <section aria-label="Agent tool execution steps" className="space-y-1.5">
            {toolRuns.map((run) => (
              <ToolCard key={run.id} run={run} />
            ))}
          </section>
        )}

        <section aria-label="Analysis and chat messages" className="space-y-3">
          {chatMessages.length === 0 && !isStreaming && (
            <div className="rounded-lg border border-dashed border-zinc-800 p-4 text-center text-xs text-zinc-400">
              {signal.status === 'error'
                ? signal.filterReason || 'Run failed. Check tool cards above for details.'
                : signal.status === 'pending'
                  ? 'Captured with Auto-Analyze OFF (or no active LLM key). Click Analyze above to run AI evaluation.'
                  : signal.status === 'filtered_out'
                    ? `Filtered out before LLM (${signal.filterReason}). Click Force Analyze to evaluate anyway.`
                    : 'No analysis messages yet.'}
            </div>
          )}

          {chatMessages.map((msg) => {
            const isUser = msg.role === 'user';
            const streamingThis = msg.id === streamingMessageId;
            const parsed = splitThinking(msg.content);
            return (
              <article
                key={msg.id}
                className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[90%] rounded-xl px-4 py-3 text-sm leading-relaxed ${
                    isUser
                      ? 'bg-emerald-500/15 text-emerald-100 ring-1 ring-emerald-500/30'
                      : 'w-full border border-zinc-800 bg-zinc-900/90 text-zinc-200'
                  }`}
                >
                  {!isUser && msg.modelUsed && (
                    <div className="mb-1.5 text-[11px] font-medium text-zinc-500">
                      Model: {msg.modelUsed}
                    </div>
                  )}
                  {isUser ? (
                    <>
                      {msg.attachments?.length ? <MessageImages attachments={msg.attachments} /> : null}
                      {msg.content && <UserMessageText content={msg.content} />}
                    </>
                  ) : (
                    <div className="prose prose-invert prose-sm max-w-none prose-headings:text-zinc-100 prose-p:my-1.5 prose-li:my-0.5 prose-strong:text-zinc-100">
                      {(parsed.thinking || parsed.open) && (
                        <ThinkingBlock text={parsed.thinking} live={parsed.open && streamingThis} />
                      )}
                      <Markdown
                        remarkPlugins={[remarkGfm]}
                        components={{
                          pre({ children }) {
                            return <>{children}</>;
                          },
                          table({ children }) {
                            return (
                              <div className="my-2.5 overflow-x-auto rounded-lg border border-zinc-800">
                                <table className="w-full border-collapse text-left text-xs">
                                  {children}
                                </table>
                              </div>
                            );
                          },
                          thead({ children }) {
                            return <thead className="bg-zinc-950/90 text-zinc-200">{children}</thead>;
                          },
                          th({ children }) {
                            return (
                              <th className="border-b border-zinc-800 px-3 py-2 font-semibold text-zinc-100">
                                {children}
                              </th>
                            );
                          },
                          td({ children }) {
                            return (
                              <td className="border-b border-zinc-800/70 px-3 py-2 align-top text-zinc-300">
                                {children}
                              </td>
                            );
                          },
                          code({ className, children }) {
                            const text = String(children).replace(/\n$/, '');
                            const isBlock = Boolean(className) || text.includes('\n');
                            if (isBlock) {
                              const lang = /language-(\w+)/.exec(className ?? '')?.[1];
                              return isClipJson(lang, text) ? (
                                <ClipJsonBlock code={text}>
                                  <CopyCodeBlock code={text} />
                                </ClipJsonBlock>
                              ) : (
                                <CopyCodeBlock code={text} />
                              );
                            }
                            return (
                              <code className="rounded bg-zinc-800 px-1 py-0.5 text-xs text-emerald-300">
                                {children}
                              </code>
                            );
                          },
                        }}
                      >
                        {parsed.answer || (streamingThis && !parsed.open && !parsed.thinking ? 'Thinking…' : '')}
                      </Markdown>
                      {streamingThis && <span className="streaming-cursor" />}
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </section>

        {linkedJobs.length > 0 && (
          <section aria-label="Linked Clipper jobs" className="space-y-2">
            {linkedJobs.map((job) => (
              <LinkedJobCard key={job.id} job={job} onOpen={onOpenSignal} />
            ))}
          </section>
        )}

        {pendingActions.length > 0 && (
          <section aria-label="Approval actions" className="space-y-2">
            {pendingActions.map((act) => (
              <ActionApprovalCard
                key={act.id}
                act={act}
                busyActionId={busyActionId}
                sending={sending}
                isStreaming={isStreaming}
                onApproveAction={async (id) => {
                  setBusyActionId(id);
                  try {
                    await onApproveAction(id);
                  } finally {
                    setBusyActionId(null);
                  }
                }}
                onRejectAction={onRejectAction}
                onDismissAction={onDismissAction}
                onSendResult={sendActionResult}
              />
            ))}
          </section>
        )}

        <div ref={bottomRef} />
      </div>

      <form
        onSubmit={handleFormSubmit}
        {...imgs.dropProps}
        className="border-t border-zinc-800 bg-zinc-950/90 p-3"
      >
        <ImageTray images={imgs.images} notice={imgs.notice} onRemove={imgs.remove} />
        {chatError && (
          <p className="mb-2 text-xs text-rose-400" role="alert">
            {chatError}
          </p>
        )}
          {slashItems.length > 0 && (
            <SlashMenu items={slashItems} activeIndex={slashIndex} onPick={pickSlash} />
          )}
        <div className="flex items-end gap-2">
          <AttachImageButton onFiles={imgs.addFiles} disabled={sending || isStreaming} />
          <textarea
            rows={2}
            value={chatInput}
            onChange={(e) => setChatInput(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={imgs.onPaste}
            placeholder={
              isChat
                ? 'Continue chatting, or type / for skills, /compact, /handoff... (Enter to send)'
                : isVideo
                  ? 'Ask follow-up questions about this video or request alternate clip timestamps / BGM...'
                  : 'Ask follow-up questions about this token... (Enter to send, Shift+Enter for newline)'
            }
            aria-label="Follow-up chat input"
            className="flex-1 resize-none rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500/60 focus:outline-none"
          />
          <button
            type="submit"
            disabled={(!chatInput.trim() && imgs.readyIds.length === 0 && !imgs.videoNote) || imgs.uploading || sending || isStreaming}
            className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            Send
          </button>
        </div>
      </form>
    </main>
  );
}
