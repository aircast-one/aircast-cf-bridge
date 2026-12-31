import { createRemoteJWKSet, jwtVerify } from 'jose';
import { STYLES } from './styles.js';

const REALTIME = 'https://rtc.live.cloudflare.com/v1/apps/';
const ICE_SERVERS = '<stun:stun.cloudflare.com:3478>; rel="ice-server"';
const LIVE_TTL = 7 * 24 * 3600;
const EXPIRES = /^\d{10}$/;
const CUT_AGAIN_MS = 5_000;
const CUT_QUICKLY_MS = 1_000;
const CUT_PATIENTLY_MS = 20_000;
const CUT_AT_ONCE = 6;
const ALREADY_CLOSED = 'close_track_error';
const CAMERA = /^[A-Za-z0-9._/-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DRONE_HOST = /^(localhost|127\.0\.0\.1|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])(\.\d{1,3}){2}|[a-z0-9.-]+\.(local|ts\.net))$/;
const jwks = new Map();
const PLAYER_BUFFER = `
var BUFFER_MIN_MS=100,BUFFER_MAX_MS=250,BUFFER_STEP_MS=50,FREEZE_WINDOW_POLLS=5,FREEZES_TO_GROW=2,SMOOTH_POLLS_TO_SHRINK=10,SHRINK_WAIT_MAX_POLLS=80;
var NEW_BUFFER={ms:BUFFER_MIN_MS,recent:[],smooth:0,wait:SMOOTH_POLLS_TO_SHRINK,shrunk:false};
function nextBuffer(buffer,freezes){
var recent=buffer.recent.concat(freezes).slice(-FREEZE_WINDOW_POLLS);
var frozen=recent.reduce(function(sum,n){return sum+n},0);
var smooth=freezes?0:buffer.smooth+1;
if(frozen>=FREEZES_TO_GROW&&buffer.ms<BUFFER_MAX_MS)return {ms:buffer.ms+BUFFER_STEP_MS,recent:[],smooth:0,wait:buffer.shrunk?Math.min(buffer.wait*2,SHRINK_WAIT_MAX_POLLS):buffer.wait,shrunk:false};
if(smooth>=buffer.wait&&buffer.ms>BUFFER_MIN_MS)return {ms:buffer.ms-BUFFER_STEP_MS,recent:[],smooth:0,wait:buffer.wait,shrunk:true};
return {ms:buffer.ms,recent:recent,smooth:smooth,wait:buffer.wait,shrunk:buffer.shrunk};
}
function holdBuffer(receiver,ms){
if("jitterBufferTarget" in receiver)receiver.jitterBufferTarget=ms;
else if("playoutDelayHint" in receiver)receiver.playoutDelayHint=ms/1000;
}`;

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      return json({ error: String((err && err.message) || err) }, 500);
    }
  },
};

export class ShareLink {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
  }

  async fetch(request) {
    const expires = Number(new URL(request.url).pathname.slice(1)) * 1000;
    if (request.method === 'DELETE') {
      await this.storage.put('off', expires);
      await this.storage.setAlarm(Date.now());
      return new Response(null, { status: 200 });
    }
    const viewer = request.method === 'POST' ? await request.json() : null;
    if (await this.storage.get('off')) return new Response(null, { status: 410 });
    if (viewer) {
      await this.storage.put('viewer:' + viewer.session, viewer.mid);
      await this.storage.setAlarm(expires);
    }
    return new Response(null, { status: 200 });
  }

  async alarm() {
    const cut = (await this.cutViewers(CUT_QUICKLY_MS)) || (await this.cutViewers(CUT_PATIENTLY_MS));
    if (!cut) return this.storage.setAlarm(Date.now() + CUT_AGAIN_MS);
    const offUntil = await this.storage.get('off');
    return offUntil > Date.now() ? this.storage.setAlarm(offUntil) : this.storage.deleteAll();
  }

  async cutViewers(patience) {
    const viewers = [...(await this.storage.list({ prefix: 'viewer:' }))];
    const batches = Array.from({ length: Math.ceil(viewers.length / CUT_AT_ONCE) }, (_, i) => viewers.slice(i * CUT_AT_ONCE, (i + 1) * CUT_AT_ONCE));
    return batches.reduce(async (earlier, batch) => {
      const allEarlier = await earlier;
      const cut = await Promise.all(batch.map(([key, mid]) => this.cutViewer(key, mid, patience)));
      return allEarlier && cut.every(Boolean);
    }, Promise.resolve(true));
  }

  async cutViewer(key, mid, patience) {
    const gone = await closeTrack(this.env, key.slice('viewer:'.length), mid, AbortSignal.timeout(patience)).catch(() => false);
    if (gone) await this.storage.delete(key);
    return gone;
  }
}

async function closeTrack(env, session, mid, signal) {
  const reply = await callRealtime(env, `sessions/${session}/tracks/close`, { tracks: [{ mid }], force: true }, 'PUT', signal);
  if (reply.status === 410) return true;
  const { tracks } = await reply.json();
  const track = tracks && tracks[0];
  return Boolean(track) && (!track.errorCode || track.errorCode === ALREADY_CLOSED);
}

function linkState(env, id, camera, exp, init) {
  const name = [id.toLowerCase(), camera, exp].join('\n');
  return env.LINKS.get(env.LINKS.idFromName(name)).fetch('https://link/' + exp, init);
}

async function route(request, env) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const at = (method, name, length) => request.method === method && parts[0] === name && parts.length === length;

  if (request.method === 'OPTIONS') return withIce(cors(new Response(null, { status: 204 })));
  if (at('GET', 'assets', 2) && parts[1] === 'output.css') {
    return new Response(STYLES, { headers: { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
  }
  if (at('GET', 'cloudflare', 2) && parts[1] === 'connected') return backToDrone(url.searchParams);
  if (at('GET', 'key', 1)) return asDevice(request, env, async (id) => json({ key: await deviceKey(env, id) }));
  if (at('POST', 'whip', 2)) return asDevice(request, env, (id) => publish(request, env, id, parts[1]));
  if (at('PATCH', 'whip', 3)) return json({ error: 'publish again' }, 404);
  if (at('DELETE', 'whip', 3)) return asDevice(request, env, (id) => unpublish(env, id, parts[1], parts[2]));
  if (at('DELETE', 'links', 3)) return asDevice(request, env, (id) => turnOff(env, id, parts[1], parts[2]));
  if (at('GET', 'watch', 3)) {
    return (await works(env, parts[1], parts[2], url.searchParams)) ? html(playerPage()) : html(deniedPage(), 403);
  }
  if (at('POST', 'whep', 3)) {
    return (await works(env, parts[1], parts[2], url.searchParams)) ? whep(request, env, parts[1], parts[2], url.searchParams.get('exp')) : json({ error: 'forbidden' }, 403);
  }
  if (at('DELETE', 'whep', 4)) return cors(new Response(null, { status: 200 }));
  return json({ error: 'not found' }, 404);
}

function backToDrone(params) {
  const drone = droneOrigin(String(params.get('state')).split('.')[1]);
  if (!drone) return json({ error: 'start again from the page of your drone' }, 400);
  return new Response(null, { status: 302, headers: { Location: `${drone}/api/v1/extensions/@aircast/cloud/cloudflare/connected?${params}`, 'Referrer-Policy': 'no-referrer' } });
}

function droneOrigin(encoded) {
  try {
    const { protocol, hostname, origin } = new URL(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')));
    return ['http:', 'https:'].includes(protocol) && DRONE_HOST.test(hostname) ? origin : '';
  } catch {
    return '';
  }
}

async function asDevice(request, env, handle) {
  const id = await deviceID(request, env);
  return id ? handle(id) : json({ error: 'unauthorized' }, 401);
}

async function deviceID(request, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return '';
  try {
    const { payload } = await jwtVerify(auth.slice(7), keysOf(env.ISSUER), {
      issuer: env.ISSUER,
      audience: 'aircast-sfu',
      algorithms: ['RS256'],
      typ: 'at+jwt',
    });
    const id = String(payload.device_id || '');
    const mayPublish = String(payload.scope || '').split(' ').includes('sfu:publish') && UUID.test(id);
    return mayPublish && (!env.ONLY_DEVICE || env.ONLY_DEVICE.toLowerCase() === id.toLowerCase()) ? id.toLowerCase() : '';
  } catch {
    return '';
  }
}

function keysOf(issuer) {
  if (!jwks.has(issuer)) jwks.set(issuer, createRemoteJWKSet(new URL(issuer.replace(/\/+$/, '') + '/.well-known/jwks.json')));
  return jwks.get(issuer);
}

function deviceKey(env, id) {
  return hmac(env.SIGN_KEY, 'device\n' + id.toLowerCase());
}

async function signed(env, id, camera, params) {
  const exp = params.get('exp') || '';
  const sig = params.get('sig') || '';
  if (!UUID.test(id) || !EXPIRES.test(exp) || Number(exp) < Date.now() / 1000) return false;
  return timingEqual(await hmac(await deviceKey(env, id), camera + '\n' + exp), sig);
}

async function works(env, id, camera, params) {
  return (await signed(env, id, camera, params)) && (await linkState(env, id, camera, params.get('exp'))).ok;
}

async function turnOff(env, id, camera, exp) {
  if (!CAMERA.test(camera) || !EXPIRES.test(exp)) return json({ error: 'no such link' }, 400);
  await linkState(env, id, camera, exp, { method: 'DELETE' });
  return json({ status: 'off' });
}

function liveKey(id, camera) {
  return 'live:' + id.toLowerCase() + ':' + camera;
}

async function publish(request, env, id, camera) {
  if (!CAMERA.test(camera)) return json({ error: 'camera names use letters, digits, dot, dash, underscore and slash' }, 400);
  const offer = await request.text();
  const mid = (offer.match(/^a=mid:(\S+)/m) || [])[1];
  if (!mid) return json({ error: 'the offer has no media section' }, 400);
  const session = await realtime(env, 'sessions/new');
  if (!session.sessionId) return json({ error: 'cloudflare: new session failed', detail: session.errorDescription || '' }, 502);
  const push = await realtime(env, `sessions/${session.sessionId}/tracks/new`, {
    sessionDescription: { type: 'offer', sdp: offer },
    tracks: [{ location: 'local', mid, trackName: 'video' }],
  });
  const answer = push.sessionDescription;
  if (!answer || answer.type !== 'answer' || !answer.sdp || trackError(push)) return json({ error: 'cloudflare: publish failed', detail: trackError(push) }, 502);
  await env.SESSIONS.put(liveKey(id, camera), JSON.stringify({ sessionId: session.sessionId, track: 'video' }), { expirationTtl: LIVE_TTL });
  return withIce(cors(new Response(answer.sdp, {
    status: 201,
    headers: { 'Content-Type': 'application/sdp', Location: `/whip/${encodeURIComponent(camera)}/${session.sessionId}` },
  })));
}

async function unpublish(env, id, camera, sessionId) {
  const raw = await env.SESSIONS.get(liveKey(id, camera));
  if (raw && JSON.parse(raw).sessionId === sessionId) await env.SESSIONS.delete(liveKey(id, camera));
  return cors(new Response(null, { status: 200 }));
}

async function whep(request, env, id, camera, exp) {
  const offer = await request.text();
  if (!offer) return json({ error: 'empty offer' }, 400);
  const raw = await env.SESSIONS.get(liveKey(id, camera));
  if (!raw) return json({ error: 'camera not publishing' }, 409);
  const live = JSON.parse(raw);
  const session = await realtime(env, 'sessions/new');
  if (!session.sessionId) return json({ error: 'cloudflare: new session failed', detail: session.errorDescription || '' }, 502);
  const pull = await realtime(env, `sessions/${session.sessionId}/tracks/new`, {
    sessionDescription: { type: 'offer', sdp: stripH265(offer) },
    tracks: [{ location: 'remote', sessionId: live.sessionId, trackName: live.track }],
  });
  const answer = pull.sessionDescription;
  if (!answer || answer.type !== 'answer' || !answer.sdp || trackError(pull)) return json({ error: 'camera not publishing', detail: trackError(pull) }, 409);
  const mid = pull.tracks && pull.tracks[0] && pull.tracks[0].mid;
  if (!mid) return json({ error: 'cloudflare: the viewer could not be cut off later' }, 502);
  const joined = await linkState(env, id, camera, exp, { method: 'POST', body: JSON.stringify({ session: session.sessionId, mid }) });
  if (!joined.ok) return json({ error: 'forbidden' }, 403);
  return cors(new Response(answer.sdp, {
    status: 201,
    headers: { 'Content-Type': 'application/sdp', Location: `/whep/${id}/${encodeURIComponent(camera)}/${session.sessionId}` },
  }));
}

async function realtime(env, path, body, method = 'POST') {
  return (await callRealtime(env, path, body, method)).json();
}

function callRealtime(env, path, body, method, signal) {
  return fetch(REALTIME + encodeURIComponent(env.REALTIME_APP_ID) + '/' + path, {
    method,
    headers: { Authorization: 'Bearer ' + env.REALTIME_APP_SECRET, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
}

function trackError(reply) {
  return (reply.tracks && reply.tracks[0] && reply.tracks[0].errorDescription) || reply.errorDescription || '';
}

function stripH265(sdp) {
  const lines = sdp.split('\n');
  const hevc = lines
    .map((line) => line.match(/^a=rtpmap:(\d+)\s+([^/]+)\//i))
    .filter((m) => m && /^(h265|hevc)$/i.test(m[2]))
    .map((m) => m[1]);
  if (hevc.length === 0) return sdp;
  const rtx = lines
    .map((line) => line.match(/^a=fmtp:(\d+)\s+.*apt=(\d+)/i))
    .filter((m) => m && hevc.includes(m[2]))
    .map((m) => m[1]);
  const drop = new Set([...hevc, ...rtx]);
  return lines
    .map((line) => {
      if (!line.startsWith('m=video ')) return line;
      const f = line.trim().split(/\s+/);
      return [...f.slice(0, 3), ...f.slice(3).filter((pt) => !drop.has(pt))].join(' ');
    })
    .filter((line) => {
      const m = line.match(/^a=(rtpmap|fmtp|rtcp-fb):(\d+)/);
      return !(m && drop.has(m[2]));
    })
    .join('\n');
}

async function hmac(key, msg) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(msg))));
}

function b64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return [...a].reduce((acc, ch, i) => acc | (ch.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;
}

function withIce(res) {
  res.headers.set('Link', ICE_SERVERS);
  return res;
}

function cors(res) {
  res.headers.set('Access-Control-Allow-Origin', '*');
  res.headers.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.headers.set('Access-Control-Expose-Headers', 'Location, Link');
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

function playerPage() {
  return `<!DOCTYPE html><html lang=en class=dark><head>
<meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Live stream · Aircast</title><link rel=stylesheet href="/assets/output.css">
</head><body class="m-0 h-screen overflow-hidden bg-background font-sans text-foreground antialiased">
<div id=stage class="fixed inset-0">
<video id=v autoplay playsinline muted class="h-full w-full bg-background object-contain"></video>
<div data-chrome class="absolute inset-x-0 top-0 z-30 flex items-center gap-3 bg-gradient-to-b from-background/60 to-transparent px-4 py-3 transition-opacity duration-200">
<span id=camname class="text-sm font-semibold [text-shadow:0_1px_2px_rgba(0,0,0,.6)]"></span>
<span id=live class="ml-auto hidden items-center gap-1.5 rounded-full border border-destructive/25 bg-card/70 px-2.5 py-1 text-xs font-semibold uppercase tracking-wider text-destructive backdrop-blur">
<span class="h-1.5 w-1.5 rounded-full bg-destructive"></span>Live</span>
</div>
<div id=overlay class="absolute inset-0 z-20 grid place-items-center transition-opacity duration-300"><div id=card></div></div>
<div data-chrome class="absolute inset-x-0 bottom-0 z-30 flex items-center gap-1 bg-gradient-to-t from-background/60 to-transparent px-4 py-3 transition-opacity duration-200">
<button id=playpause aria-label=Pause class="inline-flex h-9 w-9 items-center justify-center rounded-lg text-foreground transition-colors hover:bg-accent">
<span data-ic-play class=hidden><svg class="h-5 w-5" viewBox="0 0 24 24" fill=none stroke=currentColor stroke-width=2 stroke-linecap=round stroke-linejoin=round><polygon points="6 3 20 12 6 21 6 3"/></svg></span>
<span data-ic-pause><svg class="h-5 w-5" viewBox="0 0 24 24" fill=none stroke=currentColor stroke-width=2 stroke-linecap=round stroke-linejoin=round><rect x=14 y=4 width=4 height=16 rx=1/><rect x=6 y=4 width=4 height=16 rx=1/></svg></span></button>
<button id=mute aria-label=Unmute class="inline-flex h-9 w-9 items-center justify-center rounded-lg text-foreground transition-colors hover:bg-accent">
<span data-ic-vol class=hidden><svg class="h-5 w-5" viewBox="0 0 24 24" fill=none stroke=currentColor stroke-width=2 stroke-linecap=round stroke-linejoin=round><path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.364 18.364a9 9 0 0 0 0-12.728"/></svg></span>
<span data-ic-muted><svg class="h-5 w-5" viewBox="0 0 24 24" fill=none stroke=currentColor stroke-width=2 stroke-linecap=round stroke-linejoin=round><path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><line x1=22 x2=16 y1=9 y2=15/><line x1=16 x2=22 y1=9 y2=15/></svg></span></button>
<span id=stats class="ml-1.5 text-xs tabular-nums text-muted-foreground"></span>
<span class=flex-1></span>
<button id=fs aria-label=Fullscreen class="inline-flex h-9 w-9 items-center justify-center rounded-lg text-foreground transition-colors hover:bg-accent">
<svg class="h-5 w-5" viewBox="0 0 24 24" fill=none stroke=currentColor stroke-width=2 stroke-linecap=round stroke-linejoin=round><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg></button>
</div></div>
<script>
(function(){
"use strict";${PLAYER_BUFFER}
var ICE_MS=3000,RETRY_MIN=1500,RETRY_MAX=15000,POLL_MS=1000,STALL_TICKS=3,FIRST_FRAME_TICKS=15,IDLE_MS=2800;
var path=location.pathname.split("/").filter(Boolean);
var cam=decodeURIComponent(path[2]||"");
var whepURL="/whep/"+path[1]+"/"+path[2]+location.search;
var $=function(id){return document.getElementById(id)};
var stage=$("stage"),video=$("v"),overlay=$("overlay"),card=$("card"),live=$("live"),stats=$("stats");
$("camname").textContent=cam;
var pc=null,retrying=false,backoff=RETRY_MIN,lastDecoded=-1,stall=0,codecMime="",receiver=null,lastFreezes=0,buffer=NEW_BUFFER;
function esc(s){var d=document.createElement("span");d.textContent=s==null?"":String(s);return d.innerHTML}
function showState(kind,title,hint,actions){
overlay.classList.remove("opacity-0","pointer-events-none");live.classList.add("hidden");
var variant=kind==="err"?"border-destructive/25 bg-destructive/10 text-destructive":kind==="warn"?"border-warning/25 bg-warning/10 text-warning":"border-border bg-card text-card-foreground";
card.className="min-w-[220px] max-w-[min(88vw,420px)] rounded-2xl border p-6 text-center shadow-2xl backdrop-blur "+variant;
var glyph=kind==="loading"?'<div class="mx-auto mb-3.5 h-10 w-10 animate-spin rounded-full border-[3px] border-foreground/15 border-t-foreground"></div>':'<div class="mx-auto mb-3.5 grid h-11 w-11 place-items-center rounded-full text-[22px] font-bold '+(kind==="err"?"bg-destructive/15":"bg-warning/15")+'">'+(kind==="err"?"✕":"⚠")+"</div>";
var acts=(actions||[]).map(function(a,i){return '<button data-act="'+i+'" class="cursor-pointer rounded-lg border border-border bg-foreground/5 px-3.5 py-2 text-[13px] font-semibold text-foreground transition-colors hover:bg-foreground/10">'+esc(a.label)+"</button>"}).join("");
card.innerHTML=glyph+'<div class="text-base font-semibold text-foreground">'+esc(title)+"</div>"+(hint?'<div class="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">'+esc(hint)+"</div>":"")+(acts?'<div class="mt-4 flex justify-center gap-2">'+acts+"</div>":"");
(actions||[]).forEach(function(a,i){var b=card.querySelector('[data-act="'+i+'"]');if(b)b.onclick=a.onClick});
}
function showLive(){overlay.classList.add("opacity-0","pointer-events-none");live.classList.remove("hidden")}
video.addEventListener("error",function(){showState("err","Playback error","The browser couldn’t play this stream.",[{label:"Retry",onClick:hardRetry}])});
async function start(){
lastDecoded=-1;stall=0;codecMime="";receiver=null;lastFreezes=0;buffer=Object.assign({},buffer,{recent:[],smooth:0});
showState("loading","Connecting…","Reaching "+cam);
pc=new RTCPeerConnection();
pc.addTransceiver("video",{direction:"recvonly"});
var ms=new MediaStream();
pc.ontrack=function(e){receiver=e.receiver;holdBuffer(receiver,buffer.ms);ms.addTrack(e.track); video.srcObject=ms};
pc.oniceconnectionstatechange=function(){var s=pc.iceConnectionState;if(s==="connected"||s==="completed")backoff=RETRY_MIN;else if(s==="failed"){showState("err","Connection failed","Couldn’t reach the camera. Reconnecting…");retry()}else if(s==="disconnected"){showState("loading","Reconnecting…","The connection dropped.");retry()}};
await pc.setLocalDescription(await pc.createOffer());
await new Promise(function(res){if(pc.iceGatheringState==="complete")return res();var t=setTimeout(res,ICE_MS);pc.addEventListener("icegatheringstatechange",function(){if(pc.iceGatheringState==="complete"){clearTimeout(t);res()}})});
showState("loading","Starting stream…","");
var resp;
try{resp=await fetch(whepURL,{method:"POST",headers:{"Content-Type":"application/sdp"},body:pc.localDescription.sdp})}
catch(_){showState("err","Bridge unreachable","Couldn’t reach the video service. Retrying…");return retry()}
if(resp.status===403)return showState("err","Link invalid","This link is invalid, expired, or has been revoked.");
if(resp.status===409){showState("warn","Stream offline","The camera isn’t publishing right now.",[{label:"Try again",onClick:hardRetry}]);return retry()}
if(!resp.ok){showState("warn","Server error "+resp.status,"The bridge rejected the request. Retrying…");return retry()}
await pc.setRemoteDescription({type:"answer",sdp:await resp.text()});
}
function retry(){if(retrying)return;retrying=true;try{pc&&pc.close()}catch(_){}
var wait=backoff;backoff=Math.min(backoff*2,RETRY_MAX);setTimeout(function(){retrying=false;start().catch(retry)},wait)}
function hardRetry(){backoff=RETRY_MIN;try{pc&&pc.close()}catch(_){}retrying=false;start().catch(retry)}
setInterval(async function(){
if(!pc||pc.connectionState!=="connected")return;
var st=await pc.getStats(),inbound=null;st.forEach(function(s){if(s.type==="inbound-rtp"&&s.kind==="video")inbound=s});
if(!inbound)return;
var freezes=inbound.freezeCount||0,next=nextBuffer(buffer,freezes-lastFreezes);
lastFreezes=freezes;
if(receiver&&next.ms!==buffer.ms)holdBuffer(receiver,next.ms);
buffer=next;
if(inbound.codecId){var c=st.get(inbound.codecId);if(c&&c.mimeType)codecMime=c.mimeType}
var decoded=inbound.framesDecoded||0,packets=inbound.packetsReceived||0,recv=inbound.framesReceived||0;
if(decoded>lastDecoded){lastDecoded=decoded;stall=0;
var jb=inbound.jitterBufferEmittedCount>0?(inbound.jitterBufferDelay/inbound.jitterBufferEmittedCount)*1000:null;
stats.textContent=(jb==null?"":Math.round(jb)+" ms · ")+Math.round(inbound.framesPerSecond||0)+" fps"+(inbound.frameHeight?" · "+inbound.frameHeight+"p":"");
showLive();return}
lastDecoded=decoded;stall++;if(stall<STALL_TICKS)return;
if(decoded>0&&stall<FIRST_FRAME_TICKS)return showState("loading","Reconnecting…","The video stopped.");
if(decoded>0)return retry();
if(packets===0)showState("warn","Waiting for video","Connected but no packets yet…");
else if(recv===0)stall<FIRST_FRAME_TICKS?showState("loading","Starting stream…","Waiting for the camera’s next full picture."):showState("warn","Can’t read the video","Receiving data but no complete frames — likely a codec this browser can’t assemble.");
else showState("warn","Can’t decode "+(codecMime||"this codec").replace("video/",""),"Receiving frames the browser can’t decode.");
},POLL_MS);
var pp=$("playpause");function syncPP(){pp.setAttribute("aria-label",video.paused?"Play":"Pause");pp.querySelector("[data-ic-play]").classList.toggle("hidden",!video.paused);pp.querySelector("[data-ic-pause]").classList.toggle("hidden",video.paused)}
pp.onclick=function(){video.paused?video.play():video.pause()};video.addEventListener("play",syncPP);video.addEventListener("pause",syncPP);
var mute=$("mute");function syncMute(){mute.setAttribute("aria-label",video.muted?"Unmute":"Mute");mute.querySelector("[data-ic-vol]").classList.toggle("hidden",video.muted);mute.querySelector("[data-ic-muted]").classList.toggle("hidden",!video.muted)}
mute.onclick=function(){video.muted=!video.muted;syncMute()};
$("fs").onclick=function(){document.fullscreenElement?document.exitFullscreen():stage.requestFullscreen()};video.addEventListener("dblclick",$("fs").onclick);
var chrome=document.querySelectorAll("[data-chrome]"),idleT;
function setChrome(h){chrome.forEach(function(c){c.classList.toggle("opacity-0",h);c.classList.toggle("pointer-events-none",h)})}
function activity(){setChrome(false);clearTimeout(idleT);idleT=setTimeout(function(){if(!video.paused)setChrome(true)},IDLE_MS)}
["mousemove","touchstart","click","keydown"].forEach(function(ev){stage.addEventListener(ev,activity)});activity();
start().catch(retry);
})();
</script></body></html>`;
}

export const _internal = { stripH265, hmac, deviceKey, PLAYER_BUFFER };
