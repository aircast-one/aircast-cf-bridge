import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import worker, { _internal } from '../src/worker.js';

const ISSUER = 'https://api.test.aircast.one';
const DEVICE = '0b9c6c1e-2f4a-4c5e-9a7b-1d2e3f4a5b6c';
const OTHER = '7f1e2d3c-4b5a-4968-8778-695a4b3c2d1e';
const OFFER = 'v=0\na=mid:0\nm=video 9 UDP/TLS/RTP/SAVPF 96\na=rtpmap:96 H264/90000';
const { privateKey, publicKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const calls = [];

function fakeKV() {
  const m = new Map();
  return {
    m,
    async put(k, v) { m.set(k, v); },
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async delete(k) { m.delete(k); },
  };
}

function env() {
  return { ISSUER, REALTIME_APP_ID: 'app123', REALTIME_APP_SECRET: 'sekret', SIGN_KEY: 'signing-key', SESSIONS: fakeKV(), LINKS: { idFromName: (name) => name, get: () => ({ fetch: async () => new Response() }) } };
}

function token({ scope = 'sfu:publish device:tls', device = DEVICE, audience = 'aircast-sfu', issuer = ISSUER } = {}) {
  return new SignJWT({ scope, device_id: device })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'at+jwt' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

beforeEach(() => {
  calls.length = 0;
  globalThis.fetch = async (u, init = {}) => {
    const url = String(u);
    if (url === ISSUER + '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
    calls.push({ url, auth: init.headers && init.headers.Authorization, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/sessions/new')) return Response.json({ sessionId: 'sess-' + calls.length });
    return Response.json({ sessionDescription: { type: 'answer', sdp: 'v=0\nanswer' }, tracks: [{ mid: '0' }] });
  };
});

const call = (e, path, init = {}) => worker.fetch(new Request('https://share.test' + path, init), e);
const asDevice = async (init = {}, claims) => ({ ...init, headers: { ...(init.headers || {}), Authorization: 'Bearer ' + (await token(claims)) } });

async function link(e, device, camera, ttl = 60) {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = await _internal.hmac(await _internal.deviceKey(e, device), camera + '\n' + exp);
  return `/${device}/${camera}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
}

test('only a device publish token gets the device its link key', async () => {
  const e = env();
  assert.equal((await call(e, '/key')).status, 401);
  assert.equal((await call(e, '/key', await asDevice({}, { scope: 'sfu:view' }))).status, 401);
  assert.equal((await call(e, '/key', await asDevice({}, { audience: 'someone-else' }))).status, 401);
  assert.equal((await call(e, '/key', await asDevice({}, { issuer: 'https://evil.example' }))).status, 401);

  const res = await call(e, '/key', await asDevice());
  assert.equal(res.status, 200);
  assert.equal((await res.json()).key, await _internal.deviceKey(e, DEVICE));
  assert.notEqual(await _internal.deviceKey(e, DEVICE), await _internal.deviceKey(e, OTHER));
});

test('WHIP publishes the camera as a local track with the app secret and remembers the session', async () => {
  const e = env();
  const res = await call(e, '/whip/nose', await asDevice({ method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: OFFER }));

  assert.equal(res.status, 201);
  assert.equal(await res.text(), 'v=0\nanswer');
  assert.equal(res.headers.get('Location'), '/whip/nose/sess-1');
  assert.match(res.headers.get('Link'), /stun:stun\.cloudflare\.com/);
  assert.deepEqual(calls.map((c) => c.url.replace('https://rtc.live.cloudflare.com/v1/apps/', '')), ['app123/sessions/new', 'app123/sessions/sess-1/tracks/new']);
  assert.ok(calls.every((c) => c.auth === 'Bearer sekret'));
  assert.deepEqual(calls[1].body.tracks, [{ location: 'local', mid: '0', trackName: 'video' }]);
  assert.deepEqual(JSON.parse(e.SESSIONS.m.get(`live:${DEVICE}:nose`)), { sessionId: 'sess-1', track: 'video' });
});

test('WHIP refuses anonymous publishers and odd camera names', async () => {
  const e = env();
  assert.equal((await call(e, '/whip/nose', { method: 'POST', body: OFFER })).status, 401);
  assert.equal((await call(e, '/whip/a%20b', await asDevice({ method: 'POST', body: OFFER }))).status, 400);
  assert.equal((await call(e, '/whip/front%2Fleft', await asDevice({ method: 'POST', body: OFFER }))).status, 201);
  assert.ok(e.SESSIONS.m.has(`live:${DEVICE}:front/left`));
  assert.equal(calls.length, 2);
});

test('an ICE restart asks the device to publish again', async () => {
  assert.equal((await call(env(), '/whip/nose/sess-1', { method: 'PATCH', body: OFFER })).status, 404);
});

test('a device stops only its own current session', async () => {
  const e = env();
  e.SESSIONS.m.set(`live:${DEVICE}:nose`, JSON.stringify({ sessionId: 'current', track: 'nose' }));

  await call(e, '/whip/nose/stale', await asDevice({ method: 'DELETE' }));
  await call(e, '/whip/nose/current', await asDevice({ method: 'DELETE' }, { device: OTHER }));
  assert.ok(e.SESSIONS.m.has(`live:${DEVICE}:nose`));

  await call(e, '/whip/nose/current', await asDevice({ method: 'DELETE' }));
  assert.ok(!e.SESSIONS.m.has(`live:${DEVICE}:nose`));
});

test('the watch page opens only with a link signed by that device key', async () => {
  const e = env();
  assert.equal((await call(e, `/watch/${DEVICE}/nose?exp=1&sig=nope`)).status, 403);
  assert.equal((await call(e, '/watch' + (await link(e, DEVICE, 'nose', -10)))).status, 403);

  const forged = (await link(e, OTHER, 'nose')).replace(OTHER, DEVICE);
  assert.equal((await call(e, '/watch' + forged)).status, 403);

  const ok = await call(e, '/watch' + (await link(e, DEVICE, 'nose')));
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /RTCPeerConnection/);
});

test('a viewer pulls the device camera live track through the app', async () => {
  const e = env();
  e.SESSIONS.m.set(`live:${DEVICE}:nose`, JSON.stringify({ sessionId: 'pub-sess', track: 'nose' }));

  const res = await call(e, '/whep' + (await link(e, DEVICE, 'nose')), { method: 'POST', body: 'v=0\noffer' });

  assert.equal(res.status, 201);
  assert.equal(res.headers.get('Content-Type'), 'application/sdp');
  assert.deepEqual(calls[1].body.tracks, [{ location: 'remote', sessionId: 'pub-sess', trackName: 'nose' }]);
  assert.equal(calls[1].auth, 'Bearer sekret');
});

test('a viewer is told the camera is offline when nothing is published', async () => {
  const e = env();
  assert.equal((await call(e, '/whep' + (await link(e, DEVICE, 'nose')), { method: 'POST', body: 'v=0\noffer' })).status, 409);

  e.SESSIONS.m.set(`live:${DEVICE}:nose`, JSON.stringify({ sessionId: 'gone', track: 'nose' }));
  globalThis.fetch = async (u) => (String(u).endsWith('/sessions/new')
    ? Response.json({ sessionId: 'sub' })
    : Response.json({ tracks: [{ errorDescription: 'track not found' }] }));
  const res = await call(e, '/whep' + (await link(e, DEVICE, 'nose')), { method: 'POST', body: 'v=0\noffer' });
  assert.equal(res.status, 409);
  assert.match((await res.json()).detail, /track not found/);
});

test('a browser that can play H.265 keeps it in its offer, so H.265 cameras play', async () => {
  const e = env();
  e.SESSIONS.m.set(`live:${DEVICE}:nose`, JSON.stringify({ sessionId: 'pub-sess', track: 'nose' }));
  const offer = 'v=0\nm=video 9 UDP/TLS/RTP/SAVPF 96 98\na=rtpmap:96 H264/90000\na=rtpmap:98 H265/90000';

  await call(e, '/whep' + (await link(e, DEVICE, 'nose')), { method: 'POST', body: offer });

  assert.equal(calls[1].body.sessionDescription.sdp, offer);
});

test('a browser that can not play the format of the camera is told so, not that the camera is offline', async () => {
  const e = env();
  e.SESSIONS.m.set(`live:${DEVICE}:nose`, JSON.stringify({ sessionId: 'pub-sess', track: 'nose' }));
  globalThis.fetch = async (u) => (String(u).endsWith('/sessions/new')
    ? Response.json({ sessionId: 'sub' })
    : Response.json({ tracks: [{ errorDescription: "subscriber's SDP is missing the published track's codec" }] }));

  assert.equal((await call(e, '/whep' + (await link(e, DEVICE, 'nose')), { method: 'POST', body: OFFER })).status, 415);
});
