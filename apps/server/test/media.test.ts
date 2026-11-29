import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatTranscriptForLlm,
  parsePlainTranscript,
  parseSubtitles,
  segmentsToSrt,
} from '../src/media/subtitles.js';
import {
  buildFfmpegClipArgs,
  escapeFfmpegFilterPath,
  isValidYoutubeUrl,
} from '../src/media/runner.js';
import { transcribeAudioWithStt } from '../src/media/stt.js';
import { adviseOnError, buildCapabilityGuidance } from '../src/pipeline/capabilityAdvisor.js';

test('parseSubtitles parses VTT/SRT, deduplicates rolling YouTube captions, and shifts clip SRT', () => {
  const vtt = `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:04.000
Hello everyone

00:00:04.000 --> 00:00:04.200
Hello everyone

00:00:04.200 --> 00:00:08.500
<c>Welcome to</c> the podcast!`;

  const segs = parseSubtitles(vtt);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].text, 'Hello everyone');
  assert.equal(segs[1].text, 'Welcome to the podcast!');
  assert.equal(segs[1].startSec, 4.2);

  const srt = segmentsToSrt(segs, 3, 9);
  assert.ok(srt.includes('00:00:00,000 --> 00:00:01,200'));
  assert.ok(srt.includes('Hello everyone'));
  assert.ok(srt.includes('00:00:01,200 --> 00:00:05,500'));
  assert.ok(srt.includes('Welcome to the podcast!'));

  const formatted = formatTranscriptForLlm(segs);
  assert.ok(formatted.includes('[00:01 - 00:04] Hello everyone'));
});

test('parsePlainTranscript parses timestamped lines and raw text', () => {
  const timestamped = `00:10 Intro to AI agents
01:05 Why local tools matter`;
  const segs = parsePlainTranscript(timestamped, 120);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].startSec, 10);
  assert.equal(segs[0].endSec, 65);
  assert.equal(segs[1].startSec, 65);
  assert.equal(segs[1].endSec, 120);
});

test('isValidYoutubeUrl accepts youtube/youtu.be HTTPS links and rejects others', () => {
  assert.equal(isValidYoutubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.equal(isValidYoutubeUrl('https://youtu.be/dQw4w9WgXcQ'), true);
  assert.equal(isValidYoutubeUrl('http://youtube.com/watch?v=123'), false);
  assert.equal(isValidYoutubeUrl('https://evil.example.com/watch?v=123'), false);
});

test('buildFfmpegClipArgs builds 9:16 safe crop and escapes Windows subtitle path', () => {
  assert.equal(escapeFfmpegFilterPath('D:\\AgentApp\\subs\\c1.srt'), 'D\\:/AgentApp/subs/c1.srt');
  const args = buildFfmpegClipArgs({
    sourceVideoPath: 'D:\\AgentApp\\source.mp4',
    outPath: 'D:\\AgentApp\\clip.mp4',
    startSec: 12.5,
    endSec: 42.5,
    aspectRatio: '9:16',
    srtPath: 'D:\\AgentApp\\subs\\c1.srt',
  });
  const vfIdx = args.indexOf('-vf');
  assert.notEqual(vfIdx, -1);
  const vf = args[vfIdx + 1];
  assert.ok(vf.includes('crop=min(iw\\,ih*9/16):min(ih\\,iw*16/9)'));
  assert.ok(vf.includes("subtitles='D\\:/AgentApp/subs/c1.srt'"));
});

test('transcribeAudioWithStt calls verbose_json Whisper API and redacts STT key on error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentapp-stt-'));
  const audioPath = path.join(dir, 'sample.mp3');
  fs.writeFileSync(audioPath, Buffer.from('fake-mp3'));

  try {
    const segs = await transcribeAudioWithStt({
      audioPath,
      baseUrl: 'https://api.groq.com/openai/v1/',
      model: 'whisper-large-v3-turbo',
      apiKey: 'gsk_secret_1234',
      fetchImpl: async (url) => {
        assert.equal(String(url), 'https://api.groq.com/openai/v1/audio/transcriptions');
        return new Response(
          JSON.stringify({
            text: 'Full text',
            segments: [
              { start: 0, end: 4.5, text: ' First hook ' },
              { start: 4.5, end: 10.2, text: 'Second point' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });
    assert.equal(segs.length, 2);
    assert.equal(segs[0].text, 'First hook');

    await assert.rejects(
      () =>
        transcribeAudioWithStt({
          audioPath,
          baseUrl: 'https://api.openai.com',
          model: 'whisper-1',
          apiKey: 'sk-stt-secret-leak',
          fetchImpl: async () =>
            new Response('Invalid Bearer sk-stt-secret-leak', { status: 401 }),
        }),
      (err: Error) => {
        assert.equal(err.message.includes('sk-stt-secret-leak'), false);
        assert.ok(err.message.includes('[REDACTED]'));
        return true;
      }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('capabilityAdvisor provides solution-first advice and capability summary', () => {
  const ytAdvice = adviseOnError('spawn yt-dlp ENOENT', undefined, 'en');
  assert.ok(ytAdvice.includes('Fix:'));
  const ytAdviceId = adviseOnError('spawn yt-dlp ENOENT', undefined, 'id');
  assert.ok(ytAdviceId.includes('Solusi:'));
  assert.ok(ytAdviceId.includes('winget install yt-dlp'));
  assert.equal(adviseOnError(ytAdviceId, undefined, 'en'), ytAdviceId, 'already advised text is not advised twice');
  assert.ok(ytAdvice.includes('winget install yt-dlp'));

  const bgmAdvice = adviseOnError('Gemini API key is not configured for Lyria BGM', undefined, 'id');
  assert.ok(bgmAdvice.includes('Google AI Studio'));
  assert.ok(bgmAdvice.includes('SFX prosedural'));

  const timeoutAdvice = adviseOnError('LLM stream stalled for 90s without output.', undefined, 'id');
  assert.ok(timeoutAdvice.includes('LLM Providers'));
  assert.ok(timeoutAdvice.includes('kirim ulang'));
  assert.ok(adviseOnError('LLM stream stalled for 90s without output.').includes('send your message again'), 'English without a detected language');

  const guidance = buildCapabilityGuidance({
    activeProfile: { name: 'Local', providerType: 'openai-compatible', model: 'gpt-4o-mini' },
    hasGeminiAudioKey: false,
    hasSttConfigured: false,
    binaries: { ffmpeg: true, ffprobe: true, ytDlp: false },
    enabledSkillSlugs: ['youtube-viral-clipper', 'bgm-sfx-generator'],
    telegramConnected: false,
  });
  assert.ok(guidance.includes('Ready:'));
  assert.ok(guidance.includes('Missing / Limited:'));
  assert.ok(guidance.includes('CRITICAL BEHAVIOR RULE'));
});
