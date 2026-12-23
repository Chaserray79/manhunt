const assert = require('assert');
const { Room, cleanZone } = require('./game');

const zone = cleanZone([[40, -86], [40, -85.99], [40.01, -85.99], [40.01, -86]]);
const inside = [40.005, -85.995], outside = [40.02, -85.995];
function setup(settings) {
  const r = new Room('TEST1', zone, settings);
  const [a, b, c] = ['Ann', 'Ben', 'Cat'].map(n => r.addPlayer(n));
  for (const p of [a, b, c]) r.setLocation(p.id, ...inside, 10, 0);
  return { r, a, b, c };
}

// chosen seeker, headstart, pings, catching, seekers winning
let { r, a, b, c } = setup({ seekerMode: 'choose', headstartSec: 30, pingSec: 20, matchMin: 5 });
assert.throws(() => r.start(b.id, b.id, 0), /creator/);
r.start(a.id, a.id, 0);
assert.equal(r.view(b.id, 1).seekers.length, 1, 'runners see the seeker');
assert.throws(() => r.tryCatch(a.id, b.catchCode, 5000), /hasn't started/);
r.tick(30000);
assert.equal(r.phase, 'hunt');
assert.equal(r.view(a.id, 30000).pings.length, 0, 'no ping before the timer');
r.tick(50000);
assert.equal(r.view(a.id, 50000).pings.length, 2);
assert.equal(r.view(b.id, 50000).pings.length, 0, 'runners get no pings');
r.setLocation(b.id, 40.006, -85.995, 10, 55000);
assert.equal(r.view(a.id, 55000).pings.find(p => p.name === 'Ben').lat, inside[0], 'ping stays frozen');
r.tryCatch(a.id, b.catchCode, 60000);
assert.equal(b.role, 'seeker');
r.tryCatch(b.id, c.catchCode, 65000);
assert.equal(r.winner, 'seekers');

// leaving the zone, grace period, runners winning
({ r, a, b, c } = setup({ seekerMode: 'choose', headstartSec: 0, graceSec: 5, matchMin: 1 }));
r.start(a.id, a.id, 0);
r.setLocation(b.id, ...outside, 10, 1000);
r.tick(3000);
assert.equal(b.role, 'runner');
r.setLocation(b.id, ...inside, 10, 4000);
r.tick(20000);
assert.equal(b.role, 'runner', 'came back in time');
r.setLocation(b.id, ...outside, 500, 21000);
r.tick(30000);
assert.equal(b.role, 'runner', 'bad GPS is ignored');
r.setLocation(b.id, ...outside, 10, 31000);
r.tick(36000);
assert.equal(b.role, 'seeker');
r.tick(60000);
assert.equal(r.winner, 'runners');
r.reset();
assert.equal(r.phase, 'lobby');

// random seeker, start checks
({ r, a } = setup({}));
r.players.get(a.id).loc = null;
assert.throws(() => r.start(a.id, null, 0), /GPS/);
r.setLocation(a.id, ...outside, 10, 0);
assert.throws(() => r.start(a.id, null, 0), /Outside/);
r.setLocation(a.id, ...inside, 10, 0);
r.start(a.id, null, 0);
assert.equal(r.list('seeker').length, 1);
// background tracker: works for start checks, leaving the zone, and beats stale web fixes
({ r, a, b, c } = setup({ seekerMode: 'choose', headstartSec: 0, graceSec: 5 }));
r.start(a.id, a.id, 0);
r.trackerLocation(b.id, ...outside, 10, 20000);
r.setLocation(b.id, ...inside, 10, 22000);
assert.equal(b.loc.lat, outside[0]);
r.tick(26000);
assert.equal(b.role, 'seeker');
assert.equal(r.view(c.id, 26000).players.find(p => p.name === 'Ben').tracking, true);
console.log('All rule tests passed');
