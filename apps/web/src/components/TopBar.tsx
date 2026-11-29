import { useState, type ChangeEvent, type FormEvent } from 'react';
import {
  Activity,
  Bot,
  Coins,
  Film,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Settings,
  Sparkles,
  Upload,
  Wifi,
  WifiOff,
  Wrench,
} from 'lucide-react';
import type {
  AgentType,
  LlmProfilePublic,
  TelegramStatus,
  VideoAspectRatio,
  VideoJobInput,
} from '@agentapp/shared';
import type { SettingsTab } from './SettingsModal';

interface TopBarProps {
  mode: AgentType;
  onModeChange: (mode: AgentType) => void;
  wsConnected: boolean;
  telegramStatus: TelegramStatus;
  activeProfile: LlmProfilePublic | null;
  activeSkillCount: number;
  autoAnalyze: boolean;
  scanning: boolean;
  onToggleAutoAnalyze: () => void;
  onManualScan: (input: string) => Promise<void>;
  onCreateVideoJob: (input: VideoJobInput) => Promise<void>;
  onUploadVideo: (file: File) => Promise<string>;
  onNewChat: () => void;
  onOpenSettings: (tab: SettingsTab) => void;
  onToggleFeedDrawer: () => void;
  onToggleContextDrawer: () => void;
}

export function TopBar({
  mode,
  onModeChange,
  wsConnected,
  telegramStatus,
  activeProfile,
  activeSkillCount,
  autoAnalyze,
  scanning,
  onToggleAutoAnalyze,
  onManualScan,
  onCreateVideoJob,
  onUploadVideo,
  onNewChat,
  onOpenSettings,
  onToggleFeedDrawer,
  onToggleContextDrawer,
}: TopBarProps) {
  const [scanInput, setScanInput] = useState('');
  const [videoInput, setVideoInput] = useState('');
  const [uploadedFilename, setUploadedFilename] = useState<string | null>(null);
  const [aspectRatio, setAspectRatio] = useState<VideoAspectRatio>('9:16');
  const [burnSubtitles, setBurnSubtitles] = useState(true);
  const [targetClipCount, setTargetClipCount] = useState(3);
  const [showPromptBox, setShowPromptBox] = useState(false);
  const [customPrompt, setCustomPrompt] = useState('');
  const [showTranscriptBox, setShowTranscriptBox] = useState(false);
  const [manualTranscript, setManualTranscript] = useState('');
  const [uploading, setUploading] = useState(false);
  const [barError, setBarError] = useState<string | null>(null);

  const handleCryptoSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const val = scanInput.trim();
    if (!val || scanning) return;
    setBarError(null);
    try {
      await onManualScan(val);
      setScanInput('');
    } catch (err) {
      setBarError(err instanceof Error ? err.message : 'Scan failed');
    }
  };

  const handleVideoUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setBarError(null);
    try {
      const storedName = await onUploadVideo(file);
      setUploadedFilename(storedName);
      setVideoInput(file.name);
    } catch (err) {
      setBarError(err instanceof Error ? err.message : 'Video upload failed');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const handleVideoSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const raw = videoInput.trim();
    if ((!raw && !uploadedFilename) || scanning || uploading) return;
    setBarError(null);
    try {
      const isYoutube = /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(raw);
      const sourceType = uploadedFilename
        ? 'upload'
        : isYoutube
          ? 'youtube'
          : 'local_path';
      await onCreateVideoJob({
        sourceType,
        sourceInput: uploadedFilename ?? raw,
        title: uploadedFilename ? raw : undefined,
        customPrompt: customPrompt.trim() || undefined,
        manualTranscript: manualTranscript.trim() || undefined,
        aspectRatio,
        burnSubtitles,
        targetClipCount,
        minClipSec: 20,
        maxClipSec: 60,
      });
      setVideoInput('');
      setUploadedFilename(null);
      setCustomPrompt('');
      setShowPromptBox(false);
      setManualTranscript('');
      setShowTranscriptBox(false);
    } catch (err) {
      setBarError(err instanceof Error ? err.message : 'Video job failed');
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
    <header className="border-b border-zinc-800/80 bg-zinc-950/80 px-3 py-2.5 backdrop-blur-md">
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onToggleFeedDrawer}
            aria-label="Toggle agent runs feed"
            className="rounded-lg border border-zinc-800 p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100 lg:hidden"
          >
            <PanelLeft className="h-4 w-4" />
          </button>
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30">
              <Activity className="h-4 w-4" />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-sm font-semibold tracking-tight text-zinc-100">Axon</span>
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

          <div
            role="group"
            aria-label="Agent workspace mode"
            className="ml-1 inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs"
          >
            <button
              type="button"
              onClick={() => {
                setBarError(null);
                onModeChange('chat');
                onNewChat();
              }}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                mode === 'chat'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <MessageSquare className="h-3.5 w-3.5" />
              <span>Chat</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setBarError(null);
                onModeChange('crypto');
              }}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                mode === 'crypto'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Coins className="h-3.5 w-3.5" />
              <span>Crypto</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setBarError(null);
                onModeChange('video_clip');
              }}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                mode === 'video_clip'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Film className="h-3.5 w-3.5" />
              <span>Clipper</span>
            </button>
          </div>
        </div>

        {mode === 'chat' ? (
          <div className="flex min-w-[200px] flex-1 items-center gap-2 text-xs text-zinc-400">
            <span className="hidden truncate sm:inline">
              General Agent Chat · Uses active skills &amp; registered tools
            </span>
            <button
              type="button"
              onClick={onNewChat}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-1 font-semibold text-emerald-300 hover:bg-emerald-500/25"
            >
              <Plus className="h-3.5 w-3.5" />
              New Chat
            </button>
            <button
              type="button"
              onClick={() => onOpenSettings('tools')}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-zinc-300 hover:border-zinc-700"
            >
              <Wrench className="h-3.5 w-3.5 text-emerald-400" />
              External Tools
            </button>
          </div>
        ) : mode === 'crypto' ? (
          <form onSubmit={handleCryptoSubmit} className="flex min-w-[240px] flex-1 items-center gap-1.5">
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
        ) : (
          <form onSubmit={handleVideoSubmit} className="flex min-w-[280px] flex-1 flex-wrap items-center gap-1.5">
            <div className="relative min-w-[180px] flex-1">
              <Film className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={videoInput}
                onChange={(e) => {
                  setVideoInput(e.target.value);
                  setUploadedFilename(null);
                }}
                placeholder="YouTube URL or local video path (D:\video.mp4)..."
                aria-label="YouTube URL or local video path"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900/90 py-1.5 pr-3 pl-8 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500/60 focus:outline-none"
              />
            </div>

            <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:border-zinc-700">
              <Upload className="h-3.5 w-3.5" />
              <span>{uploading ? 'Uploading…' : 'Upload'}</span>
              <input
                type="file"
                accept="video/*,.mp4,.mov,.mkv,.webm"
                onChange={handleVideoUpload}
                className="sr-only"
              />
            </label>

            <select
              value={aspectRatio}
              onChange={(e) => setAspectRatio(e.target.value as VideoAspectRatio)}
              aria-label="Clip aspect ratio"
              className="rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200"
            >
              <option value="9:16">9:16 Shorts</option>
              <option value="original">Original</option>
            </select>

            <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={burnSubtitles}
                onChange={(e) => setBurnSubtitles(e.target.checked)}
              />
              <span>Subs</span>
            </label>

            <select
              value={targetClipCount}
              onChange={(e) => setTargetClipCount(Number(e.target.value))}
              aria-label="Number of clips"
              className="rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200"
            >
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>
                  {n} clips
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => setShowPromptBox((v) => !v)}
              className={`rounded-lg border px-2 py-1.5 text-xs ${
                showPromptBox || customPrompt.trim()
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Prompt
            </button>

            <button
              type="button"
              onClick={() => setShowTranscriptBox((v) => !v)}
              className={`rounded-lg border px-2 py-1.5 text-xs ${
                showTranscriptBox || manualTranscript.trim()
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Transcript
            </button>

            <button
              type="submit"
              disabled={scanning || uploading || (!videoInput.trim() && !uploadedFilename)}
              className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {scanning ? 'Finding…' : 'Find Clips'}
            </button>
          </form>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {mode === 'crypto' && (
            <>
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
            </>
          )}

          <button
            type="button"
            onClick={() => onOpenSettings('llm')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:border-zinc-700"
          >
            <Bot className="h-3.5 w-3.5 text-emerald-400" />
            <span className="max-w-[130px] truncate">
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
            onClick={() => onOpenSettings(mode === 'video_clip' ? 'media' : 'llm')}
            aria-label="Open Settings"
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:border-zinc-700"
          >
            <Settings className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Settings</span>
          </button>

          <button
            type="button"
            onClick={onToggleContextDrawer}
            aria-label="Toggle context panel"
            className="rounded-lg border border-zinc-800 p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100 xl:hidden"
          >
            <PanelRight className="h-4 w-4" />
          </button>
        </div>
      </div>

      {mode === 'video_clip' && showPromptBox && (
        <div className="mt-2 rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5">
          <div className="mb-1 text-[11px] text-zinc-400">
            Optional: Creative instructions for this clip job (topic focus, tone, parts to skip).
          </div>
          <textarea
            rows={2}
            value={customPrompt}
            onChange={(e) => setCustomPrompt(e.target.value)}
            placeholder="e.g. Fokus ke momen lucu & opini paling pedas soal AI, skip segmen sponsor..."
            className="w-full rounded border border-zinc-800 bg-zinc-950 p-2 text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-500/60 focus:outline-none"
          />
        </div>
      )}

      {mode === 'video_clip' && showTranscriptBox && (
        <div className="mt-2 rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5">
          <div className="mb-1 text-[11px] text-zinc-400">
            Optional: Paste SRT/VTT or timestamped lines (<code>00:15 Hook...</code>) to skip
            Whisper/STT API.
          </div>
          <textarea
            rows={3}
            value={manualTranscript}
            onChange={(e) => setManualTranscript(e.target.value)}
            placeholder="00:00 Intro...&#10;00:42 Main insight..."
            className="w-full rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-xs text-zinc-200 focus:border-emerald-500/60 focus:outline-none"
          />
        </div>
      )}

      {barError && (
        <p className="mt-1.5 text-xs text-rose-400" role="alert">
          {barError}
        </p>
      )}
    </header>
  );
}
