import { CheckCircle2, Cpu, Sparkles, Terminal, Wrench, XCircle } from 'lucide-react';
import type { CapabilitySummary, SkillRecord, ToolRunRecord } from '@agentapp/shared';
import type { SettingsTab } from './SettingsModal';

interface SessionInspectorProps {
  capabilities: CapabilitySummary | null;
  skills: SkillRecord[];
  toolRuns: ToolRunRecord[];
  onOpenSettings: (tab: SettingsTab) => void;
}

export function SessionInspector({
  capabilities,
  skills,
  toolRuns,
  onOpenSettings,
}: SessionInspectorProps) {
  const activeSkills = skills.filter((s) => s.enabled);
  const registeredTools = capabilities?.registeredTools ?? [];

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
