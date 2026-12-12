# Viaara Travels — Release Record, 9–12 December 2026

**Document date:** 12 December 2026
**Repository:** `https://github.com/mradulgautam01/viaaratravels`
**Production URL:** <https://viaaratravels.com>
**Production branch:** `main`
**Production commit at close:** `c5d19ed`

> Supersedes the deployment facts in `VIAARA_PROJECT_HANDOVER_2026-11-22.md`.
> That document names `reliability-hardening` as the production branch; it was
> not. See [§7](#7-corrections-to-the-22-november-handover).

---

## 1. Executive summary

Six commits were released across two days, in four deployments. All are live
and verified. One required a database migration; the rest were code-only.

| Commit | Change | Migration |
|---|---|---|
| `5544434` | Hide past departure dates from customers | no |
| `85c8881` | Admin-ranked homepage Specials shelf | **yes** |
| `a48c085` | Cap trip card batches at six | no |
| `f0d14df` | Lay card batches three across, two down | no |
| `91881bd` | Leads: filters, CSV export, no deletion | no |
| `c5d19ed` | Size card batches by card width, not viewport | no |

Test suite grew from 52 to 53 tests, all passing. One new test file
(`test/specials.test.js`); `test/leads.test.js` extended.

---

## 2. Past departure dates — `5544434`

### Functional

Customers no longer see departure dates that have passed. Before this, every
trip card, the trip modal, the WhatsApp enquiry message and the booking date
chips listed every stored date, including dates that had already departed.
Booking one of those was rejected with a 409, so they were dead ends.

Past dates remain visible and editable in the admin trip form, because they
carry booking and archive history.

### Technical

- `GET /api/trips/public` filters each trip's `dates` to `>= todayIndia()`,
  the same comparison `routes/bookings.js` already enforced when accepting a
  booking. One choke point covers every customer-facing surface. The admin
  reads `/api/trips` and `/api/trips/:id`, which are unfiltered.
- `syncDepartures` in `lib/departures.js` now **skips** departures whose date
  has passed instead of reconciling them.

### The bug this fixed

Removing a past date in the admin and saving made the trip unpublishable.
The chain:

1. The topbar **Save changes** button calls `saveTripEdit()` with no argument,
   and `resolvedStatus = saveStatus || 'draft'` — so any save from that button
   demotes a published trip to draft. This is still true; it was not changed.
2. Because the trip was now a draft, `syncDepartures` did not run (it is gated
   to `upcoming`/`active`), so `trips.dates` lost the date but the `departures`
   row survived, orphaned.
3. On **Publish**, `syncDepartures` ran, saw a departure missing from the list,
   found its group already `completed` by cron, and rejected the save with
   *"Cannot remove a departure with bookings, a full group, or completed
   history"*. The trip was permanently stuck as a draft.

A past departure is history: its bookings, group and archived instance stay
linked to it regardless of the trip's date list, so there is nothing to protect
by blocking the edit. Future departures keep the full guard.

### Verified in production

18 past dates hidden across 9 published trips; 22 past departure rows retained;
the stuck "McLeod Ganj & Triund Trek" draft became publishable again.

---

## 3. Specials shelf ranking — `85c8881`

### Functional

The star in **Trips Inventory → Special** is now a position picker. Clicking it
lists slots 1–6 with the trip currently holding each, the trip's own slot
checked, and a `(draft)` / `(completed)` tag on any holder that is not live.
Picking an occupied slot **swaps** the two trips and the toast names the one
that moved. The star shows the rank (`⭐4`) and the page header carries a
`· Specials 4/6` counter.

The homepage Specials section renders in that order. With nothing ranked, it
falls back to the six trips departing soonest. The section never shows more
than six cards.

### Technical

- `trips.specialOrder`, nullable integer 1–6, is the single source of truth.
  `special` is **derived on read** in `serialize()` (`t.specialOrder !== null`),
  so the two cannot drift. `special` is stripped from `POST` and `PUT` bodies:
  the trip form echoes a stale boolean back on every save and would otherwise
  knock a trip off the shelf.
- Swaps resolve server-side inside the existing update transaction. Both rows
  are locked **in sorted id order**, matching the deadlock-avoidance pattern
  already used for departures, so two admins cannot claim the same slot.
- `GET /api/trips/public` sorts each trip's `dates` chronologically and orders
  trips by next departure. Dates are stored in the order the admin added them —
  6 of 11 production trips had out-of-order arrays — so `dates[0]` was only the
  next departure by luck. The cards, the enquiry message and this ordering all
  depend on it.
- Ordering is done in JavaScript, not SQL: `ORDER BY specialOrder` puts NULLs
  last on Postgres and first on SQLite, so dev and production would have
  disagreed silently.

### Migration

`npm run migrate` adds the column and backfills already-starred trips as 1–6 by
soonest departure, breaking ties by inventory order (newest first) so the result
is reproducible. Guarded by `hasColumn`, so re-running is a no-op and will not
re-rank a shelf someone has since reordered by hand.

Production backfill: Spiti #1, Chakrata #2, Jibhi #3, Nainital #4,
McLeod Ganj #5, Manali & Kasol #6.

**On rollback, leave the column.** Dropping it discards the shelf order.

---

## 4. Trip card batches — `a48c085`, `f0d14df`, `c5d19ed`

### Functional

Trip cards on the homepage Specials section and the Upcoming Trips listing show
at most six upcoming batches, laid out three across and two down, aligned
consistently across cards on both desktop and mobile. The trip modal still
lists every date.

### Technical

- `CARD_BATCH_LIMIT = 6` in both pages. Because the public feed sorts dates
  first, the six shown are the six soonest.
- `.trip-batch-list` is a fixed grid, not wrapping flex. Chip width varies with
  the weekday text, so flex wrapped three per row on one card and two on the
  next. Chip horizontal padding trimmed 12px → 8px and the gap 8px → 6px so
  three clear a 384px card.
- Column count follows the **card's** width via container queries on
  `.trip-batches`, not the viewport. Those come apart on phones: the card grid
  drops to one card per row, so a card is ~390px on a 430px phone — wider than
  the ~356px it gets on a small tablet showing two. A `max-width: 640px` rule
  read "phone" and forced one chip per row onto the widest cards on the site.
- The weekday is wrapped in `.chip-dow` and hidden below a 370px card:
  `Fri, 18 Dec, 2026` → `18 Dec, 2026`, ~91px instead of ~116px. That is what
  lets three fit on a phone.
- A browser without container query support falls back to three columns with
  the weekday hidden.

Measured headroom: 384px card 8px, 390px 10px, 356px 24px, 189px 1px.

---

## 5. Leads — `91881bd`

### Functional

**Filters** by trip, status and date range, with a `Showing 12 of 35` count and
a clear-filters link.

**CSV export** of exactly what the filters show. The button states its scope —
`⬇ Export all 35`, or `⬇ Export 12 leads` when filtered — and is disabled at
zero. Filename `viaara-leads-2026-12-12.csv`, or `-filtered-` for a subset.

**Leads can no longer be deleted.** The Clear All button, the per-row delete and
the `DELETE /api/leads/:id` endpoint are all gone. A lead is a permanent record,
worked by moving it through New → Contacted → Converted → Closed.

### Technical

- `public/lead-filters.js` holds the filter rule, loaded as a script by
  `admin.html` and `require`d by `routes/leads.js`. The table and the exported
  file run the same function, so they cannot select different sets. Follows the
  existing `public/trip-ui.js` precedent, with a guarded `module.exports`.
- `GET /api/leads/export.csv?trip=&status=&from=&to=`, admin-only. Status and
  trip narrow in SQL first using the existing `idx_leads_status` index; the
  shared predicate then re-checks every filter, so the SQL is a cheaper starting
  set and never a second opinion.
- The trip filter list is built from the leads themselves, not from inventory:
  a lead keeps the trip title as it read at enquiry time, and
  `"Manali & Kasol: A Journey to the Mountains"` sits on four production leads
  but no longer exists in inventory.
- Date bounds are **India-time calendar days**. `created_at` is UTC; a lead
  arriving at 01:00 IST would otherwise file under the previous day.

### Why the export is server-side

A browser-side export would be simpler, and `_leads` currently holds every lead
because `GET /api/leads` has no pagination. But at 1.49 leads/day measured in
production, the table passes 1,000 rows in under two years, and that endpoint
will need pagination. A browser-side export would then quietly write a file
containing only the loaded page. Server-side, growth changes the table only.

**Threshold to watch:** the export builds the whole file in memory. Fine into
the tens of thousands; past ~100,000 leads it should stream.

### Spreadsheet safety

The lead form is public, so `name` and `message` are attacker-controlled. Excel
executes a cell opening with `=`, `+`, `-`, `@`, tab or CR, so those values are
prefixed with an apostrophe before quoting. Side effect: a phone number keeps
its leading `+` instead of being read as a number. Every field is quoted, quotes
doubled, and the file carries a UTF-8 BOM so Excel reads the rupee sign and the
en-dashes in trip titles correctly.

### Timezone bug fixed along the way

SQLite stores `created_at` as `'YYYY-MM-DD HH:MM:SS'` in UTC with no zone
marker, and `Date` parses that as **local** time — shifting a lead by the host
offset and sometimes across a day boundary. Postgres was unaffected (`pg`
returns `Date` objects), so production was correct but dev was silently wrong
and the tests would have frozen it in. `leadInstant()` now treats a bare
timestamp as the UTC it is; `routes/leads.js` uses it for the CSV date column.

---

## 6. Deployment procedure (verified 12 December)

`./deploy.sh` **does not work** and was not used. Its guard is
`git status --porcelain`, which lists the untracked
`service-account file under secrets/` on the box, so it exits 1 before doing
anything. Until `secrets/` is gitignored, deploy manually:

The host address, SSH key path, app directory and pm2 process name are
recorded as `DEPLOY_*` entries in `.env` on the maintainer machine, with the
shape documented in `.env.example`. `.env` is gitignored, so the values stay
out of this repository — look there rather than in the AWS console.

```bash
# values from .env: DEPLOY_KEY, DEPLOY_USER, DEPLOY_HOST, DEPLOY_PATH
ssh -i "$DEPLOY_KEY" "$DEPLOY_USER@$DEPLOY_HOST"
cd /var/www/viaara
git fetch origin
git diff --stat HEAD origin/main      # confirm what is actually changing
git checkout -B main origin/main
npm run migrate                       # only when db/ changed
pm2 restart viaara --update-env
```

Skip `npm ci` unless `package-lock.json` changed — rebuilding `sharp` natively
on a t3.micro is slow and can fail for no gain.

Verify both, not just one:

```bash
curl -i http://127.0.0.1:3000/api/health
curl -i https://viaaratravels.com/api/health
```

Expected: `{"status":"ok","env":"production","db":"postgres","storage":"s3"}`.
PM2 reporting `online` is not proof the app is answering; this box has produced
a transient Nginx 502 immediately after a restart.

---

## 7. Corrections to the 22 November handover

| Claim in that document | Actual state on 12 December |
|---|---|
| Production branch is `reliability-hardening` | Host was on `release/homepage-database-reviews`; now `main` |
| `./deploy.sh` is the deployment path | Aborts every run; see §6 |

The host's branch had cherry-picked commits duplicating `main`'s by content but
not by SHA. `git diff --stat HEAD origin/main` showed only the intended change,
which is how the branch switch was confirmed safe. **Compare content, not
history, before switching branches on that box.**

---

## 8. Known state at close

Live and verified: all six commits, health 200 on both local upstream and
public, no 502 on any of the four restarts.

### Open items, none blocking

1. **Admin Trip Preview lists past dates** under a heading reading "Upcoming
   dates" (`admin.html`, the `tpDates` block). It draws from the unfiltered
   admin API, so it shows something the live card does not.
2. **Spiti hides 4 dates** on its card with no `+4 more` marker. The full list
   is in the trip modal.
3. **`Save changes` demotes a published trip to draft.** Only the Publish button
   at the end of step 4 keeps a trip live. Known since 9 December, deliberately
   left alone.
4. **Unpushed commits on the production box:** `release/homepage-database-reviews`
   is ahead of GitHub by 7, `reliability-hardening` by 1. Their content is in
   `main`, so nothing is at risk, but that history exists only on that instance.
5. **`secrets/` is not gitignored**, which is what breaks `deploy.sh`.
6. **`GET /api/leads` has no pagination.** At the measured rate this needs
   attention within two years; see §5.

### Operational notes

- The `viaara` process had 12 restarts at close, uptime counted from the last
  deployment.
- Host: t3.micro, 2 vCPU, 908 MB RAM, ~456 MB available, Node v20.20.2,
  disk 62% used.
- An export at 1,000 leads costs roughly 5 ms of CPU and 134 KB of transfer —
  less than one visit to the Leads page, which already returns every lead as
  JSON.
