import { useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import type { MediaSettingsPublic } from '@agentapp/shared';
import { api } from '../../lib/api';

interface MediaTabProps {
  mediaSettings: MediaSettingsPublic | null;
  onChanged: () => Promise<void>;
}

const STT_PRESETS = [
  {
    label: 'OpenAI Whisper',
    baseUrl: 'https://api.openai.com/v1',
    model: 'whisper-1',
  },
  {
    label: 'Groq Whisper (Fast)',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'whisper-large-v3-turbo',
  },
  {
    label: 'Local Faster-Whisper',
    baseUrl: 'http://localhost:8000/v1',
    model: 'Systran/faster-whisper-small',
  },
];

export function MediaTab({ mediaSettings, onChanged }: MediaTabProps) {
  const [sttBaseUrl, setSttBaseUrl] = useState(
    mediaSettings?.sttBaseUrl ?? 'https://api.openai.com/v1'
  );
  const [sttModel, setSttModel] = useState(mediaSettings?.sttModel ?? 'whisper-1');
  const [sttApiKey, setSttApiKey] = useState('');
  const [geminiAudioKey, setGeminiAudioKey] = useState('');
  const [ffmpegPath, setFfmpegPath] = useState(mediaSettings?.ffmpegPath ?? 'ffmpeg');
  const [ffprobePath, setFfprobePath] = useState(mediaSettings?.ffprobePath ?? 'ffprobe');
  const [ytDlpPath, setYtDlpPath] = useState(mediaSettings?.ytDlpPath ?? 'yt-dlp');

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!mediaSettings) return;
    setSttBaseUrl(mediaSettings.sttBaseUrl);
    setSttModel(mediaSettings.sttModel);
    setFfmpegPath(mediaSettings.ffmpegPath);
    setFfprobePath(mediaSettings.ffprobePath);
    setYtDlpPath(mediaSettings.ytDlpPath);
  }, [mediaSettings]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      await api.updateMediaSettings({
        sttBaseUrl: sttBaseUrl.trim(),
        sttModel: sttModel.trim(),
        sttApiKey: sttApiKey.trim() || undefined,
        geminiAudioKey: geminiAudioKey.trim() || undefined,
        ffmpegPath: ffmpegPath.trim() || 'ffmpeg',
        ffprobePath: ffprobePath.trim() || 'ffprobe',
        ytDlpPath: ytDlpPath.trim() || 'yt-dlp',
      });
      setSttApiKey('');
      setGeminiAudioKey('');
      await onChanged();
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save media settings');
    } finally {
      setSaving(false);
    }
  };

  const bins = mediaSettings?.binaries;

  return (
    <form onSubmit={handleSubmit} className="space-y-4 text-xs">
      <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
        <div className="font-semibold tracking-wide text-zinc-300 uppercase">
          Local Binary Status
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {(
            [
              ['ffmpeg', bins?.ffmpeg],
              ['ffprobe', bins?.ffprobe],
              ['yt-dlp', bins?.ytDlp],
            ] as const
          ).map(([label, status]) => (
            <div
              key={label}
              className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2"
            >
              <span className="font-mono text-zinc-200">{label}</span>
              {status?.available ? (
                <span className="inline-flex items-center gap-1 text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" /> Ready
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-amber-400">
                  <XCircle className="h-3.5 w-3.5" /> Missing
                </span>
              )}
            </div>
          ))}
        </div>
        {bins && !bins.ytDlp.available && (
          <p className="text-[11px] text-zinc-400">
            To download YouTube URLs directly, install <code>yt-dlp</code> (e.g.{' '}
            <code>winget install yt-dlp</code>) and click Save below to re-check. Local video files
            and manual transcripts already work with <code>ffmpeg</code>.
          </p>
        )}
      </div>

      <div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold tracking-wide text-zinc-300 uppercase">
            Whisper / STT Transcription API
          </h3>
          <div className="flex flex-wrap gap-1">
            {STT_PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => {
                  setSttBaseUrl(p.baseUrl);
                  setSttModel(p.model);
                }}
                className="rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-emerald-500/50"
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <p className="text-zinc-400">
          Used when a local video or YouTube URL has no subtitles and no manual transcript is pasted.
        </p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-zinc-400">STT Base URL</span>
            <input
              value={sttBaseUrl}
              onChange={(e) => setSttBaseUrl(e.target.value)}
              placeholder="https://api.openai.com/v1"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-zinc-400">STT Model</span>
            <input
              value={sttModel}
              onChange={(e) => setSttModel(e.target.value)}
              placeholder="whisper-1"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            />
          </label>
          <label className="block sm:col-span-2">
            <span className="mb-1 block text-zinc-400">
              STT API Key{' '}
              {mediaSettings?.hasSttApiKey
                ? `(stored: ${mediaSettings.sttApiKeyPreview} — leave blank to keep)`
                : '(stored encrypted locally)'}
            </span>
            <input
              type="password"
              value={sttApiKey}
              onChange={(e) => setSttApiKey(e.target.value)}
              placeholder={mediaSettings?.hasSttApiKey ? '•••••••• (unchanged)' : 'sk-... / gsk_...'}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
            />
          </label>
        </div>
      </div>

      <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
        <h3 className="font-semibold tracking-wide text-zinc-300 uppercase">
          BGM Generator (Google AI Studio / Gemini Lyria)
        </h3>
        <p className="text-zinc-400">
          Used for AI background music (<code>lyria-3-clip-preview</code> / <code>lyria-3.5</code>).
          If you already saved a Google Gemini profile in <strong>LLM Providers</strong>, Axon
          reuses it automatically. Procedural local SFX works free without any API key.
        </p>
        <label className="block">
          <span className="mb-1 block text-zinc-400">
            Google AI Studio API Key{' '}
            {mediaSettings?.hasGeminiAudioKey
              ? `(active: ${mediaSettings.geminiAudioKeyPreview} — leave blank to keep)`
              : '(optional — encrypted locally)'}
          </span>
          <input
            type="password"
            value={geminiAudioKey}
            onChange={(e) => setGeminiAudioKey(e.target.value)}
            placeholder={
              mediaSettings?.hasGeminiAudioKey ? '•••••••• (active)' : 'AIzaSy...'
            }
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
          />
        </label>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label className="block">
          <span className="mb-1 block text-zinc-400">ffmpeg Path</span>
          <input
            value={ffmpegPath}
            onChange={(e) => setFfmpegPath(e.target.value)}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-zinc-400">ffprobe Path</span>
          <input
            value={ffprobePath}
            onChange={(e) => setFfprobePath(e.target.value)}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-zinc-400">yt-dlp Path</span>
          <input
            value={ytDlpPath}
            onChange={(e) => setYtDlpPath(e.target.value)}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-100"
          />
        </label>
      </div>

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={saving}
          className="rounded-lg bg-emerald-500 px-3.5 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400"
        >
          {saving ? 'Saving…' : 'Save Media & STT'}
        </button>
        {saved && <span className="text-emerald-400">Saved!</span>}
        {error && <span className="text-rose-400">{error}</span>}
      </div>
    </form>
  );
}
