'use strict';
/* SHERU BHAI Online Server
   30 shards (Server 1..30), 50 players per shard by default.
   Protocol: JSON over WebSocket. See README.md. */
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '8080', 10);
const SHARDS = clampInt(process.env.SHARDS, 30, 1, 100);
const CAPACITY = clampInt(process.env.CAPACITY, 50, 1, 500);
const VERSION = '1.0.0';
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

const httpServer = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (url === '/' || url === '/health' || url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true, name: 'SHERU BHAI Online Server', version: VERSION,
      servers: SHARDS, capacityPerServer: CAPACITY,
      online: totalOnline(),
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
    }));
  }
  if (url === '/servers') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, servers: serverList() }));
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
  cleanName, cleanChat, cleanOutfit, SHARDS, CAPACITY, VERSION
};
