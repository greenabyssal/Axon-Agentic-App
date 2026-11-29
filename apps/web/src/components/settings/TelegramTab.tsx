import { useEffect, useState, type FormEvent } from 'react';
import { Check, Loader2, LogOut, RefreshCw, Search } from 'lucide-react';
import type { TelegramDialog, TelegramStatus } from '@agentapp/shared';
import { api } from '../../lib/api';

interface TelegramTabProps {
  status: TelegramStatus;
  onChanged: () => Promise<void>;
}

export function TelegramTab({ status, onChanged }: TelegramTabProps) {
  const [apiId, setApiId] = useState('');
  const [apiHash, setApiHash] = useState('');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');

  const [dialogs, setDialogs] = useState<TelegramDialog[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [dialogSearch, setDialogSearch] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const loadDialogs = async () => {
    setBusy(true);
    setError(null);
    try {
      const list = await api.listTelegramDialogs();
      setDialogs(list);
      setSelectedIds(new Set(list.filter((d) => d.isWatched).map((d) => d.id)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load channels');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (status.state === 'connected' && dialogs.length === 0) {
      void loadDialogs().catch(() => {});
    } else if (status.state !== 'connected' && dialogs.length > 0) {
      setDialogs([]);
      setSelectedIds(new Set());
    }
  }, [status.state]);

  const handleDisconnect = async () => {
    setBusy(true);
    setError(null);
    setSavedNotice(null);
    try {
      await api.disconnectTelegram();
      setDialogs([]);
      setSelectedIds(new Set());
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disconnect Telegram');
    } finally {
      setBusy(false);
    }
  };

  const handleStartAuth = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.startTelegramAuth({
        apiId: Number(apiId),
        apiHash: apiHash.trim(),
        phone: phone.trim(),
      });
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start Telegram login');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyCode = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.submitTelegramCode(code.trim());
      setCode('');
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid OTP code');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyPassword = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.submitTelegramPassword(password);
      setPassword('');
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid 2FA password');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveWatchlist = async () => {
    setBusy(true);
    setError(null);
    setSavedNotice(null);
    try {
      await api.setTelegramWatchlist([...selectedIds]);
      setSavedNotice(`Monitoring ${selectedIds.size} channel(s)/group(s).`);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save watchlist');
    } finally {
      setBusy(false);
    }
  };

  const filteredDialogs = dialogs.filter((d) => {
    const q = dialogSearch.trim().toLowerCase();
    if (!q) return true;
    return `${d.title} ${d.username ?? ''}`.toLowerCase().includes(q);
  });

  return (
    <div className="space-y-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/70 p-3">
        <div>
          <div className="font-semibold text-zinc-100">
            Status: <span className="text-emerald-400 uppercase">{status.state}</span>
          </div>
          <div className="text-zinc-400">
            {status.phoneMasked ? `Phone: ${status.phoneMasked} · ` : ''}
            Watching {status.watchedCount} channel(s)
          </div>
        </div>
        {status.state !== 'disconnected' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleDisconnect()}
            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
          >
            <LogOut className="h-3.5 w-3.5" />
            Disconnect
          </button>
        )}
      </div>

      {(error || status.error) && (
        <p className="rounded-lg bg-rose-950/60 px-3 py-2 text-rose-300">
          {error || status.error}
        </p>
      )}
      {savedNotice && (
        <p className="rounded-lg bg-emerald-950/60 px-3 py-2 text-emerald-300">{savedNotice}</p>
      )}

      {(status.state === 'disconnected' || status.state === 'error') && (
        <form
          onSubmit={handleStartAuth}
          className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4"
        >
          <p className="text-zinc-400">
            Get your <strong>API ID</strong> & <strong>API Hash</strong> from{' '}
            <a
              href="https://my.telegram.org"
              target="_blank"
              rel="noreferrer"
              className="text-emerald-400 underline"
            >
              my.telegram.org
            </a>
            . Credentials are encrypted locally.
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-zinc-400">API ID</span>
              <input
                required
                type="number"
                value={apiId}
                onChange={(e) => setApiId(e.target.value)}
                placeholder="12345678"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-zinc-400">API Hash</span>
              <input
                required
                type="password"
                value={apiHash}
                onChange={(e) => setApiHash(e.target.value)}
                placeholder="32-char hex hash"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
              />
            </label>
            <label className="block sm:col-span-2">
              <span className="mb-1 block text-zinc-400">Phone Number (with country code)</span>
              <input
                required
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+6281234567890"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
              />
            </label>
          </div>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Send OTP Code
          </button>
        </form>
      )}

      {status.state === 'awaiting_code' && (
        <form
          onSubmit={handleVerifyCode}
          className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4"
        >
          <label className="block">
            <span className="mb-1 block text-zinc-300">Enter Telegram OTP Code</span>
            <input
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="12345"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            />
          </label>
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-emerald-500 px-3.5 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400"
          >
            Verify Code
          </button>
        </form>
      )}

      {status.state === 'awaiting_password' && (
        <form
          onSubmit={handleVerifyPassword}
          className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4"
        >
          <label className="block">
            <span className="mb-1 block text-zinc-300">Enter Telegram 2FA Password</span>
            <input
              required
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            />
          </label>
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-emerald-500 px-3.5 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400"
          >
            Unlock Session
          </button>
        </form>
      )}

      {status.state === 'connected' && (
        <div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-zinc-200">Select Monitored Channels / Groups</h3>
            <button
              type="button"
              onClick={() => void loadDialogs()}
              disabled={busy}
              className="inline-flex items-center gap-1 rounded border border-zinc-700 px-2 py-1 text-zinc-300 hover:bg-zinc-800"
            >
              <RefreshCw className={`h-3 w-3 ${busy ? 'animate-spin' : ''}`} />
              Reload List
            </button>
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              type="search"
              value={dialogSearch}
              onChange={(e) => setDialogSearch(e.target.value)}
              placeholder="Search channels or groups..."
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 py-1.5 pr-3 pl-8 text-zinc-100"
            />
          </div>

          <div className="max-h-60 space-y-1 overflow-y-auto pr-1">
            {filteredDialogs.map((d) => {
              const checked = selectedIds.has(d.id);
              return (
                <label
                  key={d.id}
                  className="flex cursor-pointer items-center justify-between rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-3 py-2 hover:border-zinc-700"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(d.id)) next.delete(d.id);
                          else next.add(d.id);
                          return next;
                        });
                      }}
                    />
                    <span className="truncate font-medium text-zinc-200">{d.title}</span>
                    {d.username && <span className="text-zinc-500">@{d.username}</span>}
                  </div>
                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400 uppercase">
                    {d.type}
                  </span>
                </label>
              );
            })}
          </div>

          <button
            type="button"
            disabled={busy}
            onClick={() => void handleSaveWatchlist()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400"
          >
            <Check className="h-3.5 w-3.5" />
            Save Watchlist ({selectedIds.size})
          </button>
        </div>
      )}
    </div>
  );
}
