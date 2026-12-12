/**
 * lead-filters.js — which leads a set of filters selects.
 *
 * Loaded as a plain script by the Leads table in public/admin.html and
 * require()d by the CSV export in routes/leads.js. Both sides must agree
 * exactly: if the screen says twelve leads and the exported file holds
 * eleven, nothing surfaces the difference and the discrepancy goes unnoticed
 * for months. One file, loaded in both places, is what prevents that.
 */

/**
 * Read a stored timestamp as a real instant.
 *
 * Postgres hands back a Date, but SQLite stores 'YYYY-MM-DD HH:MM:SS' in UTC
 * with no zone marker, and Date parses that as LOCAL time. On a machine away
 * from UTC that shifts the lead by the offset and can move it across a day
 * boundary, so dev and production would disagree about which date a lead
 * belongs to. Treat a bare timestamp as the UTC it actually is.
 */
function leadInstant(value) {
  if (value instanceof Date) return value;
  const text = String(value == null ? '' : value).trim();
  const naive = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(text);
  return new Date(naive ? text.replace(' ', 'T') + 'Z' : text);
}

/**
 * The India-time calendar date a lead belongs to, as YYYY-MM-DD.
 *
 * created_at is stored in UTC. Filtering on it directly would file a lead
 * that arrived at 01:00 IST under the previous day, so it would fall out of
 * a range the admin reasonably expects it in. Intl resolves the same way in
 * Node and in the browser, so both sides agree on the boundary.
 */
function leadDateIST(lead) {
  const source = (lead && (lead.created_at || lead.date)) || '';
  const parsed = leadInstant(source);
  if (isNaN(parsed.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(parsed);
  const part = type => parts.find(p => p.type === type).value;
  return part('year') + '-' + part('month') + '-' + part('day');
}

/** True when any filter is set, i.e. the view is a subset of all leads. */
function leadFiltersActive(filters) {
  const f = filters || {};
  return !!(f.trip || f.status || f.from || f.to);
}

/**
 * Does this lead match? `from`/`to` are inclusive YYYY-MM-DD India dates;
 * an empty value means that filter is not applied.
 */
function leadMatchesFilters(lead, filters) {
  const f = filters || {};
  if (f.trip && (lead.trip || '') !== f.trip) return false;
  if (f.status && (lead.status || '') !== f.status) return false;
  if (f.from || f.to) {
    const day = leadDateIST(lead);
    // A lead with no usable timestamp cannot be placed in a date range.
    if (!day) return false;
    if (f.from && day < f.from) return false;
    if (f.to && day > f.to) return false;
  }
  return true;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { leadInstant, leadDateIST, leadFiltersActive, leadMatchesFilters };
}
