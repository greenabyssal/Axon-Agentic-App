import { useEffect, useRef } from 'react';
import { Bot, Film, Filter, Plug, Send, Sparkles, Wrench, X } from 'lucide-react';
import type {
  FilterSettings,
  LlmProfilePublic,
  MediaSettingsPublic,
  RegisteredToolRecord,
  SkillRecord,
  TelegramStatus,
} from '@agentapp/shared';
import { LlmTab } from './settings/LlmTab';
import { SkillsTab } from './settings/SkillsTab';
import { TelegramTab } from './settings/TelegramTab';
import { FiltersTab } from './settings/FiltersTab';
import { MediaTab } from './settings/MediaTab';
import { ToolsTab } from './settings/ToolsTab';
import { McpTab } from './settings/McpTab';

export type SettingsTab = 'llm' | 'skills' | 'tools' | 'mcp' | 'media' | 'telegram' | 'filters';

interface SettingsModalProps {
  open: boolean;
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  profiles: LlmProfilePublic[];
  skills: SkillRecord[];
  tools: RegisteredToolRecord[];
  mediaSettings: MediaSettingsPublic | null;
  telegramStatus: TelegramStatus;
  filters: FilterSettings;
  onReloadAll: () => Promise<void>;
}

export function SettingsModal({
  open,
  tab,
  onTabChange,
  onClose,
  profiles,
  skills,
  tools,
  mediaSettings,
  telegramStatus,
  filters,
  onReloadAll,
}: SettingsModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback light-dismiss for browsers without HTMLDialogElement closedby support
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };

    let pressedOutside = false;
    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) dialog.close();
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={onClose}
      aria-labelledby="settings-title"
      className="m-auto max-h-[88dvh] w-[min(94vw,54rem)] flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 p-0 text-zinc-100 shadow-2xl open:flex"
    >
      <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
        <h1 id="settings-title" className="text-base font-semibold text-zinc-100">
          Axon Settings
        </h1>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close settings"
          className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <nav className="flex flex-wrap gap-1.5 border-b border-zinc-800 bg-zinc-950 px-5 py-2.5 text-xs">
        {(
          [
            ['llm', 'LLM Providers', Bot],
            ['skills', 'Skills (SKILL.md)', Sparkles],
            ['tools', 'External Tools', Wrench],
            ['mcp', 'MCP Servers', Plug],
            ['media', 'Media & Audio', Film],
            ['telegram', 'Telegram Monitor', Send],
            ['filters', 'Crypto Filters', Filter],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => onTabChange(id)}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === id
                ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40'
                : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
          </button>
        ))}
      </nav>

      <div className="flex-1 overflow-y-auto p-5">
        {tab === 'llm' && <LlmTab profiles={profiles} onChanged={onReloadAll} />}
        {tab === 'skills' && <SkillsTab skills={skills} onChanged={onReloadAll} />}
        {tab === 'tools' && <ToolsTab tools={tools} onChanged={onReloadAll} />}
        {tab === 'mcp' && <McpTab />}
        {tab === 'media' && <MediaTab mediaSettings={mediaSettings} onChanged={onReloadAll} />}
        {tab === 'telegram' && <TelegramTab status={telegramStatus} onChanged={onReloadAll} />}
        {tab === 'filters' && <FiltersTab filters={filters} onChanged={onReloadAll} />}
      </div>
    </dialog>
  );
}
