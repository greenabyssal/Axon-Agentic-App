#!/usr/bin/env node
/**
 * BGM & SFX Generator Tool (ESM / Node 22+, zero external npm dependencies).
 *
 * Capabilities:
 * - BGM generation via Gemini Interactions API (`lyria-3-clip-preview`, `lyria-3.5`)
 * - Procedural stereo SFX synthesis (`click`, `chime`, `error`, `whoosh`, `riser`, `impact`, `coin`, `ambient`)
 * - Optional ffmpeg post-processing (trim, loudness normalization, MP3 encoding, video+BGM+SFX mixing)
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_INTERACTIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/interactions';
export const DEFAULT_API_REVISION = '2026-05-20';
export const LYRIA_MODELS = new Set(['lyria-3-clip-preview', 'lyria-3.5']);
export const SFX_PRESETS = Object.freeze([
  'click',
  'chime',
  'error',
  'whoosh',
  'riser',
  'impact',
  'coin',
  'ambient',
]);

const DEFAULT_SAMPLE_RATE = 44100;
const PEAK_CEILING = 0.89; // ~ -1.0 dBFS

function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function dbToLinear(db) {
  return Math.pow(10, db / 20);
}

/**
 * Deterministic pseudo-random generator (Mulberry32) so SFX output is reproducible.
 */
function createRng(seed = 0x5f3759df) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function envelopeAD(t, durationSec, attackSec, releaseSec) {
  const att = attackSec > 0 ? clamp(t / attackSec, 0, 1) : 1;
  const rel = releaseSec > 0 ? clamp((durationSec - t) / releaseSec, 0, 1) : 1;
  return att * rel;
}

/**
 * Parse Gemini Interactions API `steps` array for Lyria audio and lyrics/structure text.
 */
export function parseLyriaSteps(interaction) {
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  const lyrics = [];
  let audioDataBase64 = null;
  let mimeType = 'audio/mpeg';

  for (const step of steps) {
    if (step?.type !== 'model_output' || !Array.isArray(step.content)) continue;
    for (const block of step.content) {
      if (block?.type === 'audio' && typeof block.data === 'string' && block.data.length > 0) {
        audioDataBase64 = block.data;
        if (typeof block.mime_type === 'string' && block.mime_type) {
          mimeType = block.mime_type;
        }
      } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        lyrics.push(block.text.trim());
      }
    }
  }

  return {
    audioBuffer: audioDataBase64 ? Buffer.from(audioDataBase64, 'base64') : null,
    mimeType,
    lyrics: lyrics.join('\n'),
  };
}

export async function runFfmpeg(args, ffmpegPath = 'ffmpeg', timeoutMs = 120_000) {
  return execFileAsync(ffmpegPath, args, {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
  });
}

/** Mean loudness (dBFS) of a file's audio, optionally of one window. Null when unreadable. */
async function meanVolumeDb(filePath, ffmpegPath = 'ffmpeg', { startSec = 0, durationSec = null } = {}) {
  const args = ['-hide_banner', '-nostats'];
  if (startSec > 0) args.push('-ss', String(startSec));
  if (durationSec) args.push('-t', String(durationSec));
  args.push('-i', path.resolve(filePath), '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-');
  try {
    const { stderr } = await execFileAsync(ffmpegPath, args, { timeout: 60_000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
    const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(String(stderr));
    const v = m ? Number(m[1]) : NaN;
    return Number.isFinite(v) && v > -90 ? v : null;
  } catch {
    return null;
  }
}

async function mediaDurationSec(filePath, ffprobePath = 'ffprobe') {
  try {
    const { stdout } = await execFileAsync(
      ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.resolve(filePath)],
      { timeout: 15_000, windowsHide: true }
    );
    const n = Number(stdout.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function hasAudioStream(videoPath, ffprobePath = 'ffprobe') {
  try {
    const { stdout } = await execFileAsync(
      ffprobePath,
      ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', path.resolve(videoPath)],
      { timeout: 15_000, windowsHide: true }
    );
    return stdout.trim().length > 0;
  } catch {
    return true;
  }
}

/**
 * Generate BGM via Gemini Lyria (`lyria-3-clip-preview` or `lyria-3.5`).
 */
export async function generateBgm({
  prompt,
  outPath,
  model = 'lyria-3-clip-preview',
  apiKey = process.env.GEMINI_API_KEY,
  apiUrl = DEFAULT_INTERACTIONS_URL,
  durationSec = null,
  targetLufs = null,
  ffmpegPath = 'ffmpeg',
  fetchImpl = fetch,
}) {
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('BGM prompt cannot be empty');
  }
  if (!LYRIA_MODELS.has(model)) {
    throw new Error(`Unsupported Lyria model "${model}". Use: ${[...LYRIA_MODELS].join(', ')}`);
  }
  if (!apiKey || !apiKey.trim()) {
    throw new Error('GEMINI_API_KEY is required to generate BGM via Lyria');
  }
  if (!outPath) {
    throw new Error('outPath is required');
  }

  const res = await fetchImpl(apiUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Api-Revision': DEFAULT_API_REVISION,
      'x-goog-api-key': apiKey.trim(),
    },
    body: JSON.stringify({
      model,
      input: prompt.trim(),
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`Gemini Lyria request failed (HTTP ${res.status}): ${errBody.slice(0, 400)}`);
  }

  const payload = await res.json();
  const parsed = parseLyriaSteps(payload);
  if (!parsed.audioBuffer) {
    throw new Error('Lyria response did not contain an audio block in steps');
  }

  const resolvedOut = path.resolve(outPath);
  ensureParentDir(resolvedOut);

  const needsPostProcess =
    (Number.isFinite(durationSec) && durationSec > 0) ||
    (Number.isFinite(targetLufs) && targetLufs < 0);

  if (!needsPostProcess) {
    fs.writeFileSync(resolvedOut, parsed.audioBuffer);
    return {
      outPath: resolvedOut,
      model,
      mimeType: parsed.mimeType,
      bytes: parsed.audioBuffer.length,
      lyrics: parsed.lyrics,
      interactionId: payload?.id ?? null,
    };
  }

  const tempRaw = path.join(os.tmpdir(), `lyria-raw-${Date.now()}.mp3`);
  fs.writeFileSync(tempRaw, parsed.audioBuffer);
  try {
    const filters = [];
    if (Number.isFinite(targetLufs) && targetLufs < 0) {
      filters.push(`loudnorm=I=${targetLufs}:TP=-1.0:LRA=11`);
    }
    if (Number.isFinite(durationSec) && durationSec > 0) {
      const fadeStart = Math.max(0, durationSec - Math.min(1.5, durationSec * 0.2));
      filters.push(`afade=t=out:st=${fadeStart.toFixed(2)}:d=${(durationSec - fadeStart).toFixed(2)}`);
    }

    const args = ['-y', '-i', tempRaw];
    if (Number.isFinite(durationSec) && durationSec > 0) {
      args.push('-t', durationSec.toFixed(2));
    }
    if (filters.length > 0) {
      args.push('-af', filters.join(','));
    }
    args.push('-ar', '44100', '-ac', '2', resolvedOut);
    await runFfmpeg(args, ffmpegPath);
  } finally {
    fs.rmSync(tempRaw, { force: true });
  }

  const stat = fs.statSync(resolvedOut);
  return {
    outPath: resolvedOut,
    model,
    mimeType: resolvedOut.toLowerCase().endsWith('.wav') ? 'audio/wav' : 'audio/mpeg',
    bytes: stat.size,
    lyrics: parsed.lyrics,
    interactionId: payload?.id ?? null,
  };
}

/**
 * Synthesize stereo float samples [-1..1] for each built-in SFX preset.
 */
function synthesizePresetSamples(preset, durationSec, sampleRate, freqHz, endFreqHz) {
  const numSamples = Math.max(64, Math.round(durationSec * sampleRate));
  const left = new Float64Array(numSamples);
  const right = new Float64Array(numSamples);
  const rand = createRng(preset.length * 977 + Math.round((freqHz || 440) * 13));

  if (preset === 'click') {
    const f = freqHz ?? 1400;
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const env = Math.exp(-t * 65) * envelopeAD(t, durationSec, 0.002, 0.015);
      const tone = Math.sin(2 * Math.PI * (f * Math.exp(-t * 18)) * t);
      const transient = (rand() * 2 - 1) * Math.exp(-t * 120) * 0.35;
      const s = (tone * 0.75 + transient) * env;
      left[i] = s;
      right[i] = s;
    }
  } else if (preset === 'chime') {
    const base = freqHz ?? 587.33; // D5
    const notes = [base, base * 1.25, base * 1.5]; // major triad arpeggio
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      let sumL = 0;
      let sumR = 0;
      for (let n = 0; n < notes.length; n++) {
        const onset = n * Math.min(0.08, durationSec * 0.15);
        if (t < onset) continue;
        const dt = t - onset;
        const env = Math.exp(-dt * 4.5) * envelopeAD(t, durationSec, 0.005, 0.08);
        const f = notes[n];
        const tone = Math.sin(2 * Math.PI * f * dt) + 0.3 * Math.sin(2 * Math.PI * f * 2 * dt);
        const pan = n === 0 ? -0.15 : n === 2 ? 0.15 : 0;
        sumL += tone * env * (1 - pan);
        sumR += tone * env * (1 + pan);
      }
      left[i] = sumL * 0.45;
      right[i] = sumR * 0.45;
    }
  } else if (preset === 'error') {
    const f1 = freqHz ?? 260;
    const f2 = endFreqHz ?? 185;
    const half = durationSec * 0.48;
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const inSecond = t >= half;
      const localT = inSecond ? t - half : t;
      const localDur = durationSec * 0.45;
      if (localT > localDur) continue;
      const f = inSecond ? f2 : f1;
      const env = envelopeAD(localT, localDur, 0.01, 0.06) * Math.exp(-localT * 3);
      const saw =
        Math.sin(2 * Math.PI * f * localT) +
        0.4 * Math.sin(2 * Math.PI * f * 2 * localT) +
        0.2 * Math.sin(2 * Math.PI * f * 3 * localT);
      left[i] = saw * env * 0.5;
      right[i] = saw * env * 0.5;
    }
  } else if (preset === 'whoosh') {
    let lpL = 0;
    let lpR = 0;
    let prevL = 0;
    let prevR = 0;
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const norm = t / durationSec;
      const env = Math.sin(Math.PI * norm) ** 1.6;
      const cutoff = 200 + Math.sin(Math.PI * norm) * 3400;
      const alpha = clamp((2 * Math.PI * cutoff) / (sampleRate + 2 * Math.PI * cutoff), 0.01, 0.9);
      const nL = rand() * 2 - 1;
      const nR = rand() * 2 - 1;
      lpL += alpha * (nL - lpL);
      lpR += alpha * (nR - lpR);
      const hpL = lpL - prevL * 0.85;
      const hpR = lpR - prevR * 0.85;
      prevL = lpL;
      prevR = lpR;
      left[i] = hpL * env * 1.4;
      right[i] = hpR * env * 1.4;
    }
  } else if (preset === 'riser') {
    const fStart = freqHz ?? 90;
    const fEnd = endFreqHz ?? 1100;
    let phase = 0;
    let lp = 0;
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const norm = t / durationSec;
      const freq = fStart * Math.pow(fEnd / fStart, norm);
      phase += (2 * Math.PI * freq) / sampleRate;
      const env = Math.pow(norm, 1.5) * envelopeAD(t, durationSec, 0.03, 0.05);
      const noise = rand() * 2 - 1;
      lp += (0.04 + 0.35 * norm) * (noise - lp);
      const tone = Math.sin(phase) + 0.35 * Math.sin(phase * 2);
      const s = (tone * 0.65 + lp * 0.5) * env;
      left[i] = s;
      right[i] = s * (0.9 + 0.1 * Math.sin(norm * 18));
    }
  } else if (preset === 'impact') {
    const fStart = freqHz ?? 150;
    const fEnd = endFreqHz ?? 38;
    let phase = 0;
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const freq = fEnd + (fStart - fEnd) * Math.exp(-t * 22);
      phase += (2 * Math.PI * freq) / sampleRate;
      const bodyEnv = Math.exp(-t * 5.5) * envelopeAD(t, durationSec, 0.002, 0.08);
      const crackEnv = Math.exp(-t * 55);
      const sub = Math.sin(phase);
      const punch = (rand() * 2 - 1) * crackEnv * 0.45;
      const s = Math.tanh((sub * bodyEnv * 1.3 + punch) * 1.4);
      left[i] = s;
      right[i] = s;
    }
  } else if (preset === 'coin') {
    const f1 = freqHz ?? 987.77; // B5
    const f2 = endFreqHz ?? 1318.51; // E6
    const split = Math.min(0.085, durationSec * 0.25);
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const f = t < split ? f1 : f2;
      const localT = t < split ? t : t - split;
      const env = Math.exp(-localT * 6.5) * envelopeAD(t, durationSec, 0.003, 0.04);
      const sq = Math.sin(2 * Math.PI * f * t) + 0.33 * Math.sin(2 * Math.PI * f * 3 * t);
      left[i] = sq * env * 0.65;
      right[i] = sq * env * 0.65;
    }
  } else if (preset === 'ambient') {
    const base = freqHz ?? 110; // A2
    const partials = [1, 1.5, 2, 2.5];
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const env = envelopeAD(t, durationSec, Math.min(0.6, durationSec * 0.25), Math.min(0.8, durationSec * 0.3));
      let l = 0;
      let r = 0;
      for (let p = 0; p < partials.length; p++) {
        const f = base * partials[p];
        const lfo = 0.7 + 0.3 * Math.sin(2 * Math.PI * (0.18 + p * 0.07) * t + p);
        l += Math.sin(2 * Math.PI * (f * 0.997) * t) * lfo;
        r += Math.sin(2 * Math.PI * (f * 1.003) * t) * lfo;
      }
      left[i] = (l / partials.length) * env * 0.8;
      right[i] = (r / partials.length) * env * 0.8;
    }
  }

  // Peak normalize safely below 0 dBFS
  let maxAbs = 0;
  for (let i = 0; i < numSamples; i++) {
    maxAbs = Math.max(maxAbs, Math.abs(left[i]), Math.abs(right[i]));
  }
  if (maxAbs > 1e-6) {
    const gain = Math.min(1.0, PEAK_CEILING / maxAbs);
    for (let i = 0; i < numSamples; i++) {
      left[i] *= gain;
      right[i] *= gain;
    }
  }

  return { left, right, numSamples };
}

/**
 * Encode stereo Float64 arrays [-1..1] into a standard 16-bit PCM WAV Buffer.
 */
export function encodeWavStereo16(left, right, sampleRate = DEFAULT_SAMPLE_RATE) {
  const numSamples = left.length;
  const numChannels = 2;
  const bytesPerSample = 2;
  const dataBytes = numSamples * numChannels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // AudioFormat = PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28);
  buf.writeUInt16LE(numChannels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34); // BitsPerSample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const sL = Math.round(clamp(left[i], -1, 1) * 32767);
    const sR = Math.round(clamp(right[i], -1, 1) * 32767);
    buf.writeInt16LE(sL, offset);
    buf.writeInt16LE(sR, offset + 2);
    offset += 4;
  }
  return buf;
}

const DEFAULT_PRESET_DURATIONS = {
  click: 0.08,
  chime: 0.75,
  error: 0.45,
  whoosh: 0.5,
  riser: 1.5,
  impact: 0.7,
  coin: 0.4,
  ambient: 4.0,
};

/**
 * Generate a procedural SFX file (`.wav` directly, or `.mp3` via ffmpeg).
 */
export async function generateSfx({
  preset,
  outPath,
  durationSec = null,
  freqHz = null,
  endFreqHz = null,
  sampleRate = DEFAULT_SAMPLE_RATE,
  ffmpegPath = 'ffmpeg',
}) {
  if (!SFX_PRESETS.includes(preset)) {
    throw new Error(`Unsupported SFX preset "${preset}". Use: ${SFX_PRESETS.join(', ')}`);
  }
  if (!outPath) {
    throw new Error('outPath is required');
  }

  const dur = Number.isFinite(durationSec) && durationSec > 0
    ? durationSec
    : DEFAULT_PRESET_DURATIONS[preset];
  const { left, right } = synthesizePresetSamples(preset, dur, sampleRate, freqHz, endFreqHz);
  const wavBuf = encodeWavStereo16(left, right, sampleRate);

  const resolvedOut = path.resolve(outPath);
  ensureParentDir(resolvedOut);
  const wantsMp3 = resolvedOut.toLowerCase().endsWith('.mp3');

  if (!wantsMp3) {
    fs.writeFileSync(resolvedOut, wavBuf);
    return {
      outPath: resolvedOut,
      preset,
      durationSec: dur,
      sampleRate,
      mimeType: 'audio/wav',
      bytes: wavBuf.length,
    };
  }

  const tempWav = path.join(os.tmpdir(), `sfx-${preset}-${Date.now()}.wav`);
  fs.writeFileSync(tempWav, wavBuf);
  try {
    await runFfmpeg(['-y', '-i', tempWav, '-b:a', '192k', resolvedOut], ffmpegPath);
  } finally {
    fs.rmSync(tempWav, { force: true });
  }
  const stat = fs.statSync(resolvedOut);
  return {
    outPath: resolvedOut,
    preset,
    durationSec: dur,
    sampleRate,
    mimeType: 'audio/mpeg',
    bytes: stat.size,
  };
}

/**
 * Mix a video clip with a looped/attenuated BGM track and optional timestamped SFX hits.
 * Designed to pair with AgentApp Clipper Mode outputs.
 */
export async function mixVideoAudio({
  videoPath,
  bgmPath = null,
  sfxEvents = [],
  outPath,
  bgmVolumeDb = -8,
  bgmStartSec = 0,
  sfxVolumeDb = -6,
  duckVoice = true,
  ffmpegPath = 'ffmpeg',
  ffprobePath = 'ffprobe',
}) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }
  if (!outPath) {
    throw new Error('outPath is required');
  }
  if (!bgmPath && (!sfxEvents || sfxEvents.length === 0)) {
    throw new Error('Provide bgmPath and/or at least one sfxEvent');
  }

  const resolvedOut = path.resolve(outPath);
  ensureParentDir(resolvedOut);
  const sourceHasAudio = await hasAudioStream(videoPath, ffprobePath);

  const args = ['-y', '-i', path.resolve(videoPath)];
  const filterParts = [];
  const mixLabels = sourceHasAudio ? ['[0:a]'] : [];
  let inputIdx = 1;

  if (bgmPath) {
    if (!fs.existsSync(bgmPath)) {
      throw new Error(`BGM file not found: ${bgmPath}`);
    }
    // Start the song at bgmStartSec (skip an intro), loop it under the whole clip.
    if (bgmStartSec > 0) args.push('-ss', String(bgmStartSec));
    args.push('-stream_loop', '-1', '-i', path.resolve(bgmPath));
    const videoDur = await mediaDurationSec(videoPath, ffprobePath);
    // bgmVolumeDb is the music level RELATIVE to the clip's own audio (-12 = 12 dB under it).
    // Both are measured, so a loud master and a quiet demo land at the same place in the mix.
    const clipMean = sourceHasAudio ? await meanVolumeDb(videoPath, ffmpegPath) : null;
    const songMean = await meanVolumeDb(bgmPath, ffmpegPath, {
      startSec: bgmStartSec,
      durationSec: Math.max(10, Math.min(120, videoDur ?? 60)),
    });
    const gainDb =
      songMean === null ? bgmVolumeDb : clamp((clipMean ?? -16) + bgmVolumeDb - songMean, -40, 24);
    const bgmVol = dbToLinear(gainDb).toFixed(4);
    // Soft start and end so a looped or cut song never starts/stops abruptly.
    const fades =
      videoDur && videoDur > 2.5
        ? `,afade=t=in:st=0:d=0.6,afade=t=out:st=${(videoDur - 1.2).toFixed(2)}:d=1.2`
        : '';
    if (sourceHasAudio && duckVoice) {
      // Gentle ducking: a few dB under speech. Gameplay/talk clips are never silent, so a hard
      // threshold kept the music squashed 12-20 dB for the whole clip.
      filterParts.push(
        `[${inputIdx}:a]volume=${bgmVol}${fades}[bgm_att]`,
        `[bgm_att][0:a]sidechaincompress=threshold=0.15:ratio=2:attack=20:release=400[bgm_ducked]`
      );
      mixLabels.push('[bgm_ducked]');
    } else {
      filterParts.push(`[${inputIdx}:a]volume=${bgmVol}${fades}[bgm_att]`);
      mixLabels.push('[bgm_att]');
    }
    inputIdx++;
  }

  for (const ev of sfxEvents) {
    if (!ev?.path || !fs.existsSync(ev.path)) {
      throw new Error(`SFX file not found: ${ev?.path}`);
    }
    const delayMs = Math.max(0, Math.round((Number(ev.atSec) || 0) * 1000));
    const sfxVol = dbToLinear(ev.volumeDb ?? sfxVolumeDb).toFixed(4);
    const label = `[sfx_${inputIdx}]`;
    args.push('-i', path.resolve(ev.path));
    filterParts.push(
      `[${inputIdx}:a]volume=${sfxVol},adelay=${delayMs}|${delayMs}${label}`
    );
    mixLabels.push(label);
    inputIdx++;
  }

  if (sourceHasAudio) {
    filterParts.push(
      `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=2:normalize=0[aout]`
    );
  } else if (mixLabels.length === 1) {
    filterParts.push(`${mixLabels[0]}apad[aout]`);
  } else {
    filterParts.push(
      `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=2:normalize=0,apad[aout]`
    );
  }

  args.push(
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '0:v',
    '-map',
    '[aout]',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    ...(sourceHasAudio ? [] : ['-shortest']),
    resolvedOut
  );

  await runFfmpeg(args, ffmpegPath, 180_000);
  const stat = fs.statSync(resolvedOut);
  return { outPath: resolvedOut, bytes: stat.size };
}

function parseCliFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = 'true';
    }
  }
  return flags;
}

async function runCli() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseCliFlags(rest);

  if (!command || command === '--help' || command === 'help') {
    console.log(`Usage:
  node audio-generator.mjs bgm --prompt "..." --out bgm.mp3 [--model lyria-3-clip-preview|lyria-3.5] [--duration 15] [--lufs -18]
  node audio-generator.mjs sfx --preset <${SFX_PRESETS.join('|')}> --out hit.wav [--duration 0.6] [--freq 440] [--end-freq 880]
  node audio-generator.mjs mix --video clip.mp4 --out mixed.mp4 [--bgm bgm.mp3] [--bgm-db -8 (relative to the clip audio)] [--no-duck] [--sfx "0.5:whoosh.wav,2.0:chime.wav"]`);
    return;
  }

  if (command === 'bgm') {
    const result = await generateBgm({
      prompt: flags.prompt,
      outPath: flags.out || './out-bgm.mp3',
      model: flags.model || 'lyria-3-clip-preview',
      durationSec: flags.duration ? Number(flags.duration) : null,
      targetLufs: flags.lufs ? Number(flags.lufs) : null,
      ffmpegPath: flags.ffmpeg || 'ffmpeg',
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'sfx') {
    const result = await generateSfx({
      preset: flags.preset || 'chime',
      outPath: flags.out || `./${flags.preset || 'chime'}.wav`,
      durationSec: flags.duration ? Number(flags.duration) : null,
      freqHz: flags.freq ? Number(flags.freq) : null,
      endFreqHz: flags['end-freq'] ? Number(flags['end-freq']) : null,
      ffmpegPath: flags.ffmpeg || 'ffmpeg',
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'mix') {
    // --sfx-json '[{"atSec":1.2,"path":"C:\\a, b.wav","volumeDb":-4}]' survives commas in file names.
    const sfxEvents = flags['sfx-json']
      ? JSON.parse(flags['sfx-json'])
      : flags.sfx
      ? flags.sfx
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => {
            const idx = item.indexOf(':');
            if (idx === -1) return { atSec: 0, path: item };
            return { atSec: Number(item.slice(0, idx)), path: item.slice(idx + 1) };
          })
      : [];

    const result = await mixVideoAudio({
      videoPath: flags.video,
      bgmPath: flags.bgm || null,
      sfxEvents,
      outPath: flags.out || './mixed.mp4',
      bgmVolumeDb: flags['bgm-db'] ? Number(flags['bgm-db']) : -8,
      bgmStartSec: flags['bgm-start'] ? Number(flags['bgm-start']) : 0,
      duckVoice: flags['no-duck'] !== 'true',
      ffmpegPath: flags.ffmpeg || 'ffmpeg',
      ffprobePath: flags.ffprobe || 'ffprobe',
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error(`Unknown command "${command}". Run with --help for usage.`);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
