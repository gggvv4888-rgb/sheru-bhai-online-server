'use strict';
/* SHERU BHAI Online Server
   30 shards (Server 1..30), 50 players per shard by default.
   Protocol: JSON over WebSocket. See README.md. */
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '8080', 10);
const SHARDS = clampInt(process.env.SHARDS, 30, 1, 100);
const CAPACITY = clampInt(process.env.CAPACITY, 50, 1, 500);
const VERSION = '1.2.0';
/* Remote game update (v109 APK): publish a new game without a new APK.
   Set on Render -> Environment:
     GAME_VERSION   = 110            (must be higher than players' game)
     GAME_HTML_URL  = https://.../game.html   (hosted new game file)
     GAME_HTML_SHA256 = <optional sha256 of that file>
   The APK checks /game-version.json, downloads /game.html (redirect
   to GAME_HTML_URL), caches it and plays it next launch. If
   GAME_HTML_URL is not set, /game.html is 404 and every APK simply
   keeps playing its bundled/cached game - nothing breaks. */
const GAME_VERSION = clampInt(process.env.GAME_VERSION, 109, 1, 100000);
const GAME_HTML_URL = String(process.env.GAME_HTML_URL || '').trim();
const GAME_HTML_SHA256 = String(process.env.GAME_HTML_SHA256 || '').trim().toLowerCase();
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

const httpServer = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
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
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true, name: 'SHERU BHAI Online Server', version: VERSION,
      servers: SHARDS, capacityPerServer: CAPACITY,
      online: totalOnline(), gameVersion: GAME_VERSION,
      gameHtmlConfigured: !!GAME_HTML_URL,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
    }));
  }
  if (url === '/servers') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, servers: serverList() }));
  }
  if (url === '/game-version.json') {
    res.writeHead(200, { 'Content-Type': 'application/json',
      'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify({
      ok: true, version: GAME_VERSION, url: '/game.html',
      sha256: GAME_HTML_SHA256 || null,
      gameHtmlConfigured: !!GAME_HTML_URL, serverVersion: VERSION
    }));
  }
  if (url === '/game.html') {
    if (!GAME_HTML_URL) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false,
        error: 'game_html_not_configured', version: GAME_VERSION,
        message: 'Set GAME_HTML_URL (and GAME_VERSION) in Render Environment to publish a game update. APKs keep playing their bundled/cached game meanwhile.' }));
    }
    if (!/^https:\/\//i.test(GAME_HTML_URL)) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false,
        error: 'game_html_url_must_be_https' }));
    }
    res.writeHead(302, { Location: GAME_HTML_URL,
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
  cleanName, cleanChat, cleanOutfit, SHARDS, CAPACITY, VERSION,
  GAME_VERSION, GAME_HTML_URL
};
