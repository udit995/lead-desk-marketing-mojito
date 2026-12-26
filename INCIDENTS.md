# Incidents — Lead Desk bug fixes

Each problem below was reproduced first with a test in `test/incidents.test.js`
(all seven new tests failed on the original code and pass after the fixes).
Run everything with `npm test` (11 tests, all passing).

## 1. Late-night leads missing from the next morning's summary

- **How I found it:** Read `server/lib/digest.js`. The window end was pinned to
  IST (`T23:59:59.999+05:30`) but the start was a bare local time
  (`T00:00:00`), with a comment assuming the Mumbai-region server clock is IST.
  Lambda clocks run in UTC regardless of region, so "midnight" was actually
  00:00 UTC = 05:30 IST.
- **Cause:** Leads created between 00:00 and 05:30 IST fell before the window
  start and were silently excluded from that day's summary. (Leads after
  18:30 UTC / midnight IST belong to the next IST day, so the visible symptom
  was "night leads missing".)
- **Fix:** Pin the start to IST too: `` `${ymd}T00:00:00+05:30` ``. One line.
- **Test:** `digestWindow` for 9 AM IST returns exactly the previous IST day,
  and `runDigest` includes leads at 00:30 IST and 23:30 IST but not the next day.

## 2. "Leads today" counter drops back to zero on the live site

- **How I found it:** `server/app.js` kept `leadsToday` in a module-level
  variable, incremented on each POST. The README says production is Lambda:
  several copies run at once and idle copies are frozen/shut down.
- **Cause:** Each Lambda copy had its own counter starting at 0; requests
  routed to a fresh copy saw 0 (or a partial count). On a single laptop
  process it looked correct.
- **Fix:** Removed the in-memory counter. `GET /api/stats` now counts leads in
  the database for the current IST calendar day, so every copy agrees and
  restarts lose nothing.
- **Test:** A fresh app instance with leads already in the DB (simulating a
  restart / different Lambda copy) reports the correct count, and yesterday's
  lead is not counted.

## 3. Leads list takes several seconds with a few hundred leads

- **How I found it:** `GET /api/leads` ran one query for the list, then two
  more queries **per lead** (owner name, notes count) — the classic N+1.
  The README notes every production query is a ~10 ms network round trip, so
  300 leads ≈ 601 queries ≈ 6 seconds.
- **Cause:** N+1 queries.
- **Fix:** One query: `LEFT JOIN users` for `owner_name` and
  `LEFT JOIN notes ... COUNT(notes.id) AS notes_count` with `GROUP BY leads.id`.
  Same response shape, constant number of round trips.
- **Test:** With 50 leads, the handler prepares ≤3 statements (user lookup +
  list) instead of 101, and `owner_name` / `notes_count` are still correct.

## 4. Sales manager can see Accounts team leads

- **How I found it:** `server/lib/access.js` returned `where: '1 = 1'` (no
  filter) for both admins **and managers**, contradicting its own comment
  ("manager — every lead in their team").
- **Cause:** Manager scope was never restricted to their team. The lead-detail
  and add-note routes also fetched by id with no scope check at all.
- **Fix:** Managers get `leads.team = ?` with their team; admins keep full
  access; members unchanged. Detail and note-creation routes now apply the
  same scope, returning 404 for out-of-scope leads.
- **Test:** A sales manager's list contains only the sales lead, and fetching
  the accounts lead by id returns 404.

## 5. Notes show up empty after the latest migration

- **How I found it:** Migration `003_notes_content.sql` adds `content` and
  copies with `UPDATE notes SET content = body WHERE content IS NOT NULL`.
  Existing rows have `content = NULL`, so the condition excludes exactly the
  rows that needed copying — nothing was copied. The API reads
  `notes.content AS text`, hence empty notes.
- **Cause:** Inverted `IS NOT NULL` / `IS NULL` in the backfill.
- **Fix:** The README says migrations 001–003 already ran in production and
  must not be edited, so I added `004_notes_content_backfill.sql`:
  `UPDATE notes SET content = body WHERE content IS NULL;`
  I also made the API read `COALESCE(notes.content, notes.body)` so a note can
  never render empty while its text still exists in `body`.
- **Test:** A pre-migration note (`body` set, `content` NULL) is backfilled by
  migration 004 and returned with its text by the detail endpoint.

## 6. Thank-you message and lead both duplicated

- **How I found it:** The form already sends a stable `submission_id`
  (generated once in `EnquiryForm.jsx`), but the server never checked it, had
  no unique constraint on it, and sent the thank-you email **before** inserting.
  Every double-tap/retry (common on slow mobile connections, per the README)
  created another lead and another email.
- **Cause:** No idempotency on `submission_id`.
- **Fix:** Migration `005_unique_submission_id.sql` adds a partial unique index
  on `leads(submission_id)`. The handler now inserts first and emails second;
  a repeat submission hits the constraint and returns the original lead id
  (`200 { id, duplicate: true }`) without sending another email. This also
  covers two requests racing at the same time.
- **Test:** Two concurrent POSTs with the same `submission_id` produce one
  lead, one outbox email, and the same id in both responses.

## Small extra fix

`npm test` ran `node --test test/`, which fails on current Node
("Cannot find module .../test"). Changed the script to
`node --test test/*.test.js` so the README command works as documented.
