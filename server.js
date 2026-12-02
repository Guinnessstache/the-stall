// The Stall — shared virtual bathroom stall: draw on the wall, vote, and leave notes in the thread.
const express = require('express');
const { Pool } = require('pg');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
// SSL only for external hosts (e.g. *.render.com, Neon). Render's internal URL host has no dots and no SSL.
const DB_URL = process.env.DATABASE_URL || 'postgres://localhost/stall';
let dbHost = ''; try { dbHost = new URL(DB_URL).hostname; } catch {}
const useSsl = process.env.PGSSL === 'off' ? false
  : process.env.PGSSL === 'on' || (dbHost.includes('.') && !/^(localhost|127\.0\.0\.1)$/.test(dbHost));
const pool = new Pool({ connectionString: DB_URL, ssl: useSsl ? { rejectUnauthorized: false } : false });

// ---- Wall rules (tweak here) ----
const WALL_W = 1000, WALL_H = 1400;
const BASE_LIFE_H = 24;        // every drawing lives 24h by default
const HOURS_PER_VOTE = 6;      // each net upvote adds 6h, each downvote removes 6h
const MAX_BONUS_H = 24 * 7;    // votes can add at most 7 days
const MIN_LIFE_H = 1;          // heavily downvoted drawings still last 1h (or get reported)
const REPORTS_TO_HIDE = 3;
const MAX_POINTS = 6000, MAX_STROKES = 300;
const TAGS_PER_HOUR = 6, POSTS_PER_MIN = 5;

const LIFE_SQL = `(t.created_at + make_interval(hours => greatest(${MIN_LIFE_H}, ${BASE_LIFE_H} + least(${MAX_BONUS_H}, t.score * ${HOURS_PER_VOTE}))))`;

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tags (
      id SERIAL PRIMARY KEY, device TEXT NOT NULL, nick TEXT NOT NULL,
      strokes JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      score INT NOT NULL DEFAULT 0, reports INT NOT NULL DEFAULT 0, hidden BOOLEAN NOT NULL DEFAULT false);
    CREATE TABLE IF NOT EXISTS votes (
      tag_id INT REFERENCES tags(id) ON DELETE CASCADE, device TEXT NOT NULL, value SMALLINT NOT NULL,
      PRIMARY KEY (tag_id, device));
    CREATE TABLE IF NOT EXISTS reports (
      kind TEXT NOT NULL, item_id INT NOT NULL, device TEXT NOT NULL, PRIMARY KEY (kind, item_id, device));
    CREATE TABLE IF NOT EXISTS posts (
      id SERIAL PRIMARY KEY, device TEXT NOT NULL, nick TEXT NOT NULL, body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), reports INT NOT NULL DEFAULT 0, hidden BOOLEAN NOT NULL DEFAULT false);
    CREATE TABLE IF NOT EXISTS visits (
      device TEXT PRIMARY KEY, last_seen TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS drops (
      id SERIAL PRIMARY KEY, device TEXT NOT NULL, nick TEXT NOT NULL,
      lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS drops_latlng ON drops(lat, lng);
    CREATE TABLE IF NOT EXISTS scores (
      device TEXT PRIMARY KEY, nick TEXT NOT NULL, best INT NOT NULL, runs INT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS scores_best ON scores(best DESC);
    CREATE INDEX IF NOT EXISTS tags_created ON tags(created_at);
    CREATE TABLE IF NOT EXISTS users (
      device TEXT PRIMARY KEY, nick TEXT NOT NULL, nick_lower TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_hash TEXT UNIQUE;
    CREATE INDEX IF NOT EXISTS posts_created ON posts(created_at);
  `);
  // One-time backfill: give existing named devices an account (first come, first served on duplicate names).
  await pool.query(`INSERT INTO users (device, nick, nick_lower)
    SELECT DISTINCT ON (device) device, nick, lower(nick) FROM (
      SELECT device, nick, created_at AS ts FROM tags UNION ALL SELECT device, nick, created_at FROM posts
      UNION ALL SELECT device, nick, created_at FROM drops UNION ALL SELECT device, nick, updated_at FROM scores) x
    WHERE lower(nick) <> 'anonymous' ORDER BY device, ts DESC
    ON CONFLICT DO NOTHING`);
}

const app = express();
app.set('trust proxy', 1);   // Render sits behind a proxy; needed for req.ip
app.use(express.json({ limit: '300kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Identity: a random device id kept in the browser, plus a REQUIRED unique name registered on the server.
// The name always comes from the users table, never from the client, so it can't be skipped or spoofed.
function deviceOf(req, res) {
  const device = String(req.get('x-device') || '');
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(device)) { res.status(400).json({ error: 'missing device id' }); return null; }
  return device;
}
async function who(req, res, { requireName = true } = {}) {
  const device = deviceOf(req, res); if (!device) return null;
  const { rows: [u] } = await pool.query(`SELECT nick FROM users WHERE device=$1`, [device]);
  if (!u && requireName) { res.status(401).json({ error: 'Pick a name first', needName: true }); return null; }
  return { device, nick: u ? u.nick : null };
}
function cleanName(raw) {
  const n = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if ([...n].length < 2 || [...n].length > 20) return { error: 'Names must be 2–20 characters' };
  if (/^(anon|anonymous|admin|moderator|mod|the stall)$/i.test(n)) return { error: 'Pick a different name' };
  return { nick: n };
}
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'server error' }); });

function cleanStrokes(strokes) {
  if (!Array.isArray(strokes) || !strokes.length || strokes.length > MAX_STROKES) return null;
  let total = 0; const out = [];
  for (const s of strokes) {
    if (!s || !/^#[0-9a-fA-F]{6}$/.test(s.c) || !Array.isArray(s.p) || s.p.length < 2 || s.p.length % 2) return null;
    const w = Math.max(2, Math.min(40, Math.round(+s.w || 6)));
    const p = s.p.map((v, i) => Math.max(0, Math.min(i % 2 ? WALL_H : WALL_W, Math.round(+v || 0))));
    total += p.length / 2; if (total > MAX_POINTS) return null;
    out.push({ c: s.c.toLowerCase(), w, p });
  }
  return out;
}

// ---- Wall ----
// Full load: GET /api/wall. Incremental: GET /api/wall?since=<lastId> returns only new drawings
// plus the score/expiry of every live drawing, so votes and fades stay in sync cheaply.
app.get('/api/wall', wrap(async (req, res) => {
  const since = parseInt(req.query.since) || 0;
  const device = String(req.get('x-device') || '');
  const { rows } = await pool.query(`
    SELECT t.id, t.nick, t.score, t.created_at, ${LIFE_SQL} AS expires_at,
           CASE WHEN t.id > $1 THEN t.strokes END AS strokes,
           (SELECT value FROM votes v WHERE v.tag_id = t.id AND v.device = $2) AS my_vote,
           t.device = $2 AS mine
    FROM tags t WHERE NOT t.hidden AND ${LIFE_SQL} > now()
    ORDER BY t.created_at ASC LIMIT 1000`, [since, device]);
  res.json({ now: new Date(), wall: { w: WALL_W, h: WALL_H }, tags: rows });
}));

app.post('/api/tags', wrap(async (req, res) => {
  const u = await who(req, res); if (!u) return;
  const strokes = cleanStrokes(req.body && req.body.strokes);
  if (!strokes) return res.status(400).json({ error: 'drawing is empty or too big' });
  const { rows: [{ n }] } = await pool.query(
    `SELECT count(*)::int n FROM tags WHERE device=$1 AND created_at > now() - interval '1 hour'`, [u.device]);
  if (n >= TAGS_PER_HOUR) return res.status(429).json({ error: `Out of ink — max ${TAGS_PER_HOUR} drawings per hour` });
  const { rows: [t] } = await pool.query(
    `INSERT INTO tags (device, nick, strokes) VALUES ($1,$2,$3) RETURNING id`, [u.device, u.nick, JSON.stringify(strokes)]);
  res.json({ id: t.id });
}));

app.post('/api/tags/:id/vote', wrap(async (req, res) => {
  const u = await who(req, res); if (!u) return;
  const id = parseInt(req.params.id); const value = Math.sign(parseInt(req.body.value) || 0);
  const { rows: [tag] } = await pool.query(`SELECT device FROM tags WHERE id=$1`, [id]);
  if (!tag) return res.status(404).json({ error: 'gone' });
  if (tag.device === u.device) return res.status(400).json({ error: "Can't vote on your own drawing" });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (value === 0) await client.query(`DELETE FROM votes WHERE tag_id=$1 AND device=$2`, [id, u.device]);
    else await client.query(`INSERT INTO votes (tag_id, device, value) VALUES ($1,$2,$3)
      ON CONFLICT (tag_id, device) DO UPDATE SET value=EXCLUDED.value`, [id, u.device, value]);
    const { rows: [s] } = await client.query(
      `UPDATE tags SET score = (SELECT coalesce(sum(value),0) FROM votes WHERE tag_id=$1) WHERE id=$1 RETURNING score`, [id]);
    await client.query('COMMIT');
    res.json({ score: s.score });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ---- Thread ----
app.get('/api/posts', wrap(async (req, res) => {
  const since = parseInt(req.query.since) || 0;
  const { rows } = await pool.query(
    `SELECT id, nick, body, created_at FROM posts WHERE NOT hidden AND id > $1 ORDER BY id DESC LIMIT 100`, [since]);
  res.json(rows.reverse());
}));

app.post('/api/posts', wrap(async (req, res) => {
  const u = await who(req, res); if (!u) return;
  const body = String((req.body && req.body.body) || '').trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: 'empty' });
  const { rows: [{ n }] } = await pool.query(
    `SELECT count(*)::int n FROM posts WHERE device=$1 AND created_at > now() - interval '1 minute'`, [u.device]);
  if (n >= POSTS_PER_MIN) return res.status(429).json({ error: 'Slow down' });
  const { rows: [p] } = await pool.query(
    `INSERT INTO posts (device, nick, body) VALUES ($1,$2,$3) RETURNING id`, [u.device, u.nick, body]);
  res.json({ id: p.id });
}));

// ---- Poop map ----
// Exact location is never stored: snap to a ~1 km grid cell, then scatter randomly inside that cell.
const GRID = 0.01;              // degrees (~1.1 km north-south)
const DROP_COOLDOWN_MIN = 10;   // pins are permanent, like the original app
function fuzz(lat, lng) {
  const cell = v => Math.floor(v / GRID) * GRID;
  return [cell(lat) + Math.random() * GRID, cell(lng) + Math.random() * GRID];
}
// Map view loads only pins inside the visible area (s,w,n,e). Newest first, capped.
app.get('/api/drops', wrap(async (req, res) => {
  const s = +req.query.s, w = +req.query.w, n = +req.query.n, e = +req.query.e;
  const box = [s, w, n, e].every(Number.isFinite);
  const where = !box ? 'true' : (w <= e ? 'lat BETWEEN $1 AND $3 AND lng BETWEEN $2 AND $4'
                                        : 'lat BETWEEN $1 AND $3 AND (lng >= $2 OR lng <= $4)');
  const { rows } = await pool.query(`SELECT id, nick, lat, lng, created_at FROM drops WHERE ${where}
    ORDER BY id DESC LIMIT 3000`, box ? [s, w, n, e] : []);
  const { rows: [t] } = await pool.query(`SELECT count(*)::int total FROM drops`);
  res.json({ total: t.total, drops: rows });
}));
app.post('/api/drops', wrap(async (req, res) => {
  const u = await who(req, res); if (!u) return;
  const lat = +req.body.lat, lng = +req.body.lng;
  if (!(Math.abs(lat) <= 85 && Math.abs(lng) <= 180)) return res.status(400).json({ error: 'bad location' });
  const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int n FROM drops WHERE device=$1
    AND created_at > now() - make_interval(mins => ${DROP_COOLDOWN_MIN})`, [u.device]);
  if (n) return res.status(429).json({ error: `One drop every ${DROP_COOLDOWN_MIN} minutes, champ` });
  const [flat, flng] = fuzz(lat, lng);
  const { rows: [d] } = await pool.query(`INSERT INTO drops (device, nick, lat, lng) VALUES ($1,$2,$3,$4)
    RETURNING id, nick, lat, lng, created_at`, [u.device, u.nick, flat, flng]);
  res.json(d);
}));

// ---- Poop Run high scores (one best score per device) ----
const MAX_POINTS_PER_SEC = 30;   // the game tops out around 22/s, so this rejects obviously faked scores
async function leaderboard(device) {
  const { rows: top } = await pool.query(`SELECT u.nick, s.best, s.device = $1 AS mine
    FROM scores s JOIN users u USING (device) ORDER BY s.best DESC, s.updated_at ASC LIMIT 10`, [device]);
  const { rows: [me] } = await pool.query(`SELECT best, (SELECT count(*)::int + 1 FROM scores s2 JOIN users u2 USING (device) WHERE s2.best > s.best) AS rank
    FROM scores s WHERE device = $1`, [device]);
  return { top, me: me || null };
}
app.get('/api/scores', wrap(async (req, res) => res.json(await leaderboard(String(req.get('x-device') || '')))));
app.post('/api/scores', wrap(async (req, res) => {
  const u = await who(req, res); if (!u) return;
  const score = Math.floor(+req.body.score), ms = Math.floor(+req.body.ms);
  if (!(score >= 0 && ms > 0 && ms < 3 * 3600e3 && score <= ms / 1000 * MAX_POINTS_PER_SEC + 10))
    return res.status(400).json({ error: 'That score looks fishy' });
  await pool.query(`INSERT INTO scores (device, nick, best, runs) VALUES ($1,$2,$3,1)
    ON CONFLICT (device) DO UPDATE SET nick = EXCLUDED.nick, runs = scores.runs + 1,
      best = greatest(scores.best, EXCLUDED.best),
      updated_at = CASE WHEN EXCLUDED.best > scores.best THEN now() ELSE scores.updated_at END`, [u.device, u.nick, score]);
  res.json(await leaderboard(u.device));
}));

// ---- Reports (3 reports from different devices hides an item) ----
app.post('/api/report/:kind/:id', wrap(async (req, res) => {
  const u = await who(req, res, { requireName: false }); if (!u) return;
  const kind = req.params.kind === 'post' ? 'post' : 'tag'; const id = parseInt(req.params.id);
  const table = kind === 'post' ? 'posts' : 'tags';
  const r = await pool.query(`INSERT INTO reports VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [kind, id, u.device]);
  if (r.rowCount) await pool.query(
    `UPDATE ${table} SET reports = reports + 1, hidden = (reports + 1 >= ${REPORTS_TO_HIDE}) WHERE id=$1`, [id]);
  res.json({ ok: true });
}));

// ---- Who's on the stall ----
app.post('/api/checkin', wrap(async (req, res) => {
  const u = await who(req, res, { requireName: false }); if (!u) return;
  await pool.query(`INSERT INTO visits (device) VALUES ($1) ON CONFLICT (device) DO UPDATE SET last_seen=now()`, [u.device]);
  const { rows: [s] } = await pool.query(`SELECT
      count(*) FILTER (WHERE last_seen > now() - interval '5 minutes')::int AS now,
      count(*) FILTER (WHERE last_seen > now() - interval '24 hours')::int AS today FROM visits`);
  res.json(s);
}));

// ---- Your account (a device id kept in the browser) ----
// Rename everywhere your name appears.
// ---- Recovery codes ----
// A code like STALL-7F3K-Q9XD-M2PA-W8RT (80 random bits). Only its SHA-256 hash is stored.
// Redeeming it hands the account's device id to the new browser, so both devices share one account.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';   // no 0/O/1/I/L confusion
function newCode() {
  const b = crypto.randomBytes(16); let out = '';
  for (let i = 0; i < 16; i++) out += CODE_ALPHABET[b[i] % CODE_ALPHABET.length];
  return 'STALL-' + out.match(/.{4}/g).join('-');
}
const normCode = c => String(c || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^STALL/, '')
  .replace(/O/g, '0').replace(/[IL]/g, '1');
const hashCode = c => crypto.createHash('sha256').update('stall:' + normCode(c)).digest('hex');
const attempts = new Map();   // ip -> [timestamps], simple brute-force brake
function tooMany(ip) {
  const now = Date.now(), list = (attempts.get(ip) || []).filter(t => now - t < 10 * 60e3);
  list.push(now); attempts.set(ip, list); return list.length > 10;
}
app.post('/api/me/recovery', wrap(async (req, res) => {
  const u = await who(req, res); if (!u) return;
  const code = newCode();
  await pool.query(`UPDATE users SET recovery_hash=$1 WHERE device=$2`, [hashCode(code), u.device]);
  res.json({ code });
}));
app.post('/api/recover', wrap(async (req, res) => {
  if (tooMany(req.ip)) return res.status(429).json({ error: 'Too many tries — wait 10 minutes' });
  const n = normCode(req.body && req.body.code);
  if (n.length !== 16) return res.status(400).json({ error: "That doesn't look like a recovery code" });
  const { rows: [u] } = await pool.query(`SELECT device, nick FROM users WHERE recovery_hash=$1`, [hashCode(n)]);
  if (!u) return res.status(404).json({ error: 'Code not found (it may have been replaced by a newer one)' });
  res.json({ device: u.device, nick: u.nick });
}));

app.get('/api/me', wrap(async (req, res) => {
  const u = await who(req, res, { requireName: false }); if (!u) return;
  res.json({ nick: u.nick });
}));
// Set (first time) or change your name. Names are unique (case-insensitive).
app.post('/api/me/name', wrap(async (req, res) => {
  const device = deviceOf(req, res); if (!device) return;
  const c = cleanName(req.body && req.body.nick);
  if (c.error) return res.status(400).json({ error: c.error });
  try {
    await pool.query(`INSERT INTO users (device, nick, nick_lower) VALUES ($1,$2,lower($2))
      ON CONFLICT (device) DO UPDATE SET nick=EXCLUDED.nick, nick_lower=EXCLUDED.nick_lower`, [device, c.nick]);
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: `"${c.nick}" is taken — try another` });
    throw e;
  }
  for (const t of ['tags', 'posts', 'drops', 'scores'])
    await pool.query(`UPDATE ${t} SET nick=$1 WHERE device=$2`, [c.nick, device]);
  res.json({ nick: c.nick });
}));
// Permanently delete everything tied to this device.
app.delete('/api/me', wrap(async (req, res) => {
  const u = await who(req, res, { requireName: false }); if (!u) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: voted } = await client.query(`DELETE FROM votes WHERE device=$1 RETURNING tag_id`, [u.device]);
    const ids = [...new Set(voted.map(r => r.tag_id))];
    if (ids.length) await client.query(`UPDATE tags t SET score = (SELECT coalesce(sum(value),0) FROM votes v WHERE v.tag_id=t.id)
      WHERE id = ANY($1)`, [ids]);
    const n = {};
    for (const t of ['tags', 'posts', 'drops', 'scores', 'visits', 'reports', 'users'])
      n[t] = (await client.query(`DELETE FROM ${t} WHERE device=$1`, [u.device])).rowCount;
    n.votes = voted.length;
    await client.query('COMMIT');
    res.json({ deleted: n });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ---- Admin: wipe everything a device posted ----
app.delete('/api/admin/device/:device', wrap(async (req, res) => {
  if (!ADMIN_TOKEN || req.get('x-admin') !== ADMIN_TOKEN) return res.status(403).json({ error: 'no' });
  const a = await pool.query(`UPDATE tags SET hidden=true WHERE device=$1`, [req.params.device]);
  const b = await pool.query(`UPDATE posts SET hidden=true WHERE device=$1`, [req.params.device]);
  const c = await pool.query(`DELETE FROM drops WHERE device=$1`, [req.params.device]);
  const d = await pool.query(`DELETE FROM scores WHERE device=$1`, [req.params.device]);
  res.json({ tags: a.rowCount, posts: b.rowCount, drops: c.rowCount, scores: d.rowCount });
}));
app.get('/api/admin/tag/:id', wrap(async (req, res) => {
  if (!ADMIN_TOKEN || req.get('x-admin') !== ADMIN_TOKEN) return res.status(403).json({ error: 'no' });
  const { rows: [t] } = await pool.query(`SELECT id, device, nick, created_at, score, reports, hidden FROM tags WHERE id=$1`, [req.params.id]);
  res.json(t || null);
}));

migrate().then(() => app.listen(PORT, () => console.log(`The Stall on :${PORT}`)))
  .catch(e => { console.error('DB init failed', e); process.exit(1); });
