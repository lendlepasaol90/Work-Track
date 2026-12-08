// Hourly Work Log - Cloudflare Worker API. Data lives in the D1 database bound as DB.

const DEFAULT_TZ = 'Asia/Manila';
const MAX_TEXT = 2000;
const MAX_FAILS = 5;
const LOCK_MS = 10 * 60 * 1000;

let schemaReady = false;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, date TEXT NOT NULL, hour INTEGER NOT NULL, worker TEXT NOT NULL, text TEXT NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS entries_date ON entries (date)'),
    db.prepare('CREATE TABLE IF NOT EXISTS workers (name TEXT PRIMARY KEY, pin_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1)'),
    db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS throttle (key TEXT PRIMARY KEY, n INTEGER NOT NULL, ts INTEGER NOT NULL)'),
  ]);
  schemaReady = true;
}

async function getSettings(db) {
  const { results } = await db.prepare('SELECT key, value FROM settings').all();
  const m = {};
  for (const r of results) m[r.key] = r.value;
  let start = parseInt(m.start, 10);
  let end = parseInt(m.end, 10);
  const lunch = parseInt(m.lunch, 10);
  if (isNaN(start) || start < 0 || start > 23) start = 8;
  if (isNaN(end) || end <= start || end > 24) end = Math.min(24, start + 9);
  return {
    start, end,
    lunch: isNaN(lunch) ? (m.lunch === '' ? -1 : 12) : lunch,
    tz: m.tz || DEFAULT_TZ,
    managerHash: m.manager_hash || '',
    salt: m.salt || '',
    sheetUrl: m.sheet_url || '',
  };
}

const setSetting = (db, key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2')
    .bind(key, String(value)).run();

async function getSalt(db, s) {
  if (s.salt) return s.salt;
  const salt = crypto.randomUUID();
  await db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)').bind('salt', salt).run();
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'salt'").first();
  s.salt = row.value;
  return s.salt;
}

async function hashPin(salt, pin) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pin));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function isLocked(db, key) {
  const r = await db.prepare('SELECT n, ts FROM throttle WHERE key = ?1').bind(key).first();
  return !!r && r.n >= MAX_FAILS && Date.now() - r.ts < LOCK_MS;
}

async function recordFail(db, key) {
  const now = Date.now();
  await db.prepare(
    'INSERT INTO throttle (key, n, ts) VALUES (?1, 1, ?2) ' +
    'ON CONFLICT(key) DO UPDATE SET n = CASE WHEN ?2 - ts > ?3 THEN 1 ELSE n + 1 END, ts = ?2'
  ).bind(key, now, LOCK_MS).run();
}

function h12(h) {
  const hh = h % 24;
  const n = hh % 12 === 0 ? 12 : hh % 12;
  return n + (hh < 12 ? ' AM' : ' PM');
}

function blocksFor(s) {
  const out = [];
  for (let h = s.start; h < s.end; h++) {
    if (h === s.lunch) continue;
    out.push({ hour: h, label: h12(h) + ' - ' + h12(h + 1) });
  }
  return out;
}

function nowIn(tz) {
  const d = new Date();
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d)) parts[p.type] = p.value;
  return {
    date: parts.year + '-' + parts.month + '-' + parts.day,
    hour: parseInt(parts.hour, 10) % 24,
    stamp: parts.year + '-' + parts.month + '-' + parts.day + ' ' + parts.hour + ':' + parts.minute,
    dateLabel: new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'short', day: 'numeric' }).format(d),
  };
}

const cleanName = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
const validPin = (v) => /^\d{4,8}$/.test(String(v == null ? '' : v));
const validDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v == null ? '' : v));

async function checkWorker(db, s, name, pin) {
  name = cleanName(name);
  if (!name) return { ok: false, error: 'Pick your name.' };
  const key = 'w:' + name;
  if (await isLocked(db, key)) return { ok: false, error: 'Too many wrong PINs. Try again in 10 minutes.' };
  const w = await db.prepare('SELECT pin_hash FROM workers WHERE name = ?1 AND active = 1').bind(name).first();
  const salt = await getSalt(db, s);
  if (!w || !validPin(pin) || (await hashPin(salt, String(pin))) !== w.pin_hash) {
    await recordFail(db, key);
    return { ok: false, error: 'Wrong PIN.', badPin: true };
  }
  return { ok: true, name };
}

async function checkManager(db, s, pin) {
  if (!s.managerHash) return { ok: false, error: 'Set a manager PIN first.', setupNeeded: true };
  if (await isLocked(db, 'manager')) return { ok: false, error: 'Too many wrong PINs. Try again in 10 minutes.' };
  const salt = await getSalt(db, s);
  if ((await hashPin(salt, String(pin == null ? '' : pin))) !== s.managerHash) {
    await recordFail(db, 'manager');
    return { ok: false, error: 'Wrong manager PIN.', badPin: true };
  }
  return { ok: true };
}

async function dayFor(db, s, name) {
  const n = nowIn(s.tz);
  const { results } = await db.prepare('SELECT hour, text FROM entries WHERE date = ?1 AND worker = ?2 ORDER BY id')
    .bind(n.date, name).all();
  const blocks = blocksFor(s).map((b) => {
    const texts = results.filter((e) => e.hour === b.hour).map((e) => e.text);
    const state = b.hour > n.hour ? 'future' : texts.length ? 'done' : b.hour === n.hour ? 'current' : 'missing';
    return { hour: b.hour, label: b.label, state, texts };
  });
  return { ok: true, name, date: n.date, dateLabel: n.dateLabel, blocks };
}

async function configFor(db, s) {
  const { results } = await db.prepare('SELECT name FROM workers WHERE active = 1 ORDER BY name COLLATE NOCASE').all();
  return {
    ok: true,
    workers: results.map((r) => r.name),
    settings: { start: s.start, end: s.end, lunch: s.lunch, sheetUrl: s.sheetUrl },
  };
}

function csvCell(v) {
  let t = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; // never let a report become a spreadsheet formula
  return '"' + t.replace(/"/g, '""') + '"';
}

async function handle(request, env, ctx, path) {
  const db = env.DB;
  if (!db) return json({ ok: false, error: 'The database is not connected yet. See the README.' }, 500);
  await ensureSchema(db);
  const s = await getSettings(db);

  if (path === '/api/init' && request.method === 'GET') {
    const { results } = await db.prepare('SELECT name FROM workers WHERE active = 1 ORDER BY name COLLATE NOCASE').all();
    return json({ ok: true, workers: results.map((r) => r.name), setupNeeded: !s.managerHash });
  }

  if (request.method !== 'POST') return json({ ok: false, error: 'Not found.' }, 404);
  let b;
  try { b = await request.json(); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400); }
  if (!b || typeof b !== 'object') return json({ ok: false, error: 'Bad request.' }, 400);

  /* ----- worker ----- */
  if (path === '/api/day') {
    const c = await checkWorker(db, s, b.name, b.pin);
    return json(c.ok ? await dayFor(db, s, c.name) : c);
  }

  if (path === '/api/submit') {
    const c = await checkWorker(db, s, b.name, b.pin);
    if (!c.ok) return json(c);
    const n = nowIn(s.tz);
    const hour = parseInt(b.hour, 10);
    const block = blocksFor(s).find((x) => x.hour === hour);
    if (!block) return json({ ok: false, error: 'That hour is not part of the work day.' });
    if (hour > n.hour) return json({ ok: false, error: 'That hour has not started yet.' });
    let text = String(b.text == null ? '' : b.text).replace(/\s+/g, ' ').trim();
    if (!text) return json({ ok: false, error: 'Say or type what you worked on first.' });
    if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
    await db.prepare('INSERT INTO entries (ts, date, hour, worker, text) VALUES (?1, ?2, ?3, ?4, ?5)')
      .bind(n.stamp, n.date, hour, c.name, text).run();
    if (s.sheetUrl) {
      ctx.waitUntil(fetch(s.sheetUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ submittedAt: n.stamp, date: n.date, block: block.label, worker: c.name, report: text }),
      }).catch(() => {}));
    }
    return json(await dayFor(db, s, c.name));
  }

  /* ----- manager ----- */
  if (path === '/api/manager/setup') {
    if (s.managerHash) return json({ ok: false, error: 'A manager PIN is already set.' });
    if (!/^\d{6,12}$/.test(String(b.pin || ''))) return json({ ok: false, error: 'Use 6 to 12 digits for the manager PIN.' });
    const salt = await getSalt(db, s);
    const res = await db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)')
      .bind('manager_hash', await hashPin(salt, String(b.pin))).run();
    if (!res.meta.changes) return json({ ok: false, error: 'A manager PIN is already set.' });
    return json({ ok: true });
  }

  if (!path.startsWith('/api/manager/')) return json({ ok: false, error: 'Not found.' }, 404);
  const m = await checkManager(db, s, b.pin);
  if (!m.ok) return json(m);

  if (path === '/api/manager/board') {
    const n = nowIn(s.tz);
    const date = validDate(b.date) ? b.date : n.date;
    const { results } = await db.prepare('SELECT hour, worker, text FROM entries WHERE date = ?1 ORDER BY id').bind(date).all();
    const cfg = await configFor(db, s);
    const names = cfg.workers.slice();
    for (const e of results) if (!names.includes(e.worker)) names.push(e.worker);
    const blocks = blocksFor(s);
    const rows = names.map((name) => ({
      name,
      cells: blocks.map((bl) => {
        const texts = results.filter((e) => e.worker === name && e.hour === bl.hour).map((e) => e.text);
        const state = texts.length ? 'done' : date > n.date || (date === n.date && bl.hour >= n.hour) ? 'future' : 'missing';
        return { label: bl.label, state, texts };
      }),
    }));
    return json({ ok: true, date, rows });
  }

  if (path === '/api/manager/config') return json(await configFor(db, s));

  if (path === '/api/manager/worker') {
    const name = cleanName(b.name);
    if (!name || name.length > 60) return json({ ok: false, error: 'Enter a name (up to 60 characters).' });
    if (b.action === 'remove') {
      await db.prepare('UPDATE workers SET active = 0 WHERE name = ?1').bind(name).run();
    } else {
      if (!validPin(b.workerPin)) return json({ ok: false, error: 'The PIN must be 4 to 8 digits.' });
      const salt = await getSalt(db, s);
      await db.prepare('INSERT INTO workers (name, pin_hash, active) VALUES (?1, ?2, 1) ON CONFLICT(name) DO UPDATE SET pin_hash = ?2, active = 1')
        .bind(name, await hashPin(salt, String(b.workerPin))).run();
      await db.prepare('DELETE FROM throttle WHERE key = ?1').bind('w:' + name).run();
    }
    return json(await configFor(db, s));
  }

  if (path === '/api/manager/settings') {
    const start = parseInt(b.start, 10);
    const end = parseInt(b.end, 10);
    const lunch = b.lunch === '' || b.lunch == null ? -1 : parseInt(b.lunch, 10);
    if (isNaN(start) || isNaN(end) || start < 0 || end > 24 || end <= start) return json({ ok: false, error: 'The end hour must be after the start hour.' });
    if (isNaN(lunch) || lunch > 23) return json({ ok: false, error: 'Pick a lunch hour or "No lunch break".' });
    const sheetUrl = String(b.sheetUrl || '').trim();
    if (sheetUrl && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(sheetUrl)) {
      return json({ ok: false, error: 'The Google Sheet link must look like https://script.google.com/macros/s/.../exec' });
    }
    await setSetting(db, 'start', start);
    await setSetting(db, 'end', end);
    await setSetting(db, 'lunch', lunch < 0 ? '' : lunch);
    await setSetting(db, 'sheet_url', sheetUrl);
    return json(await configFor(db, await getSettings(db)));
  }

  if (path === '/api/manager/pin') {
    const newPin = String(b.newPin == null ? '' : b.newPin);
    if (!/^\d{6,12}$/.test(newPin)) return json({ ok: false, error: 'Use 6 to 12 digits for the new manager PIN.' });
    const salt = await getSalt(db, s);
    await setSetting(db, 'manager_hash', await hashPin(salt, newPin));
    await db.prepare("DELETE FROM throttle WHERE key = 'manager'").run();
    return json({ ok: true });
  }

  if (path === '/api/manager/export') {
    const n = nowIn(s.tz);
    const from = validDate(b.from) ? b.from : n.date;
    const to = validDate(b.to) ? b.to : n.date;
    const { results } = await db.prepare('SELECT ts, date, hour, worker, text FROM entries WHERE date >= ?1 AND date <= ?2 ORDER BY date, worker COLLATE NOCASE, hour, id')
      .bind(from, to).all();
    const lines = [['Submitted at', 'Date', 'Time block', 'Worker', 'Report'].map(csvCell).join(',')];
    for (const e of results) {
      lines.push([e.ts, e.date, h12(e.hour) + ' - ' + h12(e.hour + 1), e.worker, e.text].map(csvCell).join(','));
    }
    return json({ ok: true, from, to, count: results.length, csv: '﻿' + lines.join('\r\n') + '\r\n' });
  }

  return json({ ok: false, error: 'Not found.' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    }
    try {
      return await handle(request, env, ctx, path);
    } catch (e) {
      console.error(e);
      return json({ ok: false, error: 'Something went wrong on the server. Please try again.' }, 500);
    }
  },
};
