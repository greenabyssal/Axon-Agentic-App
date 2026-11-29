import { useEffect, useState, type FormEvent } from 'react';
import { Globe, Play, Plus, Trash2, Wrench } from 'lucide-react';
import type { RegisteredToolRecord, ToolRunnerType, WebSearchSettingsPublic } from '@agentapp/shared';
import { api } from '../../lib/api';

interface ToolsTabProps {
  tools: RegisteredToolRecord[];
  onChanged: () => Promise<void>;
}

function WebSearchSection() {
  const [settings, setSettings] = useState<WebSearchSettingsPublic | null>(null);
  const [braveKey, setBraveKey] = useState('');
  const [tavilyKey, setTavilyKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .getWebSearchSettings()
      .then(setSettings)
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load web search settings'));
  }, []);

  const save = async (input: { braveApiKey?: string; tavilyApiKey?: string }) => {
    setBusy(true);
    setError(null);
    try {
      setSettings(await api.updateWebSearchSettings(input));
      setBraveKey('');
      setTavilyKey('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save web search settings');
    } finally {
      setBusy(false);
    }
  };

  const row = (
    label: string,
    masked: string | null | undefined,
    value: string,
    setValue: (v: string) => void,
    field: 'braveApiKey' | 'tavilyApiKey'
  ) => (
    <div className="flex flex-wrap items-center gap-2">
      <span className="w-24 shrink-0 text-zinc-400">{label}</span>
      <input
        type="password"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={masked ? `Saved (${masked}) — paste to replace` : 'Optional API key'}
        aria-label={`${label} API key`}
        className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500/60 focus:outline-none"
      />
      <button
        type="button"
        disabled={busy || !value.trim()}
        onClick={() => void save({ [field]: value })}
        className="rounded-lg bg-emerald-500 px-2.5 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-40"
      >
        Save
      </button>
      {masked && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void save({ [field]: '' })}
          className="rounded-lg border border-zinc-700 px-2.5 py-1.5 text-zinc-300 hover:border-rose-500/50 hover:text-rose-300 disabled:opacity-40"
        >
          Remove
        </button>
      )}
    </div>
  );

  return (
    <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5">
      <div className="flex items-center gap-2">
        <Globe className="h-3.5 w-3.5 text-emerald-400" />
        <h3 className="font-semibold tracking-wide text-zinc-300 uppercase">Web Search</h3>
        {settings && (
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
            using {settings.activeProvider === 'duckduckgo' ? 'DuckDuckGo (free)' : settings.activeProvider}
          </span>
        )}
      </div>
      <p className="text-zinc-500">
        Every chat can search the web and read pages (<code>web_search</code>, <code>fetch_url</code>). It works
        without a key through DuckDuckGo, but some ISPs block DuckDuckGo and it sometimes refuses automated
        searches. A Tavily key (free tier) or a Brave Search key is more reliable; it stays in the encrypted vault and
        is never shown to the model.
      </p>
      {row('Brave Search', settings?.braveKeyMasked, braveKey, setBraveKey, 'braveApiKey')}
      {row('Tavily', settings?.tavilyKeyMasked, tavilyKey, setTavilyKey, 'tavilyApiKey')}
      {error && <p className="text-rose-400" role="alert">{error}</p>}
    </div>
  );
}

export function ToolsTab({ tools, onChanged }: ToolsTabProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [runner, setRunner] = useState<ToolRunnerType>('node');
  const [executablePath, setExecutablePath] = useState('');
  const [scriptPath, setScriptPath] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [defaultArgsText, setDefaultArgsText] = useState('');
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !description.trim()) return;
    setSaving(true);
    setError(null);
    setTestResult(null);
    try {
      const defaultArgs = defaultArgsText
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await api.createTool({
        name: name.trim().toLowerCase(),
        description: description.trim(),
        runner,
        executablePath: executablePath.trim(),
        scriptPath: scriptPath.trim(),
        workingDir: workingDir.trim(),
        defaultArgs,
        timeoutMs: 30_000,
        enabled: true,
      });
      setName('');
      setDescription('');
      setExecutablePath('');
      setScriptPath('');
      setWorkingDir('');
      setDefaultArgsText('');
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register tool');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (tool: RegisteredToolRecord) => {
    setError(null);
    try {
      await api.updateTool(tool.id, { enabled: !tool.enabled });
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to toggle tool');
    }
  };

  const handleTest = async (tool: RegisteredToolRecord) => {
    setTestingId(tool.id);
    setError(null);
    setTestResult(null);
    try {
      const res = await api.testTool(tool.id);
      setTestResult(
        `[${tool.name}] OK (${res.durationMs}ms)\n${res.stdout || res.stderr || '(no output)'}`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Tool test failed');
    } finally {
      setTestingId(null);
    }
  };

  const handleDelete = async (tool: RegisteredToolRecord) => {
    setError(null);
    try {
      await api.deleteTool(tool.id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete tool');
    }
  };

  const applyAudioToolkitPreset = () => {
    setName('bgm_sfx_cli');
    setDescription(
      'Run local BGM & SFX audio generator CLI from scripts/audio-generator.mjs (use "--help" or "sfx --preset whoosh --out ...")'
    );
    setRunner('node');
    setExecutablePath('');
    setScriptPath('D:\\AI Agent\\AgentApp\\scripts\\audio-generator.mjs');
    setWorkingDir('D:\\AI Agent\\AgentApp');
    setDefaultArgsText('--help');
  };

  return (
    <div className="space-y-5 text-xs">
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 text-zinc-400">
        Register local scripts or CLIs from any project folder so Axon&apos;s General Chat can call
        them safely via whitelist (<code>execFile</code>, no shell injection).
      </div>

      <WebSearchSection />

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold tracking-wide text-zinc-300 uppercase">
            Registered External Tools ({tools.length})
          </h3>
        </div>
        {tools.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-800 p-4 text-center text-zinc-500">
            No external tools registered yet. Add one below to let General Chat invoke scripts from
            other directories.
          </div>
        ) : (
          <div className="space-y-2">
            {tools.map((tool) => (
              <div
                key={tool.id}
                className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2">
                    <Wrench className="h-3.5 w-3.5 text-emerald-400" />
                    <span className="font-mono font-semibold text-zinc-100">{tool.name}</span>
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
                      {tool.runner}
                    </span>
                  </div>
                  <p className="text-zinc-400">{tool.description}</p>
                  {tool.scriptPath && (
                    <div className="truncate font-mono text-[11px] text-zinc-500">
                      {tool.scriptPath}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={testingId === tool.id}
                    onClick={() => void handleTest(tool)}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-200 hover:border-emerald-500/50 disabled:opacity-50"
                  >
                    <Play className="h-3 w-3 text-emerald-400" />
                    {testingId === tool.id ? 'Testing…' : 'Test'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleToggle(tool)}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium ${
                      tool.enabled
                        ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40'
                        : 'bg-zinc-800 text-zinc-400'
                    }`}
                  >
                    {tool.enabled ? 'Enabled' : 'Disabled'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(tool)}
                    aria-label={`Delete ${tool.name}`}
                    className="rounded-md p-1 text-zinc-500 hover:bg-rose-950/60 hover:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {testResult && (
        <pre className="max-h-36 overflow-y-auto rounded-lg border border-emerald-500/30 bg-emerald-950/30 p-3 font-mono text-[11px] whitespace-pre-wrap text-emerald-200">
          {testResult}
        </pre>
      )}
      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-950/40 p-3 text-rose-300">
          {error}
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold tracking-wide text-zinc-300 uppercase">
            Register New Local Tool
          </h3>
          <button
            type="button"
            onClick={applyAudioToolkitPreset}
            className="rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-[11px] text-emerald-300 hover:border-emerald-500/50"
          >
            Preset: BGM/SFX CLI
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-zinc-400">Tool ID (lowercase, no spaces)</span>
            <input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. my_project_script"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-zinc-400">Runner</span>
            <select
              value={runner}
              onChange={(e) => setRunner(e.target.value as ToolRunnerType)}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            >
              <option value="node">Node.js Script</option>
              <option value="python">Python Script</option>
              <option value="executable">Executable / Binary</option>
            </select>
          </label>
          <label className="block sm:col-span-2">
            <span className="mb-1 block text-zinc-400">Description (tells Axon when to call it)</span>
            <input
              required
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What this tool does and what arguments it expects..."
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            />
          </label>
          <label className="block sm:col-span-2">
            <span className="mb-1 block text-zinc-400">
              Script Path {runner === 'executable' ? '(optional)' : '(required)'}
            </span>
            <input
              required={runner !== 'executable'}
              value={scriptPath}
              onChange={(e) => setScriptPath(e.target.value)}
              placeholder="D:\OtherProject\tools\worker.py"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-zinc-400">Working Directory (optional)</span>
            <input
              value={workingDir}
              onChange={(e) => setWorkingDir(e.target.value)}
              placeholder="D:\OtherProject"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-zinc-400">
              {runner === 'executable' ? 'Executable Path (required)' : 'Custom Runtime Path (optional)'}
            </span>
            <input
              required={runner === 'executable'}
              value={executablePath}
              onChange={(e) => setExecutablePath(e.target.value)}
              placeholder={runner === 'python' ? 'python' : runner === 'node' ? 'node' : 'C:\\path\\tool.exe'}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
            />
          </label>
          <label className="block sm:col-span-2">
            <span className="mb-1 block text-zinc-400">Default Args (space-separated, optional)</span>
            <input
              value={defaultArgsText}
              onChange={(e) => setDefaultArgsText(e.target.value)}
              placeholder="--json"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
            />
          </label>
        </div>

        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" />
          {saving ? 'Saving…' : 'Register Tool'}
        </button>
      </form>
    </div>
  );
}
