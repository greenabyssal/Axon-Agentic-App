import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentType,
  CapabilitySummary,
  ChatMessageRecord,
  FilterSettings,
  LlmProfilePublic,
  MediaSettingsPublic,
  MixClipAudioInput,
  PendingActionRecord,
  RegisteredToolRecord,
  SignalRecord,
  SkillRecord,
  TelegramStatus,
  ToolRunRecord,
  UserMemoryRecord,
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
import { SessionInspector } from './components/SessionInspector';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';

const DEFAULT_FILTERS: FilterSettings = {
  autoAnalyze: true,
  dedupeMinutes: 15,
  minLiquidityUsd: 0,
  minVolume24hUsd: 0,
  maxPairAgeHours: 0,
};

/** How often buffered streaming tokens are applied (~20 updates per second). */
const CHUNK_FLUSH_MS = 50;

const DEFAULT_TG_STATUS: TelegramStatus = {
  state: 'disconnected',
  phoneMasked: null,
  watchedCount: 0,
  error: null,
};

export function App() {
  const [mode, setMode] = useState<AgentType>('chat');
  const [signals, setSignals] = useState<SignalRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [toolRuns, setToolRuns] = useState<ToolRunRecord[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessageRecord[]>([]);
  const [pendingActions, setPendingActions] = useState<PendingActionRecord[]>([]);
  const [streamingMessageId, setStreamingMessageId] = useState<string | null>(null);

  const [profiles, setProfiles] = useState<LlmProfilePublic[]>([]);
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [tools, setTools] = useState<RegisteredToolRecord[]>([]);
  const [memories, setMemories] = useState<UserMemoryRecord[]>([]);
  const [capabilities, setCapabilities] = useState<CapabilitySummary | null>(null);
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
    const [sigs, profs, sks, tls, mems, caps, tg, flt, media] = await Promise.all([
      api.listSignals(100),
      api.listProfiles(),
      api.listSkills(),
      api.listTools().catch(() => []),
      api.listMemories().catch(() => []),
      api.getCapabilities().catch(() => null),
      api.getTelegramStatus(),
      api.getFilters(),
      api.getMediaSettings().catch(() => null),
    ]);
    setSignals(sigs);
    setProfiles(profs);
    setSkills(sks);
    setTools(tls);
    setMemories(mems);
    if (caps) setCapabilities(caps);
    setTelegramStatus(tg);
    setFilters(flt);
    if (media) setMediaSettings(media);
  }, []);

  useEffect(() => {
    void reloadAll().catch(() => {});
  }, [reloadAll]);

  // Streaming tokens waiting to be applied (messageId -> text), flushed every CHUNK_FLUSH_MS.
  const chunkBufferRef = useRef(new Map<string, string>());
  const chunkTimerRef = useRef<number | null>(null);
  const flushChunks = useCallback(() => {
    chunkTimerRef.current = null;
    const buf = chunkBufferRef.current;
    if (buf.size === 0) return;
    const pending = new Map(buf);
    buf.clear();
    setStreamingMessageId([...pending.keys()].at(-1)!);
    setChatMessages((prev) =>
      prev.map((m) => (pending.has(m.id) ? { ...m, content: m.content + pending.get(m.id)! } : m))
    );
  }, []);
  /** chat:done / chat:error carry the final text, so buffered tokens for that message are dropped. */
  const dropChunks = useCallback((messageId?: string) => {
    if (messageId) chunkBufferRef.current.delete(messageId);
    else chunkBufferRef.current.clear();
  }, []);
  useEffect(
    () => () => {
      if (chunkTimerRef.current !== null) window.clearTimeout(chunkTimerRef.current);
    },
    []
  );

  useEffect(() => {
    dropChunks();
    if (!selectedId) {
      setToolRuns([]);
      setChatMessages([]);
      setPendingActions([]);
      return;
    }
    let cancelled = false;
    api
      .getSignalDetail(selectedId)
      .then((detail) => {
        if (cancelled) return;
        setToolRuns(detail.toolRuns);
        setChatMessages(detail.chatMessages);
        setPendingActions(detail.pendingActions ?? []);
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
          // A Clipper job started from a chat stays in the background: the chat shows a
          // linked card and the user opens it with "Open in Clipper →".
          created.videoJob?.sourceChatId
            ? cur ?? created.id
            : created.sourceType === 'manual' ||
                created.sourceType === 'chat' ||
                created.agentType === 'video_clip'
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
        // Tokens arrive many times a second; apply them in batches so the whole app does not
        // re-render per token (that made typing and clicks lag while Axon was answering).
        const buf = chunkBufferRef.current;
        buf.set(event.payload.messageId, (buf.get(event.payload.messageId) ?? '') + event.payload.chunk);
        if (chunkTimerRef.current === null) {
          chunkTimerRef.current = window.setTimeout(flushChunks, CHUNK_FLUSH_MS);
        }
        return;
      }
      if (event.type === 'chat:done') {
        if (event.payload.signalId !== selectedId) return;
        dropChunks(event.payload.messageId);
        setStreamingMessageId((cur) => (cur === event.payload.messageId ? null : cur));
        setChatMessages((prev) =>
          prev.map((m) =>
            m.id === event.payload.messageId ? { ...m, content: event.payload.content } : m
          )
        );
        void api.listMemories().then(setMemories).catch(() => {});
        return;
      }
      if (event.type === 'chat:error') {
        if (event.payload.signalId !== selectedId) return;
        dropChunks(event.payload.messageId);
        setStreamingMessageId((cur) => (cur === event.payload.messageId ? null : cur));
        setChatMessages((prev) =>
          prev.map((m) =>
            m.id === event.payload.messageId
              ? { ...m, content: `⚠️ ${event.payload.error}` }
              : m
          )
        );
        return;
      }
      if (event.type === 'action:updated') {
        const act = event.payload.action;
        if (act.signalId !== selectedId) return;
        setPendingActions((prev) => {
          const idx = prev.findIndex((a) => a.id === act.id);
          if (idx === -1) return [...prev, act];
          const copy = [...prev];
          copy[idx] = act;
          return copy;
        });
      }
    },
    [selectedId, flushChunks, dropChunks]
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

  const handleNewChat = () => {
    setActionError(null);
    setSelectedId(null);
    setToolRuns([]);
    setChatMessages([]);
    setPendingActions([]);
    setStreamingMessageId(null);
    setMode('chat');
    setFeedDrawerOpen(false);
  };

  const handleApproveAction = async (actionId: string) => {
    setActionError(null);
    try {
      const updated = await api.approveAction(actionId);
      setPendingActions((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      void reloadAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Action execution failed');
    }
  };

  const handleRejectAction = async (actionId: string) => {
    setActionError(null);
    try {
      const updated = await api.rejectAction(actionId);
      setPendingActions((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to reject action');
    }
  };

  const handleDismissAction = async (actionId: string) => {
    setActionError(null);
    try {
      await api.deleteAction(actionId);
      setPendingActions((prev) => prev.filter((a) => a.id !== actionId));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to dismiss action');
    }
  };

  const handleDeleteSignal = async (signalId: string) => {
    setActionError(null);
    try {
      await api.deleteSignal(signalId);
      setSignals((prev) => prev.filter((s) => s.id !== signalId));
      if (selectedId === signalId) {
        setSelectedId(null);
        setToolRuns([]);
        setChatMessages([]);
        setPendingActions([]);
        setStreamingMessageId(null);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete session');
    }
  };

  const handleRenameSignal = async (signalId: string, title: string) => {
    setActionError(null);
    try {
      const updated = await api.renameSignal(signalId, title);
      setSignals((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to rename session');
    }
  };

  const handleStartGeneralChat = async (message: string, attachmentIds?: string[]) => {
    setActionError(null);
    const res = await api.startGeneralChat(message, attachmentIds);
    setSignals((prev) => [res.signal, ...prev.filter((s) => s.id !== res.signal.id)]);
    setSelectedId(res.signal.id);
    void api.listMemories().then(setMemories).catch(() => {});
  };

  const handleAddMemory = async (content: string) => {
    await api.saveMemory({ category: 'preference', content, source: 'manual' });
    setMemories(await api.listMemories());
  };

  const handleDeleteMemory = async (id: string) => {
    await api.deleteMemory(id);
    setMemories((prev) => prev.filter((m) => m.id !== id));
  };

  const handleSendChat = async (signalId: string, message: string, attachmentIds?: string[]) => {
    await api.sendFollowUpChat(signalId, message, attachmentIds);
    if (/^\/compact\b/i.test(message.trim())) {
      const detail = await api.getSignalDetail(signalId);
      setChatMessages(detail.chatMessages);
    }
  };

  const handleCompactSession = async (signalId: string) => {
    setActionError(null);
    try {
      const res = await api.compactSession(signalId);
      setChatMessages([res.message]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to compact session');
    }
  };

  const handleHandoffSession = async (signalId: string) => {
    setActionError(null);
    try {
      const res = await api.handoffSession(signalId, true);
      if (res.newSignal) {
        setSignals((prev) => [res.newSignal!, ...prev.filter((s) => s.id !== res.newSignal!.id)]);
        setSelectedId(res.newSignal.id);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to create handoff');
    }
  };

  const openSettingsAt = (tab: SettingsTab) => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden bg-zinc-950 text-zinc-100">
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-0 overflow-hidden">
        <img
          src="/axon-bg.jpg"
          alt=""
          className="h-full w-full object-cover opacity-[0.34] saturate-[0.55] brightness-[0.82]"
        />
        <div className="absolute inset-0 bg-gradient-to-b from-zinc-950/45 via-zinc-950/55 to-zinc-950/70" />
      </div>

      <div className="relative z-10 flex min-h-0 flex-1 flex-col">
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
          onNewChat={handleNewChat}
          onOpenSettings={openSettingsAt}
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
              onNewChat={handleNewChat}
              onDelete={handleDeleteSignal}
              onRename={handleRenameSignal}
            />
          </div>

          <div className="min-h-0 min-w-0">
            <AgentStream
              signal={selectedSignal}
              toolRuns={toolRuns}
              chatMessages={chatMessages}
              pendingActions={pendingActions}
              streamingMessageId={streamingMessageId}
              onAnalyze={handleAnalyze}
              onAbort={handleAbort}
              onSendChat={handleSendChat}
              onSendActionResult={async (actionId) => {
                await api.sendActionResult(actionId);
              }}
              onStartGeneralChat={handleStartGeneralChat}
              onApproveAction={handleApproveAction}
              onRejectAction={handleRejectAction}
              onDismissAction={handleDismissAction}
              onDeleteSession={handleDeleteSignal}
              onRenameSession={handleRenameSignal}
              onCompactSession={handleCompactSession}
              onHandoffSession={handleHandoffSession}
              linkedJobs={
                selectedSignal?.agentType === 'chat'
                  ? signals
                      .filter(
                        (s) => s.agentType === 'video_clip' && s.videoJob?.sourceChatId === selectedSignal.id
                      )
                      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
                  : []
              }
              onOpenSignal={(id) => setSelectedId(id)}
              skills={skills}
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
            ) : selectedSignal?.agentType === 'crypto' ? (
              <TokenContext
                signal={selectedSignal}
                refreshing={refreshing}
                onRefresh={handleRefresh}
              />
            ) : (
              <SessionInspector
                capabilities={capabilities}
                skills={skills}
                toolRuns={toolRuns}
                memories={memories}
                onAddMemory={handleAddMemory}
                onDeleteMemory={handleDeleteMemory}
                onOpenSettings={openSettingsAt}
              />
            )}
          </div>
        </div>
      </div>

      <SettingsModal
        open={settingsOpen}
        tab={settingsTab}
        onTabChange={setSettingsTab}
        onClose={() => setSettingsOpen(false)}
        profiles={profiles}
        skills={skills}
        tools={tools}
        mediaSettings={mediaSettings}
        telegramStatus={telegramStatus}
        filters={filters}
        onReloadAll={reloadAll}
      />
    </div>
  );
}
