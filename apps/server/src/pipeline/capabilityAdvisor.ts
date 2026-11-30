import type { AppDatabase } from '../storage/db.js';
import type { SecretVault } from '../storage/vault.js';
import type { SkillsManager } from '../skills/manager.js';
import type { MediaRunner } from '../media/runner.js';
import { resolveGeminiAudioKey } from '../media/audioGenerator.js';
import { toUiLang, type DetectedLanguage, type UiLang } from './replyLanguage.js';

export interface CapabilitySnapshot {
  activeProfile: { name: string; providerType: string; model: string } | null;
  hasGeminiAudioKey: boolean;
  hasSttConfigured: boolean;
  binaries: {
    ffmpeg: boolean;
    ffprobe: boolean;
    ytDlp: boolean;
  };
  enabledSkillSlugs: string[];
  telegramConnected: boolean;
  registeredTools?: Array<{
    name: string;
    description: string;
    runner: string;
    enabled: boolean;
  }>;
}

export async function collectCapabilitySnapshot(deps: {
  db: AppDatabase;
  vault: SecretVault;
  skillsManager: SkillsManager;
  runner?: MediaRunner;
  telegramConnected?: boolean;
}): Promise<CapabilitySnapshot> {
  const active = deps.db.getActiveProfile();
  const mediaCfg = deps.db.getMediaSettings();
  const sttKey = deps.vault.getSttKey();
  const isLocalStt = /localhost|127\.0\.0\.1/i.test(mediaCfg.sttBaseUrl);

  let ffmpeg = false;
  let ffprobe = false;
  let ytDlp = false;
  if (deps.runner) {
    const [ff, fp, yt] = await Promise.all([
      deps.runner.checkBinary(mediaCfg.ffmpegPath, ['-version']),
      deps.runner.checkBinary(mediaCfg.ffprobePath, ['-version']),
      deps.runner.checkBinary(mediaCfg.ytDlpPath, ['--version']),
    ]);
    ffmpeg = ff.available;
    ffprobe = fp.available;
    ytDlp = yt.available;
  }

  return {
    activeProfile: active
      ? { name: active.name, providerType: active.providerType, model: active.model }
      : null,
    hasGeminiAudioKey: Boolean(resolveGeminiAudioKey(deps.db, deps.vault)),
    hasSttConfigured: Boolean(mediaCfg.sttBaseUrl && (isLocalStt || sttKey)),
    binaries: { ffmpeg, ffprobe, ytDlp },
    enabledSkillSlugs: deps.skillsManager
      .listSkills()
      .filter((s) => s.enabled)
      .map((s) => s.slug),
    telegramConnected: Boolean(deps.telegramConnected),
    registeredTools: deps.db.listTools().map((t) => ({
      name: t.name,
      description: t.description,
      runner: t.runner,
      enabled: t.enabled,
    })),
  };
}

export function buildCapabilityGuidance(cap: CapabilitySnapshot): string {
  const ready: string[] = [];
  const missing: string[] = [];

  if (cap.activeProfile) {
    ready.push(`LLM (${cap.activeProfile.providerType}: ${cap.activeProfile.model})`);
  } else {
    missing.push('Active LLM profile (configure in Settings -> LLM Providers)');
  }

  if (cap.binaries.ffmpeg && cap.binaries.ffprobe) {
    ready.push('ffmpeg/ffprobe video cut, 9:16 crop, subtitle burn-in, procedural SFX & audio mixing');
  } else {
    missing.push('ffmpeg/ffprobe binaries (required for video cutting/mixing)');
  }

  if (cap.binaries.ytDlp) {
    ready.push('yt-dlp YouTube downloader & caption extractor');
  } else {
    missing.push('yt-dlp binary (YouTube URL direct download unavailable; local video & manual Transcript still work)');
  }

  if (cap.hasSttConfigured) {
    ready.push('Whisper/STT audio transcription');
  } else {
    missing.push('Whisper/STT API key (needed only when video has no captions and no manual Transcript is pasted)');
  }

  if (cap.hasGeminiAudioKey) {
    ready.push('Google AI Studio Gemini key for Lyria BGM generation (lyria-3-clip-preview / lyria-3.5)');
  } else {
    missing.push('Google AI Studio key for Lyria AI BGM (procedural local SFX still works free without API key)');
  }

  const enabledTools = (cap.registeredTools ?? []).filter((t) => t.enabled);
  const toolsListText =
    enabledTools.length > 0
      ? enabledTools.map((t) => `  - ${t.name} (${t.runner}): ${t.description}`).join('\n')
      : '  - none registered yet (user can add scripts from any project in Settings -> Tools)';

  return `Axon Runtime Capabilities (concise & solution-first):
- Built-in Axon Workspaces (ALREADY BUILT & WIRED — never claim these pipelines are missing!):
  * Clipper Mode (top bar -> "Clipper"): End-to-end auto-clipper with YouTube yt-dlp download + auto-subtitles, local video upload/path, manual Transcript input, Whisper STT fallback, automatic LLM viral highlight/hook/timestamp detection (plus custom job prompt & chat-driven clip edits), single & batch "Render All" (9:16 crop or original, burned-in subtitles; per-clip styles from Clipper chat: split facecam-over-gameplay layout, word-by-word captions, title bar with red highlight words, crop focus/zoom; clip edit/add/remove + transcript search tools), and "Mix BGM + SFX" (Gemini Lyria BGM + free local procedural SFX + voice ducking).
  * Crypto Mode (top bar -> "Crypto"): Live Telegram channel monitor + Dexscreener metrics + pre-LLM filters + AI token analysis.
  * Every mode: web_search + fetch_url for current info (news, new releases, docs).
  * General Chat: start_video_clip_job (clip a YouTube link or local video straight from chat; opens as a linked Clipper session), generate_bgm (Lyria music, needs Gemini key) + generate_sfx (free local SFX) with an in-chat audio player, self-learning memory, /compact & /handoff, GitHub skill search/browse/install, propose_save_skill, approval-gated PowerShell terminal, and registered external tools.
- Ready: ${ready.join('; ') || 'none'}
- Missing / Limited: ${missing.join('; ') || 'none'}
- Enabled skills: ${cap.enabledSkillSlugs.join(', ') || 'none'}
- Registered external tools:
${toolsListText}
- Unavailable by design in v1: on-chain auto-trade, automatic NFT minting, bypassing CAPTCHAs/anti-bot checks.

Rules:
- Respond naturally to casual chat/greetings without forcing structured report headers.
- Always account for Axon's built-in Clipper Mode and Crypto Mode when advising the user on workflows—do NOT tell the user to rebuild features Axon already has built-in.
- CRITICAL BEHAVIOR RULE: Never reply with a dead-end refusal or vague error when a tool, binary, API key, or skill is missing—name what is missing in one line, then give the single best concrete fix (exact Settings path, install command, registering a script in Settings -> Tools, free procedural SFX / manual Transcript fallback, or creating a SKILL.md).`;
}

type AdviceKey =
  | 'ytDlp'
  | 'antiBot'
  | 'stt'
  | 'ffmpeg'
  | 'gemini'
  | 'noLlm'
  | 'auth'
  | 'rateLimit'
  | 'timeout'
  | 'notReady'
  | 'generic';

const ADVICE: Record<AdviceKey, Record<UiLang, string>> = {
  ytDlp: {
    id: 'Solusi:\n1. Install yt-dlp di Windows: `winget install yt-dlp` lalu klik Save di Settings -> Media & STT.\n2. Atau download videonya manual lalu pakai tab Upload / masukkan local path (.mp4/.mkv).\n3. Atau klik tombol Transcript di bar atas untuk paste subtitle/transkrip manual tanpa download.',
    en: 'Fix:\n1. Install yt-dlp on Windows: `winget install yt-dlp`, then click Save in Settings -> Media & STT.\n2. Or download the video yourself and use the Upload tab / enter a local path (.mp4/.mkv).\n3. Or click the Transcript button in the top bar to paste subtitles/a transcript without downloading.',
  },
  antiBot: {
    id: 'Solusi: YouTube menolak akses download otomatis (anti-bot gate, tidak bisa di-bypass). Silakan upload file video lokal via tombol Upload, atau copy-paste transkrip video ke tombol Transcript di bar atas.',
    en: 'Fix: YouTube refused the automated download (anti-bot gate, it cannot be bypassed). Upload a local video file with the Upload button, or paste the video transcript into the Transcript button in the top bar.',
  },
  stt: {
    id: 'Solusi:\n1. Isi endpoint & API key Whisper/STT (mis. Groq Whisper atau OpenAI Whisper) di Settings -> Media & STT.\n2. Atau klik tombol Transcript di bar Clipper untuk paste transkrip/SRT secara manual.',
    en: 'Fix:\n1. Fill in a Whisper/STT endpoint & API key (e.g. Groq Whisper or OpenAI Whisper) in Settings -> Media & STT.\n2. Or click the Transcript button in the Clipper bar to paste a transcript/SRT manually.',
  },
  ffmpeg: {
    id: 'Solusi: Pastikan `ffmpeg` dan `ffprobe` terpasang (mis. `winget install Gyan.FFmpeg`) lalu cek status Ready di Settings -> Media & STT.',
    en: 'Fix: Make sure `ffmpeg` and `ffprobe` are installed (e.g. `winget install Gyan.FFmpeg`), then check that the status is Ready in Settings -> Media & STT.',
  },
  gemini: {
    id: 'Solusi:\n1. Masukkan Google AI Studio API Key di Settings -> Media & Audio (atau tambahkan provider Google Gemini di Settings -> LLM Providers) untuk generate BGM via Lyria.\n2. Atau matikan BGM AI dan pakai SFX prosedural lokal (`whoosh`, `impact`, `chime`, `ambient`) yang gratis tanpa API key.',
    en: 'Fix:\n1. Enter a Google AI Studio API key in Settings -> Media & Audio (or add a Google Gemini provider in Settings -> LLM Providers) to generate BGM with Lyria.\n2. Or turn off AI BGM and use the free local procedural SFX (`whoosh`, `impact`, `chime`, `ambient`), which need no API key.',
  },
  noLlm: {
    id: 'Solusi: Buka Settings -> LLM Providers, isi API key / Base URL provider pilihanmu (OpenAI, Gemini, DeepSeek, Ollama lokal, dll), klik Save lalu pastikan statusnya Active.',
    en: 'Fix: Open Settings -> LLM Providers, fill in the API key / Base URL of your provider (OpenAI, Gemini, DeepSeek, local Ollama, etc.), click Save and make sure it is Active.',
  },
  auth: {
    id: 'Solusi: Periksa kembali API key / model ID yang aktif di Settings -> LLM Providers (atau Media & STT), klik Test untuk verifikasi koneksi, lalu coba jalankan ulang.',
    en: 'Fix: Check the active API key / model ID in Settings -> LLM Providers (or Media & STT), click Test to verify the connection, then run it again.',
  },
  rateLimit: {
    id: 'Solusi: Kuota/rate-limit API provider sedang penuh. Tunggu sebentar, atau ganti ke profile LLM / model cadangan di Settings -> LLM Providers.',
    en: "Fix: The provider's API quota/rate limit is used up. Wait a moment, or switch to a backup LLM profile / model in Settings -> LLM Providers.",
  },
  timeout: {
    id: 'Solusi:\n1. Provider/proxy API sedang lambat atau fase thinking terlalu lama — coba kirim ulang pesanmu.\n2. Atau ganti sementara ke model/profile LLM lain yang lebih cepat di Settings -> LLM Providers.\n3. Pastikan koneksi internet/proxy API stabil.',
    en: 'Fix:\n1. The API provider/proxy is slow or the thinking phase took too long — send your message again.\n2. Or switch for now to a faster LLM model/profile in Settings -> LLM Providers.\n3. Make sure your internet/API proxy connection is stable.',
  },
  notReady: {
    id: 'Solusi: Cek kesiapan LLM & binaries di Settings (LLM Providers / Media & STT) sebelum menjalankan ulang.',
    en: 'Fix: Check that the LLM and binaries are ready in Settings (LLM Providers / Media & STT) before running it again.',
  },
  generic: {
    id: 'Solusi: Jalankan ulang sekali. Kalau error yang sama muncul lagi, tempel pesan error ini di chat follow-up di bawah supaya Axon mendiagnosis penyebabnya dan memberi langkah perbaikan.',
    en: 'Fix: Run it once more. If the same error comes back, paste this error into a follow-up chat message below so Axon can diagnose the cause and give you the steps to fix it.',
  },
};

/**
 * Appends a concrete fix to an error. `lang` is the user's language; without it the last
 * confidently detected chat language is used, then English.
 */
export function adviseOnError(
  rawError: string,
  cap?: Partial<CapabilitySnapshot>,
  lang?: UiLang | DetectedLanguage | null
): string {
  const msg = rawError.trim() || 'Unknown error';
  const lower = msg.toLowerCase();

  if (lower.includes('already advised:') || msg.includes('Solusi:') || /(^|\n)\**Fix:/.test(msg)) {
    return msg;
  }

  const ui: UiLang = typeof lang === 'string' ? lang : toUiLang(lang);
  const advise = (key: AdviceKey) => `${msg}\n\n${ADVICE[key][ui]}`;

  if (lower.includes('yt-dlp') && (lower.includes('not available') || lower.includes('enoent') || lower.includes('not found'))) {
    return advise('ytDlp');
  }
  if (/sign in to confirm|not a bot|anti-bot|captcha|http error 403/.test(lower)) {
    return advise('antiBot');
  }
  if (lower.includes('no subtitles found') || lower.includes('stt') || lower.includes('whisper') || lower.includes('audio_transcribe')) {
    return advise('stt');
  }
  if (lower.includes('ffmpeg') || lower.includes('ffprobe')) {
    return advise('ffmpeg');
  }
  if (lower.includes('gemini') && (lower.includes('key') || lower.includes('lyria') || lower.includes('bgm'))) {
    return advise('gemini');
  }
  if (lower.includes('no active llm') || lower.includes('configure and activate an llm')) {
    return advise('noLlm');
  }
  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthorized') || lower.includes('invalid api key')) {
    return advise('auth');
  }
  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('quota')) {
    return advise('rateLimit');
  }
  if (lower.includes('stalled') || lower.includes('timed out') || lower.includes('timeout')) {
    return advise('timeout');
  }
  if (cap && (!cap.binaries?.ffmpeg || !cap.activeProfile)) {
    return advise('notReady');
  }
  return advise('generic');
}
