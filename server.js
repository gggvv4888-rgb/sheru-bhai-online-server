'use strict';
/* SHERU BHAI Online Server
   30 shards (Server 1..30), 50 players per shard by default.
   Protocol: JSON over WebSocket. See README.md. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '8080', 10);
const SHARDS = clampInt(process.env.SHARDS, 30, 1, 100);
const CAPACITY = clampInt(process.env.CAPACITY, 50, 1, 500);
const VERSION = '1.4.0';
/* Remote game update (v109+ APK): publish a new game without a new APK
   and WITHOUT touching Render Environment ever again.

   How publishing works now (v1.3.0):
   1. Muse keeps two files in the owner's Google Drive, shared
      anyone-with-the-link: the game HTML and a tiny manifest JSON
      {"version":111,"url":"https://...","sha256":"..."}.
      Replacing their content keeps the same Drive file IDs/links.
   2. UPDATE_MANIFEST_URL below points at that manifest. This server
      re-reads it at most once a minute, so a new game Muse publishes
      in Drive reaches every player's APK by itself.
   3. The owner never edits Render Environment and never uploads a new
      APK or server.js for a game update again.

   Fallbacks, highest version wins: manifest > baked-in release below >
   old Render env vars (GAME_VERSION/GAME_HTML_URL, kept only so the
   previous setup cannot break anything). If every source fails, APKs
   simply keep playing their bundled/cached game. */
const https = require('https');
/* Muse fills this in once, after the Drive manifest exists. */
const BAKED_MANIFEST_URL = 'https://drive.google.com/uc?export=download&id=1bwzD0RJWP3ipp4Qf7mUGH9z8jRoOPG_-';
const UPDATE_MANIFEST_URL = String(
  process.env.UPDATE_MANIFEST_URL || BAKED_MANIFEST_URL || '').trim();
/* Baked-in v111 (8 realistic 3D missions). The file link is temporary;
   the Drive manifest replaces it as the lasting source. */
const BAKED_GAME = {
  version: 111,
  url: 'https://muse.ai/files/1518114688054178/1653939946039829/8402on2hw19e6m0j2ib6unvf/SHERU_BHAI_v111_FIXED.html',
  sha256: '6d5a65c0766933f9ca4612bac7093b65c59d3986339d01265b38e520d3608d19',
  source: 'baked'
};
const ENV_GAME = {
  version: clampInt(process.env.GAME_VERSION, 0, 0, 100000),
  url: String(process.env.GAME_HTML_URL || '').trim(),
  sha256: String(process.env.GAME_HTML_SHA256 || '').trim().toLowerCase(),
  source: 'env'
};
function validGame(g) {
  return g && Number.isInteger(g.version) && g.version > 0 &&
    typeof g.url === 'string' && /^https:\/\//i.test(g.url) &&
    (!g.sha256 || /^[0-9a-f]{64}$/.test(g.sha256));
}
let manifestCache = { at: 0, game: null };
function fetchManifest(url, redirects) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { return resolve(null); }
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) {
      return resolve(null);
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { timeout: 8000,
      headers: { 'User-Agent': 'SHERU-BHAI-Server/' + VERSION } }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location &&
          redirects > 0) {
        r.resume();
        return resolve(fetchManifest(
          new URL(r.headers.location, u).toString(), redirects - 1));
      }
      if (r.statusCode !== 200) { r.resume(); return resolve(null); }
      let body = '';
      r.setEncoding('utf8');
      r.on('data', (c) => {
        body += c;
        if (body.length > 65536) { req.destroy(); resolve(null); }
      });
      r.on('end', () => {
        try {
          const j = JSON.parse(body);
          const g = { version: parseInt(j.version, 10),
            url: String(j.url || '').trim(),
            sha256: String(j.sha256 || '').trim().toLowerCase(),
            source: 'manifest' };
          resolve(validGame(g) ? g : null);
        } catch (e) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
async function currentGame() {
  let manifest = null;
  if (UPDATE_MANIFEST_URL) {
    if (Date.now() - manifestCache.at < 60000) {
      manifest = manifestCache.game;
    } else {
      manifest = await fetchManifest(UPDATE_MANIFEST_URL, 5);
      /* Cache failures briefly too, so a Drive hiccup cannot make
         every player request wait on a fresh fetch. */
      manifestCache = { at: Date.now(), game: manifest };
    }
  }
  const candidates = [manifest, BAKED_GAME, ENV_GAME].filter(validGame);
  candidates.sort((a, b) => b.version - a.version);
  return candidates[0] || { version: 109, url: '', sha256: '', source: 'none' };
}
const ANIMS = ['idle', 'walk', 'run', 'jump', 'wave', 'punch', 'drive', 'swim'];
const MAPS = ['village', 'city', 'night', 'beach', 'island'];

function clampInt(v, dflt, lo, hi) {
  const n = parseInt(v, 10);
  if (!isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}
function clampNum(v, lo, hi, dflt) {
  const n = Number(v);
  if (!isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}
function cleanName(v) {
  const s = String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .trim().slice(0, 20);
  return s.length >= 2 ? s : null;
}
function cleanChat(v) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 120);
}
function cleanColor(v, dflt) {
  const s = String(v == null ? '' : v);
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s : dflt;
}
function cleanOutfit(o) {
  o = (o && typeof o === 'object') ? o : {};
  return {
    mane: cleanColor(o.mane, '#f5f0e6'),
    outfit: cleanColor(o.outfit, '#8a7a5a'),
    stage: clampInt(o.stage, 0, 0, 4) // 0-3 poor: no hat; 4 rich
  };
}
function cleanMap(v) { return MAPS.includes(v) ? v : 'village'; }
function cleanAnim(v) { return ANIMS.includes(v) ? v : 'idle'; }

/* shards: array of Map(playerId -> player) */
const shards = Array.from({ length: SHARDS }, () => new Map());
let nextId = 1;
const startedAt = Date.now();

function serverList() {
  return shards.map((m, i) => ({
    id: i + 1,
    name: 'Server ' + (i + 1),
    players: m.size,
    capacity: CAPACITY,
    status: m.size >= CAPACITY ? 'full' : (m.size > 0 ? 'online' : 'empty')
  }));
}
function totalOnline() { return shards.reduce((s, m) => s + m.size, 0); }
function publicPlayer(p) {
  return {
    id: p.id, name: p.name, server: p.server, map: p.map,
    x: p.x, y: p.y, z: p.z, ry: p.ry, anim: p.anim, outfit: p.outfit
  };
}


/* Monetag verification service worker (owner-supplied sw.js, served verbatim at /sw.js) */
const MONETAG_SW = "self.options = {\n    \"domain\": \"3nbf4.com\",\n    \"zoneId\": 12540453\n}\nself.lary = \"\"\nimportScripts('https://3nbf4.com/act/files/service-worker.min.js?r=sw')\n";
const LANDING = "<!DOCTYPE html><html lang=\"bn\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>SHERU BHAI \u2014 \u0997\u09b0\u09c0\u09ac \u09a5\u09c7\u0995\u09c7 \u09a7\u09a8\u09c0</title>\n<style>body{font-family:sans-serif;background:#0b1020;color:#fff;text-align:center;padding:40px 18px}\nh1{color:#ffd75e;font-size:42px;margin:8px} .card{max-width:560px;margin:auto;background:#151d38;border-radius:20px;padding:28px}\na.btn{display:inline-block;background:#ffd75e;color:#111;font-weight:800;padding:14px 26px;border-radius:14px;text-decoration:none;margin:8px}\np{opacity:.9;line-height:1.6}</style></head><body><div class=\"card\">\n<div style=\"font-size:64px\">\ud83e\udd81</div><h1>SHERU BHAI</h1>\n<p>\u0997\u09b0\u09c0\u09ac \u09b6\u09c7\u09b0\u09c1 \u09ac\u09cb\u09a4\u09b2 \u0995\u09c1\u09a1\u09bc\u09bf\u09af\u09bc\u09c7, \u09a6\u09cb\u0995\u09be\u09a8 \u0995\u09bf\u09a8\u09c7, \u0997\u09cd\u09af\u09be\u09b0\u09c7\u099c\u09c7 \u0995\u09be\u099c \u0995\u09b0\u09c7 \u09a7\u09a8\u09c0 \u09b9\u09af\u09bc \u2014 GTA-\u09b8\u09cd\u099f\u09be\u0987\u09b2 3D \u0997\u09c7\u09ae, \u0985\u09a8\u09b2\u09be\u0987\u09a8 \u0996\u09c7\u09b2\u09cb\u09af\u09bc\u09be\u09a1\u09bc\u09b8\u09b9\u0964</p>\n<p>\ud83d\udcf1 Android APK \u0987\u09a8\u09b8\u09cd\u099f\u09b2 \u0995\u09b0\u09c7 \u0996\u09c7\u09b2\u09c1\u09a8\u0964 \u0985\u09a8\u09b2\u09be\u0987\u09a8 \u09b8\u09be\u09b0\u09cd\u09ad\u09be\u09b0: \u09e9\u09e6\u099f\u09be \u09b8\u09be\u09b0\u09cd\u09ad\u09be\u09b0, \u09aa\u09cd\u09b0\u09a4\u09bf \u09b8\u09be\u09b0\u09cd\u09ad\u09be\u09b0\u09c7 \u09eb\u09e6 \u099c\u09a8\u0964</p>\n<a class=\"btn\" href=\"/health\">\u09b8\u09be\u09b0\u09cd\u09ad\u09be\u09b0 \u0985\u09ac\u09b8\u09cd\u09a5\u09be</a><a class=\"btn\" href=\"/servers\">\u09b8\u09be\u09b0\u09cd\u09ad\u09be\u09b0 \u09a4\u09be\u09b2\u09bf\u0995\u09be</a>\n<p style=\"font-size:13px;opacity:.7\">SHERU BHAI Online Server</p></div></body></html>";


/* v115 profiles/likes. File persistence: survives while the host disk
   survives; Render free disk is ephemeral across redeploy/restart, so
   set PROFILE_DATA_FILE to a persistent disk path for permanence. */
const PROFILE_FILE = process.env.PROFILE_DATA_FILE || path.join(__dirname,'profiles.json');
let profiles={};
try{profiles=JSON.parse(fs.readFileSync(PROFILE_FILE,'utf8'))||{}}catch(e){profiles={}}
let profileSaveT=null;
function saveProfiles(){try{const tmp=PROFILE_FILE+'.tmp';fs.writeFileSync(tmp,JSON.stringify(profiles));fs.renameSync(tmp,PROFILE_FILE)}catch(e){}}
function normUID(v){const m=String(v||'').trim().toUpperCase().replace(/\s+/g,'').match(/^(?:SB-?)?(\d{8})$/);return m?'SB-'+m[1]:null}
function secretHash(v){return crypto.createHash('sha256').update(String(v||'')).digest('hex')}
function publicProfile(p,viewer){return{uid:p.uid,name:p.name,level:p.level,xp:p.xp,coins:p.coins,bottles:p.bottles,shops:p.shops,rich:p.rich,stage:p.stage,pistol:p.pistol,equipped:p.equipped,ammo:p.ammo,missions:p.missions,avatar:p.avatar||'',outfit:p.outfit||'',likes:Object.keys(p.likedBy||{}).length,createdAt:p.createdAt,updatedAt:p.updatedAt}}
function readJson(req){return new Promise(resolve=>{let b='';req.on('data',c=>{b+=c;if(b.length>131072)req.destroy()});req.on('end',()=>{try{resolve(JSON.parse(b||'{}'))}catch(e){resolve(null)}});req.on('error',()=>resolve(null))})}
function jsonRes(res,code,obj){res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-cache'});res.end(JSON.stringify(obj))}
async function profileRoute(req,res,urlObj){
 const url=urlObj.pathname;
 if(url==='/profile'&&req.method==='GET'){
  const uid=normUID(urlObj.searchParams.get('uid'));const viewer=normUID(urlObj.searchParams.get('viewer'));
  if(!uid)return jsonRes(res,400,{ok:false,error:'bad_uid'});
  const p=profiles[uid];if(!p)return jsonRes(res,404,{ok:false,error:'profile_not_found'});
  return jsonRes(res,200,{ok:true,profile:publicProfile(p),likedByViewer:!!(viewer&&p.likedBy&&p.likedBy[viewer])});
 }
 if(url==='/profile/register'&&req.method==='POST'){
  const m=await readJson(req);if(!m)return jsonRes(res,400,{ok:false,error:'bad_json'});
  const uid=normUID(m.uid);const name=cleanName(m.name);
  if(!uid||!name||String(m.secret||'').length<24)return jsonRes(res,400,{ok:false,error:'bad_profile'});
  const hash=secretHash(m.secret);let p=profiles[uid];
  if(p&&p.secretHash!==hash)return jsonRes(res,403,{ok:false,error:'uid_already_claimed'});
  if(!p){p={uid,secretHash:hash,likedBy:{},createdAt:Date.now()};profiles[uid]=p}
  Object.assign(p,{name,level:clampInt(m.level,1,1,999),xp:clampInt(m.xp,0,0,100000000),coins:clampInt(m.coins,0,0,2000000000),bottles:clampInt(m.bottles,0,0,100000000),shops:clampInt(m.shops,0,0,1000),rich:!!m.rich,stage:clampInt(m.stage,0,0,4),pistol:!!m.pistol,equipped:!!m.equipped,ammo:clampInt(m.ammo,0,0,1000000),missions:clampInt(m.missions,0,0,100000),avatar:String(m.avatar||'').startsWith('data:image/')?String(m.avatar).slice(0,60000):'',outfit:String(m.outfit||'').slice(0,60),updatedAt:Date.now()});
  saveProfiles();return jsonRes(res,200,{ok:true,profile:publicProfile(p)});
 }
 if(url==='/profile/like'&&req.method==='POST'){
  const m=await readJson(req);if(!m)return jsonRes(res,400,{ok:false,error:'bad_json'});
  const uid=normUID(m.uid),target=normUID(m.target);
  if(!uid||!target)return jsonRes(res,400,{ok:false,error:'bad_uid'});
  if(uid===target)return jsonRes(res,400,{ok:false,error:'cannot_like_self'});
  const me=profiles[uid],p=profiles[target];
  if(!me||me.secretHash!==secretHash(m.secret))return jsonRes(res,403,{ok:false,error:'not_registered'});
  if(!p)return jsonRes(res,404,{ok:false,error:'profile_not_found'});
  if(!p.likedBy)p.likedBy={};
  const already=!!p.likedBy[uid];
  if(!already){p.likedBy[uid]=Date.now();p.updatedAt=Date.now();saveProfiles()}
  return jsonRes(res,200,{ok:true,already,likes:Object.keys(p.likedBy).length,profile:publicProfile(p)});
 }
 return false;
}

const httpServer = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', 'http://localhost');
  const url = urlObj.pathname;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (url.startsWith('/profile')) { const handled = await profileRoute(req, res, urlObj); if (handled !== false) return; }
  if (url === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8',
      'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' });
    return res.end(MONETAG_SW);
  }
  if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(LANDING);
  }
  if (url === '/health' || url === '/healthz') {
    const game = await currentGame();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true, name: 'SHERU BHAI Online Server', version: VERSION,
      servers: SHARDS, capacityPerServer: CAPACITY,
      online: totalOnline(), gameVersion: game.version,
      gameSource: game.source,
      gameHtmlConfigured: !!game.url,
      manifestConfigured: !!UPDATE_MANIFEST_URL,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
    }));
  }
  if (url === '/servers') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, servers: serverList() }));
  }
  if (url === '/game-version.json') {
    const game = await currentGame();
    res.writeHead(200, { 'Content-Type': 'application/json',
      'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify({
      ok: true, version: game.version, url: '/game.html',
      sha256: game.sha256 || null,
      gameHtmlConfigured: !!game.url, serverVersion: VERSION
    }));
  }
  if (url === '/game.html') {
    const game = await currentGame();
    if (!game.url) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false,
        error: 'game_html_not_configured', version: game.version,
        message: 'No game update published yet. APKs keep playing their bundled/cached game meanwhile.' }));
    }
    res.writeHead(302, { Location: game.url,
      'Cache-Control': 'no-cache' });
    return res.end();
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not_found' }));
});

const wss = new WebSocketServer({ server: httpServer, maxPayload: 4096 });

function send(ws, obj) {
  if (ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ }
  }
}
function broadcast(shardIdx, obj, exceptId, map) {
  const msg = JSON.stringify(obj);
  for (const p of shards[shardIdx].values()) {
    if (p.id === exceptId) continue;
    if (map && p.map !== map) continue;
    if (p.ws.readyState === 1) {
      try { p.ws.send(msg); } catch (e) { /* ignore */ }
    }
  }
}

wss.on('connection', (ws) => {
  let me = null;
  let msgWindow = [];
  let lastChat = 0;
  let lastMove = 0;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  send(ws, {
    t: 'welcome', version: VERSION, servers: serverList(),
    capacity: CAPACITY
  });

  ws.on('message', (data) => {
    /* anti-spam: max 40 messages / second */
    const now = Date.now();
    msgWindow = msgWindow.filter((t) => now - t < 1000);
    msgWindow.push(now);
    if (msgWindow.length > 40) {
      return send(ws, { t: 'error', code: 'rate', msg: 'Too fast' });
    }
    let m;
    try { m = JSON.parse(String(data)); } catch (e) {
      return send(ws, { t: 'error', code: 'bad_json' });
    }
    if (!m || typeof m.t !== 'string') {
      return send(ws, { t: 'error', code: 'bad_msg' });
    }

    if (m.t === 'list') {
      return send(ws, { t: 'servers', servers: serverList() });
    }
    if (m.t === 'ping') {
      return send(ws, { t: 'pong', ts: m.ts || 0, serverTime: now });
    }
    if (m.t === 'join') {
      if (me) return send(ws, { t: 'error', code: 'already_joined' });
      const sid = parseInt(m.server, 10);
      if (!isFinite(sid) || sid < 1 || sid > SHARDS) {
        return send(ws, { t: 'error', code: 'bad_server' });
      }
      const name = cleanName(m.name);
      if (!name) return send(ws, { t: 'error', code: 'bad_name' });
      const shard = shards[sid - 1];
      if (shard.size >= CAPACITY) {
        return send(ws, {
          t: 'error', code: 'full', server: sid,
          msg: 'Server ' + sid + ' full (' + CAPACITY + '/' + CAPACITY + ')'
        });
      }
      me = {
        id: nextId++, ws, name, server: sid,
        map: cleanMap(m.map),
        x: clampNum(m.x, -500, 500, 0),
        y: clampNum(m.y, -50, 200, 0),
        z: clampNum(m.z, -500, 500, 0),
        ry: clampNum(m.ry, -Math.PI * 2, Math.PI * 2, 0),
        anim: 'idle', outfit: cleanOutfit(m.outfit),
        joinedAt: now
      };
      shard.set(me.id, me);
      send(ws, {
        t: 'joined', id: me.id, server: sid, capacity: CAPACITY,
        players: Array.from(shard.values())
          .filter((p) => p.id !== me.id && p.map === me.map)
          .map(publicPlayer)
      });
      broadcast(sid - 1, { t: 'join', player: publicPlayer(me) }, me.id, me.map);
      return;
    }
    if (!me) return send(ws, { t: 'error', code: 'not_joined' });

    if (m.t === 'move') {
      if (now - lastMove < 40) return; /* max 25 move/s */
      lastMove = now;
      const oldMap = me.map;
      me.map = cleanMap(m.map);
      me.x = clampNum(m.x, -500, 500, me.x);
      me.y = clampNum(m.y, -50, 200, me.y);
      me.z = clampNum(m.z, -500, 500, me.z);
      me.ry = clampNum(m.ry, -Math.PI * 2, Math.PI * 2, me.ry);
      me.anim = cleanAnim(m.anim);
      if (m.outfit) me.outfit = cleanOutfit(m.outfit);
      if (oldMap !== me.map) {
        broadcast(me.server - 1, { t: 'leave', id: me.id }, me.id, oldMap);
        broadcast(me.server - 1, { t: 'join', player: publicPlayer(me) }, me.id, me.map);
        send(ws, {
          t: 'players',
          players: Array.from(shards[me.server - 1].values())
            .filter((p) => p.id !== me.id && p.map === me.map)
            .map(publicPlayer)
        });
      } else {
        broadcast(me.server - 1, {
          t: 'move', id: me.id, x: me.x, y: me.y, z: me.z,
          ry: me.ry, anim: me.anim
        }, me.id, me.map);
      }
      return;
    }
    if (m.t === 'chat') {
      if (now - lastChat < 800) {
        return send(ws, { t: 'error', code: 'chat_rate' });
      }
      const text = cleanChat(m.text);
      if (!text) return;
      lastChat = now;
      broadcast(me.server - 1, {
        t: 'chat', id: me.id, name: me.name, text, at: now
      }, null, me.map);
      return;
    }
    if (m.t === 'leave') { ws.close(); return; }
    send(ws, { t: 'error', code: 'unknown' });
  });

  function cleanup() {
    if (me) {
      shards[me.server - 1].delete(me.id);
      broadcast(me.server - 1, { t: 'leave', id: me.id }, me.id, me.map);
      me = null;
    }
  }
  ws.on('close', cleanup);
  ws.on('error', cleanup);
});

/* heartbeat: drop dead connections */
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { try { ws.terminate(); } catch (e) {} continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }
}, 30000);
heartbeat.unref();

if (require.main === module) {
  httpServer.listen(PORT, () => {
    console.log('SHERU BHAI Online Server v' + VERSION +
      ' listening on :' + PORT +
      ' shards=' + SHARDS + ' capacity=' + CAPACITY);
  });
}

module.exports = {
  httpServer, wss, shards, serverList, totalOnline,
  cleanName, cleanChat, cleanOutfit, SHARDS, CAPACITY, VERSION, normUID, profiles,
  BAKED_GAME, currentGame
};
