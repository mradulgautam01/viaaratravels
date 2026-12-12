const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('homepage specials shelf positions', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viaara-specials-test-'));
  const filename = path.join(dir, 'test.sqlite');
  process.env.DB_CLIENT =
    process.env.TEST_DB_CLIENT === 'postgres' ? 'postgres' : 'sqlite';
  process.env.SQLITE_PATH = filename;
  // lib/auth.js builds the rate limiter at import time, so this must be set
  // before the routes below are required or the production limit applies.
  process.env.RATE_LIMIT_MAX = '10000';

  const root = path.resolve(__dirname, '..');
  for (const script of ['db/migrate.js', 'db/migrate_trip_cols.js']) {
    const result = spawnSync(process.execPath, [script], { cwd: root, env: process.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const db = require('../db/db');
  await require('../db/migrate_bookings')();

  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { isAdmin: req.headers['x-test-admin'] === 'yes' };
    next();
  });
  app.use('/api/trips', require('../routes/trips'));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.destroy();
    for (const suffix of ['', '-wal', '-shm']) {
      const file = filename + suffix;
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(dir);
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(url, method = 'GET', body, admin = false) {
    const response = await fetch(base + url, {
      method,
      headers: { ...(admin ? { 'x-test-admin': 'yes' } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  }

  const fixture = title => ({
    title, location: 'Manali', duration: '6D / 5N', price: '6499',
    status: 'draft', dates: []
  });
  const setPosition = (id, specialOrder) =>
    request(`/api/trips/${id}`, 'PUT', { specialOrder }, true);
  const read = async id => (await request(`/api/trips/${id}`, 'GET', undefined, true)).body;

  const alpha = (await request('/api/trips', 'POST', fixture('Alpha'), true)).body;
  const bravo = (await request('/api/trips', 'POST', fixture('Bravo'), true)).body;
  const charlie = (await request('/api/trips', 'POST', fixture('Charlie'), true)).body;

  // A new trip never arrives on the shelf, even if the body asks for it.
  assert.equal(alpha.specialOrder, null);
  assert.equal(alpha.special, false);
  const sneaky = await request(
    '/api/trips', 'POST', { ...fixture('Sneaky'), special: true, specialOrder: 2 }, true
  );
  assert.equal(sneaky.status, 201);
  assert.equal(sneaky.body.specialOrder, null);
  assert.equal(sneaky.body.special, false);

  // Assigning a free position puts the trip on the shelf; `special` is derived.
  assert.equal((await setPosition(alpha.id, 1)).status, 200);
  let saved = await read(alpha.id);
  assert.equal(saved.specialOrder, 1);
  assert.equal(saved.special, true);

  // Taking an occupied position swaps: the occupant inherits the incoming
  // trip's old position, which is null when it came from off the shelf.
  assert.equal((await setPosition(bravo.id, 1)).status, 200);
  assert.equal((await read(bravo.id)).specialOrder, 1);
  assert.equal((await read(alpha.id)).specialOrder, null);
  assert.equal((await read(alpha.id)).special, false);

  // A swap between two trips already on the shelf exchanges their positions.
  assert.equal((await setPosition(charlie.id, 2)).status, 200);
  assert.equal((await setPosition(bravo.id, 2)).status, 200);
  assert.equal((await read(bravo.id)).specialOrder, 2);
  assert.equal((await read(charlie.id)).specialOrder, 1);

  // Re-picking the position a trip already holds is a no-op, not a self-swap.
  assert.equal((await setPosition(bravo.id, 2)).status, 200);
  assert.equal((await read(bravo.id)).specialOrder, 2);

  // Clearing removes it from the shelf and frees the slot.
  assert.equal((await setPosition(bravo.id, null)).status, 200);
  saved = await read(bravo.id);
  assert.equal(saved.specialOrder, null);
  assert.equal(saved.special, false);

  // Out-of-range and non-integer positions are rejected.
  for (const bad of [0, 7, -1, 1.5, '2', true]) {
    const response = await setPosition(alpha.id, bad);
    assert.equal(response.status, 400, `expected 400 for specialOrder ${JSON.stringify(bad)}`);
  }
  assert.equal((await read(alpha.id)).specialOrder, null);

  // A `special` boolean echoed back by the trip form must not disturb the
  // position the picker assigned.
  assert.equal((await setPosition(alpha.id, 3)).status, 200);
  assert.equal(
    (await request(`/api/trips/${alpha.id}`, 'PUT', { special: false, price: '7999' }, true)).status,
    200
  );
  saved = await read(alpha.id);
  assert.equal(saved.specialOrder, 3);
  assert.equal(saved.special, true);
  assert.equal(saved.price, '7999');

  // The public feed carries the position so the homepage can sort by it.
  await request(`/api/trips/${alpha.id}`, 'PUT', { status: 'upcoming', dates: ['27 Nov, 2099'] }, true);
  const published = (await request('/api/trips/public')).body.find(x => x.id === alpha.id);
  assert.equal(published.specialOrder, 3);
  assert.equal(published.special, true);

  // The public feed is ordered by nearest departure and each trip's own dates
  // are sorted, so dates[0] is genuinely the next one. That order is what the
  // homepage falls back to when no trip has been given a position.
  const soon = await request(`/api/trips/${bravo.id}`, 'PUT',
    { status: 'upcoming', dates: ['20 Dec, 2099', '05 Dec, 2099'] }, true);
  assert.equal(soon.status, 200);
  const feed = (await request('/api/trips/public')).body;
  const bravoFeed = feed.find(x => x.id === bravo.id);
  assert.deepEqual(bravoFeed.dates, ['05 Dec, 2099', '20 Dec, 2099']);
  assert.ok(
    feed.findIndex(x => x.id === alpha.id) < feed.findIndex(x => x.id === bravo.id),
    'alpha departs 27 Nov 2099, bravo 05 Dec 2099 — alpha must come first'
  );
});
