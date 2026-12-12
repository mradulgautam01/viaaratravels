const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('lead API validation, authorization and lifecycle', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viaara-leads-test-'));
  const filename = path.join(dir, 'test.sqlite');

  process.env.DB_CLIENT = 'sqlite';
  process.env.SQLITE_PATH = filename;
  process.env.RATE_LIMIT_MAX = '10000';

  const root = path.resolve(__dirname, '..');
  const migration = spawnSync(process.execPath, ['db/migrate.js'], {
    cwd: root,
    env: process.env,
    encoding: 'utf8'
  });
  assert.equal(migration.status, 0, migration.stderr);

  const db = require('../db/db');
  const express = require('express');
  const app = express();

  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { isAdmin: req.headers['x-test-admin'] === 'yes' };
    next();
  });
  app.use('/api/leads', require('../routes/leads'));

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
      headers: {
        ...(admin ? { 'x-test-admin': 'yes' } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    return {
      status: response.status,
      body: await response.json().catch(() => null)
    };
  }

  // Public submission should work without an admin session.
  const submission = await request('/api/leads', 'POST', {
    name: 'Test Traveler',
    phone: '9999999999',
    email: 'traveler@example.com',
    trip: 'Manali',
    message: 'Interested in the next departure'
  });

  assert.equal(submission.status, 201);

  // Public submissions must validate required fields and formats.
  assert.equal(
    (await request('/api/leads', 'POST', {
      phone: '9999999999'
    })).status,
    400
  );

  assert.equal(
    (await request('/api/leads', 'POST', {
      name: 'Test Traveler',
      phone: 'invalid'
    })).status,
    400
  );

  assert.equal(
    (await request('/api/leads', 'POST', {
      name: 'Test Traveler',
      phone: '9999999999',
      email: 'not-an-email'
    })).status,
    400
  );

  // Lead management and count endpoints require admin authorization.
  assert.equal((await request('/api/leads')).status, 401);
  assert.equal((await request('/api/leads/count/new')).status, 401);
  assert.equal((await request('/api/leads/1', 'PUT', { status: 'Contacted' })).status, 401);

  // Leads cannot be deleted by anyone: the route does not exist, so an
  // unauthenticated caller gets 404 rather than the 401 an admin-gated route
  // would return.
  assert.equal((await request('/api/leads/1', 'DELETE')).status, 404);

  // Admin can list leads and retrieve the New count.
  const listing = await request('/api/leads', 'GET', undefined, true);
  assert.equal(listing.status, 200);
  assert.ok(Array.isArray(listing.body));

  const lead = listing.body.find(item => item.name === 'Test Traveler');
  assert.ok(lead, 'submitted lead should appear in admin list');

  const count = await request('/api/leads/count/new', 'GET', undefined, true);
  assert.equal(count.status, 200);
  assert.ok(Number(count.body.count) >= 1);

  // Valid status changes should work; invalid status values should fail.
  assert.equal(
    (await request(`/api/leads/${lead.id}`, 'PUT', { status: 'Contacted' }, true)).status,
    200
  );

  assert.equal(
    (await request(`/api/leads/${lead.id}`, 'PUT', { status: 'Booked' }, true)).status,
    400
  );

  assert.equal(
    (await request(`/api/leads/${lead.id}`, 'PUT', { status: 'Closed', name: 'Changed' }, true)).status,
    400
  );

  // Not even an admin session can delete a lead.
  assert.equal(
    (await request(`/api/leads/${lead.id}`, 'DELETE', undefined, true)).status,
    404
  );

  // The lead is still on file after that attempt.
  const remaining = await request('/api/leads', 'GET', undefined, true);
  assert.equal(remaining.body.some(item => Number(item.id) === Number(lead.id)), true);

  // ── CSV export ──────────────────────────────────────────────
  // The export runs off the same rule the admin table filters with, so these
  // also cover public/lead-filters.js.
  const { leadDateIST } = require('../public/lead-filters');

  async function exportCsv(query = '', admin = true) {
    const response = await fetch(base + '/api/leads/export.csv' + query, {
      headers: admin ? { 'x-test-admin': 'yes' } : {}
    });
    // response.text() decodes with TextDecoder, which strips a leading BOM.
    // Read the bytes so the BOM can actually be asserted.
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      headers: response.headers,
      bytes,
      text: bytes.toString('utf8')
    };
  }

  // Exporting the lead list requires an admin session.
  assert.equal((await exportCsv('', false)).status, 401);

  // A submission whose fields would misbehave in a spreadsheet.
  assert.equal((await request('/api/leads', 'POST', {
    name: '=1+1',
    phone: '+919999999999',
    email: 'formula@example.com',
    trip: 'Spiti Valley',
    message: 'Line one, with "quotes" and a comma'
  })).status, 201);

  const dump = await exportCsv();
  assert.equal(dump.status, 200);
  assert.match(dump.headers.get('content-type'), /text\/csv/);
  assert.match(
    dump.headers.get('content-disposition'),
    /attachment; filename="viaara-leads-\d{4}-\d{2}-\d{2}\.csv"/
  );

  // Leading BOM, without which Excel reads the file as the system codepage and
  // mangles the rupee sign and the en-dashes in trip titles.
  assert.deepEqual([...dump.bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(dump.text.charCodeAt(0), 0xfeff);
  assert.match(
    dump.text,
    /^\uFEFF"Date","Name","Phone","Email","Trip","Itinerary ID","Status","Message"/
  );

  // Excel would execute a cell starting with '=' when the admin opens the
  // file, and the lead form is public, so the value is neutralised first.
  assert.ok(dump.text.includes('"\'=1+1"'), 'formula value should be prefixed');

  // Same guard keeps the leading + on a phone number instead of Excel
  // reading it as a number and dropping it.
  assert.ok(dump.text.includes('"\'+919999999999"'), 'phone should keep its +');

  // Quotes are doubled and the comma survives inside the quoted cell.
  assert.ok(dump.text.includes('"Line one, with ""quotes"" and a comma"'));

  // A filtered export says so in the filename, so two downloads in the same
  // folder are not mistaken for each other.
  const filtered = await exportCsv('?status=Closed');
  assert.equal(filtered.status, 200);
  assert.match(filtered.headers.get('content-disposition'), /viaara-leads-filtered-/);

  // Date bounds are India-time calendar days and are inclusive.
  const today = leadDateIST({ created_at: new Date().toISOString() });
  const todays = await exportCsv('?from=' + today + '&to=' + today);
  assert.ok(Number(todays.headers.get('x-lead-count')) >= 1);

  // A range with nothing in it still returns a valid file: header row only.
  const empty = await exportCsv('?from=1999-01-01&to=1999-01-02');
  assert.equal(Number(empty.headers.get('x-lead-count')), 0);
  assert.equal(empty.text.trim().split('\r\n').length, 1);

  // Unrecognised filter values are ignored rather than matching nothing, so a
  // tampered query cannot make the export look empty.
  const bogus = await exportCsv('?status=Nonsense&from=not-a-date');
  assert.equal(
    bogus.headers.get('x-lead-count'),
    dump.headers.get('x-lead-count')
  );
});
