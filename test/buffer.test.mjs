import { test } from 'node:test';
import assert from 'node:assert/strict';
import { _internal } from '../src/worker.js';

const { nextBuffer, holdBuffer, NEW_BUFFER } = new Function(`${_internal.PLAYER_BUFFER}\nreturn { nextBuffer, holdBuffer, NEW_BUFFER };`)();
const after = (freezesPerSecond, from = NEW_BUFFER) => freezesPerSecond.reduce(nextBuffer, from);
const smooth = (seconds) => Array(seconds).fill(0);
const LARGEST = after(Array(60).fill(3));

test('smooth video keeps the smallest buffer', () => {
  assert.equal(after(smooth(60)).ms, 100);
});

test('a freeze now and then does not grow the buffer', () => {
  assert.equal(after([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]).ms, 100);
});

test('two freezes within five seconds grow the buffer one step', () => {
  assert.equal(after([1, 0, 0, 0, 1]).ms, 150);
  assert.equal(after([2]).ms, 150);
});

test('freezes that already grew the buffer are not counted again', () => {
  assert.equal(after([2, 1, 0, 0]).ms, 150);
});

test('video that keeps freezing stops at the largest buffer', () => {
  assert.equal(LARGEST.ms, 250);
});

test('the buffer shrinks one step after every ten smooth seconds, down to the smallest', () => {
  assert.equal(after(smooth(9), LARGEST).ms, 250);
  assert.equal(after(smooth(10), LARGEST).ms, 200);
  assert.equal(after(smooth(30), LARGEST).ms, 100);
  assert.equal(after(smooth(90), LARGEST).ms, 100);
});

test('a freeze starts the wait for shrinking again', () => {
  assert.equal(after([...smooth(9), 1, ...smooth(9)], LARGEST).ms, 250);
});

test('when shrinking made the video freeze, the next try waits twice as long', () => {
  const regrown = after([...smooth(10), 2], LARGEST);
  assert.equal(regrown.ms, 250);
  assert.equal(after(smooth(19), regrown).ms, 250);
  assert.equal(after(smooth(20), regrown).ms, 200);
});

test('the wait for shrinking stops growing at 80 seconds', () => {
  const failing = Array(10).fill([...smooth(80), 2, 2]).flat();
  assert.equal(after(failing).wait, 80);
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
