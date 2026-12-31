import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker } from '../scripts/runtime.mjs';
import { _internal } from '../src/worker.js';

const DEVICE = '0b9c6c1e-2f4a-4c5e-9a7b-1d2e3f4a5b6c';
const OTHER = '7f1e2d3c-4b5a-4968-8778-695a4b3c2d1e';
const OFFER = 'v=0\na=mid:0\nm=video 9 UDP/TLS/RTP/SAVPF 96\na=rtpmap:96 H264/90000';
const DAY = 24 * 3600;

let worker;
let ends = Math.floor(Date.now() / 1000) + DAY;
before(async () => { worker = await startWorker(); });
after(() => worker.mf.dispose());

const call = (path, init) => worker.mf.dispatchFetch('https://share.test' + path, init);
const asDevice = async (path, init = {}, device = DEVICE) => call(path, { ...init, headers: { Authorization: 'Bearer ' + (await worker.token(device)) } });

beforeEach(async () => {
  worker.realtime.broken = false;
  worker.realtime.slowToMiss = Promise.resolve();
  assert.equal((await asDevice('/whip/nose', { method: 'POST', body: OFFER })).status, 201);
});

async function link(exp = ++ends, camera = 'nose') {
  const { key } = await (await asDevice('/key')).json();
  const query = `/${DEVICE}/${camera}?exp=${exp}&sig=${await _internal.hmac(key, camera + '\n' + exp)}`;
  return {
    exp,
    open: async () => (await call('/watch' + query)).status,
    play: async () => (await call('/whep' + query, { method: 'POST', body: OFFER })).status,
    turnOff: async (device) => (await asDevice(`/links/${camera}/${exp}`, { method: 'DELETE' }, device)).status,
  };
}

const eventually = async (check, deadline = Date.now() + 10_000) => {
  if (await check()) return;
  assert.ok(Date.now() < deadline, 'it never happened');
  await new Promise((again) => setImmediate(again));
  await eventually(check, deadline);
};

test('a link that is turned off lets nobody in and cuts off who is watching, other links keep playing', async () => {
  const [off, other] = [await link(), await link()];
  assert.equal(await off.open(), 200);
  assert.equal(await off.play(), 201);
  assert.equal(await off.play(), 201);
  assert.equal(await other.play(), 201);
  assert.equal(worker.realtime.watching().length, 3);

  assert.equal(await off.turnOff(), 200);

  assert.equal(await off.open(), 403);
  assert.equal(await off.play(), 403);
  await eventually(() => worker.realtime.watching().length === 1);
  assert.equal(await other.open(), 200);
  assert.equal(await other.turnOff(), 200);
  assert.equal(await other.turnOff(), 200, 'turning it off twice is fine');
  await eventually(() => worker.realtime.watching().length === 0);
});

test('only the device can turn off its link', async () => {
  const mine = await link();
  assert.equal((await call(`/links/nose/${mine.exp}`, { method: 'DELETE' })).status, 401);
  assert.equal(await mine.turnOff(OTHER), 200, 'another device only reaches its own links');
  assert.equal(await mine.open(), 200);
  assert.equal((await asDevice('/links/nose/soon', { method: 'DELETE' })).status, 400);
  assert.equal(await mine.turnOff(), 200);
});

test('a viewer that can not be cut off yet is cut off later, without asking again', async () => {
  const mine = await link();
  assert.equal(await mine.play(), 201);
  worker.realtime.broken = true;
  worker.realtime.refused = 0;
  assert.equal(await mine.turnOff(), 200);
  assert.equal(await mine.play(), 403, 'new viewers are already refused');
  await eventually(() => worker.realtime.refused > 2);
  assert.equal(worker.realtime.watching().length, 1);
  worker.realtime.broken = false;
  await eventually(() => worker.realtime.watching().length === 0);
});

test('viewers that left long ago do not hold up turning a link off, nor cutting off who is watching', async () => {
  const mine = await link();
  const visits = await Promise.all(Array.from({ length: 13 }, mine.play));
  assert.ok(visits.every((status) => status === 201));
  worker.realtime.watching().map(worker.realtime.leave);
  assert.equal(await mine.play(), 201);
  const { promise, resolve } = Promise.withResolvers();
  worker.realtime.slowToMiss = promise;

  assert.equal(await mine.turnOff(), 200);
  await eventually(() => worker.realtime.watching().length === 0);
  resolve();
});

test('a link ends by itself, also for who is watching', async () => {
  const mine = await link(Math.floor(Date.now() / 1000) + 2);
  assert.equal(await mine.play(), 201);
  await eventually(() => worker.realtime.watching().length === 0);
  await eventually(async () => (await mine.open()) === 403);
  assert.equal(await mine.play(), 403);
});
