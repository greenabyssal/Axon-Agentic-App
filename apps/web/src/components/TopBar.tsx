import { useState, type FormEvent } from 'react';
import {
  Activity,
  Bot,
  PanelLeft,
  PanelRight,
  Search,
  Settings,
  Sparkles,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { LlmProfilePublic, TelegramStatus } from '@agentapp/shared';

interface TopBarProps {
  wsConnected: boolean;
  telegramStatus: TelegramStatus;
  activeProfile: LlmProfilePublic | null;
  activeSkillCount: number;
  autoAnalyze: boolean;
  scanning: boolean;
  onToggleAutoAnalyze: () => void;
  onManualScan: (input: string) => Promise<void>;
  onOpenSettings: (tab: 'llm' | 'skills' | 'telegram' | 'filters') => void;
  onToggleFeedDrawer: () => void;
  onToggleContextDrawer: () => void;
}

export function TopBar({
  wsConnected,
  telegramStatus,
  activeProfile,
  activeSkillCount,
  autoAnalyze,
  scanning,
  onToggleAutoAnalyze,
  onManualScan,
  onOpenSettings,
  onToggleFeedDrawer,
  onToggleContextDrawer,
}: TopBarProps) {
  const [scanInput, setScanInput] = useState('');
  const [scanError, setScanError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const val = scanInput.trim();
    if (!val || scanning) return;
    setScanError(null);
    try {
      await onManualScan(val);
      setScanInput('');
    } catch (err) {
      setScanError(err instanceof Error ? err.message : 'Scan failed');
    }
  };

  const tgDot =
    telegramStatus.state === 'connected'
      ? 'bg-emerald-400'
      : telegramStatus.state === 'error'
        ? 'bg-rose-400'
        : telegramStatus.state === 'disconnected'
          ? 'bg-zinc-500'
          : 'bg-amber-400 animate-pulse';

  return (
    <header className="border-b border-zinc-800 bg-zinc-950/95 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onToggleFeedDrawer}
            aria-label="Toggle signal feed"
            className="rounded-lg border border-zinc-800 p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100 lg:hidden"
          >
            <PanelLeft className="h-4 w-4" />
          </button>
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30">
              <Activity className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-semibold tracking-tight text-zinc-100">
                  AgentApp
                </span>
                <span
                  title={wsConnected ? 'Live stream connected' : 'Reconnecting'}
                  className="inline-flex items-center text-zinc-400"
                >
                  {wsConnected ? (
                    <Wifi className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <WifiOff className="h-3.5 w-3.5 text-amber-400" />
                  )}
                </span>
              </div>
            </div>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="flex min-w-[240px] flex-1 items-center gap-1.5">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              type="text"
              value={scanInput}
              onChange={(e) => setScanInput(e.target.value)}
              placeholder="Paste CA (EVM/Solana) or Dexscreener URL..."
              aria-label="Manual token address or Dexscreener URL"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900/90 py-1.5 pr-3 pl-8 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500/60 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={scanning || !scanInput.trim()}
            className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {scanning ? 'Scanning…' : 'Scan'}
          </button>
        </form>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onOpenSettings('telegram')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:border-zinc-700"
          >
            <span className={`h-2 w-2 rounded-full ${tgDot}`} />
            <span>
              TG:{' '}
              {telegramStatus.state === 'connected'
                ? `${telegramStatus.watchedCount} ch`
                : telegramStatus.state}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onOpenSettings('llm')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:border-zinc-700"
          >
            <Bot className="h-3.5 w-3.5 text-emerald-400" />
            <span className="max-w-[140px] truncate">
              {activeProfile ? activeProfile.model : 'Set LLM Key'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onOpenSettings('skills')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:border-zinc-700"
          >
            <Sparkles className="h-3.5 w-3.5 text-amber-400" />
            <span>{activeSkillCount} skills</span>
          </button>

          <button
            type="button"
            onClick={onToggleAutoAnalyze}
            aria-pressed={autoAnalyze}
            className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
              autoAnalyze
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
            }`}
          >
            Auto: {autoAnalyze ? 'ON' : 'OFF'}
          </button>

          <button
            type="button"
            onClick={() => onOpenSettings('llm')}
            aria-label="Open Settings"
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:border-zinc-700"
          >
            <Settings className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Settings</span>
          </button>

          <button
            type="button"
            onClick={onToggleContextDrawer}
            aria-label="Toggle token context"
            className="rounded-lg border border-zinc-800 p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100 xl:hidden"
          >
            <PanelRight className="h-4 w-4" />
          </button>
        </div>
      </div>
      {scanError && (
        <p className="mt-1.5 text-xs text-rose-400" role="alert">
          {scanError}
        </p>
      )}
    </header>
  );
}
