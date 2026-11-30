import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VideoClipCandidate, VideoJobSnapshot } from '@agentapp/shared';
import { AppDatabase } from '../src/storage/db.js';

const clip = (id: string, status: VideoClipCandidate['status']): VideoClipCandidate => ({
  id,
  title: id,
  hookReason: 'h',
  startSec: 0,
  endSec: 10,
  score: 80,
  status,
  outputFilename: status === 'ready' ? `${id}.mp4` : null,
  errorMessage: null,
  audioPlan: null,
  audioMixed: false,
});

const job = (clips: VideoClipCandidate[]): VideoJobSnapshot => ({
  sourceType: 'youtube',
  sourceInput: 'https://youtu.be/x',
  sourceVideoPath: null,
  durationSec: 600,
  width: null,
  height: null,
  aspectRatio: '9:16',
  burnSubtitles: true,
  targetClipCount: 2,
  minClipSec: 5,
  maxClipSec: 60,
  transcriptSource: 'none',
  transcriptSegments: [],
  clips,
  customPrompt: null,
});

test('startup marks work cut off by the last shutdown, and leaves finished work alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-recover-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  try {
    const base = { sourceType: 'video' as const, sourceChannelId: null, sourceChannelName: null, sourceMessageId: null, rawText: 'x', extractedAddress: '', chainHint: null };
    const stuckJob = db.createSignal({ ...base, agentType: 'video_clip', title: 'Busting myths', status: 'analyzing', videoJob: job([]) });
    const stuckChat = db.createSignal({ ...base, agentType: 'chat', sourceType: 'chat', title: 'Hai', status: 'analyzing' });
    const rendering = db.createSignal({
      ...base,
      agentType: 'video_clip',
      title: 'Done job',
      status: 'completed',
      videoJob: job([clip('a', 'rendering'), clip('b', 'ready')]),
    });
    const fine = db.createSignal({ ...base, agentType: 'chat', sourceType: 'chat', title: 'Fine', status: 'completed' });
    db.upsertToolRun({ signalId: stuckJob.id, stepName: 'llm_clip_detect', status: 'running', inputJson: null, outputJson: null, errorMessage: null, durationMs: null });
    db.upsertToolRun({ signalId: stuckJob.id, stepName: 'yt_ingest', status: 'success', inputJson: null, outputJson: null, errorMessage: null, durationMs: 5 });

    assert.deepEqual(db.recoverInterruptedWork(), { signals: 2, toolRuns: 1, clips: 1 });

    const j = db.getSignal(stuckJob.id)!;
    assert.equal(j.status, 'error');
    assert.match(j.filterReason ?? '', /Interrupted: Axon was closed/);
    assert.equal(db.getSignal(stuckChat.id)!.status, 'completed'); // chat input usable again
    const runs = db.listToolRuns(stuckJob.id);
    assert.equal(runs.find((r) => r.stepName === 'llm_clip_detect')!.status, 'error');
    assert.equal(runs.find((r) => r.stepName === 'yt_ingest')!.status, 'success');
    const clips = db.getSignal(rendering.id)!.videoJob!.clips;
    assert.deepEqual(clips.map((c) => c.status), ['error', 'ready']);
    assert.equal(clips[1].outputFilename, 'b.mp4');
    assert.equal(db.getSignal(rendering.id)!.status, 'completed');
    assert.equal(db.getSignal(fine.id)!.status, 'completed');

    // Nothing left to recover on the next start.
    assert.deepEqual(db.recoverInterruptedWork(), { signals: 0, toolRuns: 0, clips: 0 });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
