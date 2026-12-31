import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_getMiniflareWorkerOptions as optionsOf } from 'wrangler';

const root = join(import.meta.dirname, '..');

function fakeRealtime() {
  const sessions = new Map();
  const answer = { type: 'answer', sdp: 'v=0\nanswer' };
  const gone = () => Response.json({ errorCode: 'session_error' }, { status: 410 });
  const failed = () => {
    realtime.refused += 1;
    return Response.json({ errorCode: 'internal_error' }, { status: 500 });
  };
  const realtime = {
    broken: false,
    refused: 0,
    slowToMiss: Promise.resolve(),
    watching: () => [...sessions].filter(([, s]) => s.pulls && s.open && s.connected).map(([id]) => id),
    leave: (id) => sessions.set(id, { ...sessions.get(id), connected: false }),
    async answer(method, path, body) {
      const [, id, , action] = path.split('/');
      if (method === 'POST' && id === 'new') {
        const sessionId = 'session-' + (sessions.size + 1);
        sessions.set(sessionId, { connected: true });
        return Response.json({ sessionId });
      }
      if (method === 'POST' && action === 'new') {
        const [track] = body.tracks;
        const pulls = track.location === 'remote';
        if (pulls && !sessions.has(track.sessionId)) return Response.json({ tracks: [{ errorCode: 'not_found', errorDescription: 'track not found' }] });
        sessions.set(id, { connected: true, open: true, pulls });
        return Response.json({ sessionDescription: answer, tracks: [{ mid: '0', trackName: track.trackName }] });
      }
      if (realtime.broken) return failed();
      if (!sessions.get(id).connected) return realtime.slowToMiss.then(gone);
      if (method === 'PUT' && action === 'close' && body.force) {
        sessions.set(id, { ...sessions.get(id), open: false });
        return Response.json({ tracks: body.tracks });
      }
      return failed();
    },
  };
  return realtime;
}

export async function startWorker(options = {}) {
  const outdir = mkdtempSync(join(tmpdir(), 'aircast-share-'));
  execFileSync(join(root, 'node_modules/.bin/wrangler'), ['deploy', '--dry-run', '--env', 'dev', '--outdir', outdir], { cwd: root, stdio: 'pipe' });
  const { workerOptions } = optionsOf(join(root, 'wrangler.toml'), 'dev');
  const issuer = workerOptions.bindings.ISSUER;
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const realtime = fakeRealtime();
  const outboundService = async (request) => {
    const url = new URL(request.url);
    if (url.href === issuer + '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
    const path = url.pathname.split('/').slice(4).join('/');
    return realtime.answer(request.method, path, JSON.parse((await request.text()) || 'null'));
  };
  const mf = new Miniflare(convertV4MiniflareOptions({
    ...workerOptions,
    ...options,
    rootPath: outdir,
    modules: [{ type: 'ESModule', path: join(outdir, 'worker.js') }],
    bindings: { ...workerOptions.bindings, REALTIME_APP_SECRET: 'sekret', SIGN_KEY: 'signing-key', ...options.bindings },
    outboundService,
  }));
  const token = (device) => new SignJWT({ scope: 'sfu:publish', device_id: device })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'at+jwt' })
    .setIssuer(issuer)
    .setAudience('aircast-sfu')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateKey);
  await mf.ready;
  return { mf, realtime, token };
}
