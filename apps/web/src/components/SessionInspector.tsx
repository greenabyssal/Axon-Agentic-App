import { useState, type FormEvent } from 'react';
import {
  Brain,
  CheckCircle2,
  Cpu,
  Plus,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-react';
import type {
  CapabilitySummary,
  SkillRecord,
  ToolRunRecord,
  UserMemoryRecord,
} from '@agentapp/shared';
import type { SettingsTab } from './SettingsModal';

interface SessionInspectorProps {
  capabilities: CapabilitySummary | null;
  skills: SkillRecord[];
  toolRuns: ToolRunRecord[];
  memories: UserMemoryRecord[];
  onAddMemory: (content: string) => Promise<void>;
  onDeleteMemory: (id: string) => Promise<void>;
  onOpenSettings: (tab: SettingsTab) => void;
}

export function SessionInspector({
  capabilities,
  skills,
  toolRuns,
  memories,
  onAddMemory,
  onDeleteMemory,
  onOpenSettings,
}: SessionInspectorProps) {
  const [newMem, setNewMem] = useState('');
  const [addingMem, setAddingMem] = useState(false);

  const activeSkills = skills.filter((s) => s.enabled);
  const registeredTools = capabilities?.registeredTools ?? [];

  const handleMemSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const val = newMem.trim();
    if (!val || addingMem) return;
    setAddingMem(true);
    try {
      await onAddMemory(val);
      setNewMem('');
    } finally {
      setAddingMem(false);
    }
  };

  const runtimeChecks: Array<{ label: string; ok: boolean; tab: SettingsTab; hint?: string }> = [
    {
      label: capabilities?.activeProfile
        ? `LLM: ${capabilities.activeProfile.model}`
        : 'Active LLM Provider',
      ok: Boolean(capabilities?.activeProfile),
      tab: 'llm',
    },
    {
      label: 'ffmpeg + ffprobe',
      ok: Boolean(capabilities?.binaries.ffmpeg && capabilities?.binaries.ffprobe),
      tab: 'media',
    },
    {
      label: 'yt-dlp (YouTube)',
      ok: Boolean(capabilities?.binaries.ytDlp),
      tab: 'media',
    },
    {
      label: 'Whisper STT',
      ok: Boolean(capabilities?.hasSttConfigured),
      tab: 'media',
    },
    {
      label: 'Lyria BGM (Gemini Key)',
      ok: Boolean(capabilities?.hasGeminiAudioKey),
      tab: 'media',
    },
    {
      label: 'Telegram Monitor',
      ok: Boolean(capabilities?.telegramConnected),
      tab: 'telegram',
    },
  ];

  return (
    <aside className="flex h-full flex-col space-y-4 overflow-y-auto border-l border-zinc-800/80 bg-zinc-950/75 p-3.5 text-xs backdrop-blur-md">
      <div>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-200 uppercase">
            <Terminal className="h-3.5 w-3.5 text-emerald-400" />
            Tools Used in Session ({toolRuns.length})
          </h2>
        </div>
        {toolRuns.length === 0 ? (
          <div className="rounded-lg border border-dashed border-zinc-800 p-3 text-[11px] text-zinc-500">
            No tools executed in this session yet. Ask Axon in chat to run a registered tool or
            inspect capabilities.
          </div>
        ) : (
          <ul className="space-y-1.5">
            {toolRuns.map((run) => (
              <li
                key={run.id}
                className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5"
              >
                <span className="font-mono text-[11px] text-zinc-200">{run.stepName}</span>
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    run.status === 'success'
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : run.status === 'error'
                        ? 'bg-rose-500/15 text-rose-300'
                        : 'bg-amber-500/15 text-amber-300'
                  }`}
                >
                  {run.status}
                  {run.durationMs !== null ? ` · ${run.durationMs}ms` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-zinc-300 uppercase">
            <Brain className="h-3.5 w-3.5 text-emerald-400" />
            Learned Memory ({memories.length})
          </h3>
        </div>
        <form onSubmit={handleMemSubmit} className="mb-2 flex gap-1.5">
          <input
            type="text"
            value={newMem}
            onChange={(e) => setNewMem(e.target.value)}
            placeholder="Teach preference (e.g. Call yourself Asta)..."
            className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-zinc-900/80 px-2 py-1 text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500/50 focus:outline-none"
          />
          <button
            type="submit"
            disabled={!newMem.trim() || addingMem}
            aria-label="Add memory"
            className="inline-flex items-center rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-emerald-300 hover:border-emerald-500/50 disabled:opacity-50"
          >
            <Plus className="h-3 w-3" />
          </button>
        </form>
        {memories.length === 0 ? (
          <p className="text-[11px] text-zinc-500">
            Tell the agent in chat (e.g. &ldquo;Nama panggilanmu sekarang Asta&rdquo;) or add here.
          </p>
        ) : (
          <ul className="space-y-1">
            {memories.map((mem) => (
              <li
                key={mem.id}
                className="flex items-start justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/50 p-2"
              >
                <div className="min-w-0">
                  <span className="mr-1 rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] font-medium text-emerald-300 uppercase">
                    {mem.category}
                  </span>
                  <span className="text-[11px] text-zinc-300">{mem.content}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void onDeleteMemory(mem.id)}
                  aria-label="Delete memory"
                  className="shrink-0 rounded p-0.5 text-zinc-500 hover:bg-rose-950/60 hover:text-rose-300"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-zinc-300 uppercase">
            <Sparkles className="h-3.5 w-3.5 text-amber-400" />
            Active Skills ({activeSkills.length})
          </h3>
          <button
            type="button"
            onClick={() => onOpenSettings('skills')}
            className="text-[11px] text-emerald-400 hover:underline"
          >
            Manage
          </button>
        </div>
        {activeSkills.length === 0 ? (
          <p className="text-[11px] text-zinc-500">No skills enabled.</p>
        ) : (
          <ul className="space-y-1.5">
            {activeSkills.map((sk) => (
              <li
                key={sk.slug}
                className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2"
              >
                <div className="font-medium text-zinc-200">{sk.name}</div>
                <div className="line-clamp-2 text-[11px] text-zinc-400">{sk.description}</div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-zinc-300 uppercase">
            <Wrench className="h-3.5 w-3.5 text-emerald-400" />
            Registered Tools ({registeredTools.filter((t) => t.enabled).length})
          </h3>
          <button
            type="button"
            onClick={() => onOpenSettings('tools')}
            className="text-[11px] text-emerald-400 hover:underline"
          >
            Add Tool
          </button>
        </div>
        {registeredTools.length === 0 ? (
          <button
            type="button"
            onClick={() => onOpenSettings('tools')}
            className="w-full rounded-lg border border-dashed border-zinc-800 p-2.5 text-left text-[11px] text-zinc-400 hover:border-emerald-500/40 hover:text-zinc-200"
          >
            + Register scripts from other project folders so Axon chat can invoke them.
          </button>
        ) : (
          <ul className="space-y-1.5">
            {registeredTools.map((tool) => (
              <li
                key={tool.id}
                className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-semibold text-zinc-200">
                    {tool.name}
                  </span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] ${
                      tool.enabled
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : 'bg-zinc-800 text-zinc-500'
                    }`}
                  >
                    {tool.enabled ? tool.runner : 'disabled'}
                  </span>
                </div>
                <p className="mt-0.5 line-clamp-2 text-[11px] text-zinc-400">{tool.description}</p>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-zinc-300 uppercase">
          <Cpu className="h-3.5 w-3.5 text-emerald-400" />
          Built-in Runtime Status
        </h3>
        <div className="space-y-1.5">
          {runtimeChecks.map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => onOpenSettings(item.tab)}
              className="flex w-full items-center justify-between rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-2.5 py-1.5 text-left hover:border-zinc-700"
            >
              <span className="truncate text-[11px] text-zinc-300">{item.label}</span>
              {item.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              ) : (
                <XCircle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              )}
            </button>
          ))}
        </div>
      </div>
    </aside>
  );
}
