/**
 * routes/analytics.js — View and click tracking
 */

const express = require('express');
const db = require('../db/db');
const { requireAdmin, publicWriteLimiter } = require('../lib/auth');
const { BetaAnalyticsDataClient } = require('@google-analytics/data');

const router = express.Router();

const MAX_TRIP_ID_LENGTH = 64;
const EVENT_TYPES = ['view', 'click'];

function sendServerError(res, action, err) {
  console.error(`[analytics] Failed to ${action}:`, err);
  res.status(500).json({ error: 'Internal server error' });
}

// ── POST /api/analytics — track an event ─────────────────────
router.post('/', publicWriteLimiter, async (req, res) => {
  try {
    const { tripId: rawTripId, type } = req.body || {}; // type: 'view' | 'click'
    const tripId = typeof rawTripId === 'string' ? rawTripId.trim() : '';
    if (!tripId || typeof type !== 'string') {
      return res.status(400).json({ error: 'tripId and type required' });
    }
    if (tripId.length > MAX_TRIP_ID_LENGTH) {
      return res.status(400).json({ error: 'tripId is too long' });
    }
    if (!EVENT_TYPES.includes(type)) {
      return res.status(400).json({ error: "type must be 'view' or 'click'" });
    }
    await db('analytics').insert({
      tripId,
      type,
      ts:         Date.now(),
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    res.json({ ok: true });
  } catch (err) {
    sendServerError(res, 'record event', err);
  }
});

// ── GET /api/analytics/trip/:tripId — 7-day perf for one trip
router.get('/trip/:tripId', requireAdmin, async (req, res) => {
  try {
    const { tripId } = req.params;
    const now  = Date.now();
    const D7   = 7 * 24 * 60 * 60 * 1000;
    const D14  = 14 * 24 * 60 * 60 * 1000;

    const rows = await db('analytics')
      .where({ tripId })
      .where('ts', '>=', now - D14);

    const this7  = rows.filter(r => r.ts >= now - D7);
    const prev7  = rows.filter(r => r.ts >= now - D14 && r.ts < now - D7);

    const views      = this7.filter(r => r.type === 'view').length;
    const clicks     = this7.filter(r => r.type === 'click').length;
    const prevViews  = prev7.filter(r => r.type === 'view').length;

    let trend = 'New';
    if (prevViews > 0) {
      const pct = Math.round(((views - prevViews) / prevViews) * 100);
      trend = (pct >= 0 ? '+' : '') + pct + '%';
    } else if (views === 0) {
      trend = '—';
    }

    res.json({ views, clicks, trend });
  } catch (err) {
    sendServerError(res, 'get trip analytics', err);
  }
});

// ── GET /api/analytics/summary — all trips performance ───────
router.get('/summary', requireAdmin, async (req, res) => {
  try {
    const now = Date.now();
    const D14 = 14 * 24 * 60 * 60 * 1000;

    const rows = await db('analytics').where('ts', '>=', now - D14);

    // Group by tripId
    const map = {};
    rows.forEach(r => {
      if (!map[r.tripId]) map[r.tripId] = [];
      map[r.tripId].push(r);
    });

    const D7 = 7 * 24 * 60 * 60 * 1000;
    const result = {};
    for (const [tripId, events] of Object.entries(map)) {
      const this7     = events.filter(r => r.ts >= now - D7);
      const prev7     = events.filter(r => r.ts >= now - D14 && r.ts < now - D7);
      const views     = this7.filter(r => r.type === 'view').length;
      const clicks    = this7.filter(r => r.type === 'click').length;
      const prevViews = prev7.filter(r => r.type === 'view').length;
      let trend = 'New';
      if (prevViews > 0) {
        const pct = Math.round(((views - prevViews) / prevViews) * 100);
        trend = (pct >= 0 ? '+' : '') + pct + '%';
      } else if (views === 0) {
        trend = '—';
      }
      result[tripId] = { views, clicks, trend };
    }

    res.json(result);
  } catch (err) {
    sendServerError(res, 'get analytics summary', err);
  }
});

// GET /api/analytics/ga4 — Google Analytics reporting
router.get('/ga4', requireAdmin, async (req, res) => {
  try {
    const period = Number(req.query.days || 30);

    if (![7, 30, 90].includes(period)) {
      return res.status(400).json({ error: 'days must be 7, 30, or 90' });
    }

    const propertyId = process.env.GA4_PROPERTY_ID;
    if (!propertyId) {
      return res.status(500).json({ error: 'GA4 property is not configured' });
    }

    const client = new BetaAnalyticsDataClient();
    const property = `properties/${propertyId}`;
    const dateRanges = [{
      startDate: `${period}daysAgo`,
      endDate: 'today'
    }];

    // Summary: unique users are calculated across the entire period.
    const [summary] = await client.runReport({
      property,
      dateRanges,
      metrics: [
        { name: 'totalUsers' },
        { name: 'activeUsers' },
        { name: 'newUsers' },
        { name: 'screenPageViews' },
        { name: 'sessions' },
        { name: 'engagementRate' },
        { name: 'userEngagementDuration' }
      ]
    });
    console.log('[GA4 Summary Report Metadata]', {
      rowCount: summary.rowCount,
      metadata: summary.metadata,
      propertyQuota: summary.propertyQuota
    });

    const values = summary.rows?.[0]?.metricValues || [];
    const number = index => Number(values[index]?.value || 0);

    // TEMP: Compare sessions-only summary against multi-metric summary
    const [sessionsOnlyReport] = await client.runReport({
      property,
      dateRanges,
      metrics: [{ name: 'sessions' }]
    });

    const sessionsOnly = Number(
      sessionsOnlyReport.rows?.[0]?.metricValues?.[0]?.value || 0
    );

    console.log('[GA4 Sessions-Only Summary Diagnostic]', {
      multiMetricSummary: number(4),
      sessionsOnlySummary: sessionsOnly,
      difference: sessionsOnly - number(4),
      metadata: sessionsOnlyReport.metadata
    });

    // Daily report: chart values, not used to calculate unique period totals.
    const [daily] = await client.runReport({
      property,
      dateRanges,
      dimensions: [{ name: 'date' }],
      metrics: [
        { name: 'screenPageViews' },
        { name: 'activeUsers' },
        { name: 'sessions' }
      ],
      orderBys: [{ dimension: { dimensionName: 'date' } }]
    });

    const chart = (daily.rows || []).map(row => {
      const v = row.metricValues || [];
      const rawDate = row.dimensionValues?.[0]?.value || '';
      const date = rawDate.length === 8
        ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
        : rawDate;

      return {
        date,
        pageViews: Number(v[0]?.value || 0),
        activeUsers: Number(v[1]?.value || 0),
        sessions: Number(v[2]?.value || 0)
      };
    });

    // Retrieve all traffic-source rows using pagination.
    const sourceRows = [];
    let sourceOffset = 0;
    let sourceRowCount = Infinity;

    while (sourceOffset < sourceRowCount) {
      const [sourceReport] = await client.runReport({
        property,
        dateRanges,
        dimensions: [
          { name: 'sessionSource' },
          { name: 'sessionMedium' },
          { name: 'sessionDefaultChannelGroup' }
        ],
        metrics: [{ name: 'sessions' }],
        orderBys: [
          { metric: { metricName: 'sessions' }, desc: true }
        ],
        limit: 10000,
        offset: sourceOffset
      });

      if (sourceOffset === 0) {
        console.log('[GA4 Source Report Metadata]', {
          rowCount: sourceReport.rowCount,
          metadata: sourceReport.metadata,
          propertyQuota: sourceReport.propertyQuota
        });
      }

      const pageRows = sourceReport.rows || [];

      sourceRows.push(...pageRows);
      sourceRowCount = Number(sourceReport.rowCount || 0);
      sourceOffset += pageRows.length;

      if (pageRows.length === 0) break;
    }

    // TEMP: Isolate GA4 session totals by dimension
    const dimensionTests = [
      ['sessionSource'],
      ['sessionMedium'],
      ['sessionDefaultChannelGroup'],
      ['sessionSource', 'sessionMedium']
    ];

    for (const dimensions of dimensionTests) {
      const [report] = await client.runReport({
        property,
        dateRanges,
        dimensions: dimensions.map(name => ({ name })),
        metrics: [{ name: 'sessions' }],
        limit: 10000
      });

      const rows = report.rows || [];

      const total = rows.reduce(
        (sum, row) =>
          sum + Number(row.metricValues?.[0]?.value || 0),
        0
      );

      console.log('[GA4 Dimension Diagnostic]', {
        dimensions,
        rowCount: report.rowCount,
        fetchedRows: rows.length,
        totalSessions: total,
        differenceFromSummary: number(4) - total,
        metadata: report.metadata
      });
    }

    const sourceCategories = {
      direct: 0,
      google: 0,
      instagram: 0,
      facebook: 0,
      linkedin: 0,
      youtube: 0,
      whatsapp: 0,
      ai: 0,
      unassigned: 0
    };

    sourceRows.forEach(row => {
      const source = String(row.dimensionValues?.[0]?.value || '')
        .toLowerCase().trim();
      const medium = String(row.dimensionValues?.[1]?.value || '')
        .toLowerCase().trim();
      const channel = String(row.dimensionValues?.[2]?.value || '')
        .toLowerCase().trim();
      const sessions = Number(row.metricValues?.[0]?.value || 0);

      let category = 'unassigned';

      // Direct traffic: no identifiable source.
      if (source === '(direct)' || medium === '(none)') {
        category = 'direct';
      }

      // Google organic search is separate from Direct.
      else if (
        (source === 'google' || source.endsWith('.google.com')) &&
        medium === 'organic'
      ) {
        category = 'google';
      }

      // Social platforms: includes both referrals and tracked profile links.
      else if (
        /instagram|l\.instagram/.test(source)
      ) {
        category = 'instagram';
      } else if (
        /facebook|fb\.com/.test(source)
      ) {
        category = 'facebook';
      } else if (
        /linkedin|lnkd\.in/.test(source)
      ) {
        category = 'linkedin';
      } else if (
        /youtube|youtu\.be/.test(source)
      ) {
        category = 'youtube';
      } else if (
        /whatsapp|wa\.me/.test(source)
      ) {
        category = 'whatsapp';
      }

      // GA4 custom channel and common AI-assistant referrers.
      else if (
        channel === 'ai assistant' ||
        /chatgpt|openai|perplexity|claude|gemini|copilot/.test(source)
      ) {
        category = 'ai';
      }

      // Preserve GA4's Unassigned traffic and any other unclassified sources.
      else if (
        channel === 'unassigned' ||
        source === '(not set)' ||
        !source
      ) {
        category = 'unassigned';
      }

      sourceCategories[category] += sessions;
    });

    const sourceLabels = {
      direct: 'Direct',
      google: 'Google Search',
      instagram: 'Instagram',
      facebook: 'Facebook',
      linkedin: 'LinkedIn',
      youtube: 'YouTube',
      whatsapp: 'WhatsApp',
      ai: 'AI Assistant',
      unassigned: 'Unassigned'
    };

    const totalSourceSessions = Object.values(sourceCategories)
      .reduce((sum, sessions) => sum + sessions, 0);

    // GA4 session reconciliation diagnostics
    const summarySessions = number(4);

    console.log('[GA4 Session Reconciliation]', {
      period,
      summarySessions,
      sourceRowCount,
      fetchedRows: sourceRows.length,
      totalSourceSessions,
      difference: summarySessions - totalSourceSessions,
      sourceCategories
    });

    console.table(
      sourceRows.map(row => ({
        source: row.dimensionValues?.[0]?.value,
        medium: row.dimensionValues?.[1]?.value,
        channel: row.dimensionValues?.[2]?.value,
        sessions: Number(row.metricValues?.[0]?.value || 0)
      }))
    );

    const trafficSources = Object.entries(sourceCategories).map(
      ([key, sessions]) => ({
        channel: sourceLabels[key],
        sessions,
        percentage: totalSourceSessions
          ? Number((sessions / totalSourceSessions * 100).toFixed(2))
          : 0
      })
    );

    res.set('Cache-Control', 'private, no-store');

    res.json({
      period,
      users: number(0),
      activeUsers: number(1),
      newUsers: number(2),
      pageViews: number(3),
      sessions: number(4),
      engagementRate: number(5),
      averageEngagementTime: number(6) / Math.max(number(1), 1),
      chart,
      trafficSources,
      updatedAt: new Date().toISOString()
    });

  } catch (err) {
    console.error('[GA4] Reporting failed:', err);
    res.status(500).json({
      error: 'Unable to retrieve GA4 analytics'
    });
  }
});

module.exports = router;
