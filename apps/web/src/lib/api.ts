import type {
  ChatAttachment,
  CapabilitySummary,
  ChatMessageRecord,
  FilterSettings,
  LlmProfileInput,
  LlmProfilePublic,
  McpConfigCandidate,
  McpServerInput,
  McpServerRecord,
  McpServerStatus,
  McpToolInfo,
  McpToolSettingsInput,
  MediaSettings,
  MediaSettingsPublic,
  MixClipAudioInput,
  PendingActionRecord,
  RegisteredToolInput,
  RegisteredToolRecord,
  SignalRecord,
  SkillRecord,
  SkillSource,
  TelegramDialog,
  TelegramStatus,
  ToolRunRecord,
  UserMemoryInput,
  UserMemoryRecord,
  VideoJobInput,
  WebSearchSettingsInput,
  WebSearchSettingsPublic,
} from '@agentapp/shared';

export type McpServerView = McpServerRecord & { status: McpServerStatus; missingEnv: string[] };
export type McpCandidateView = McpConfigCandidate & { alreadyAdded: boolean };
export interface McpDiscoverResult {
  candidates: McpCandidateView[];
  scanned: Array<{ source: string; path: string; found: boolean; error?: string }>;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
let sessionTokenPromise: Promise<string> | null = null;

/**
 * Per-launch token the local server requires on state-changing requests and on /ws.
 * Cached; reset when the server rejects it (e.g. after a server restart).
 */
export function getSessionToken(forceRefresh = false): Promise<string> {
  if (forceRefresh || !sessionTokenPromise) {
    sessionTokenPromise = fetch('/api/session-token', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Could not get session token (${res.status})`);
        const data = (await res.json()) as { token?: string };
        if (!data.token) throw new Error('Session token missing in server response');
        return data.token;
      })
      .catch((err) => {
        sessionTokenPromise = null;
        throw err;
      });
  }
  return sessionTokenPromise;
}

async function request<T>(url: string, init?: RequestInit, retried = false): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const needsToken = !SAFE_METHODS.has(method);
  const token = needsToken ? await getSessionToken(retried) : null;
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body !== undefined && !(init.body instanceof FormData)
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...(token ? { 'X-Axon-Token': token } : {}),
      ...init?.headers,
    },
  });
  if (res.status === 401 && needsToken && !retried) {
    return request<T>(url, init, true);
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(data.error || data.message || `Request failed (${res.status})`);
  }
  return data as T;
}

export interface SignalDetailResponse {
  signal: SignalRecord;
  toolRuns: ToolRunRecord[];
  chatMessages: ChatMessageRecord[];
  pendingActions?: PendingActionRecord[];
}

export const api = {
  // Signals
  listSignals: (limit = 100) => request<SignalRecord[]>(`/api/signals?limit=${limit}`),
  getSignalDetail: (id: string) => request<SignalDetailResponse>(`/api/signals/${id}`),
  runManualScan: (input: string) =>
    request<SignalRecord>('/api/signals/manual', {
      method: 'POST',
      body: JSON.stringify({ input }),
    }),
  analyzeSignal: (id: string, force = true) =>
    request<SignalRecord>(`/api/signals/${id}/analyze`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  refreshSignal: (id: string) =>
    request<SignalRecord>(`/api/signals/${id}/refresh`, { method: 'POST', body: '{}' }),
  abortSignal: (id: string) =>
    request<{ aborted: boolean }>(`/api/signals/${id}/abort`, { method: 'POST', body: '{}' }),
  startGeneralChat: (message: string, attachmentIds?: string[]) =>
    request<{ signal: SignalRecord; message: ChatMessageRecord }>('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ message, attachmentIds }),
    }),
  sendFollowUpChat: (id: string, message: string, attachmentIds?: string[]) =>
    request<ChatMessageRecord>(`/api/signals/${id}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message, attachmentIds }),
    }),
  uploadAttachment: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<ChatAttachment>('/api/attachments', { method: 'POST', body: form });
  },

  // LLM Profiles
  listProfiles: () => request<LlmProfilePublic[]>('/api/llm-profiles'),
  createProfile: (input: LlmProfileInput) =>
    request<LlmProfilePublic>('/api/llm-profiles', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateProfile: (id: string, input: LlmProfileInput) =>
    request<LlmProfilePublic>(`/api/llm-profiles/${id}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  activateProfile: (id: string) =>
    request<LlmProfilePublic>(`/api/llm-profiles/${id}/activate`, {
      method: 'POST',
      body: '{}',
    }),
  deleteProfile: (id: string) =>
    request<{ ok: boolean }>(`/api/llm-profiles/${id}`, { method: 'DELETE' }),
  testProfile: (id: string) =>
    request<{ ok: boolean; latencyMs: number; reply?: string; error?: string }>(
      `/api/llm-profiles/${id}/test`,
      { method: 'POST', body: '{}' }
    ),

  // Filters
  getFilters: () => request<FilterSettings>('/api/filters'),
  updateFilters: (filters: FilterSettings) =>
    request<FilterSettings>('/api/filters', {
      method: 'PUT',
      body: JSON.stringify(filters),
    }),

  // Skills
  listSkills: () => request<SkillRecord[]>('/api/skills'),
  saveSkill: (input: { slug: string; rawMarkdown: string; source?: SkillSource; enabled?: boolean }) =>
    request<SkillRecord>('/api/skills', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  uploadSkillFile: (file: File, slug?: string) => {
    const form = new FormData();
    if (slug) form.append('slug', slug);
    form.append('file', file);
    return request<SkillRecord>('/api/skills', { method: 'POST', body: form });
  },
  updateSkill: (slug: string, patch: { enabled?: boolean; rawMarkdown?: string }) =>
    request<SkillRecord>(`/api/skills/${encodeURIComponent(slug)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteSkill: (slug: string) =>
    request<{ ok: boolean }>(`/api/skills/${encodeURIComponent(slug)}`, { method: 'DELETE' }),
  importSkillUrl: (url: string) =>
    request<SkillRecord>('/api/skills/import-url', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  draftSkill: (prompt: string) =>
    request<{ suggestedSlug: string; name: string; description: string; rawMarkdown: string }>(
      '/api/skills/draft',
      { method: 'POST', body: JSON.stringify({ prompt }) }
    ),

  // Telegram
  getTelegramStatus: () => request<TelegramStatus>('/api/telegram/status'),
  startTelegramAuth: (input: { apiId: number; apiHash: string; phone: string }) =>
    request<TelegramStatus>('/api/telegram/auth/start', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  submitTelegramCode: (code: string) =>
    request<TelegramStatus>('/api/telegram/auth/code', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  submitTelegramPassword: (password: string) =>
    request<TelegramStatus>('/api/telegram/auth/password', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  disconnectTelegram: () =>
    request<TelegramStatus>('/api/telegram/disconnect', { method: 'POST', body: '{}' }),
  listTelegramDialogs: () => request<TelegramDialog[]>('/api/telegram/dialogs'),
  setTelegramWatchlist: (dialogIds: string[]) =>
    request<TelegramStatus>('/api/telegram/watchlist', {
      method: 'PUT',
      body: JSON.stringify({ dialogIds }),
    }),

  // Media & Video Clipper
  getWebSearchSettings: () => request<WebSearchSettingsPublic>('/api/web-search/settings'),
  updateWebSearchSettings: (input: WebSearchSettingsInput) =>
    request<WebSearchSettingsPublic>('/api/web-search/settings', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  getMediaSettings: () => request<MediaSettingsPublic>('/api/media/settings'),
  updateMediaSettings: (input: MediaSettings) =>
    request<MediaSettingsPublic>('/api/media/settings', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  uploadVideoFile: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<{ filename: string; originalName: string; sizeBytes: number; path: string }>(
      '/api/media/upload',
      { method: 'POST', body: form }
    );
  },
  createVideoJob: (input: VideoJobInput) =>
    request<SignalRecord>('/api/video-jobs', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  renderVideoClip: (signalId: string, clipId: string) =>
    request<SignalRecord>(`/api/video-jobs/${signalId}/clips/${clipId}/render`, {
      method: 'POST',
      body: '{}',
    }),
  renderAllVideoClips: (signalId: string) =>
    request<SignalRecord>(`/api/video-jobs/${signalId}/render-all`, {
      method: 'POST',
      body: '{}',
    }),
  mixClipAudio: (signalId: string, clipId: string, input: Partial<MixClipAudioInput> = {}) =>
    request<SignalRecord>(`/api/video-jobs/${signalId}/clips/${clipId}/mix-audio`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getClipFileUrl: (signalId: string, clipId: string, download = false) =>
    `/api/video-jobs/${signalId}/clips/${clipId}/file${download ? '?download=1' : ''}`,
  getPreviewFrameUrl: (signalId: string, atSec: number, version = '') =>
    `/api/video-jobs/${signalId}/preview-frame?t=${atSec}${version ? `&v=${encodeURIComponent(version)}` : ''}`,
  grabPreviewFrame: (signalId: string, atSec?: number) =>
    request<SignalRecord>(`/api/video-jobs/${signalId}/preview-frame`, {
      method: 'POST',
      body: JSON.stringify(atSec === undefined ? {} : { atSec }),
    }),
  setFacecam: (signalId: string, rect: { x: number; y: number; w: number; h: number }) =>
    request<SignalRecord>(`/api/video-jobs/${signalId}/facecam`, {
      method: 'POST',
      body: JSON.stringify(rect),
    }),
  detectFacecam: (signalId: string) =>
    request<{ signal: SignalRecord; found: boolean; saved: boolean; confidence: number | null }>(
      `/api/video-jobs/${signalId}/facecam/detect`,
      { method: 'POST', body: '{}' }
    ),

  // Registered External Tools & Capabilities
  // MCP servers
  listMcpServers: () => request<McpServerView[]>('/api/mcp/servers'),
  createMcpServer: (input: McpServerInput) =>
    request<McpServerView>('/api/mcp/servers', { method: 'POST', body: JSON.stringify(input) }),
  updateMcpServer: (id: string, patch: Partial<McpServerInput>) =>
    request<McpServerView>(`/api/mcp/servers/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteMcpServer: (id: string) =>
    request<{ ok: boolean }>(`/api/mcp/servers/${id}`, { method: 'DELETE' }),
  connectMcpServer: (id: string) =>
    request<McpServerView & { tools: McpToolInfo[] }>(`/api/mcp/servers/${id}/connect`, {
      method: 'POST',
      body: '{}',
    }),
  disconnectMcpServer: (id: string) =>
    request<McpServerView>(`/api/mcp/servers/${id}/disconnect`, { method: 'POST', body: '{}' }),
  discoverMcpConfigs: (folders: string[] = []) =>
    request<McpDiscoverResult>('/api/mcp/discover', { method: 'POST', body: JSON.stringify({ folders }) }),
  importMcpConfig: (input: { id: string; folders?: string[]; name?: string }) =>
    request<McpServerView>('/api/mcp/import', { method: 'POST', body: JSON.stringify(input) }),
  setMcpToolSettings: (id: string, input: McpToolSettingsInput) =>
    request<McpServerView>(`/api/mcp/servers/${id}/tools`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),

  listTools: () => request<RegisteredToolRecord[]>('/api/tools'),
  createTool: (input: RegisteredToolInput) =>
    request<RegisteredToolRecord>('/api/tools', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateTool: (id: string, patch: Partial<RegisteredToolInput>) =>
    request<RegisteredToolRecord>(`/api/tools/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteTool: (id: string) =>
    request<{ ok: boolean }>(`/api/tools/${id}`, { method: 'DELETE' }),
  testTool: (id: string, args: string[] = []) =>
    request<{ ok: boolean; stdout: string; stderr: string; durationMs: number }>(
      `/api/tools/${id}/test`,
      { method: 'POST', body: JSON.stringify({ args }) }
    ),
  getCapabilities: () => request<CapabilitySummary>('/api/capabilities'),

  // Persistent User Memory
  listMemories: () => request<UserMemoryRecord[]>('/api/memories'),
  saveMemory: (input: UserMemoryInput) =>
    request<UserMemoryRecord>('/api/memories', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deleteMemory: (id: string) =>
    request<{ ok: boolean }>(`/api/memories/${id}`, { method: 'DELETE' }),

  // Pending Action Approvals (Terminal & Skill Install)
  approveAction: (id: string) =>
    request<PendingActionRecord>(`/api/actions/${id}/approve`, { method: 'POST', body: '{}' }),
  rejectAction: (id: string) =>
    request<PendingActionRecord>(`/api/actions/${id}/reject`, { method: 'POST', body: '{}' }),
  /** Posts an executed action's output to its chat; the server words it in the user's language. */
  sendActionResult: (id: string) =>
    request<ChatMessageRecord>(`/api/actions/${id}/send-result`, { method: 'POST', body: '{}' }),
  deleteAction: (id: string) =>
    request<{ ok: boolean }>(`/api/actions/${id}`, { method: 'DELETE' }),
  deleteSignal: (id: string) =>
    request<{ ok: boolean }>(`/api/signals/${id}`, { method: 'DELETE' }),
  renameSignal: (id: string, title: string) =>
    request<SignalRecord>(`/api/signals/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  compactSession: (id: string) =>
    request<{ ok: boolean; message: ChatMessageRecord; removedCount: number }>(
      `/api/signals/${id}/compact`,
      { method: 'POST', body: '{}' }
    ),
  handoffSession: (id: string, spawnNewChat = true) =>
    request<{
      ok: boolean;
      handoffMarkdown: string;
      message?: ChatMessageRecord;
      newSignal?: SignalRecord;
    }>(`/api/signals/${id}/handoff`, {
      method: 'POST',
      body: JSON.stringify({ spawnNewChat }),
    }),
};
