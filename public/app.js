const $ = id => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
const esc = s => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

let ws, state = null, session = JSON.parse(store.get('manhunt') || 'null');
let myPos = null, gpsError = '', lastSent = 0;

function show(name) {
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== name;
}
function toast(msg) {
  const d = document.createElement('div');
  d.textContent = msg;
  $('toast').append(d);
  setTimeout(() => d.remove(), 3500);
}

// A private ID for this phone, so the tracking app only has to be set up once.
let trackerId = store.get('manhuntTracker');
if (!/^mh[a-z0-9]{16}$/.test(trackerId)) {
  trackerId = 'mh' + [...crypto.getRandomValues(new Uint8Array(16))].map(n => (n % 36).toString(36)).join('');
  store.set('manhuntTracker', trackerId);
}

// ---------- connection ----------
function send(data) {
  if (ws?.readyState === 1) { ws.send(JSON.stringify(data)); return true; }
  toast('Reconnecting, try again in a second');
  return false;
}
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
  ws.onopen = () => {
    if (session) send({ t: 'resume', ...session, trackerId });
    lastSent = 0;
    sendLocation();
  };
  ws.onclose = () => setTimeout(connect, 1500);
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.t === 'joined') {
      session = { code: m.code, token: m.token };
      store.set('manhunt', JSON.stringify(session));
      lastSent = 0;
      sendLocation();
    } else if (m.t === 'state') render(m);
    else if (m.t === 'event') { toast(m.msg); if (m.msg === 'Ping!') navigator.vibrate?.(200); }
    else if (m.t === 'error') toast(m.msg);
    else if (m.t === 'gone') goHome();
  };
}
function goHome() {
  session = null; state = null;
  store.set('manhunt', null);
  document.querySelectorAll('dialog').forEach(d => d.close());
  fitted = false;
  show('home');
}

// ---------- GPS + keeping the screen on ----------
function startGps() {
  if (!navigator.geolocation) { gpsError = 'This browser has no GPS support'; return; }
  navigator.geolocation.watchPosition(
    p => {
      gpsError = '';
      myPos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy };
      sendLocation();
      drawMe();
    },
    e => { gpsError = e.code === 1 ? 'Location is blocked. Allow it in your browser settings, then reload.' : 'Looking for GPS…'; },
    { enableHighAccuracy: true, maximumAge: 2000 },
  );
}
function sendLocation() {
  if (document.hidden || !session || !myPos || ws?.readyState !== 1 || Date.now() - lastSent < 1500) return;
  lastSent = Date.now();
  ws.send(JSON.stringify({ t: 'loc', ...myPos }));
}
setInterval(sendLocation, 3000); // still report when standing still

let wakeLock = null;
async function keepAwake() {
  try { if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) myPos = null; // don't send an old position when we come back
  else if (session) keepAwake();
});

// ---------- maps ----------
function makeMap(id) {
  const map = L.map(id, { zoomControl: false }).setView([39.8, -86.15], 4);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
  return map;
}

let drawMap, points = [], drawLayer, located = false;
function openDraw() {
  show('draw');
  if (!drawMap) {
    drawMap = makeMap('drawMap');
    drawLayer = L.layerGroup().addTo(drawMap);
    drawMap.on('click', e => { points.push([e.latlng.lat, e.latlng.lng]); redrawZone(); });
  }
  drawMap.invalidateSize();
  locateDraw();
}
function locateDraw() {
  if (located || !drawMap || $('draw').hidden) return;
  if (!myPos) return void setTimeout(locateDraw, 1000);
  located = true;
  if (!points.length) drawMap.setView([myPos.lat, myPos.lng], 17);
  L.circleMarker([myPos.lat, myPos.lng], { radius: 8, color: '#fff', fillColor: '#2f81f7', fillOpacity: 1 }).addTo(drawMap);
}
function redrawZone() {
  drawLayer.clearLayers();
  const poly = L.polygon(points, { color: '#ffb020', weight: 3 }).addTo(drawLayer);
  points.forEach((p, i) => {
    const m = L.marker(p, { draggable: true, icon: L.divIcon({ className: 'corner', iconSize: [18, 18] }) }).addTo(drawLayer);
    m.on('drag', () => { const ll = m.getLatLng(); points[i] = [ll.lat, ll.lng]; poly.setLatLngs(points); });
  });
}
function crosses(pts) {
  const side = (a, b, c) => Math.sign((b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]));
  const n = pts.length;
  for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
    if (i === 0 && j === n - 1) continue;
    const a = pts[i], b = pts[i + 1], c = pts[j], d = pts[(j + 1) % n];
    if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return true;
  }
  return false;
}

// ---------- settings forms ----------
const FIELDS = [
  ['matchMin', 'Hunt length (minutes)', 20],
  ['headstartSec', 'Headstart (seconds)', 60],
  ['pingSec', 'Ping every (seconds)', 60],
  ['graceSec', 'Seconds allowed outside the zone', 5],
];
function buildSettings(box, onChange) {
  for (const [key, label, def] of FIELDS) {
    const l = document.createElement('label');
    l.textContent = label;
    const i = Object.assign(document.createElement('input'), { type: 'number', inputMode: 'numeric', value: def, min: 0 });
    i.dataset.key = key;
    l.append(i); box.append(l);
  }
  const l = document.createElement('label');
  l.textContent = 'First seeker';
  const s = document.createElement('select');
  s.dataset.key = 'seekerMode';
  s.add(new Option('Random', 'random'));
  s.add(new Option('Creator picks', 'choose'));
  l.append(s); box.append(l);
  if (onChange) box.addEventListener('change', () => onChange(readSettings(box)));
}
const readSettings = box => Object.fromEntries(
  [...box.querySelectorAll('[data-key]')].filter(e => e.value !== '').map(e => [e.dataset.key, e.value]));

// ---------- rendering ----------
let gameMap, zoneLayer, peopleLayer, meMarker, fitted = false, chosenSeeker = null;

function render(s) {
  const prev = state?.phase;
  state = s;
  keepAwake();
  for (const b of document.querySelectorAll('.openTracker')) b.classList.toggle('on', s.me.tracking);
  for (const t of document.querySelectorAll('.trackStatus')) t.textContent = s.me.tracking ? 'connected ✓' : 'set up';
  const host = s.hostId === s.me.id;
  if (s.phase === 'lobby') {
    if ($('overDialog').open) $('overDialog').close();
    fitted = false;
    show('lobby');
    return renderLobby(s, host);
  }
  show('game');
  if (!gameMap) {
    gameMap = makeMap('gameMap');
    zoneLayer = L.layerGroup().addTo(gameMap);
    peopleLayer = L.layerGroup().addTo(gameMap);
  }
  if (!fitted) {
    fitted = true;
    gameMap.invalidateSize();
    zoneLayer.clearLayers();
    const poly = L.polygon(s.zone, { color: '#ffb020', weight: 3, fillOpacity: 0.05 }).addTo(zoneLayer);
    gameMap.fitBounds(poly.getBounds(), { padding: [20, 20] });
  }
  peopleLayer.clearLayers();
  for (const p of s.seekers) dot(p, '#ff4d5e', p.name + (p.age > 15000 ? ` (lost signal ${Math.round(p.age / 1000)}s)` : ''));
  for (const p of s.pings) dot(p, '#37d67a', `${p.name} · ${Math.round(p.age / 1000)}s ago`);
  drawMe();

  const seeker = s.me.role === 'seeker';
  $('role').textContent = seeker ? 'SEEKER' : 'RUNNER';
  $('role').className = s.me.role;
  $('timer').textContent = clock(s.msLeft);
  const runners = s.players.filter(p => p.role === 'runner').length;
  $('sub').textContent = gpsError || (s.phase === 'headstart'
    ? (seeker ? 'Stay put until the timer hits zero' : 'Headstart! Run!')
    : `${runners} runner${runners === 1 ? '' : 's'} left` + (seeker ? ` · next ping ${clock(s.msToPing)}` : ''));
  $('warning').hidden = !s.me.outside;
  $('showCode').hidden = seeker;
  $('enterCode').hidden = !seeker;
  $('enterCode').disabled = s.phase !== 'hunt';
  $('myCode').textContent = s.me.catchCode;
  if (seeker && $('codeDialog').open) $('codeDialog').close();

  if (s.phase === 'over') {
    document.querySelectorAll('#codeDialog, #catchDialog').forEach(d => d.close());
    $('result').textContent = s.winner === 'seekers' ? 'Seekers win!' : 'Runners win!';
    const left = s.players.filter(p => p.role === 'runner').map(p => p.name);
    $('survivors').textContent = left.length ? 'Never caught: ' + left.join(', ') : 'Everyone got caught.';
    $('again').hidden = !host;
    if (!$('overDialog').open) $('overDialog').showModal();
  } else if (prev === 'over') $('overDialog').close();
}

function dot(p, color, label) {
  L.circleMarker([p.lat, p.lng], { radius: 9, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 })
    .bindTooltip(esc(label), { permanent: true, direction: 'top', offset: [0, -8] })
    .addTo(peopleLayer);
}
function drawMe() {
  if (!gameMap || !myPos) return;
  if (!meMarker) meMarker = L.circleMarker([0, 0], { radius: 9, color: '#fff', weight: 3, fillColor: '#2f81f7', fillOpacity: 1 })
    .bindTooltip('You', { permanent: true, direction: 'bottom', offset: [0, 8] }).addTo(gameMap);
  meMarker.setLatLng([myPos.lat, myPos.lng]);
}
const clock = ms => {
  const s = Math.ceil((ms || 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

let rosterKey = '';
function renderLobby(s, host) {
  const cfg = s.settings, choose = cfg.seekerMode === 'choose';
  $('code').textContent = s.code;
  $('gps').textContent = gpsError || (myPos ? `GPS ready (accurate to about ${Math.round(myPos.acc)} m)` : 'Looking for GPS…');
  $('summary').textContent = `${cfg.matchMin} min hunt · ${cfg.headstartSec}s headstart · ping every ${cfg.pingSec}s · ${cfg.graceSec}s outside allowed · ${choose ? 'creator picks the seeker' : 'random seeker'}`;
  $('start').hidden = !host;
  $('hostSettings').hidden = !host;
  $('waiting').hidden = host;
  if (!s.players.some(p => p.id === chosenSeeker)) chosenSeeker = null;
  if (!$('lobbySettings').contains(document.activeElement))
    for (const e of $('lobbySettings').querySelectorAll('[data-key]')) e.value = cfg[e.dataset.key];

  // Only rebuild the list when it changes, so taps aren't lost to the 1s refresh.
  const key = JSON.stringify([s.players, host, choose, chosenSeeker, s.hostId]);
  if (key === rosterKey && $('roster').children.length) return;
  rosterKey = key;
  $('roster').replaceChildren(...s.players.map(p => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = p.name + (p.id === s.me.id ? ' (you)' : '') + (p.id === s.hostId ? ' ★' : '');
    const status = document.createElement('small');
    status.textContent = !p.online && !p.tracking ? 'offline' : !p.hasGps ? 'no GPS yet' : !p.inZone ? 'outside zone' : p.tracking ? 'ready · locked OK' : 'ready';
    li.append(name, status);
    if (host && choose) li.append(button(chosenSeeker === p.id ? 'Seeker ✓' : 'Make seeker',
      () => { chosenSeeker = p.id; renderLobby(state, true); }, chosenSeeker === p.id ? 'primary' : ''));
    if (host && p.id !== s.me.id) li.append(button('✕', () => send({ t: 'kick', id: p.id })));
    return li;
  }));
}
function button(text, onclick, className = '') {
  return Object.assign(document.createElement('button'), { textContent: text, onclick, className });
}

// ---------- buttons ----------
function username() {
  const n = $('name').value.trim();
  if (!n) { toast('Enter a username first'); $('name').focus(); return null; }
  store.set('manhuntName', n);
  return n;
}
$('name').value = store.get('manhuntName') || '';
$('goCreate').onclick = () => { if (username()) openDraw(); };
$('goJoin').onclick = () => {
  const name = username(), code = $('joinCode').value.trim();
  if (!name) return;
  if (code.length !== 5) return toast('The match code is 5 characters');
  send({ t: 'join', name, code, trackerId });
};
$('back').onclick = () => show('home');
$('undo').onclick = () => { points.pop(); redrawZone(); };
$('clear').onclick = () => { points = []; redrawZone(); };
$('zoneDone').onclick = () => {
  if (points.length < 3) return toast('Drop at least 3 corners');
  if (crosses(points)) return toast("The edges can't cross. Add corners in order around the zone.");
  show('setup');
};
$('backDraw').onclick = openDraw;
$('createMatch').onclick = () => send({ t: 'create', trackerId, name: username(), zone: points, settings: readSettings($('newSettings')) });
$('start').onclick = () => send({ t: 'start', seekerId: chosenSeeker });
$('again').onclick = () => send({ t: 'again' });
$('centre').onclick = () => myPos && gameMap.setView([myPos.lat, myPos.lng], 18);
$('showCode').onclick = () => $('codeDialog').showModal();
$('enterCode').onclick = () => { $('catchInput').value = ''; $('catchDialog').showModal(); };
$('catchCancel').onclick = () => $('catchDialog').close();
$('catchForm').onsubmit = e => {
  e.preventDefault();
  if (send({ t: 'catch', code: $('catchInput').value })) $('catchDialog').close();
};
$('overDialog').oncancel = e => e.preventDefault();
document.querySelectorAll('.leave').forEach(b => b.onclick = () => {
  if (confirm('Leave this match?') && send({ t: 'leave' })) goHome();
});

const trackUrl = `${location.origin}/track`;
$('trackUrl').textContent = trackUrl;
$('trackId').textContent = trackerId;
$('setupLink').href = 'org.traccar.client://config?' + new URLSearchParams({
  url: trackUrl, id: trackerId, accuracy: 'high', distance: 0, interval: 5, heartbeat: 60, stop_detection: false,
});
document.querySelectorAll('.openTracker').forEach(b => b.onclick = () => $('trackerDialog').showModal());

buildSettings($('newSettings'));
buildSettings($('lobbySettings'), settings => send({ t: 'settings', settings }));
startGps();
connect();
