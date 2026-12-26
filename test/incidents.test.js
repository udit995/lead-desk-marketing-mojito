import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startTestServer, addUser } from './helpers.js';
import { digestWindow, runDigest } from '../server/lib/digest.js';
import { createMailer } from '../server/lib/mailer.js';

// Bug 1: late-night (IST) leads missing from next morning's summary.
test('digest window is the full previous IST day', () => {
  // 9:00 AM IST on 25 Dec 2026.
  const { ymd, start, end } = digestWindow(new Date('2026-12-25T03:30:00Z'));
  assert.equal(ymd, '2026-12-24');
  assert.equal(start.toISOString(), '2026-12-23T18:30:00.000Z'); // 00:00 IST 24 Dec
  assert.equal(end.toISOString(), '2026-12-24T18:29:59.999Z'); // 23:59:59.999 IST 24 Dec
});

test('digest includes leads from early morning and late night IST', async () => {
  const t = await startTestServer();
  const insert = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  insert.run('Early', 'early@mail.example', 'Hi', 'sales', '2026-12-23T19:00:00.000Z'); // 00:30 IST 24 Dec
  insert.run('Late', 'late@mail.example', 'Hi', 'sales', '2026-12-24T18:00:00.000Z'); // 23:30 IST 24 Dec
  insert.run('NextDay', 'next@mail.example', 'Hi', 'sales', '2026-12-24T19:00:00.000Z'); // 00:30 IST 25 Dec
  const result = await runDigest(t.db, createMailer(t.db, { delayMs: 0 }), new Date('2026-12-25T03:30:00Z'));
  assert.equal(result.count, 2);
  await t.close();
});

// Bug 2: "Leads today" counter drops to zero on the live site.
// A fresh app instance (new Lambda copy / restart) must still report today's leads.
test('stats counts todays leads from the database, not memory', async () => {
  const clock = () => new Date('2026-12-24T04:30:00Z'); // 10:00 AM IST 24 Dec
  const t = await startTestServer({ clock });
  const insert = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  insert.run('Today', 'today@mail.example', 'Hi', 'sales', '2026-12-23T19:30:00.000Z'); // 01:00 IST 24 Dec
  insert.run('Yesterday', 'yday@mail.example', 'Hi', 'sales', '2026-12-23T10:00:00.000Z'); // 15:30 IST 23 Dec
  const res = await t.request('/api/stats');
  assert.equal(res.status, 200);
  assert.equal(res.body.leadsToday, 1);
  await t.close();
});

// Bug 3: leads list is slow with a few hundred leads (N+1 queries).
test('leads list uses a constant number of queries', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const insert = t.db.prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < 50; i++) insert.run(`Lead ${i}`, `lead${i}@mail.example`, 'Hi', 'sales', 1);
  t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (1, 1, ?, ?)').run('note', 'note');

  const originalPrepare = t.db.prepare.bind(t.db);
  let queries = 0;
  t.db.prepare = (...args) => { queries += 1; return originalPrepare(...args); };
  const res = await t.request('/api/leads', { userId: 1 });
  t.db.prepare = originalPrepare;

  assert.equal(res.status, 200);
  assert.equal(res.body.length, 50);
  assert.equal(res.body[0].owner_name, 'User 1');
  assert.ok(res.body.some((l) => l.notes_count === 1));
  // One query for the user, one for the list — not 1 + 2 per lead.
  assert.ok(queries <= 3, `expected <=3 queries, got ${queries}`);
  await t.close();
});

// Bug 4: sales manager can see Accounts team leads.
test('manager only sees leads from their own team', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  const insert = t.db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)');
  insert.run('Sales Lead', 's@mail.example', 'Hi', 'sales');
  const accountsId = Number(insert.run('Accounts Lead', 'a@mail.example', 'Hi', 'accounts').lastInsertRowid);

  const list = await t.request('/api/leads', { userId: 2 });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.map((l) => l.name), ['Sales Lead']);

  const detail = await t.request(`/api/leads/${accountsId}`, { userId: 2 });
  assert.equal(detail.status, 404);
  await t.close();
});

// Bug 5: notes show up empty after the migration to the `content` column.
test('notes written before the content migration still show their text', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = Number(
    t.db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
      .run('A', 'a@mail.example', 'Hi', 'sales').lastInsertRowid,
  );
  // A pre-migration note: text in `body`, nothing copied into `content`.
  t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, 1, ?, NULL)')
    .run(leadId, 'Called them twice');

  // The new backfill migration must copy body -> content for existing rows.
  const sql = readFileSync(new URL('../server/migrations/004_notes_content_backfill.sql', import.meta.url), 'utf8');
  t.db.exec(sql);
  assert.equal(t.db.prepare('SELECT content FROM notes').get().content, 'Called them twice');

  const res = await t.request(`/api/leads/${leadId}`, { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.notes[0].text, 'Called them twice');
  await t.close();
});

// Bug 6: double submit creates two leads and two thank-you emails.
test('same submission_id submitted twice creates one lead and one email', async () => {
  const t = await startTestServer();
  const body = { name: 'Test Person', email: 'test@mail.example', message: 'Hello', submission_id: 'sub-123' };
  const [first, second] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body }),
    t.request('/api/leads', { method: 'POST', body }),
  ]);
  assert.ok([200, 201].includes(first.status));
  assert.ok([200, 201].includes(second.status));
  assert.equal(first.body.id, second.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});
