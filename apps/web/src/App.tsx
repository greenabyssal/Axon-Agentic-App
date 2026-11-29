import { useCallback, useEffect, useState } from 'react';
import type {
  AgentType,
  ChatMessageRecord,
  FilterSettings,
  LlmProfilePublic,
  MediaSettingsPublic,
  MixClipAudioInput,
  SignalRecord,
  SkillRecord,
  TelegramStatus,
  ToolRunRecord,
  VideoJobInput,
  WsEvent,
} from '@agentapp/shared';
import { api } from './lib/api';
import { useAgentWs } from './lib/useAgentWs';
import { TopBar } from './components/TopBar';
import { SignalFeed } from './components/SignalFeed';
import { AgentStream } from './components/AgentStream';
import { TokenContext } from './components/TokenContext';
import { VideoClipContext } from './components/VideoClipContext';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';

const DEFAULT_FILTERS: FilterSettings = {
  autoAnalyze: true,
  dedupeMinutes: 15,
  minLiquidityUsd: 0,
  minVolume24hUsd: 0,
  maxPairAgeHours: 0,
};

const DEFAULT_TG_STATUS: TelegramStatus = {
  state: 'disconnected',
  phoneMasked: null,
  watchedCount: 0,
  error: null,
};

export function App() {
  const [mode, setMode] = useState<AgentType>('crypto');
  const [signals, setSignals] = useState<SignalRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [toolRuns, setToolRuns] = useState<ToolRunRecord[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessageRecord[]>([]);
  const [streamingMessageId, setStreamingMessageId] = useState<string | null>(null);

  const [profiles, setProfiles] = useState<LlmProfilePublic[]>([]);
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [mediaSettings, setMediaSettings] = useState<MediaSettingsPublic | null>(null);
  const [telegramStatus, setTelegramStatus] = useState<TelegramStatus>(DEFAULT_TG_STATUS);
  const [filters, setFilters] = useState<FilterSettings>(DEFAULT_FILTERS);

  const [scanning, setScanning] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('llm');
  const [feedDrawerOpen, setFeedDrawerOpen] = useState(false);
  const [contextDrawerOpen, setContextDrawerOpen] = useState(false);

  const reloadAll = useCallback(async () => {
    const [sigs, profs, sks, tg, flt, media] = await Promise.all([
      api.listSignals(100),
      api.listProfiles(),
      api.listSkills(),
      api.getTelegramStatus(),
      api.getFilters(),
      api.getMediaSettings().catch(() => null),
    ]);
    setSignals(sigs);
    setProfiles(profs);
    setSkills(sks);
    setTelegramStatus(tg);
    setFilters(flt);
    if (media) setMediaSettings(media);
    setSelectedId((cur) => cur ?? sigs[0]?.id ?? null);
  }, []);

  useEffect(() => {
    void reloadAll().catch(() => {});
  }, [reloadAll]);

  useEffect(() => {
    if (!selectedId) {
      setToolRuns([]);
      setChatMessages([]);
      return;
    }
    let cancelled = false;
    api
      .getSignalDetail(selectedId)
      .then((detail) => {
        if (cancelled) return;
        setToolRuns(detail.toolRuns);
        setChatMessages(detail.chatMessages);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const handleWsEvent = useCallback(
    (event: WsEvent) => {
      if (event.type === 'telegram:status') {
        setTelegramStatus(event.payload);
        return;
      }
      if (event.type === 'signal:created') {
        const created = event.payload.signal;
        setSignals((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
        setSelectedId((cur) =>
          created.sourceType === 'manual' || created.agentType === 'video_clip'
            ? created.id
            : cur ?? created.id
        );
        return;
      }
      if (event.type === 'signal:updated') {
        setSignals((prev) =>
          prev.map((s) => (s.id === event.payload.signal.id ? event.payload.signal : s))
        );
        return;
      }
      if (event.type === 'tool:step') {
        const run = event.payload.toolRun;
        if (run.signalId !== selectedId) return;
        setToolRuns((prev) => {
          const idx = prev.findIndex((r) => r.stepName === run.stepName);
          if (idx === -1) return [...prev, run];
          const copy = [...prev];
          copy[idx] = run;
          return copy;
        });
        return;
      }
      if (event.type === 'chat:start') {
        const msg = event.payload.message;
        if (msg.signalId !== selectedId) return;
        setChatMessages((prev) =>
          prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]
        );
        if (msg.role === 'assistant') {
          setStreamingMessageId(msg.id);
        }
        return;
      }
      if (event.type === 'chat:chunk') {
        if (event.payload.signalId !== selectedId) return;
        setStreamingMessageId(event.payload.messageId);
        setChatMessages((prev) =>
          prev.map((m) =>
            m.id === event.payload.messageId
              ? { ...m, content: m.content + event.payload.chunk }
              : m
          )
        );
        return;
      }
      if (event.type === 'chat:done') {
        if (event.payload.signalId !== selectedId) return;
        setStreamingMessageId((cur) => (cur === event.payload.messageId ? null : cur));
        setChatMessages((prev) =>
          prev.map((m) =>
            m.id === event.payload.messageId ? { ...m, content: event.payload.content } : m
          )
        );
        return;
      }
      if (event.type === 'chat:error') {
        if (event.payload.signalId !== selectedId) return;
        setStreamingMessageId((cur) => (cur === event.payload.messageId ? null : cur));
        setChatMessages((prev) =>
          prev.map((m) =>
            m.id === event.payload.messageId
              ? { ...m, content: `⚠️ ${event.payload.error}` }
              : m
          )
        );
      }
    },
    [selectedId]
  );

  const { connected } = useAgentWs(handleWsEvent);

  const selectedSignal = signals.find((s) => s.id === selectedId) ?? null;
  const activeProfile = profiles.find((p) => p.isActive) ?? null;
  const activeSkillCount = skills.filter((s) => s.enabled).length;

  const handleToggleAutoAnalyze = async () => {
    setActionError(null);
    try {
      const next = await api.updateFilters({ ...filters, autoAnalyze: !filters.autoAnalyze });
      setFilters(next);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to toggle Auto-Analyze');
    }
  };

  const handleManualScan = async (input: string) => {
    setActionError(null);
    setScanning(true);
    try {
      const created = await api.runManualScan(input);
      setSignals((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
      setSelectedId(created.id);
    } finally {
      setScanning(false);
    }
  };

  const handleUploadVideo = async (file: File): Promise<string> => {
    setActionError(null);
    const res = await api.uploadVideoFile(file);
    return res.filename;
  };

  const handleCreateVideoJob = async (input: VideoJobInput) => {
    setActionError(null);
    setScanning(true);
    try {
      const created = await api.createVideoJob(input);
      setSignals((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
      setSelectedId(created.id);
    } finally {
      setScanning(false);
    }
  };

  const handleRenderClip = async (signalId: string, clipId: string) => {
    setActionError(null);
    try {
      const updated = await api.renderVideoClip(signalId, clipId);
      setSignals((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Clip render failed');
    }
  };

  const handleRenderAllClips = async (signalId: string) => {
    setActionError(null);
    try {
      const updated = await api.renderAllVideoClips(signalId);
      setSignals((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Render all failed');
    }
  };

  const handleMixClipAudio = async (
    signalId: string,
    clipId: string,
    input?: Partial<MixClipAudioInput>
  ) => {
    setActionError(null);
    try {
      const updated = await api.mixClipAudio(signalId, clipId, input);
      setSignals((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Audio mix failed');
    }
  };

  const handleAnalyze = async (signalId: string, force: boolean) => {
    setActionError(null);
    setSelectedId(signalId);
    try {
      const updated = await api.analyzeSignal(signalId, force);
      setSignals((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Analysis failed');
    }
  };

  const handleAbort = async (signalId: string) => {
    setActionError(null);
    try {
      await api.abortSignal(signalId);
      setStreamingMessageId(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to stop stream');
    }
  };

  const handleRefresh = async (signalId: string) => {
    setActionError(null);
    setRefreshing(true);
    try {
      const updated = await api.refreshSignal(signalId);
      setSignals((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to refresh metrics');
    } finally {
      setRefreshing(false);
    }
  };

  const handleSendChat = async (signalId: string, message: string) => {
    await api.sendFollowUpChat(signalId, message);
  };

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-zinc-950 text-zinc-100">
      <TopBar
        mode={mode}
        onModeChange={setMode}
        wsConnected={connected}
        telegramStatus={telegramStatus}
        activeProfile={activeProfile}
        activeSkillCount={activeSkillCount}
        autoAnalyze={filters.autoAnalyze}
        scanning={scanning}
        onToggleAutoAnalyze={handleToggleAutoAnalyze}
        onManualScan={handleManualScan}
        onCreateVideoJob={handleCreateVideoJob}
        onUploadVideo={handleUploadVideo}
        onOpenSettings={(tab) => {
          setSettingsTab(tab);
          setSettingsOpen(true);
        }}
        onToggleFeedDrawer={() => setFeedDrawerOpen((v) => !v)}
        onToggleContextDrawer={() => setContextDrawerOpen((v) => !v)}
      />

      {actionError && (
        <div
          role="alert"
          className="flex items-center justify-between border-b border-rose-500/30 bg-rose-950/70 px-4 py-1.5 text-xs text-rose-200"
        >
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="rounded px-2 py-0.5 text-rose-300 hover:bg-rose-900/60"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="relative grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[290px_1fr] xl:grid-cols-[290px_1fr_340px]">
        <div
          className={`${
            feedDrawerOpen
              ? 'fixed inset-y-0 left-0 z-30 w-72 shadow-2xl'
              : 'hidden'
          } min-h-0 lg:static lg:block lg:w-auto`}
        >
          <SignalFeed
            signals={signals}
            selectedId={selectedId}
            onSelect={(id) => {
              setSelectedId(id);
              setFeedDrawerOpen(false);
            }}
          />
        </div>

        <div className="min-h-0 min-w-0">
          <AgentStream
            signal={selectedSignal}
            toolRuns={toolRuns}
            chatMessages={chatMessages}
            streamingMessageId={streamingMessageId}
            onAnalyze={handleAnalyze}
            onAbort={handleAbort}
            onSendChat={handleSendChat}
          />
        </div>

        <div
          className={`${
            contextDrawerOpen
              ? 'fixed inset-y-0 right-0 z-30 w-84 shadow-2xl'
              : 'hidden'
          } min-h-0 xl:static xl:block xl:w-auto`}
        >
          {selectedSignal?.agentType === 'video_clip' ? (
            <VideoClipContext
              signal={selectedSignal}
              onRenderClip={handleRenderClip}
              onRenderAll={handleRenderAllClips}
              onMixClipAudio={handleMixClipAudio}
            />
          ) : (
            <TokenContext
              signal={selectedSignal}
              refreshing={refreshing}
              onRefresh={handleRefresh}
            />
          )}
        </div>
      </div>

      <SettingsModal
        open={settingsOpen}
        tab={settingsTab}
        onTabChange={setSettingsTab}
        onClose={() => setSettingsOpen(false)}
        profiles={profiles}
        skills={skills}
        mediaSettings={mediaSettings}
        telegramStatus={telegramStatus}
        filters={filters}
        onReloadAll={reloadAll}
      />
    </div>
  );
}
