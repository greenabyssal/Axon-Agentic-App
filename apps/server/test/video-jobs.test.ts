import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { MediaRunner } from '../src/media/runner.js';
import { VideoClipOrchestrator, parseClipsFromLlm } from '../src/media/clipOrchestrator.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import { buildApp } from '../src/app.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentapp-vidjob-'));
}

test('parseClipsFromLlm extracts JSON clips and clamps timestamps safely', () => {
  const raw = `Here are the top viral hooks:

\`\`\`json
[
  { "title": "Opening Hot Take", "startSec": 5, "endSec": 45, "score": 92, "hookReason": "Bold claim" },
  { "title": "Invalid Range", "startSec": 50, "endSec": 30, "score": 40, "hookReason": "Bad" },
  { "title": "Outro Story", "startSec": 250, "endSec": 350, "score": 81, "hookReason": "Clamped" }
]
\`\`\``;

  const clips = parseClipsFromLlm(raw, 300);
  assert.equal(clips.length, 2);
  assert.equal(clips[0].title, 'Opening Hot Take');
  assert.equal(clips[1].endSec, 300);
});

test('VideoClipOrchestrator & media routes create video job, render MP4, serve file, and mask STT key', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();

  const sampleVideo = path.join(dir, 'podcast.mp4');
  fs.writeFileSync(sampleVideo, Buffer.from('fake-mp4-source'));
  const badFile = path.join(dir, 'secrets.txt');
  fs.writeFileSync(badFile, 'nope');

  const llmRequests: Array<{ system?: string; user?: string }> = [];
  let llmCallIndex = 0;
  const mockFetch: typeof fetch = async (_input, init) => {
    llmCallIndex += 1;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const sysMsg = messages.find((m: { role: string }) => m.role === 'system')?.content;
    const lastUser = [...messages].reverse().find((m: { role: string }) => m.role === 'user')?.content;
    llmRequests.push({ system: sysMsg, user: lastUser });

    if (llmCallIndex === 1) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"```json\\n[{\\"title\\":\\"Best Hook\\",\\"startSec\\":10,\\"endSec\\":40,\\"score\\":95,\\"hookReason\\":\\"Strong opener\\"}]\\n```\\n\\nPicked 1 viral segment."}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    if (llmCallIndex === 2) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"```json\\n[{\\"title\\":\\"Best Hook\\",\\"startSec\\":10,\\"endSec\\":40,\\"score\\":95,\\"hookReason\\":\\"Strong opener\\"},{\\"title\\":\\"Trimmed Takeaway\\",\\"startSec\\":35,\\"endSec\\":75,\\"score\\":88,\\"hookReason\\":\\"Punchy insight\\"}]\\n```\\n\\nAdded a second clip as requested."}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"Just post the Best Hook clip first for best retention."}}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    );
  };

  const skillsManager = new SkillsManager({
    skillsDir: path.join(dir, 'skills'),
    db,
    vault,
    fetchImpl: mockFetch,
  });
  skillsManager.seedDefaults();

  const runner = new MediaRunner(async (cmd, args) => {
    if (args.includes('-version') || args.includes('--version')) {
      return { stdout: `${cmd} 1.0`, stderr: '' };
    }
    if (args.includes('-print_format')) {
      return {
        stdout: JSON.stringify({
          format: { duration: '120.5' },
          streams: [{ codec_type: 'video', width: 1920, height: 1080 }, { codec_type: 'audio' }],
        }),
        stderr: '',
      };
    }
    // renderClip: write output MP4 file at last arg
    const outPath = args[args.length - 1];
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from('rendered-mp4-bytes'));
    return { stdout: '', stderr: '' };
  });

  const mediaDir = path.join(dir, 'media');
  const videoOrchestrator = new VideoClipOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
    runner,
    mediaDir,
    fetchImpl: mockFetch,
  });
  const orchestrator = new AnalysisOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
    fetchImpl: mockFetch,
  });

  const app = await buildApp({
    db,
    vault,
    wsHub,
    skillsManager,
    orchestrator,
    videoOrchestrator,
    mediaRunner: runner,
    mediaDir,
    fetchImpl: mockFetch,
  });

  try {
    const prof = db.createProfile({
      name: 'OpenAI',
      providerType: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      systemPrompt: 'Helpful assistant',
      temperature: 0.2,
      maxTokens: 1200,
      isActive: true,
    });
    vault.setLlmKey(prof.id, 'sk-llm-test');

    // 1. Media settings mask sttApiKey
    const putMedia = await app.inject({
      method: 'PUT',
      url: '/api/media/settings',
      payload: {
        sttBaseUrl: 'https://api.groq.com/openai/v1',
        sttModel: 'whisper-large-v3-turbo',
        sttApiKey: 'gsk-super-secret-9999',
        ffmpegPath: 'ffmpeg',
        ffprobePath: 'ffprobe',
        ytDlpPath: 'yt-dlp',
      },
    });
    assert.equal(putMedia.statusCode, 200);
    assert.equal(putMedia.body.includes('gsk-super-secret-9999'), false);
    assert.equal(putMedia.json().hasSttApiKey, true);
    assert.equal(putMedia.json().binaries.ffmpeg.available, true);

    // 2. Rejects non-video local file
    const badRes = await app.inject({
      method: 'POST',
      url: '/api/video-jobs',
      payload: { sourceType: 'local_path', sourceInput: badFile },
    });
    assert.equal(badRes.statusCode, 400);

    // 3. Creates video job using local_path + customPrompt + manualTranscript -> detects 1 clip
    const jobRes = await app.inject({
      method: 'POST',
      url: '/api/video-jobs',
      payload: {
        sourceType: 'local_path',
        sourceInput: sampleVideo,
        customPrompt: 'Focus on spicy founder quotes and skip intro',
        manualTranscript: '00:10 Bold opening statement\n00:35 Key takeaway',
        aspectRatio: '9:16',
        burnSubtitles: true,
      },
    });
    assert.equal(jobRes.statusCode, 201);
    const job = jobRes.json();
    assert.equal(job.agentType, 'video_clip');
    assert.equal(job.status, 'completed');
    assert.equal(job.videoJob.customPrompt, 'Focus on spicy founder quotes and skip intro');
    assert.equal(job.videoJob.clips.length, 1);
    assert.ok(llmRequests[0]?.user?.includes('Focus on spicy founder quotes and skip intro'));

    const clipId = job.videoJob.clips[0].id;

    // 4. Render clip MP4 and serve over GET file endpoint
    const renderRes = await app.inject({
      method: 'POST',
      url: `/api/video-jobs/${job.id}/clips/${clipId}/render`,
    });
    assert.equal(renderRes.statusCode, 200);
    assert.equal(renderRes.json().videoJob.clips[0].status, 'ready');

    const fileRes = await app.inject({
      method: 'GET',
      url: `/api/video-jobs/${job.id}/clips/${clipId}/file?download=1`,
    });
    assert.equal(fileRes.statusCode, 200);
    assert.equal(fileRes.headers['content-type'], 'video/mp4');
    assert.ok(String(fileRes.headers['content-disposition']).includes('attachment'));
    assert.equal(fileRes.body, 'rendered-mp4-bytes');

    // 5. Follow-up chat revising clips auto-updates clips while preserving already-rendered MP4
    const reviseRes = await app.inject({
      method: 'POST',
      url: `/api/signals/${job.id}/chat`,
      payload: { message: 'Add a second clip from 00:35 to 01:15' },
    });
    assert.equal(reviseRes.statusCode, 200);
    const afterRevise = await app.inject({ method: 'GET', url: `/api/signals/${job.id}` });
    const revisedClips = afterRevise.json().signal.videoJob.clips;
    assert.equal(revisedClips.length, 2);
    assert.equal(revisedClips[0].id, clipId);
    assert.equal(revisedClips[0].status, 'ready');
    assert.equal(revisedClips[1].title, 'Trimmed Takeaway');
    assert.equal(revisedClips[1].status, 'suggested');

    // 6. Plain prose follow-up chat leaves existing clips untouched
    const qaRes = await app.inject({
      method: 'POST',
      url: `/api/signals/${job.id}/chat`,
      payload: { message: 'Which one should I post first?' },
    });
    assert.equal(qaRes.statusCode, 200);
    const afterQa = await app.inject({ method: 'GET', url: `/api/signals/${job.id}` });
    assert.equal(afterQa.json().signal.videoJob.clips.length, 2);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
