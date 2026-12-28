import { test } from 'node:test';
import assert from 'node:assert/strict';
import { _internal } from '../src/worker.js';

const { growBuffer, holdBuffer } = new Function(`${_internal.PLAYER_BUFFER}\nreturn { growBuffer, holdBuffer };`)();
const START = { ms: 150, recent: [] };
const after = (freezesPerSecond) => freezesPerSecond.reduce((buffer, freezes) => growBuffer(buffer, freezes), START).ms;

test('smooth video keeps the starting buffer', () => {
  assert.equal(after(Array(60).fill(0)), 150);
});

test('a freeze now and then does not grow the buffer', () => {
  assert.equal(after([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), 150);
});

test('two freezes within five seconds grow the buffer one step', () => {
  assert.equal(after([1, 0, 0, 0, 1]), 200);
  assert.equal(after([2]), 200);
});

test('freezes that already grew the buffer are not counted again', () => {
  assert.equal(after([2, 1, 0, 0]), 200);
});

test('video that keeps freezing stops at the largest buffer', () => {
  assert.equal(after(Array(60).fill(3)), 300);
});

test('the buffer does not shrink once the video is smooth again', () => {
  assert.equal(after([2, ...Array(60).fill(0)]), 200);
});

test('the buffer is set with whichever control the browser has', () => {
  const standard = { jitterBufferTarget: null, playoutDelayHint: null };
  const chromium = { playoutDelayHint: null };
  const neither = {};
  [standard, chromium, neither].map((receiver) => holdBuffer(receiver, 200));
  assert.deepEqual(standard, { jitterBufferTarget: 200, playoutDelayHint: null });
  assert.deepEqual(chromium, { playoutDelayHint: 0.2 });
  assert.deepEqual(neither, {});
});
