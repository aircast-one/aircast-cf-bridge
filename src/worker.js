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
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Live stream · Aircast</title>
<body style="margin:0;height:100vh;background:#000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;color:rgba(255,255,255,.8);font:14px/1.4 system-ui,sans-serif;text-align:center;padding:24px">
<svg viewBox="0 0 24 24" width=32 height=32 fill=none stroke=currentColor stroke-width=2 stroke-linecap=round stroke-linejoin=round><path d="M10.66 6H14a2 2 0 0 1 2 2v2.34l1 1L22 8v8"/><path d="M16 16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2l10 10Z"/><line x1=2 x2=22 y1=2 y2=22/></svg>
<p>This link is invalid, expired, or has been revoked.</p>`;
}

// playerPage mirrors the aircast-web watch view: a full-bleed object-contain
// video on black with no native chrome, and centered spinner / error overlays
// using the same icons and copy.
function playerPage(camera, search) {
  const whepUrl = '/whep/' + encodeURIComponent(camera) + search;
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Live stream · Aircast</title>
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;background:#000}
#v{position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#000}
#o{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;color:rgba(255,255,255,.8);font:14px/1.4 system-ui,sans-serif;text-align:center;padding:24px}
#o.hide{display:none}#o svg{width:32px;height:32px}
.spin{animation:sp 1s linear infinite}@keyframes sp{to{transform:rotate(360deg)}}
#b{margin-top:8px;border:1px solid rgba(255,255,255,.3);border-radius:6px;padding:6px 16px;background:none;color:rgba(255,255,255,.9);font:14px system-ui,sans-serif;cursor:pointer}
#b:hover{background:rgba(255,255,255,.1)}#b.hide{display:none}
</style>
<body>
<video id=v playsinline muted autoplay></video>
<div id=o><span id=ic></span><p id=m>Connecting…</p><button id=b class=hide>Try again</button></div>
<script>
const V=document.getElementById('v'),O=document.getElementById('o'),IC=document.getElementById('ic'),M=document.getElementById('m'),B=document.getElementById('b');
const SPIN='<svg viewBox="0 0 24 24" fill=none stroke=currentColor stroke-width=2 stroke-linecap=round class=spin><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';
const OFF='<svg viewBox="0 0 24 24" fill=none stroke=currentColor stroke-width=2 stroke-linecap=round stroke-linejoin=round><path d="M10.66 6H14a2 2 0 0 1 2 2v2.34l1 1L22 8v8"/><path d="M16 16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2l10 10Z"/><line x1=2 x2=22 y1=2 y2=22/></svg>';
let pc;
function show(kind,text,retry){O.classList.remove('hide');IC.innerHTML=kind==='spin'?SPIN:OFF;M.textContent=text;B.classList.toggle('hide',!retry)}
function hide(){O.classList.add('hide')}
async function play(){
  if(pc){try{pc.close()}catch(e){}}
  show('spin','Connecting…',false);
  pc=new RTCPeerConnection();
  pc.addTransceiver('video',{direction:'recvonly'});
  pc.addTransceiver('audio',{direction:'recvonly'});
  // Cloudflare's answer doesn't associate the track with a MediaStream, so
  // e.streams[0] is empty — build the stream from the track itself.
  const ms=new MediaStream();
  pc.ontrack=e=>{ms.addTrack(e.track);V.srcObject=ms;hide()};
  pc.onconnectionstatechange=()=>{if(pc.connectionState==='failed')show('off','Could not connect to the stream.',true)};
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise(r=>{if(pc.iceGatheringState==='complete')return r();pc.addEventListener('icegatheringstatechange',()=>pc.iceGatheringState==='complete'&&r());setTimeout(r,1500)});
  let res;
  try{res=await fetch(${JSON.stringify(whepUrl)},{method:'POST',headers:{'Content-Type':'application/sdp'},body:pc.localDescription.sdp})}
  catch(e){return show('off','Could not connect to the stream.',true)}
  if(res.status===403)return show('off','This link is invalid, expired, or has been revoked.',false);
  if(res.status===409)return show('off','The stream is offline right now.',true);
  if(!res.ok)return show('off','Could not connect to the stream.',true);
  await pc.setRemoteDescription({type:'answer',sdp:await res.text()});
}
B.onclick=play;
play();
</script>`;
}

// Exported for unit tests (Node import); ignored by the Workers runtime.
export const _internal = { stripH265, sign, verify, timingEqual, b64url };
