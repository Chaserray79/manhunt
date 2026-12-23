const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Room, cleanZone, cleanSettings } = require('./game');

const PORT = process.env.PORT || 3000;
const leaflet = path.dirname(require.resolve('leaflet/dist/leaflet.js'));
const FILES = {
  '/': [path.join(__dirname, 'public/index.html'), 'text/html; charset=utf-8'],
  '/app.js': [path.join(__dirname, 'public/app.js'), 'text/javascript'],
  '/style.css': [path.join(__dirname, 'public/style.css'), 'text/css'],
  '/leaflet.js': [path.join(leaflet, 'leaflet.js'), 'text/javascript'],
  '/leaflet.css': [path.join(leaflet, 'leaflet.css'), 'text/css'],
};

// Accepts the form, query-string and JSON formats used by different Traccar Client versions.
function readFix(url, type, body) {
  const q = new URL(url, 'http://x').searchParams;
  let f;
  if (String(type).includes('json')) {
    const j = JSON.parse(body), c = j.location?.coords ?? {};
    f = { id: j.device_id, lat: c.latitude, lng: c.longitude, acc: c.accuracy, time: Date.parse(j.location?.timestamp) };
  } else {
    for (const [k, v] of new URLSearchParams(body)) q.set(k, v);
    const t = q.get('timestamp');
    f = { id: q.get('id') ?? q.get('deviceid'), lat: q.get('lat') ?? NaN, lng: q.get('lon') ?? NaN,
          acc: q.get('accuracy') ?? NaN, time: /^\d+$/.test(t) ? t * (t.length > 11 ? 1 : 1000) : Date.parse(t) };
  }
  return { id: String(f.id ?? ''), lat: Number(f.lat ?? NaN), lng: Number(f.lng ?? NaN), acc: Number(f.acc ?? NaN), time: f.time };
}

function track(req, res) {
  let body = '';
  req.on('data', d => { body += d; if (body.length > 20000) req.destroy(); });
  req.on('end', () => {
    try {
      const f = readFix(req.url, req.headers['content-type'], body);
      const now = Date.now();
      // Skip old positions the app saved up while it had no internet.
      if (f.id && !(now - f.time > 60000)) {
        for (const room of rooms.values())
          for (const p of room.players.values())
            if (p.trackerId === f.id) { room.trackerLocation(p.id, f.lat, f.lng, f.acc, now); room.touched = now; }
      }
    } catch {}
    // Always say OK, otherwise the app keeps re-sending.
    res.writeHead(200).end();
  });
}

const server = http.createServer((req, res) => {
  if (req.url.split('?')[0].replace(/\/$/, '') === '/track') return track(req, res);
  const file = FILES[req.url.split('?')[0]];
  if (!file) return res.writeHead(404).end('Not found');
  res.writeHead(200, { 'Content-Type': file[1] });
  fs.createReadStream(file[0]).pipe(res);
});

const rooms = new Map();
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

function newCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no O/0 or I/1 mix-ups
  let code;
  do code = Array.from({ length: 5 }, () => letters[crypto.randomInt(letters.length)]).join('');
  while (rooms.has(code));
  return code;
}

const send = (ws, data) => ws.readyState === 1 && ws.send(JSON.stringify(data));

function broadcast(room) {
  const now = Date.now();
  const events = room.events.splice(0);
  for (const ws of wss.clients) {
    if (ws.room !== room || !room.players.has(ws.playerId)) continue;
    for (const msg of events) send(ws, { t: 'event', msg });
    send(ws, room.view(ws.playerId, now));
  }
}

function attach(ws, room, player, trackerId) {
  if (/^mh[a-z0-9]{16}$/.test(trackerId)) player.trackerId = trackerId;
  // If the same player opens a second tab, the old one is dropped.
  for (const other of wss.clients)
    if (other !== ws && other.playerId === player.id) { other.room = null; send(other, { t: 'gone' }); }
  ws.room = room;
  ws.playerId = player.id;
  player.online = true;
  send(ws, { t: 'joined', code: room.code, token: player.token });
}

function handle(ws, m) {
  const now = Date.now();
  if (m.t === 'create' || m.t === 'join') {
    if (ws.room) return;
    let room, player;
    if (m.t === 'create') {
      const zone = cleanZone(m.zone);
      if (!zone) throw new Error('Draw a play zone with at least 3 points');
      if (rooms.size >= 500) throw new Error('Server is busy, try later');
      room = new Room(newCode(), zone, m.settings);
      player = room.addPlayer(m.name);
      rooms.set(room.code, room);
    } else {
      room = rooms.get(String(m.code || '').trim().toUpperCase());
      if (!room) throw new Error('No match with that code');
      player = room.addPlayer(m.name);
      room.say(`${player.name} joined`);
    }
    attach(ws, room, player, m.trackerId);
    room.touched = now;
    return broadcast(room);
  }
  if (m.t === 'resume') {
    const room = rooms.get(m.code);
    const player = room && [...room.players.values()].find(p => p.token === m.token);
    if (!player) return send(ws, { t: 'gone' });
    attach(ws, room, player, m.trackerId);
    return broadcast(room);
  }

  const room = ws.room;
  if (!room || !room.players.has(ws.playerId)) return;
  room.touched = now;
  const id = ws.playerId;
  if (m.t === 'loc') room.setLocation(id, m.lat, m.lng, m.acc, now);
  else if (m.t === 'settings') {
    if (id !== room.hostId || room.phase !== 'lobby') return;
    room.settings = cleanSettings(m.settings);
  } else if (m.t === 'start') room.start(id, m.seekerId, now);
  else if (m.t === 'catch') room.tryCatch(id, m.code, now);
  else if (m.t === 'again') {
    if (id !== room.hostId || room.phase !== 'over') return;
    room.reset();
  } else if (m.t === 'kick') {
    if (id !== room.hostId || room.phase !== 'lobby' || m.id === id) return;
    for (const c of wss.clients) if (c.playerId === m.id) { c.room = null; send(c, { t: 'gone' }); }
    room.removePlayer(m.id, now);
  } else if (m.t === 'leave') {
    room.removePlayer(id, now);
    ws.room = null;
    send(ws, { t: 'gone' });
    if (!room.players.size) rooms.delete(room.code);
  } else return;
  if (m.t !== 'loc') broadcast(room); // location updates go out on the 1s tick
}

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('message', raw => {
    try { handle(ws, JSON.parse(raw)); }
    catch (e) { send(ws, { t: 'error', msg: e.message }); }
  });
  ws.on('close', () => {
    const p = ws.room?.players.get(ws.playerId);
    if (p) p.online = false;
  });
  ws.on('error', () => {});
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.touched > 2 * 3600000) { rooms.delete(code); continue; }
    room.tick(now);
    broadcast(room);
  }
}, 1000);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`Manhunt running on http://localhost:${PORT}`));
