// ショットガン・ルーレット 対戦サーバー
// Node.js の標準機能だけで動きます（npm install 不要）。
// ・ページを配る（public フォルダ）
// ・部屋ごとに「いま誰がいて、何を出しているか」を全員に中継する
// ゲームの進行はホストのブラウザが行い、サーバーは中継だけをします。

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
// public フォルダがあればそこから、なければ server.js と同じ場所の .html を配る
const PUB = fs.existsSync(path.join(__dirname, 'public')) ? path.join(__dirname, 'public') : __dirname;
const FLAT = PUB === __dirname;
const MAX_BODY = 16 * 1024;      // 1回の送信の上限
const MAX_PRESENCE = 6 * 1024;   // 1人が出せる状態の上限
const ROOM_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;

const peers = new Map(); // id -> { res, rooms: Map(roomName -> presence), tokens, last }
const rooms = new Map(); // roomName -> Set(id)

function send(id, obj) {
  const p = peers.get(id);
  if (p && p.res) p.res.write(`data: ${JSON.stringify(obj)}\n\n`);
}
function toRoom(name, obj, except) {
  const set = rooms.get(name);
  if (!set) return;
  for (const id of set) if (id !== except) send(id, obj);
}
function leaveRoom(id, name) {
  const set = rooms.get(name);
  const p = peers.get(id);
  if (p) p.rooms.delete(name);
  if (!set || !set.has(id)) return;
  set.delete(id);
  if (!set.size) rooms.delete(name);
  else toRoom(name, { t: 'leave', room: name, peer: id });
}
function dropPeer(id) {
  const p = peers.get(id);
  if (!p) return;
  for (const name of [...p.rooms.keys()]) leaveRoom(id, name);
  peers.delete(id);
}
function allow(p) { // 1人あたり 1秒に約40回まで
  const now = Date.now();
  p.tokens = Math.min(80, p.tokens + (now - p.last) * 0.04);
  p.last = now;
  if (p.tokens < 1) return false;
  p.tokens -= 1;
  return true;
}

function handleApi(req, res) {
  let body = '';
  let tooBig = false;
  req.on('data', c => { body += c; if (body.length > MAX_BODY) { tooBig = true; req.destroy(); } });
  req.on('end', () => {
    if (tooBig) return reply(res, 413, { error: 'too_large' });
    let m;
    try { m = JSON.parse(body); } catch (e) { return reply(res, 400, { error: 'bad_json' }); }
    const p = m && peers.get(m.id);
    if (!p) return reply(res, 404, { error: 'no_peer' });
    if (!allow(p)) return reply(res, 429, { error: 'slow_down' });
    const name = m.room;
    if (typeof name !== 'string' || !ROOM_RE.test(name)) return reply(res, 400, { error: 'bad_room' });

    if (m.op === 'join') {
      if (p.rooms.size >= 17) return reply(res, 429, { error: 'too_many_rooms' });
      if (!rooms.has(name)) rooms.set(name, new Set());
      const set = rooms.get(name);
      if (set.size >= 64) return reply(res, 429, { error: 'room_full' });
      set.add(m.id);
      p.rooms.set(name, {});
      const list = [...set].map(id => ({ peer: id, presence: peers.get(id).rooms.get(name) || {} }));
      send(m.id, { t: 'sync', room: name, peers: list });
      toRoom(name, { t: 'p', room: name, peer: m.id, presence: {} }, m.id);
      return reply(res, 200, { ok: true });
    }
    if (m.op === 'leave') { leaveRoom(m.id, name); return reply(res, 200, { ok: true }); }
    if (m.op === 'presence') {
      if (!p.rooms.has(name)) return reply(res, 409, { error: 'not_in_room' });
      const patch = m.patch;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return reply(res, 400, { error: 'bad_patch' });
      const next = Object.assign({}, p.rooms.get(name));
      for (const k of Object.keys(patch)) {
        if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(k)) continue;
        if (patch[k] === null) delete next[k]; else next[k] = patch[k];
      }
      if (JSON.stringify(next).length > MAX_PRESENCE) return reply(res, 413, { error: 'presence_too_large' });
      p.rooms.set(name, next);
      toRoom(name, { t: 'p', room: name, peer: m.id, presence: next }, m.id);
      return reply(res, 200, { ok: true });
    }
    reply(res, 400, { error: 'bad_op' });
  });
}
function reply(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function handleEvents(req, res) {
  const id = crypto.randomBytes(8).toString('hex');
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no'
  });
  res.write('retry: 2000\n\n');
  peers.set(id, { res, rooms: new Map(), tokens: 80, last: Date.now() });
  send(id, { t: 'hello', id });
  const ka = setInterval(() => res.write(': ka\n\n'), 20000);
  req.on('close', () => { clearInterval(ka); dropPeer(id); });
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function handleStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUB, p));
  if (!file.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  if (FLAT && path.extname(file) !== '.html') { res.writeHead(404); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('見つかりません'); }
    const ext = path.extname(file);
    if (ext === '.html') data = Buffer.from(String(data).replace('<head>', '<head><script>window.SR_SERVER=true</script>'));
    res.writeHead(200, { 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
}

http.createServer((req, res) => {
  if (req.url === '/ev' && req.method === 'GET') return handleEvents(req, res);
  if (req.url === '/api' && req.method === 'POST') return handleApi(req, res);
  if (req.url === '/health') return reply(res, 200, { ok: true, peers: peers.size, rooms: rooms.size });
  if (req.method === 'GET') return handleStatic(req, res);
  res.writeHead(405); res.end();
}).listen(PORT, () => console.log(`ショットガン・ルーレット: http://localhost:${PORT}`));
