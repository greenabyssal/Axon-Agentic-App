import test from 'node:test';
import assert from 'node:assert/strict';
import { splitThinking, stripThinking, withThinking } from '../src/index.js';

test('splitThinking separates folded thinking from the answer, also mid-stream', () => {
  assert.deepEqual(splitThinking('<think>\nplan a\n</think>\n\nHasilnya: ok'), {
    thinking: 'plan a',
    answer: 'Hasilnya: ok',
    open: false,
  });
  assert.deepEqual(splitThinking('<think>\nstill going'), { thinking: 'still going', answer: '', open: true });
  assert.deepEqual(splitThinking('<think>a</think>x <think>b</think>y'), { thinking: 'a\n\nb', answer: 'x y', open: false });
  assert.deepEqual(splitThinking('plain answer'), { thinking: '', answer: 'plain answer', open: false });
  assert.equal(stripThinking('<think>secret plan</think>\n\nDone.'), 'Done.');
  assert.equal(withThinking('', 'Done.'), 'Done.');
  assert.equal(withThinking('plan', 'Done.'), '<think>\nplan\n</think>\n\nDone.');
});
