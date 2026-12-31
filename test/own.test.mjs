import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker } from '../scripts/runtime.mjs';
import { _internal } from '../src/worker.js';

const MINE = '0b9c6c1e-2f4a-4c5e-9a7b-1d2e3f4a5b6c';
const KEY = 'the-key-this-drone-made';

test('in the account of a customer only their own drone gets in', async (t) => {
  const worker = await startWorker({ bindings: { DRONE_ID: MINE, DRONE_KEY: KEY } });
  t.after(() => worker.mf.dispose());
  const call = (path, token, init = {}) => worker.mf.dispatchFetch('https://share.test' + path, { ...init, headers: { Authorization: 'Bearer ' + token } });
  const strangers = ['', KEY + 'x', KEY.toUpperCase(), await worker.token(MINE)];
  await Promise.all(strangers.map(async (token) => assert.equal((await call('/key', token)).status, 401, token)));
  assert.equal((await call('/whip/nose', KEY, { method: 'POST', body: 'v=0\na=mid:0\nm=video 9 UDP/TLS/RTP/SAVPF 96\na=rtpmap:96 H264/90000' })).status, 201);

  const { key } = await (await call('/key', KEY)).json();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const link = `https://share.test/watch/${MINE}/nose?exp=${exp}&sig=${await _internal.hmac(key, 'nose\n' + exp)}`;
  assert.equal((await worker.mf.dispatchFetch(link)).status, 200);
});

test('after the customer allowed access, the browser goes back to the drone and nowhere else', async (t) => {
  const worker = await startWorker();
  t.after(() => worker.mf.dispose());
  const back = (origin) => worker.mf.dispatchFetch(`https://share.test/cloudflare/connected?code=c1&state=${'nonce.' + Buffer.from(origin).toString('base64url')}`, { redirect: 'manual' });
  const drones = ['http://192.168.1.20', 'https://10.0.0.7:8443', 'http://aircast.local', 'http://100.121.95.118', 'http://drone.tail1234.ts.net'];
  await Promise.all(drones.map(async (origin) => {
    const res = await back(origin);
    assert.equal(res.status, 302);
    assert.ok(res.headers.get('Location').startsWith(origin + '/api/v1/extensions/@aircast/cloudflare/connected?code=c1&state=nonce.'));
  }));
  const strangers = ['https://evil.com', 'http://192.168.1.1.evil.com', 'http://evil.com/aircast.local', 'http://aircast.local@evil.com', 'javascript:alert(1)', 'http://8.8.8.8', ''];
  await Promise.all(strangers.map(async (origin) => assert.equal((await back(origin)).status, 400, origin)));
  assert.equal((await worker.mf.dispatchFetch('https://share.test/cloudflare/connected')).status, 400);
});
