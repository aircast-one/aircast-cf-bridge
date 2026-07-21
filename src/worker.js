// Public WHEP viewer for cameras published to Cloudflare Realtime.
//
// Cloudflare Realtime has no public playback: pulling a track needs the app
// secret and the live publisher session id. This Worker holds the secret and
// reads the session id from KV (the device reports it on every publish), then
// bridges a standard WHEP handshake to Cloudflare's Sessions API. The media
// still flows viewer <-> Cloudflare edge; the Worker only brokers signalling.
//
// Nothing here touches aircast-api: publish, signalling and media all live on
// Cloudflare, so a viewer keeps working even when the backend is down. Access
// is gated at the edge by an HMAC-signed link the device mints — an offline
// check that also survives the backend being down.
//
// Routes:
//   PUT    /session/:camera        device -> store {appId, sessionId, track}   (Bearer DEVICE_TOKEN)
//   DELETE /session/:camera        device -> clear                             (Bearer DEVICE_TOKEN)
//   GET    /watch/:camera?exp&sig  viewer -> minimal HTML player               (signed)
//   POST   /whep/:camera?exp&sig   viewer -> WHEP offer/answer bridge          (signed)
//   OPTIONS *                      CORS preflight

const CF_API = 'https://rtc.live.cloudflare.com/v1/apps/';

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      return json({ error: String(err && err.message || err) }, 500);
    }
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  const method = request.method;

  if (method === 'OPTIONS') return cors(new Response(null, { status: 204 }));

  // /session/:camera
  if (parts[0] === 'session' && parts.length === 2) {
    if (!authed(request, env)) return json({ error: 'unauthorized' }, 401);
    const camera = decodeURIComponent(parts[1]);
    if (method === 'PUT') return putSession(request, env, camera);
    if (method === 'DELETE') { await env.SESSIONS.delete(kvKey(camera)); return json({ ok: true }); }
    return json({ error: 'method not allowed' }, 405);
  }

  // /watch/:camera
  if (parts[0] === 'watch' && parts.length === 2 && method === 'GET') {
    const camera = decodeURIComponent(parts[1]);
    if (!(await verify(env, camera, url.searchParams))) return html(deniedPage(), 403);
    return html(playerPage(camera, url.search));
  }

  // /whep/:camera  and  /whep/:camera/:session (delete)
  if (parts[0] === 'whep' && (parts.length === 2 || parts.length === 3)) {
    const camera = decodeURIComponent(parts[1]);
    if (method === 'POST' && parts.length === 2) {
      if (!(await verify(env, camera, url.searchParams))) return cors(json({ error: 'forbidden' }, 403));
      return whep(request, env, camera);
    }
    // WHEP resource teardown is a no-op for a pull session; Cloudflare reaps it.
    if (method === 'DELETE') return cors(new Response(null, { status: 200 }));
    return cors(json({ error: 'method not allowed' }, 405));
  }

  return json({ error: 'not found' }, 404);
}

function kvKey(camera) { return 'cam:' + camera; }

function authed(request, env) {
  const h = request.headers.get('Authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  return !!env.DEVICE_TOKEN && timingEqual(token, env.DEVICE_TOKEN);
}

async function putSession(request, env, camera) {
  const body = await request.json().catch(() => null);
  if (!body || !body.appId || !body.sessionId) return json({ error: 'need appId and sessionId' }, 400);
  const rec = {
    appId: String(body.appId),
    sessionId: String(body.sessionId),
    track: String(body.track || 'video'),
    at: Math.floor(Date.now() / 1000),
  };
  // Publisher sessions go stale when the drone reconnects; a TTL keeps a dead
  // session id from lingering and serving a black stream forever.
  await env.SESSIONS.put(kvKey(camera), JSON.stringify(rec), { expirationTtl: 300 });
  return json({ ok: true });
}

async function whep(request, env, camera) {
  const offer = await request.text();
  if (!offer) return cors(json({ error: 'empty offer' }, 400));
  const raw = await env.SESSIONS.get(kvKey(camera));
  if (!raw) return cors(json({ error: 'camera not publishing' }, 409));
  const rec = JSON.parse(raw);

  const sub = await cfCall(env, rec.appId, 'sessions/new');
  if (!sub.sessionId) return cors(json({ error: 'cloudflare: new session failed', detail: sub.errorDescription || '' }, 502));

  const pull = await cfCall(env, rec.appId, `sessions/${sub.sessionId}/tracks/new`, {
    sessionDescription: { type: 'offer', sdp: stripH265(offer) },
    tracks: [{ location: 'remote', sessionId: rec.sessionId, trackName: rec.track }],
  });
  const sd = pull.sessionDescription;
  if (!sd || sd.type !== 'answer' || !sd.sdp) {
    const detail = (pull.tracks && pull.tracks[0] && pull.tracks[0].errorDescription) || pull.errorDescription || '';
    return cors(json({ error: 'cloudflare: pull track failed', detail }, 502));
  }
  return cors(new Response(sd.sdp, {
    status: 201,
    headers: {
      'Content-Type': 'application/sdp',
      'Location': `/whep/${encodeURIComponent(camera)}/${sub.sessionId}`,
    },
  }));
}

async function cfCall(env, appId, path, body) {
  const res = await fetch(CF_API + encodeURIComponent(appId) + '/' + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.CF_APP_SECRET, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

// Cloudflare rejects the whole offer if an m-line advertises a codec it can't
// pull (H265/HEVC, which QGC/GStreamer players offer). Drop those payloads. A
// browser player page never offers H265, so this only matters for third-party
// WHEP clients.
function stripH265(sdp) {
  const drop = new Set();
  for (const line of sdp.split('\n')) {
    const m = line.match(/^a=rtpmap:(\d+)\s+([^/]+)\//i);
    if (m && /^(h265|hevc)$/i.test(m[2])) drop.add(m[1]);
  }
  if (drop.size === 0) return sdp;
  for (const line of sdp.split('\n')) {
    const m = line.match(/^a=fmtp:(\d+)\s+.*apt=(\d+)/i);
    if (m && drop.has(m[2])) drop.add(m[1]);
  }
  return sdp
    .split('\n')
    .map((line) => {
      if (line.startsWith('m=video ')) {
        const f = line.trim().split(/\s+/);
        return [...f.slice(0, 3), ...f.slice(3).filter((pt) => !drop.has(pt))].join(' ');
      }
      return line;
    })
    .filter((line) => {
      const m = line.match(/^a=(rtpmap|fmtp|rtcp-fb):(\d+)/);
      return !(m && drop.has(m[2]));
    })
    .join('\n');
}

// --- signed-link verification (offline, no backend call) ---

async function verify(env, camera, params) {
  const exp = params.get('exp');
  const sig = params.get('sig');
  if (!exp || !sig) return false;
  if (!/^\d+$/.test(exp) || Number(exp) < Math.floor(Date.now() / 1000)) return false;
  const expected = await sign(env.SIGN_KEY, camera + '\n' + exp);
  return timingEqual(expected, sig);
}

async function sign(key, msg) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', k, enc.encode(msg));
  return b64url(new Uint8Array(mac));
}

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

// --- responses ---

function cors(res) {
  res.headers.set('Access-Control-Allow-Origin', '*');
  res.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.headers.set('Access-Control-Expose-Headers', 'Location');
  return res;
}

function json(obj, status = 200) {
  return cors(new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } }));
}

function html(body, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

function deniedPage() {
  return '<!doctype html><meta charset=utf-8><title>Link expired</title><body style="font:16px system-ui;background:#0a0a0a;color:#eee;display:grid;place-items:center;height:100vh;margin:0"><div>This watch link is invalid or has expired.</div>';
}

function playerPage(camera, search) {
  const whepUrl = '/whep/' + encodeURIComponent(camera) + search;
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>${escapeHtml(camera)} · Aircast</title>
<body style="margin:0;background:#000;display:grid;place-items:center;height:100vh;font:14px system-ui;color:#bbb">
<video id=v autoplay playsinline muted controls style="max-width:100vw;max-height:100vh"></video>
<div id=s style="position:fixed;top:12px;left:12px;padding:6px 10px;border-radius:8px;background:#111a">connecting…</div>
<script>
const v=document.getElementById('v'),s=document.getElementById('s');
async function play(){
  const pc=new RTCPeerConnection();
  pc.addTransceiver('video',{direction:'recvonly'});
  pc.addTransceiver('audio',{direction:'recvonly'});
  // Cloudflare's answer doesn't associate the track with a MediaStream, so
  // e.streams[0] is empty — build the stream from the track itself.
  const ms=new MediaStream();
  pc.ontrack=e=>{ms.addTrack(e.track);v.srcObject=ms;s.style.display='none'};
  pc.onconnectionstatechange=()=>{if(pc.connectionState==='failed'){s.style.display='';s.textContent='connection lost — retrying…';setTimeout(play,2000)}};
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise(r=>{if(pc.iceGatheringState==='complete')return r();pc.addEventListener('icegatheringstatechange',()=>pc.iceGatheringState==='complete'&&r());setTimeout(r,1500)});
  const res=await fetch(${JSON.stringify(whepUrl)},{method:'POST',headers:{'Content-Type':'application/sdp'},body:pc.localDescription.sdp});
  if(!res.ok){s.textContent='not live yet — retrying…';return setTimeout(play,3000)}
  await pc.setRemoteDescription({type:'answer',sdp:await res.text()});
}
play();
</script>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Exported for unit tests (Node import); ignored by the Workers runtime.
export const _internal = { stripH265, sign, verify, timingEqual, b64url };
