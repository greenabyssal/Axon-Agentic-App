import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Download, KeyRound, Loader2, Plug, PlugZap, Plus, Search, Trash2 } from 'lucide-react';
import type { AgentType, McpToolInfo, McpTransport } from '@agentapp/shared';
import { api, type McpDiscoverResult, type McpServerView } from '../../lib/api';

const MODE_LABELS: Array<[AgentType, string]> = [
  ['chat', 'General Chat'],
  ['video_clip', 'Clipper'],
  ['crypto', 'Crypto'],
];

function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

function StateBadge({ server }: { server: McpServerView }) {
  const { state } = server.status;
  const cls =
    state === 'running'
      ? 'bg-emerald-500/20 text-emerald-300'
      : state === 'starting'
        ? 'bg-amber-500/20 text-amber-300'
        : state === 'error'
          ? 'bg-rose-500/20 text-rose-300'
          : 'bg-zinc-800 text-zinc-400';
  return <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${cls}`}>{state}</span>;
}

function ToolList({
  server,
  tools,
  onSaved,
}: {
  server: McpServerView;
  tools: McpToolInfo[];
  onSaved: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const save = async (autoRunTools: string[], pinnedTools: string[]) => {
    setBusy(true);
    try {
      await api.setMcpToolSettings(server.id, { autoRunTools, pinnedTools });
      await onSaved();
    } finally {
      setBusy(false);
    }
  };
  const toggle = (list: string[], name: string) =>
    list.includes(name) ? list.filter((n) => n !== name) : [...list, name];

  if (tools.length === 0) {
    return <p className="text-[11px] text-zinc-500">Click Connect to load this server&apos;s tools.</p>;
  }
  return (
    <div className="space-y-1">
      <div className="grid grid-cols-[1fr_auto_auto] gap-x-3 text-[10px] font-semibold uppercase text-zinc-500">
        <span>Tool</span>
        <span title="Expose this tool directly to the model (max 8)">Pin</span>
        <span title="Run without an approval card. Only enable for tools you trust.">Auto-run</span>
      </div>
      {tools.map((t) => (
        <label
          key={t.name}
          className="grid grid-cols-[1fr_auto_auto] items-start gap-x-3 rounded px-1 py-1 hover:bg-zinc-900"
        >
          <span className="min-w-0">
            <span className="font-mono text-[11px] text-zinc-200">{t.name}</span>
            {t.readOnlyHint && (
              <span className="ml-1.5 rounded bg-sky-500/15 px-1 text-[9px] text-sky-300" title="Reported by the server, not verified">
                read-only?
              </span>
            )}
            <span className="block truncate text-[11px] text-zinc-500">{t.description}</span>
          </span>
          <input
            type="checkbox"
            disabled={busy || (!server.pinnedTools.includes(t.name) && server.pinnedTools.length >= 8)}
            checked={server.pinnedTools.includes(t.name)}
            onChange={() => void save(server.autoRunTools, toggle(server.pinnedTools, t.name))}
          />
          <input
            type="checkbox"
            disabled={busy}
            checked={server.autoRunTools.includes(t.name)}
            onChange={() => void save(toggle(server.autoRunTools, t.name), server.pinnedTools)}
          />
        </label>
      ))}
    </div>
  );
}

/** Set (or replace) env / header values. Left blank = keep the stored value. */
function SecretValuesEditor({
  server,
  onSave,
}: {
  server: McpServerView;
  onSave: (env: Record<string, string>) => Promise<void>;
}) {
  const [open, setOpen] = useState(server.missingEnv.length > 0);
  const [values, setValues] = useState<Record<string, string>>({});
  const [newKey, setNewKey] = useState('');
  const [busy, setBusy] = useState(false);
  const keys = [...server.envKeys, ...(newKey.trim() && !server.envKeys.includes(newKey.trim()) ? [newKey.trim()] : [])];
  const label = server.transport === 'http' ? 'headers' : 'env values';

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200"
      >
        <KeyRound className="h-3 w-3" /> Edit {label}
      </button>
    );
  }
  return (
    <div className="space-y-1.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-2">
      {server.missingEnv.length > 0 && (
        <div className="text-[11px] text-amber-300">Needs a value: {server.missingEnv.join(', ')}</div>
      )}
      {keys.map((k) => (
        <label key={k} className="grid grid-cols-[minmax(0,10rem)_1fr] items-center gap-2">
          <span className="truncate font-mono text-[11px] text-zinc-300">{k}</span>
          <input
            type="password"
            autoComplete="off"
            value={values[k] ?? ''}
            placeholder={server.missingEnv.includes(k) || !server.envKeys.includes(k) ? 'value' : 'stored — leave blank to keep'}
            onChange={(e) => setValues((v) => ({ ...v, [k]: e.target.value }))}
            className="rounded border border-zinc-800 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-100"
          />
        </label>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={newKey}
          onChange={(e) => setNewKey(e.target.value)}
          placeholder={server.transport === 'http' ? 'Add header, e.g. Authorization' : 'Add variable name'}
          className="w-48 rounded border border-zinc-800 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-100"
        />
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const env: Record<string, string> = {};
              for (const k of keys) env[k] = values[k] ?? '';
              await onSave(env);
              setValues({});
              setNewKey('');
            } finally {
              setBusy(false);
            }
          }}
          className="rounded-lg bg-emerald-500 px-2 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
        >
          Save {label}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="text-[11px] text-zinc-500 hover:text-zinc-300">
          Close
        </button>
      </div>
      {server.transport === 'http' && (
        <p className="text-[10px] text-zinc-500">For a bearer token use header Authorization with value &quot;Bearer &lt;token&gt;&quot;.</p>
      )}
    </div>
  );
}

function ImportPanel({ onImported }: { onImported: () => Promise<void> }) {
  const [folder, setFolder] = useState('');
  const [result, setResult] = useState<McpDiscoverResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const folders = folder.trim() ? [folder.trim()] : [];

  const scan = async () => {
    setScanning(true);
    setError(null);
    try {
      setResult(await api.discoverMcpConfigs(folders));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Scan failed');
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3">
      <div className="font-semibold text-zinc-200">Import from other apps</div>
      <p className="text-[11px] text-zinc-500">
        Finds MCP servers already set up in Claude Desktop, Claude Code, Antigravity / Gemini, or a project&apos;s
        .mcp.json. Import copies the command and env values straight from that file into Axon&apos;s encrypted vault.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={folder}
          onChange={(e) => setFolder(e.target.value)}
          placeholder="Optional project folder with .mcp.json"
          className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-[11px] text-zinc-100"
        />
        <button
          type="button"
          onClick={() => void scan()}
          disabled={scanning}
          className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 px-2.5 py-1.5 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
        >
          {scanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
          Scan
        </button>
      </div>
      {error && <div className="text-[11px] text-rose-300">{error}</div>}
      {result && (
        <div className="space-y-1.5">
          {result.candidates.length === 0 && <p className="text-[11px] text-zinc-500">No MCP configs found.</p>}
          {result.candidates.map((c) => (
            <div key={c.id} className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-2 py-1.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-zinc-100">{c.name}</span>
                  <span className="rounded bg-zinc-800 px-1 text-[10px] text-zinc-400">{c.source}</span>
                  {c.transport === 'http' && <span className="rounded bg-sky-500/15 px-1 text-[10px] text-sky-300">remote</span>}
                  {c.disabled && <span className="rounded bg-zinc-800 px-1 text-[10px] text-zinc-500">disabled there</span>}
                </div>
                <div className="truncate font-mono text-[11px] text-zinc-500" title={c.configPath}>
                  {c.transport === 'http' ? c.url : [c.command, ...c.args].join(' ')}
                </div>
                {c.envKeys.length > 0 && (
                  <div className="text-[10px] text-zinc-500">
                    {c.transport === 'http' ? 'Headers' : 'Env'}: {c.envKeys.join(', ')}
                  </div>
                )}
                {c.unsupported && <div className="text-[10px] text-rose-300">{c.unsupported}</div>}
              </div>
              <button
                type="button"
                disabled={c.alreadyAdded || !!c.unsupported || busyId === c.id}
                onClick={async () => {
                  setBusyId(c.id);
                  setError(null);
                  try {
                    await api.importMcpConfig({ id: c.id, folders });
                    await onImported();
                    setResult(await api.discoverMcpConfigs(folders));
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Import failed');
                  } finally {
                    setBusyId(null);
                  }
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500 px-2 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400 disabled:bg-zinc-800 disabled:text-zinc-500"
              >
                {busyId === c.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                {c.alreadyAdded ? 'Added' : `Import as ${c.suggestedName}`}
              </button>
            </div>
          ))}
          <details className="text-[10px] text-zinc-500">
            <summary className="cursor-pointer">Files checked ({result.scanned.length})</summary>
            {result.scanned.map((s) => (
              <div key={s.path} className="font-mono">
                {s.found ? (s.error ? '⚠' : '✓') : '·'} {s.path}
                {s.error ? ` (${s.error})` : ''}
              </div>
            ))}
          </details>
        </div>
      )}
    </div>
  );
}

export function McpTab() {
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [transport, setTransport] = useState<McpTransport>('stdio');
  const [command, setCommand] = useState('npx');
  const [argsText, setArgsText] = useState('');
  const [cwd, setCwd] = useState('');
  const [url, setUrl] = useState('');
  const [envText, setEnvText] = useState('');
  const [modes, setModes] = useState<AgentType[]>(['chat']);
  const [saving, setSaving] = useState(false);

  const reload = useCallback(async () => {
    try {
      setServers(await api.listMcpServers());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load MCP servers');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const env = parseEnv(envText);
      await api.createMcpServer({
        name: name.trim().toLowerCase(),
        transport,
        command: transport === 'stdio' ? command.trim() : '',
        args:
          transport === 'stdio'
            ? argsText
                .split(/\r?\n/)
                .map((a) => a.trim())
                .filter(Boolean)
            : [],
        cwd: transport === 'stdio' ? cwd.trim() : '',
        url: transport === 'http' ? url.trim() : '',
        env: Object.keys(env).length > 0 ? env : undefined,
        enabled: true,
        modes,
      });
      setName('');
      setArgsText('');
      setCwd('');
      setUrl('');
      setEnvText('');
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add MCP server');
    } finally {
      setSaving(false);
    }
  };

  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'MCP action failed');
    } finally {
      setBusyId(null);
      await reload();
    }
  };

  return (
    <div className="space-y-5 text-xs">
      <p className="text-zinc-400">
        Connect MCP servers: local programs (stdio) or remote Streamable HTTP URLs. The assistant sees two tools,{' '}
        <code>mcp_find_tools</code> and <code>mcp_call</code>, plus the tools you pin. Every call needs your approval
        unless you tick Auto-run for that tool. Env values and headers are stored encrypted and never shown again. You
        can also ask in chat, e.g. &quot;connect ke MCP Blender-ku&quot;.
      </p>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 whitespace-pre-wrap text-rose-200">
          {error}
        </div>
      )}

      {loading ? (
        <Loader2 className="h-4 w-4 animate-spin text-zinc-500" />
      ) : servers.length === 0 ? (
        <p className="text-zinc-500">No MCP servers yet.</p>
      ) : (
        <div className="space-y-3">
          {servers.map((s) => (
            <div key={s.id} className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-zinc-100">{s.name}</span>
                <StateBadge server={s} />
                {s.transport === 'http' && <span className="rounded bg-sky-500/15 px-1 text-[10px] text-sky-300">remote</span>}
                <span className="truncate font-mono text-[11px] text-zinc-500">
                  {s.transport === 'http' ? s.url : [s.command, ...s.args].join(' ')}
                </span>
                <div className="ml-auto flex items-center gap-1.5">
                  <label className="flex items-center gap-1 text-zinc-400">
                    <input
                      type="checkbox"
                      checked={s.enabled}
                      onChange={() => void run(s.id, () => api.updateMcpServer(s.id, { enabled: !s.enabled }))}
                    />
                    Enabled
                  </label>
                  {s.status.state === 'running' ? (
                    <button
                      type="button"
                      disabled={busyId === s.id}
                      onClick={() => void run(s.id, () => api.disconnectMcpServer(s.id))}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 px-2 py-1 text-zinc-300 hover:bg-zinc-800"
                    >
                      <Plug className="h-3.5 w-3.5" /> Disconnect
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyId === s.id || !s.enabled || s.missingEnv.length > 0}
                      title={s.missingEnv.length > 0 ? `Set ${s.missingEnv.join(', ')} first` : undefined}
                      onClick={() => void run(s.id, () => api.connectMcpServer(s.id))}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 px-2 py-1 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
                    >
                      {busyId === s.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
                      Connect
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`Delete ${s.name}`}
                    disabled={busyId === s.id}
                    onClick={() => {
                      if (window.confirm(`Delete MCP server "${s.name}" and its stored env values?`)) {
                        void run(s.id, () => api.deleteMcpServer(s.id));
                      }
                    }}
                    className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <div className="mt-1 text-[11px] text-zinc-500">
                Modes: {s.modes.join(', ')}
                {s.envKeys.length > 0 && (
                  <>
                    {' '}
                    · {s.transport === 'http' ? 'Headers' : 'Env'}: {s.envKeys.join(', ')}
                  </>
                )}
              </div>
              <div className="mt-1.5">
                <SecretValuesEditor
                  key={`${s.id}:${s.envKeys.join(',')}:${s.missingEnv.join(',')}`}
                  server={s}
                  onSave={(env) => run(s.id, () => api.updateMcpServer(s.id, { env }))}
                />
              </div>
              {s.status.error && (
                <pre className="mt-2 max-h-32 overflow-auto rounded border border-rose-500/30 bg-rose-500/5 p-2 text-[11px] whitespace-pre-wrap text-rose-200">
                  {s.status.error}
                </pre>
              )}
              <div className="mt-2">
                <ToolList server={s} tools={s.toolsCache} onSaved={reload} />
              </div>
            </div>
          ))}
        </div>
      )}

      <ImportPanel onImported={reload} />

      <form onSubmit={handleCreate} className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-semibold text-zinc-200">Add MCP server</span>
          {(
            [
              ['stdio', 'Local program'],
              ['http', 'Remote URL'],
            ] as Array<[McpTransport, string]>
          ).map(([t, label]) => (
            <label key={t} className="flex items-center gap-1 text-zinc-300">
              <input type="radio" name="mcp-transport" checked={transport === t} onChange={() => setTransport(t)} />
              {label}
            </label>
          ))}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-zinc-400">Name</span>
            <input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={transport === 'http' ? 'remote-docs' : 'filesystem'}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            />
          </label>
          {transport === 'stdio' ? (
            <label className="block">
              <span className="mb-1 block text-zinc-400">Command</span>
              <input
                required
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder="npx"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
              />
            </label>
          ) : (
            <label className="block">
              <span className="mb-1 block text-zinc-400">URL (Streamable HTTP)</span>
              <input
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com/mcp"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
              />
            </label>
          )}
        </div>
        {transport === 'stdio' && (
          <label className="block">
            <span className="mb-1 block text-zinc-400">Arguments (one per line)</span>
            <textarea
              rows={3}
              value={argsText}
              onChange={(e) => setArgsText(e.target.value)}
              placeholder={'-y\n@modelcontextprotocol/server-filesystem\nD:\\Projects'}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-[11px] text-zinc-100"
            />
          </label>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {transport === 'stdio' && (
            <label className="block">
              <span className="mb-1 block text-zinc-400">Working directory (optional)</span>
              <input
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
              />
            </label>
          )}
          <label className="block">
            <span className="mb-1 block text-zinc-400">
              {transport === 'http'
                ? 'Headers (Name=value per line, stored encrypted)'
                : 'Env (KEY=value per line, stored encrypted)'}
            </span>
            <textarea
              rows={2}
              value={envText}
              onChange={(e) => setEnvText(e.target.value)}
              placeholder={transport === 'http' ? 'Authorization=Bearer ...' : 'GITHUB_TOKEN=...'}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-[11px] text-zinc-100"
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-zinc-400">Available in:</span>
          {MODE_LABELS.map(([mode, label]) => (
            <label key={mode} className="flex items-center gap-1 text-zinc-300">
              <input
                type="checkbox"
                checked={modes.includes(mode)}
                onChange={() =>
                  setModes((prev) =>
                    prev.includes(mode) ? prev.filter((m) => m !== mode) : [...prev, mode]
                  )
                }
              />
              {label}
            </label>
          ))}
        </div>
        <button
          type="submit"
          disabled={saving || modes.length === 0}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
          Add server
        </button>
      </form>
    </div>
  );
}
