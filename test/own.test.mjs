import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker } from '../scripts/runtime.mjs';

const MINE = '0b9c6c1e-2f4a-4c5e-9a7b-1d2e3f4a5b6c';
const OTHER = '7f1e2d3c-4b5a-4968-8778-695a4b3c2d1e';

test('in the account of a customer only their own drone gets in', async (t) => {
  const worker = await startWorker({ bindings: { ONLY_DEVICE: MINE.toUpperCase() } });
  t.after(() => worker.mf.dispose());
  const key = async (device) => (await worker.mf.dispatchFetch('https://share.test/key', { headers: { Authorization: 'Bearer ' + (await worker.token(device)) } })).status;
  assert.equal(await key(MINE), 200);
  assert.equal(await key(OTHER), 401);
});

test('after the customer allowed access, the browser goes back to the drone and nowhere else', async (t) => {
  const worker = await startWorker();
  t.after(() => worker.mf.dispose());
  const back = (origin) => worker.mf.dispatchFetch(`https://share.test/cloudflare/connected?code=c1&state=${'nonce.' + Buffer.from(origin).toString('base64url')}`, { redirect: 'manual' });
  const drones = ['http://192.168.139.166', 'https://10.0.0.7:8443', 'http://aircast.local', 'http://100.121.95.118', 'http://drone.tail1234.ts.net'];
  await Promise.all(drones.map(async (origin) => {
    const res = await back(origin);
    assert.equal(res.status, 302);
    assert.ok(res.headers.get('Location').startsWith(origin + '/api/v1/extensions/@aircast/cloud/cloudflare/connected?code=c1&state=nonce.'));
  }));
  const strangers = ['https://evil.com', 'http://192.168.1.1.evil.com', 'http://evil.com/aircast.local', 'http://aircast.local@evil.com', 'javascript:alert(1)', 'http://8.8.8.8', ''];
  await Promise.all(strangers.map(async (origin) => assert.equal((await back(origin)).status, 400, origin)));
  assert.equal((await worker.mf.dispatchFetch('https://share.test/cloudflare/connected')).status, 400);
});
