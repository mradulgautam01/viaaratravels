/**
 * routes/leads.js — Leads / enquiry management
 */

const express = require('express');
const db = require('../db/db');

const { requireAdmin, publicWriteLimiter } = require('../lib/auth');
// Shared with the Leads table in public/admin.html so the exported file and
// the on-screen list can never disagree about which leads a filter selects.
const { leadMatchesFilters, leadFiltersActive, leadInstant } = require('../public/lead-filters');

const router = express.Router();

const LIMITS = { name: 100, phone: 20, email: 254, trip: 200, tripId: 64, instanceId: 64, message: 2000 };
const LEAD_STATUSES = ['New', 'Contacted', 'Converted', 'Closed'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[0-9+\-()\s.]{6,20}$/;

function sendServerError(res, action, err) {
  console.error(`[leads] Failed to ${action}:`, err);
  res.status(500).json({ error: 'Internal server error' });
}

// Optional text field: absent/empty -> '', otherwise must be a string within maxLen.
// Returns { value } or { error }.
function optionalText(raw, field) {
  if (raw === undefined || raw === null) return { value: '' };
  if (typeof raw !== 'string') return { error: `${field} must be text` };
  const value = raw.trim();
  if (value.length > LIMITS[field]) return { error: `${field} is too long` };
  return { value };
}

// ── GET /api/leads ─────────────────────────────────────────────
router.get('/', requireAdmin, async (req, res) => {
  try {
    const leads = await db('leads').orderBy('created_at', 'desc');
    res.json(leads);
  } catch (err) {
    sendServerError(res, 'list leads', err);
  }
});

// ── GET /api/leads/count/new — badge count ───────────────────
router.get('/count/new', requireAdmin, async (req, res) => {
  try {
    const [{ count }] = await db('leads').where({ status: 'New' }).count('id as count');
    res.json({ count: parseInt(count) });
  } catch (err) {
    sendServerError(res, 'count new leads', err);
  }
});

// ── GET /api/leads/export.csv — filtered export ───────────────
// CSV rather than .xlsx: Excel opens it natively and it needs no dependency.
const CSV_COLUMNS = [
  ['Date', l => istTimestamp(l.created_at || l.date)],
  ['Name', l => l.name],
  ['Phone', l => l.phone],
  ['Email', l => l.email],
  ['Trip', l => l.trip],
  ['Itinerary ID', l => l.instanceId],
  ['Status', l => l.status],
  ['Message', l => l.message],
];

// 'YYYY-MM-DD HH:MM' in India time — a form Excel parses and sorts as a date.
function istTimestamp(value) {
  // Same normalisation as the filters: a SQLite timestamp carries no zone
  // marker and would otherwise be read as local time.
  const parsed = leadInstant(value);
  if (isNaN(parsed.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(parsed);
  const part = type => parts.find(p => p.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

// Excel treats a cell opening with = + - @ (or tab/CR) as a formula. Lead name
// and message come from a public form, so a submission could otherwise plant
// one that runs when an admin opens the download. Prefix to neutralise, then
// quote so commas, quotes and newlines inside a message survive intact.
function csvCell(value) {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

router.get('/export.csv', requireAdmin, async (req, res) => {
  try {
    const query = req.query || {};
    const text = key => (typeof query[key] === 'string' ? query[key].trim() : '');
    const day = key => (/^\d{4}-\d{2}-\d{2}$/.test(text(key)) ? text(key) : '');

    const filters = {
      trip: text('trip').slice(0, LIMITS.trip),
      status: LEAD_STATUSES.includes(text('status')) ? text('status') : '',
      from: day('from'),
      to: day('to'),
    };

    // Narrow in SQL on the indexed, exact-match columns, then let the shared
    // predicate decide: it re-checks every filter, so this is only a cheaper
    // starting set and never a second opinion on what matches.
    let selection = db('leads').orderBy('created_at', 'desc');
    if (filters.trip) selection = selection.where({ trip: filters.trip });
    if (filters.status) selection = selection.where({ status: filters.status });

    const leads = (await selection).filter(lead => leadMatchesFilters(lead, filters));

    const rows = [CSV_COLUMNS.map(([heading]) => csvCell(heading)).join(',')];
    for (const lead of leads) {
      rows.push(CSV_COLUMNS.map(([, read]) => csvCell(read(lead))).join(','));
    }

    // The BOM is what makes Excel read this as UTF-8; without it the rupee
    // sign and the en-dashes in trip titles arrive as mojibake.
    const csv = '\uFEFF' + rows.join('\r\n') + '\r\n';
    const stamp = istTimestamp(new Date()).slice(0, 10);
    const name = `viaara-leads${leadFiltersActive(filters) ? '-filtered' : ''}-${stamp}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('X-Lead-Count', String(leads.length));
    res.send(csv);
  } catch (err) {
    sendServerError(res, 'export leads', err);
  }
});

// ── POST /api/leads — submit enquiry (from public site) ───────
router.post('/', publicWriteLimiter, async (req, res) => {
  try {
    const body = req.body || {};

    if (typeof body.name !== 'string' || typeof body.phone !== 'string') {
      return res.status(400).json({ error: 'Name and phone required' });
    }
    const name  = body.name.trim();
    const phone = body.phone.trim();
    if (!name || !phone) return res.status(400).json({ error: 'Name and phone required' });
    if (name.length > LIMITS.name) return res.status(400).json({ error: 'Name is too long' });
    if (!PHONE_RE.test(phone)) return res.status(400).json({ error: 'Invalid phone number' });

    const fields = {};
    for (const f of ['email', 'trip', 'tripId', 'instanceId', 'message']) {
      const r = optionalText(body[f], f);
      if (r.error) return res.status(400).json({ error: r.error });
      fields[f] = r.value;
    }
    if (fields.email && !EMAIL_RE.test(fields.email)) {
      return res.status(400).json({ error: 'Invalid email address' });
    }

    await db('leads').insert({
      name,
      phone,
      email:      fields.email,
      trip:       fields.trip,
      tripId:     fields.tripId || null,
      instanceId: fields.instanceId || null,
      message:    fields.message || 'Requested quote via website',
      status:     'New',
      date:       new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    res.status(201).json({ ok: true });
  } catch (err) {
    sendServerError(res, 'create lead', err);
  }
});

// ── PUT /api/leads/:id — update status ────────────────────────
router.put('/:id', requireAdmin, async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'Invalid request' });
  }
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'status') {
    return res.status(400).json({ error: 'Only status can be updated' });
  }
  if (typeof body.status !== 'string' || !LEAD_STATUSES.includes(body.status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  try {
    const updated = await db('leads').where({ id: req.params.id }).update({
      status: body.status,
      updated_at: db.fn.now(),
    });
    if (!updated) return res.status(404).json({ error: 'Lead not found' });
    res.json({ ok: true });
  } catch (err) {
    sendServerError(res, 'update lead', err);
  }
});

// ── DELETE /api/leads/:id ─────────────────────────────────────
// Leads are a permanent record. There is deliberately no delete endpoint:
// an enquiry is worked by moving it through the statuses, never removed.

module.exports = router;
