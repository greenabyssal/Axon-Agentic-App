import { useEffect, useState, type FormEvent } from 'react';
import type { FilterSettings } from '@agentapp/shared';
import { api } from '../../lib/api';

interface FiltersTabProps {
  filters: FilterSettings;
  onChanged: () => Promise<void>;
}

export function FiltersTab({ filters, onChanged }: FiltersTabProps) {
  const [form, setForm] = useState<FilterSettings>(filters);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setForm(filters);
  }, [filters]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      await api.updateFilters(form);
      await onChanged();
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save filters');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4 text-xs">
      <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-3 text-zinc-400">
        Pre-LLM thresholds protect your API credits on Telegram signals. Manual scans always bypass
        these thresholds.
      </div>

      <label className="flex cursor-pointer items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/70 p-3">
        <div>
          <div className="font-semibold text-zinc-100">Auto-Analyze Telegram Signals</div>
          <div className="text-zinc-400">
            When OFF, signals still capture + fetch Dexscreener as Pending.
          </div>
        </div>
        <input
          type="checkbox"
          checked={form.autoAnalyze}
          onChange={(e) => setForm({ ...form, autoAnalyze: e.target.checked })}
        />
      </label>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1 block text-zinc-400">Dedupe Cooldown (minutes)</span>
          <input
            type="number"
            min="0"
            max="1440"
            value={form.dedupeMinutes}
            onChange={(e) => setForm({ ...form, dedupeMinutes: Number(e.target.value) })}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-zinc-400">Min Liquidity (USD, 0 = off)</span>
          <input
            type="number"
            min="0"
            value={form.minLiquidityUsd}
            onChange={(e) => setForm({ ...form, minLiquidityUsd: Number(e.target.value) })}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-zinc-400">Min 24h Volume (USD, 0 = off)</span>
          <input
            type="number"
            min="0"
            value={form.minVolume24hUsd}
            onChange={(e) => setForm({ ...form, minVolume24hUsd: Number(e.target.value) })}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-zinc-400">Max Pair Age (hours, 0 = off)</span>
          <input
            type="number"
            min="0"
            value={form.maxPairAgeHours}
            onChange={(e) => setForm({ ...form, maxPairAgeHours: Number(e.target.value) })}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
          />
        </label>
      </div>

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={saving}
          className="rounded-lg bg-emerald-500 px-3.5 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400"
        >
          {saving ? 'Saving…' : 'Save Filters'}
        </button>
        {saved && <span className="text-emerald-400">Filters saved!</span>}
        {error && <span className="text-rose-400">{error}</span>}
      </div>
    </form>
  );
}
