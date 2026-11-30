import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VideoJobSnapshot } from '@agentapp/shared';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { MediaRunner } from '../src/media/runner.js';
import type { AudioGeneratorBridge } from '../src/media/audioGenerator.js';
import { VideoClipOrchestrator } from '../src/media/clipOrchestrator.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import { findVideoFiles, nameTokens } from '../src/tools/localVideoTools.js';

function sseOf(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
const toolCall = (name: string, args: unknown, id = 'call_1') =>
  sseOf([
    { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);
const textReply = (content: string) => sseOf([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);
const toolResults = (body: any): string[] =>
  body.messages.filter((m: any) => m.role === 'tool').map((m: any) => String(m.content));

const VTT = ['WEBVTT', '', '00:00:00.000 --> 00:00:02.000', 'Oh my gosh, a snake!', ''].join('\n');

function setup(replies: Array<(body: any) => Response>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-local-videos-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_u, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return (replies[bodies.length - 1] ?? (() => textReply('ok')))(body);
  };
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault, fetchImpl });
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const runner = new MediaRunner(async (cmd, args) => {
    calls.push({ cmd, args });
    if (args.includes('-version') || args.includes('--version')) return { stdout: `${cmd} 1.0`, stderr: '' };
    if (cmd.includes('yt-dlp')) {
      const workDir = path.dirname(args[args.indexOf('-o') + 1]);
      if (args.includes('--skip-download')) {
        fs.writeFileSync(path.join(workDir, 'source.en.vtt'), VTT);
        return { stdout: JSON.stringify({ title: 'Foltyn Opened One Trunk Too Many 🤪', duration: 14 }), stderr: '' };
      }
      fs.writeFileSync(path.join(workDir, 'source.mp4'), 'video');
      return { stdout: '', stderr: '' };
    }
    if (cmd.includes('ffprobe')) {
      return { stdout: JSON.stringify({ format: { duration: '14' }, streams: [{ codec_type: 'video', width: 1080, height: 1920 }] }), stderr: '' };
    }
    if (args.includes('null')) return { stdout: '', stderr: '[Parsed_showinfo_1] n:0 pts_time:1.5 x\n[Parsed_showinfo_1] n:1 pts_time:6.25 x' };
    const out = args[args.length - 1];
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, 'out');
    return { stdout: '', stderr: '' };
  });
  const mediaDir = path.join(dir, 'media');
  const downloads = path.join(dir, 'home', 'Downloads');
  const music = path.join(dir, 'home', 'Music');
  fs.mkdirSync(music, { recursive: true });
  const audioCalls: { bgm: number; sfx: number; mixes: any[] } = { bgm: 0, sfx: 0, mixes: [] };
  const audioBridge = {
    async generateBgm(input: { outPath: string }) {
      audioCalls.bgm++;
      fs.writeFileSync(input.outPath, 'bgm');
      return {};
    },
    async generateSfx(input: { outPath: string }) {
      audioCalls.sfx++;
      fs.writeFileSync(input.outPath, 'sfx');
      return {};
    },
    async mixVideoAudio(input: { outPath: string }) {
      audioCalls.mixes.push(input);
      fs.writeFileSync(input.outPath, 'mixed');
      return {};
    },
  } as unknown as AudioGeneratorBridge;
  fs.mkdirSync(path.join(downloads, 'clips'), { recursive: true });
  const video = new VideoClipOrchestrator({
    db, vault, wsHub, skillsManager, runner, audioBridge, mediaDir, fetchImpl,
  });
  const orch = new AnalysisOrchestrator({
    db, vault, wsHub, skillsManager, runner, fetchImpl, videoOrchestrator: video, videoSearchRoots: [downloads],
    audioSearchRoots: [music],
  });
  const prof = db.createProfile({
    name: 'Default',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    systemPrompt: 'Helpful editor',
    temperature: 0.2,
    maxTokens: 1500,
    isActive: true,
  });
  vault.setLlmKey(prof.id, 'sk-test');
  const job: VideoJobSnapshot = {
    sourceType: 'local_path',
    sourceInput: path.join(dir, 'gta.mp4'),
    sourceVideoPath: path.join(dir, 'gta.mp4'),
    durationSec: 900,
    width: 1920,
    height: 1080,
    aspectRatio: '9:16',
    burnSubtitles: true,
    targetClipCount: 2,
    minClipSec: 5,
    maxClipSec: 60,
    transcriptSource: 'youtube_subs',
    transcriptSegments: [{ startSec: 0, endSec: 5, text: 'hello' }],
    clips: [
      {
        id: 'clip-a',
        title: 'Snake',
        hookReason: 'hook',
        startSec: 10,
        endSec: 24,
        score: 90,
        status: 'ready',
        outputFilename: 'clip-a.mp4',
        errorMessage: null,
        audioPlan: null,
        audioMixed: false,
      },
    ],
    customPrompt: null,
  };
  const clipper = db.createSignal({
    agentType: 'video_clip',
    title: 'GTA',
    sourceType: 'video',
    sourceChannelId: null,
    sourceChannelName: null,
    sourceMessageId: null,
    rawText: job.sourceInput,
    extractedAddress: '',
    chainHint: null,
    status: 'completed',
    videoJob: job,
  });
  return {
    db,
    orch,
    bodies,
    calls,
    downloads,
    mediaDir,
    clipperId: clipper.id,
    music,
    audioCalls,
    clipsDir: video.getClipsDir(clipper.id),
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('findVideoFiles matches names ignoring emoji/punctuation, only video files, newest first', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-find-'));
  try {
    fs.mkdirSync(path.join(root, 'sub', 'deeper', 'too-deep'), { recursive: true });
    const a = path.join(root, 'Foltyn Opened One Trunk Too Many in GTA 6🤪🤪.mp4');
    const b = path.join(root, 'sub', 'foltyn-opened-one-TRUNK.mkv');
    fs.writeFileSync(a, 'a');
    fs.writeFileSync(b, 'b');
    fs.writeFileSync(path.join(root, 'Foltyn Opened One Trunk notes.txt'), 'x');
    fs.writeFileSync(path.join(root, 'sub', 'deeper', 'too-deep', 'Foltyn Opened One Trunk.mp4'), 'x');
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(b, past, past);

    assert.deepEqual(nameTokens('Trunk Too Many in GTA 6🤪🤪!'), ['trunk', 'too', 'many', 'in', 'gta', '6']);
    const hits = findVideoFiles([root], 'Foltyn Opened One Trunk Too Many');
    assert.deepEqual(hits.map((h) => h.path), [a]);
    const both = findVideoFiles([root], 'foltyn trunk');
    assert.deepEqual(both.map((h) => h.path), [a, b]);
    assert.equal(findVideoFiles([root], '').length, 2);
    assert.equal(findVideoFiles([root], 'minecraft').length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Clipper chat finds a video in Downloads, and start_video_clip_job accepts only found paths', async () => {
  const paths = { found: '', other: '' };
  const s = setup([
    () => toolCall('find_local_videos', { query: 'Foltyn Opened One Trunk Too Many' }),
    () => toolCall('start_video_clip_job', { sourceInput: paths.other }, 'call_2'),
    () => toolCall('start_video_clip_job', { sourceInput: paths.found }, 'call_3'),
    () => textReply('Job dibuat.'),
  ]);
  paths.found = path.join(s.downloads, 'clips', 'Foltyn Opened One Trunk Too Many in GTA 6🤪🤪.mp4');
  paths.other = path.join(s.downloads, 'clips', 'private.mp4');
  fs.writeFileSync(paths.found, 'video');
  fs.writeFileSync(paths.other, 'video');
  try {
    await s.orch.sendFollowUpChat(s.clipperId, 'cek direktori download dengan nama file Foltyn Opened One Trunk Too Many in GTA 6🤪🤪');
    const names = s.bodies[0].tools.map((t: any) => t.function.name);
    for (const n of ['find_local_videos', 'download_youtube_video', 'start_video_clip_job']) assert.ok(names.includes(n), n);

    const results = toolResults(s.bodies[3]);
    assert.ok(results[0].includes(paths.found), results[0]);
    assert.ok(!results[0].includes('private.mp4'));
    assert.match(results[1], /Not started: .* was not written by the user/);
    assert.doesNotMatch(results[2], /Not started/);

    const jobs = s.db.listSignals(50).filter((x) => x.agentType === 'video_clip' && x.id !== s.clipperId);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].videoJob?.sourceInput, paths.found);
    assert.equal(jobs[0].videoJob?.sourceChatId, s.clipperId);
  } finally {
    s.cleanup();
  }
});

test('download_youtube_video saves a linked Short and reports size, cuts and captions', async () => {
  const url = 'https://www.youtube.com/shorts/iUK-Nora3Cw';
  const s = setup([
    () => toolCall('download_youtube_video', { url: 'https://www.youtube.com/shorts/OTHER12345' }),
    () => toolCall('download_youtube_video', { url }, 'call_2'),
    () => textReply('Sudah diunduh.'),
  ]);
  try {
    await s.orch.sendFollowUpChat(s.clipperId, `coba cek video ini ${url}`);
    const results = toolResults(s.bodies[2]);
    assert.match(results[0], /Not downloaded: .* was not sent by the user/);
    const expected = path.join(s.mediaDir, 'downloads', 'iUK-Nora3Cw', 'source.mp4');
    assert.ok(results[1].includes(`-> ${expected}`), results[1]);
    assert.match(results[1], /Length 14\.0s, 1080x1920 \(vertical\)/);
    assert.match(results[1], /Scene changes \(2, about one every 4\.7s\): 1\.5, 6\.3/);
    assert.match(results[1], /\[0\.0s\] Oh my gosh, a snake!/);
    assert.ok(fs.existsSync(expected));
    // Only the linked video was fetched.
    assert.equal(s.calls.filter((c) => c.cmd.includes('yt-dlp') && !c.args.includes('--version')).length, 2);
  } finally {
    s.cleanup();
  }
});

test('a video sent in chat is named in the message and can be clipped from its upload path', async () => {
  const note = { path: '' };
  const s = setup([
    () => toolCall('start_video_clip_job', { sourceInput: note.path }),
    () => textReply('ok'),
  ]);
  const chat = s.db.createSignal({
    agentType: 'chat',
    title: 'Chat',
    sourceType: 'manual',
    sourceChannelId: null,
    sourceChannelName: null,
    sourceMessageId: null,
    rawText: '',
    extractedAddress: '',
    chainHint: null,
    status: 'completed',
  } as any);
  note.path = path.join(s.mediaDir, 'uploads', 'ab12cd34-gameplay.mp4');
  fs.mkdirSync(path.dirname(note.path), { recursive: true });
  fs.writeFileSync(note.path, 'video');
  try {
    await s.orch.sendFollowUpChat(chat.id, `klip video ini\n\n📎 Video: gameplay.mp4 (12.0 MB) — ${note.path}`);
    const results = toolResults(s.bodies[1]);
    assert.doesNotMatch(results[0], /Not started/);
    assert.ok(s.db.listSignals(50).some((x) => x.videoJob?.sourceInput === note.path));
  } finally {
    s.cleanup();
  }
});

test('Clipper mixes the user\'s own song and sound effect, without Lyria or preset SFX', async () => {
  const files = { song: '', boom: '', secret: '' };
  const s = setup([
    () => toolCall('find_local_audio', { query: 'lofi chill' }),
    () => toolCall('mix_clip_audio', { clipId: '1', bgmFile: files.secret }, 'call_2'),
    () =>
      toolCall(
        'mix_clip_audio',
        {
          clipId: '1',
          bgmFile: files.song,
          bgmStartSec: 12,
          bgmVolumeDb: -22,
          sfxFiles: [{ file: files.boom, atSec: 3.5, volumeDb: -2 }],
        },
        'call_3'
      ),
    () => toolCall('mix_clip_audio', { clipId: '1', sfxFiles: [{ file: files.boom, atSec: 30 }] }, 'call_4'),
    () => textReply('Sudah dicampur.'),
  ]);
  files.song = path.join(s.music, 'Lofi Chill Beat, vol. 2.mp3');
  files.secret = path.join(s.music, 'private-voice-memo.m4a');
  fs.writeFileSync(files.song, 'mp3');
  fs.writeFileSync(files.secret, 'm4a');
  fs.mkdirSync(s.clipsDir, { recursive: true });
  fs.writeFileSync(path.join(s.clipsDir, 'clip-a.mp4'), 'rendered');
  try {
    // The effect is attached in this message, so its path is the user's own.
    const uploads = path.join(path.dirname(s.clipsDir), '..', 'uploads');
    fs.mkdirSync(uploads, { recursive: true });
    files.boom = path.resolve(uploads, 'ab12-boom.wav');
    fs.writeFileSync(files.boom, 'wav');
    await s.orch.sendFollowUpChat(
      s.clipperId,
      `pakai lagu lofi chill dari folder Music, mulai detik 12, plus efek ini di detik 3.5\n\n📎 Audio: boom.wav (0.1 MB) — ${files.boom}`
    );
    const results = toolResults(s.bodies[4]);
    assert.ok(results[0].includes(files.song), results[0]);
    assert.ok(!results[0].includes('private-voice-memo'));
    assert.match(results[1], /Not mixed: .*private-voice-memo\.m4a" was not sent by the user/);
    assert.match(results[2], /audio mixed \(BGM from Lofi Chill Beat, vol\. 2\.mp3, 1 own SFX, preset SFX off\)/);
    assert.match(results[3], /SFX time 30s is outside the clip \(0-14\.0s/);

    assert.equal(s.audioCalls.mixes.length, 1);
    const mix = s.audioCalls.mixes[0];
    assert.equal(mix.bgmPath, path.resolve(files.song));
    assert.equal(mix.bgmStartSec, 12);
    assert.equal(mix.bgmVolumeDb, -22);
    assert.deepEqual(mix.sfxEvents, [{ atSec: 3.5, path: files.boom, volumeDb: -2 }]);
    assert.equal(s.audioCalls.bgm, 0);
    assert.equal(s.audioCalls.sfx, 0);
    assert.equal(s.db.getSignal(s.clipperId)!.videoJob!.clips[0].audioMixed, true);
  } finally {
    s.cleanup();
  }
});

test('findVideoFiles with audio extensions finds music only', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-find-audio-'));
  try {
    fs.writeFileSync(path.join(root, 'Night Drive (Lofi).mp3'), 'a');
    fs.writeFileSync(path.join(root, 'Night Drive.mp4'), 'v');
    fs.writeFileSync(path.join(root, 'boom.WAV'), 'w');
    const exts = new Set(['.mp3', '.wav']);
    assert.deepEqual(findVideoFiles([root], 'night drive', { exts }).map((f) => f.name), ['Night Drive (Lofi).mp3']);
    assert.deepEqual(findVideoFiles([root], 'boom', { exts }).map((f) => f.name), ['boom.WAV']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
