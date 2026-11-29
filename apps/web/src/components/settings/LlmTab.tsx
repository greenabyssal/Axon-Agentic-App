import { useState, type FormEvent } from 'react';
import { CheckCircle2, Loader2, Plus, Trash2, Zap } from 'lucide-react';
import {
  DEFAULT_ANALYSIS_SYSTEM_PROMPT,
  type LlmProfilePublic,
  type LlmProviderType,
  type LlmToolMode,
} from '@agentapp/shared';
import { api } from '../../lib/api';

interface LlmTabProps {
  profiles: LlmProfilePublic[];
  onChanged: () => Promise<void>;
}

const PRESETS: Array<{
  label: string;
  providerType: LlmProviderType;
  baseUrl: string;
  model: string;
}> = [
  {
    label: 'OpenAI',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  },
  {
    label: 'OpenRouter',
    providerType: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'deepseek/deepseek-chat',
  },
  {
    label: 'DeepSeek',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  {
    label: 'Ollama Local',
    providerType: 'openai-compatible',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:14b',
  },
  {
    label: 'Anthropic',
    providerType: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-3-5-sonnet-latest',
  },
  {
    label: 'Gemini',
    providerType: 'google-gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    model: 'gemini-2.5-flash',
  },
];

export function LlmTab({ profiles, onChanged }: LlmTabProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [providerType, setProviderType] = useState<LlmProviderType>('openai-compatible');
  const [baseUrl, setBaseUrl] = useState('https://openrouter.ai/api/v1');
  const [model, setModel] = useState('deepseek/deepseek-chat');
  const [apiKey, setApiKey] = useState('');
  const [systemPrompt, setSystemPrompt] = useState(DEFAULT_ANALYSIS_SYSTEM_PROMPT);
  const [temperature, setTemperature] = useState(0.2);
  const [maxTokens, setMaxTokens] = useState(1500);
  const [toolMode, setToolMode] = useState<LlmToolMode>('auto');
  const [isActive, setIsActive] = useState(true);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { loading: boolean; ok?: boolean; latencyMs?: number; msg?: string }>
  >({});

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setProviderType('openai-compatible');
    setBaseUrl('https://openrouter.ai/api/v1');
    setModel('deepseek/deepseek-chat');
    setApiKey('');
    setSystemPrompt(DEFAULT_ANALYSIS_SYSTEM_PROMPT);
    setTemperature(0.2);
    setMaxTokens(1500);
    setToolMode('auto');
    setIsActive(profiles.length === 0);
    setError(null);
  };

  const startEdit = (p: LlmProfilePublic) => {
    setEditingId(p.id);
    setName(p.name);
    setProviderType(p.providerType);
    setBaseUrl(p.baseUrl);
    setModel(p.model);
    setApiKey('');
    setSystemPrompt(p.systemPrompt);
    setTemperature(p.temperature);
    setMaxTokens(p.maxTokens);
    setToolMode(p.toolMode ?? 'auto');
    setIsActive(p.isActive);
    setError(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const payload = {
        name: name.trim(),
        providerType,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        apiKey: apiKey.trim() || undefined,
        systemPrompt,
        temperature: Number(temperature),
        maxTokens: Number(maxTokens),
        toolMode,
        isActive,
      };
      if (editingId) {
        await api.updateProfile(editingId, payload);
      } else {
        await api.createProfile(payload);
      }
      resetForm();
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save profile');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (id: string) => {
    setTestResults((prev) => ({ ...prev, [id]: { loading: true } }));
    try {
      const res = await api.testProfile(id);
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          loading: false,
          ok: res.ok,
          latencyMs: res.latencyMs,
          msg: res.ok ? `OK (${res.latencyMs}ms): ${res.reply}` : res.error,
        },
      }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          loading: false,
          ok: false,
          msg: err instanceof Error ? err.message : 'Test failed',
        },
      }));
    }
  };

  const handleActivate = async (id: string) => {
    setError(null);
    try {
      await api.activateProfile(id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to activate profile');
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      await api.deleteProfile(id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete profile');
    }
  };

  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <h2 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">
          Configured Profiles ({profiles.length})
        </h2>
        {profiles.length === 0 ? (
          <p className="rounded-lg border border-dashed border-zinc-800 p-3 text-xs text-zinc-400">
            No LLM profile yet. Add one below using your own API key and base URL.
          </p>
        ) : (
          <div className="space-y-2">
            {profiles.map((p) => {
              const testRes = testResults[p.id];
              const handleActivate = async (id: string) => {
    setError(null);
    try {
      await api.activateProfile(id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to activate profile');
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      await api.deleteProfile(id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete profile');
    }
  };

  return (
                <div
                  key={p.id}
                  className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-zinc-100">{p.name}</span>
                        {p.isActive && (
                          <span className="inline-flex items-center gap-1 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                            <CheckCircle2 className="h-3 w-3" /> Active
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-zinc-400">
                        {p.providerType} · {p.model} · Key:{' '}
                        {p.apiKeyPreview ? p.apiKeyPreview : 'none'}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleTest(p.id)}
                        className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-zinc-200 hover:bg-zinc-800"
                      >
                        {testRes?.loading ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Zap className="h-3 w-3 text-amber-400" />
                        )}
                        Test
                      </button>
                      {!p.isActive && (
                        <button
                          type="button"
                          onClick={() => void handleActivate(p.id)}
                          className="rounded bg-emerald-500/20 px-2 py-1 font-medium text-emerald-300 hover:bg-emerald-500/30"
                        >
                          Set Active
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => startEdit(p)}
                        className="rounded border border-zinc-700 px-2 py-1 text-zinc-300 hover:bg-zinc-800"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(p.id)}
                        aria-label={`Delete ${p.name}`}
                        className="rounded border border-zinc-800 p-1 text-zinc-400 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  {testRes && !testRes.loading && testRes.msg && (
                    <p
                      className={`mt-2 rounded px-2 py-1 text-[11px] ${
                        testRes.ok
                          ? 'bg-emerald-950/60 text-emerald-300'
                          : 'bg-rose-950/60 text-rose-300'
                      }`}
                    >
                      {testRes.msg}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <form onSubmit={handleSubmit} className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-zinc-300 uppercase">
            {editingId ? 'Edit LLM Profile' : 'Add BYO LLM Profile'}
          </h3>
          <div className="flex flex-wrap gap-1">
            {PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => {
                  if (!name) setName(preset.label);
                  setProviderType(preset.providerType);
                  setBaseUrl(preset.baseUrl);
                  setModel(preset.model);
                }}
                className="rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-emerald-500/50"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block text-xs">
            <span className="mb-1 block text-zinc-400">Profile Name</span>
            <input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. OpenRouter DeepSeek"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100 focus:border-emerald-500/60 focus:outline-none"
            />
          </label>

          <label className="block text-xs">
            <span className="mb-1 block text-zinc-400">Provider Adapter</span>
            <select
              value={providerType}
              onChange={(e) => setProviderType(e.target.value as LlmProviderType)}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100 focus:border-emerald-500/60 focus:outline-none"
            >
              <option value="openai-compatible">OpenAI-Compatible (OpenAI/OpenRouter/Ollama)</option>
              <option value="anthropic">Anthropic Messages</option>
              <option value="google-gemini">Google Gemini</option>
            </select>
          </label>

          <label className="block text-xs">
            <span className="mb-1 block text-zinc-400">Base URL</span>
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.openai.com/v1"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100 focus:border-emerald-500/60 focus:outline-none"
            />
          </label>

          <label className="block text-xs">
            <span className="mb-1 block text-zinc-400">Model ID</span>
            <input
              required
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="gpt-4o-mini / deepseek/deepseek-chat"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100 focus:border-emerald-500/60 focus:outline-none"
            />
          </label>

          <label className="block text-xs sm:col-span-2">
            <span className="mb-1 block text-zinc-400">
              API Key {editingId ? '(leave blank to keep stored key)' : '(stored encrypted locally)'}
            </span>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={editingId ? '•••••••• (unchanged)' : 'sk-...'}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100 focus:border-emerald-500/60 focus:outline-none"
            />
          </label>

          <label className="block text-xs">
            <span className="mb-1 block text-zinc-400">Temperature</span>
            <input
              type="number"
              step="0.1"
              min="0"
              max="2"
              value={temperature}
              onChange={(e) => setTemperature(Number(e.target.value))}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            />
          </label>

          <label className="block text-xs">
            <span className="mb-1 block text-zinc-400">Max Tokens</span>
            <input
              type="number"
              min="128"
              max="32768"
              value={maxTokens}
              onChange={(e) => setMaxTokens(Number(e.target.value))}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            />
          </label>
        </div>

        <label className="block text-xs">
          <span className="mb-1 block text-zinc-400">Tool Calling</span>
          <select
            value={toolMode}
            onChange={(e) => setToolMode(e.target.value as LlmToolMode)}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
          >
            <option value="auto">Auto (native, falls back to text if the provider rejects tools)</option>
            <option value="native">Native function calling</option>
            <option value="text">Text JSON (for models/routers without tool support)</option>
          </select>
        </label>

        <label className="block text-xs">
          <span className="mb-1 block text-zinc-400">System Prompt</span>
          <textarea
            rows={4}
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-[11px] text-zinc-200 focus:border-emerald-500/60 focus:outline-none"
          />
        </label>

        <label className="inline-flex items-center gap-2 text-xs text-zinc-300">
          <input
            type="checkbox"
            checked={isActive}
            onChange={(e) => setIsActive(e.target.checked)}
          />
          <span>Set as active profile</span>
        </label>

        {error && <p className="text-xs text-rose-400">{error}</p>}

        <div className="flex items-center gap-2">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {saving ? 'Saving…' : editingId ? 'Update Profile' : 'Save Profile'}
          </button>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
            >
              Cancel Edit
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
