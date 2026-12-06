const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('analytics API validates events and protects reporting', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viaara-analytics-test-'));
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
  app.use('/api/analytics', require('../routes/analytics'));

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
      body: await response.json()
    };
  }

  const tripId = 'analytics-test-trip';

  // Valid public view and click events.
  for (const type of ['view', 'view', 'view', 'click']) {
    const result = await request('/api/analytics', 'POST', { tripId, type });
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
  }

  // Invalid event submissions.
  for (const body of [
    {},
    { tripId: '', type: 'view' },
    { tripId: '   ', type: 'view' },
    { tripId: 123, type: 'view' },
    { tripId, type: 'invalid' },
    { tripId: 'x'.repeat(65), type: 'view' },
    { tripId, type: 123 }
  ]) {
    assert.equal(
      (await request('/api/analytics', 'POST', body)).status,
      400
    );
  }

  // Reporting endpoints require admin authorization.
  assert.equal(
    (await request(`/api/analytics/trip/${tripId}`)).status,
    401
  );
  assert.equal(
    (await request('/api/analytics/summary')).status,
    401
  );

  // Add two previous-week views to verify trend calculations.
  const now = Date.now();
  const previousWeek = now - 8 * 24 * 60 * 60 * 1000;

  await db('analytics').insert([
    {
      tripId,
      type: 'view',
      ts: previousWeek,
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    },
    {
      tripId,
      type: 'view',
      ts: previousWeek + 1000,
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    }
  ]);

  // Per-trip reporting: 3 current views, 1 click, previous views = 2.
  const tripReport = await request(
    `/api/analytics/trip/${tripId}`,
    'GET',
    undefined,
    true
  );

  assert.equal(tripReport.status, 200);
  assert.deepEqual(tripReport.body, {
    views: 3,
    clicks: 1,
    trend: '+50%'
  });

  // Summary should report the same figures.
  const summary = await request(
    '/api/analytics/summary',
    'GET',
    undefined,
    true
  );

  assert.equal(summary.status, 200);
  assert.deepEqual(summary.body[tripId], {
    views: 3,
    clicks: 1,
    trend: '+50%'
  });

  // Unknown trip IDs are currently accepted by the event API.
  const unknown = await request('/api/analytics', 'POST', {
    tripId: 'future-trip-reference',
    type: 'view'
  });
  assert.equal(unknown.status, 200);

  const { BetaAnalyticsDataClient } = require('@google-analytics/data');
  const previousPropertyId = process.env.GA4_PROPERTY_ID;
  process.env.GA4_PROPERTY_ID = 'test-property';
  t.after(() => {
    if (previousPropertyId === undefined) {
      delete process.env.GA4_PROPERTY_ID;
    } else {
      process.env.GA4_PROPERTY_ID = previousPropertyId;
    }
  });

  const reports = [];
  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args));
  t.mock.method(console, 'table', () => {});
  const metricValues = values => values.map(value => ({ value: String(value) }));
  let sourceRows = [
    ['(direct)', '(none)', 'Direct', 5],
    ['instagram', '(none)', 'Direct', 3],
    [' GOOGLE ', ' Organic ', 'Organic Search', 7],
    ['www.google.com', 'organic', 'Organic Search', 2],
    ['Instagram', 'social', 'Organic Social', 4],
    ['l.instagram.com', 'referral', 'Referral', 3],
    ['fb.com', 'referral', 'Organic Social', 6],
    ['lnkd.in', 'referral', 'Organic Social', 5],
    ['youtu.be', 'referral', 'Organic Video', 4],
    ['wa.me', 'social', 'Organic Social', 3],
    ['chatgpt.com', 'referral', 'Referral', 8],
    ['google', 'cpc', 'Paid Search', 5],
    ['other.example', 'referral', 'Referral', 45]
  ].map(([source, medium, channel, sessions]) => ({
    dimensionValues: [source, medium, channel].map(value => ({ value })),
    metricValues: metricValues([sessions])
  }));
  t.mock.method(BetaAnalyticsDataClient.prototype, 'runReport', async options => {
    reports.push(options);
    if (options.dimensions?.length === 3 && options.dimensions[0].name === 'sessionSource') {
      return [{
        rows: sourceRows.slice(options.offset, options.offset + options.limit),
        rowCount: sourceRows.length
      }];
    }
    if (options.dimensions?.[0]?.name === 'date') {
      return [{ rows: [{
        dimensionValues: [{ value: '20261201' }],
        metricValues: metricValues([20, 10, 12])
      }] }];
    }
    if (options.dimensions) {
      return [{
        rows: [{ metricValues: metricValues([4]) }, { metricValues: metricValues([5]) }],
        rowCount: 2,
        metadata: { subjectToThresholding: false }
      }];
    }
    if (options.metrics.length === 1 && options.metrics[0].name === 'sessions') {
      return [{
        rows: [{ metricValues: metricValues([14]) }],
        metadata: { subjectToThresholding: false }
      }];
    }
    return [{ rows: [{ metricValues: metricValues([12, 10, 6, 20, 12, 0.75, 100]) }] }];
  });

  const ga4 = await request('/api/analytics/ga4?days=7', 'GET', undefined, true);
  assert.equal(ga4.status, 200);
  assert.equal(ga4.body.users, 12);
  assert.equal(ga4.body.averageEngagementTime, 10);
  assert.deepEqual(ga4.body.chart, [{
    date: '2026-12-01', pageViews: 20, activeUsers: 10, sessions: 12
  }]);
  assert.deepEqual(ga4.body.trafficSources, [
    { channel: 'Direct', sessions: 8, percentage: 8 },
    { channel: 'Google Search', sessions: 9, percentage: 9 },
    { channel: 'Instagram', sessions: 7, percentage: 7 },
    { channel: 'Facebook', sessions: 6, percentage: 6 },
    { channel: 'LinkedIn', sessions: 5, percentage: 5 },
    { channel: 'YouTube', sessions: 4, percentage: 4 },
    { channel: 'WhatsApp', sessions: 3, percentage: 3 },
    { channel: 'AI Assistant', sessions: 8, percentage: 8 },
    { channel: 'Unassigned', sessions: 50, percentage: 50 }
  ]);
  assert.equal('direct' in ga4.body, false);
  assert.equal('trackedSocialSources' in ga4.body, false);
  assert.equal(reports.length, 8);
  for (const report of reports) {
    assert.equal(report.property, 'properties/test-property');
    assert.deepEqual(report.dateRanges, [{ startDate: '7daysAgo', endDate: 'today' }]);
  }
  for (const report of reports) {
    assert.equal(report.dimensionFilter, undefined);
  }
  assert.deepEqual(reports[1], {
    property: 'properties/test-property',
    dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
    metrics: [{ name: 'sessions' }]
  });
  assert.deepEqual(
    logs.find(([label]) => label === '[GA4 Sessions-Only Summary Diagnostic]')[1],
    {
      multiMetricSummary: 12,
      sessionsOnlySummary: 14,
      difference: 2,
      metadata: { subjectToThresholding: false }
    }
  );
  assert.deepEqual(reports[3], {
    property: 'properties/test-property',
    dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
    dimensions: [
      { name: 'sessionSource' },
      { name: 'sessionMedium' },
      { name: 'sessionDefaultChannelGroup' }
    ],
    metrics: [{ name: 'sessions' }],
    orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
    limit: 10000,
    offset: 0
  });
  assert.deepEqual(reports.slice(4).map(report => report.dimensions), [
    [{ name: 'sessionSource' }],
    [{ name: 'sessionMedium' }],
    [{ name: 'sessionDefaultChannelGroup' }],
    [{ name: 'sessionSource' }, { name: 'sessionMedium' }]
  ]);
  const diagnostics = logs.filter(([label]) => label === '[GA4 Dimension Diagnostic]');
  assert.equal(diagnostics.length, 4);
  for (const [, diagnostic] of diagnostics) {
    assert.equal(diagnostic.rowCount, 2);
    assert.equal(diagnostic.fetchedRows, 2);
    assert.equal(diagnostic.totalSessions, 9);
    assert.equal(diagnostic.differenceFromSummary, 3);
    assert.deepEqual(diagnostic.metadata, { subjectToThresholding: false });
  }

  sourceRows = Array.from({ length: 10001 }, (_, index) => ({
    dimensionValues: [
      { value: index === 10000 ? 'instagram' : '(direct)' },
      { value: index === 10000 ? 'social' : '(none)' },
      { value: 'test' }
    ],
    metricValues: metricValues([1])
  }));
  const reportStart = reports.length;
  const paginated = await request('/api/analytics/ga4?days=7', 'GET', undefined, true);
  assert.equal(paginated.status, 200);
  assert.equal(paginated.body.trafficSources[0].sessions, 10000);
  assert.equal(paginated.body.trafficSources[2].sessions, 1);
  assert.deepEqual(
    reports.slice(reportStart + 2).filter(report => report.offset !== undefined)
      .map(report => report.offset),
    [0, 10000]
  );

  sourceRows = [];
  const empty = await request('/api/analytics/ga4?days=7', 'GET', undefined, true);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.trafficSources.length, 9);
  for (const source of empty.body.trafficSources) {
    assert.equal(source.sessions, 0);
    assert.equal(source.percentage, 0);
  }
});
