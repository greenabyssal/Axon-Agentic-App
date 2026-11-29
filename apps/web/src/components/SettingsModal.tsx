import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { FilterSettings, LlmProfilePublic, SkillRecord, TelegramStatus } from '@agentapp/shared';

export type SettingsTab = 'llm' | 'skills' | 'telegram' | 'filters';

interface SettingsModalProps {
  open: boolean;
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  profiles: LlmProfilePublic[];
  skills: SkillRecord[];
  telegramStatus: TelegramStatus;
  filters: FilterSettings;
  onReloadAll: () => Promise<void>;
}

export function SettingsModal({
  open,
  tab,
  onTabChange,
  onClose,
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

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={onClose}
      aria-labelledby="settings-title"
      className="m-auto w-full max-w-3xl rounded-2xl border border-zinc-800 bg-zinc-950 p-0 text-zinc-100 shadow-2xl"
    >
      <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
        <h1 id="settings-title" className="text-base font-semibold">
          Settings ({tab})
        </h1>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close settings"
          className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex gap-2 border-b border-zinc-800 px-5 py-2 text-xs">
        {(['llm', 'skills', 'telegram', 'filters'] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => onTabChange(t)}
            className={`rounded-md px-3 py-1.5 capitalize ${
              tab === t ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-400'
            }`}
          >
            {t}
          </button>
        ))}
      </div>
      <div className="p-5 text-xs text-zinc-400">Settings panels loading in next step.</div>
    </dialog>
  );
}
