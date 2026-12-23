// All the game rules. No networking in here, so it can be tested on its own.
const crypto = require('crypto');

const LIMITS = {
  matchMin: [1, 180, 20],   // [lowest, highest, default] minutes of hunting
  headstartSec: [0, 900, 60],
  pingSec: [10, 600, 60],
  graceSec: [0, 60, 5],     // time allowed outside the zone
};
const MAX_PLAYERS = 40;

function cleanSettings(s = {}) {
  const out = {};
  for (const [key, [lo, hi, def]] of Object.entries(LIMITS)) {
    const n = Number(s[key] ?? def);
    out[key] = Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : def;
  }
  out.seekerMode = s.seekerMode === 'choose' ? 'choose' : 'random';
  return out;
}

const validPoint = (lat, lng) =>
  Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

function cleanZone(zone) {
  if (!Array.isArray(zone) || zone.length < 3 || zone.length > 100) return null;
  if (!zone.every(p => Array.isArray(p) && validPoint(p[0], p[1]))) return null;
  return zone.map(p => [p[0], p[1]]);
}

function inZone(lat, lng, zone) {
  let inside = false;
  for (let i = 0, j = zone.length - 1; i < zone.length; j = i++) {
    const [ay, ax] = zone[i], [by, bx] = zone[j];
    if ((ay > lat) !== (by > lat) && lng < ((bx - ax) * (lat - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

// Distance in metres from a point to the closest edge of the zone.
function edgeDistance(lat, lng, zone) {
  const my = 111320, mx = 111320 * Math.cos((lat * Math.PI) / 180);
  let best = Infinity;
  for (let i = 0, j = zone.length - 1; i < zone.length; j = i++) {
    const ax = (zone[j][1] - lng) * mx, ay = (zone[j][0] - lat) * my;
    const bx = (zone[i][1] - lng) * mx, by = (zone[i][0] - lat) * my;
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

// Heartbeats from a phone that is standing still can be a minute apart.
const tracking = (p, now) => !!p.trackerAt && now - p.trackerAt < 90000;

class Room {
  constructor(code, zone, settings) {
    this.code = code;
    this.zone = zone;
    this.settings = cleanSettings(settings);
    this.players = new Map(); // id -> player
    this.phase = 'lobby';     // lobby | headstart | hunt | over
    this.hostId = null;
    this.events = [];
    this.pings = [];
    this.touched = 0;
  }

  addPlayer(name) {
    if (this.phase !== 'lobby') throw new Error('That match already started');
    if (this.players.size >= MAX_PLAYERS) throw new Error('That match is full');
    name = String(name || '').trim().slice(0, 16);
    if (!name) throw new Error('Enter a username');
    if ([...this.players.values()].some(p => p.name.toLowerCase() === name.toLowerCase()))
      throw new Error('Someone already has that username');
    const player = {
      id: crypto.randomUUID(), token: crypto.randomUUID(), name, role: 'runner',
      loc: null, trackerId: null, trackerAt: 0, catchCode: null, outsideSince: null, online: true, lastTry: 0,
    };
    this.players.set(player.id, player);
    this.hostId ??= player.id;
    return player;
  }

  removePlayer(id, now) {
    const p = this.players.get(id);
    if (!p) return;
    this.players.delete(id);
    this.pings = this.pings.filter(x => x.id !== id);
    if (this.hostId === id) this.hostId = this.players.keys().next().value ?? null;
    this.say(`${p.name} left`);
    this.checkOver(now);
  }

  say(msg) { this.events.push(msg); }
  list(role) { return [...this.players.values()].filter(p => p.role === role); }

  start(byId, seekerId, now) {
    if (byId !== this.hostId) throw new Error('Only the creator can start');
    if (this.phase !== 'lobby') throw new Error('Already started');
    const all = [...this.players.values()];
    if (all.length < 2) throw new Error('You need at least 2 players');
    const noGps = all.filter(p => !p.loc);
    if (noGps.length) throw new Error('Waiting for GPS from: ' + noGps.map(p => p.name).join(', '));
    const outside = all.filter(p => !inZone(p.loc.lat, p.loc.lng, this.zone));
    if (outside.length) throw new Error('Outside the play zone: ' + outside.map(p => p.name).join(', '));
    let seeker;
    if (this.settings.seekerMode === 'choose') {
      seeker = this.players.get(seekerId);
      if (!seeker) throw new Error('Pick who the seeker is');
    } else seeker = all[crypto.randomInt(all.length)];

    const used = new Set();
    for (const p of all) {
      let c;
      do c = String(crypto.randomInt(10000)).padStart(4, '0'); while (used.has(c));
      used.add(c);
      Object.assign(p, { catchCode: c, outsideSince: null, role: p === seeker ? 'seeker' : 'runner' });
    }
    this.pings = [];
    this.winner = null;
    this.phase = 'headstart';
    this.phaseEnds = now + this.settings.headstartSec * 1000;
    this.say(`${seeker.name} is the seeker. Runners, go!`);
    this.tick(now);
  }

  // Fixes from the background tracking app. These keep working while the phone is locked.
  trackerLocation(id, lat, lng, acc, now) {
    const p = this.players.get(id);
    if (!p || !validPoint(lat, lng)) return;
    p.trackerAt = now;
    this.setLocation(id, lat, lng, acc, now, true);
  }

  setLocation(id, lat, lng, acc, now, fromTracker = false) {
    const p = this.players.get(id);
    if (!p || !validPoint(lat, lng)) return;
    // While the tracking app is reporting, ignore the web page so an old fix can't overwrite it.
    if (!fromTracker && p.trackerAt && now - p.trackerAt < 15000) return;
    acc = Number.isFinite(acc) && acc >= 0 ? acc : 50;
    p.loc = { lat, lng, acc, at: now };
    if (this.phase !== 'headstart' && this.phase !== 'hunt') return;
    if (p.role !== 'runner' || acc > 100) return; // too vague to judge the boundary
    // GPS wobbles, so only count it when clearly past the edge.
    const out = !inZone(lat, lng, this.zone) && edgeDistance(lat, lng, this.zone) > Math.min(acc, 30);
    p.outsideSince = out ? (p.outsideSince ?? now) : null;
    this.tick(now);
  }

  makeSeeker(p, why, now) {
    p.role = 'seeker';
    p.outsideSince = null;
    this.pings = this.pings.filter(x => x.id !== p.id);
    this.say(`${p.name} ${why} and is now a seeker`);
    this.checkOver(now);
  }

  tryCatch(seekerId, code, now) {
    const s = this.players.get(seekerId);
    if (!s || s.role !== 'seeker') throw new Error('Only seekers can catch');
    if (this.phase !== 'hunt') throw new Error("The hunt hasn't started yet");
    if (now - s.lastTry < 2000) throw new Error('Wait a second and try again');
    s.lastTry = now;
    const target = this.list('runner').find(p => p.catchCode === String(code).trim());
    if (!target) throw new Error('No runner has that code');
    this.makeSeeker(target, `was caught by ${s.name}`, now);
  }

  checkOver(now) {
    if (this.phase !== 'headstart' && this.phase !== 'hunt') return;
    if (!this.list('runner').length) this.end('seekers', now);
    else if (!this.list('seeker').length) this.end('runners', now);
  }

  end(winner, now) {
    this.phase = 'over';
    this.winner = winner;
    this.phaseEnds = now;
    this.say(winner === 'seekers' ? 'Seekers win!' : 'Runners win!');
  }

  tick(now) {
    if (this.phase !== 'headstart' && this.phase !== 'hunt') return;
    for (const p of this.list('runner')) {
      if (p.outsideSince !== null && now - p.outsideSince >= this.settings.graceSec * 1000)
        this.makeSeeker(p, 'left the play zone', now);
    }
    if (this.phase === 'headstart' && now >= this.phaseEnds) {
      this.phase = 'hunt';
      this.phaseEnds += this.settings.matchMin * 60000;
      this.nextPing = now + this.settings.pingSec * 1000;
      this.say('Seekers released!');
    }
    if (this.phase === 'hunt' && now >= this.phaseEnds) this.end('runners', now);
    else if (this.phase === 'hunt' && now >= this.nextPing) {
      this.nextPing = now + this.settings.pingSec * 1000;
      this.pings = this.list('runner').filter(p => p.loc)
        .map(p => ({ id: p.id, name: p.name, lat: p.loc.lat, lng: p.loc.lng, at: p.loc.at }));
      this.say('Ping!');
    }
  }

  reset() {
    this.phase = 'lobby';
    this.pings = [];
    this.winner = null;
    for (const p of this.players.values()) Object.assign(p, { role: 'runner', catchCode: null, outsideSince: null });
  }

  // What ONE player is allowed to know. Hidden runner positions never leave the server.
  view(id, now) {
    const me = this.players.get(id);
    const live = this.phase === 'headstart' || this.phase === 'hunt';
    return {
      t: 'state', code: this.code, phase: this.phase, zone: this.zone, settings: this.settings,
      hostId: this.hostId, winner: this.winner ?? null,
      msLeft: live ? Math.max(0, this.phaseEnds - now) : 0,
      msToPing: this.phase === 'hunt' ? Math.max(0, this.nextPing - now) : null,
      me: { id, name: me.name, role: me.role, catchCode: me.catchCode,
            outside: me.outsideSince !== null, tracking: tracking(me, now) },
      players: [...this.players.values()].map(p => ({
        id: p.id, name: p.name, role: p.role, online: p.online,
        hasGps: !!p.loc,
        tracking: tracking(p, now),
        inZone: !!p.loc && inZone(p.loc.lat, p.loc.lng, this.zone),
      })),
      // Seekers are visible to everyone, live.
      seekers: live ? this.list('seeker').filter(p => p.loc && p.id !== id)
        .map(p => ({ id: p.id, name: p.name, lat: p.loc.lat, lng: p.loc.lng, age: now - p.loc.at })) : [],
      pings: live && me.role === 'seeker'
        ? this.pings.map(x => ({ id: x.id, name: x.name, lat: x.lat, lng: x.lng, age: now - x.at })) : [],
    };
  }
}

module.exports = { Room, cleanSettings, cleanZone, inZone, edgeDistance };
