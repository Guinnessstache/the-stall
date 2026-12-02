// The Stall — client
const $ = s => document.querySelector(s);
const W = 1000, H = 1400;               // wall coordinate space (portrait stall door)
const FADE_MS = 6 * 3600e3;             // drawings fade during their last 6 hours
const PAINT = '#cfc6ad';                // stall paint color — draw with it to paint over things
const COLORS = ['#1a1a1a', '#6b3e1d', '#c0392b', '#1e5bb8', '#1f8a3b', '#8e44ad', PAINT];
const SIZES = [5, 12, 26];

// ---- identity ----
let device = localStorage.getItem('stall.device');   // NOTE: acts as the account key — never shown to other users
if (!device) { device = crypto.randomUUID(); localStorage.setItem('stall.device', device); }
let nick = localStorage.getItem('stall.nick');   // cached; the server's registered name is the source of truth
// Returns true if this device has a name; otherwise opens the (required) name screen and returns false.
function ensureNick() { if (nick) return true; openGate(); return false; }
function openGate() { $('#gate').classList.add('open'); setTimeout(() => $('#gateInput').focus(), 50); }
async function submitGate() {
  const n = $('#gateInput').value.trim(); $('#gateErr').textContent = '';
  try {
    const r = await api('POST', '/api/me/name', { nick: n });
    nick = r.nick; localStorage.setItem('stall.nick', nick); $('#gate').classList.remove('open');
    hint(`Welcome, ${nick}!`); checkin().catch(() => {});
  } catch (e) { $('#gateErr').textContent = e.message; }
}
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', 'x-device': device },
    body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (j.needName) { nick = null; localStorage.removeItem('stall.nick'); openGate(); }
  if (!r.ok) throw new Error(j.error || 'Something went wrong');
  return j;
}
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(toast.h); toast.h = setTimeout(() => t.style.display = 'none', 2600); }
function hint(msg) { const h = $('#hint'); h.textContent = msg; h.style.opacity = 1; clearTimeout(hint.h); hint.h = setTimeout(() => h.style.opacity = 0, 2200); }
const ago = ms => ms < 60e3 ? 'just now' : ms < 3600e3 ? Math.round(ms / 60e3) + 'm' : ms < 86400e3 ? Math.round(ms / 3600e3) + 'h' : Math.round(ms / 86400e3) + 'd';

// ---- tabs ----
document.querySelectorAll('nav button').forEach(b => b.onclick = () => {
  document.querySelectorAll('nav button, section').forEach(e => e.classList.remove('active'));
  b.classList.add('active'); $('#' + b.dataset.tab).classList.add('active');
  if (window.PoopRun) b.dataset.tab === 'gameTab' ? PoopRun.open() : PoopRun.pause();
  if (b.dataset.tab === 'stallTab') resize(); else if (b.dataset.tab === 'mapTab') openMap();
  else if (b.dataset.tab === 'threadTab') scrollThread();
});

// ---- wall canvas ----
const cv = $('#wall'), ctx = cv.getContext('2d');
let scale = 1, dpr = 1;
const door = document.createElement('canvas'); door.width = W; door.height = H;
(function paintDoor() {
  const d = door.getContext('2d');
  const g = d.createLinearGradient(0, 0, W, 0);
  g.addColorStop(0, '#c4bba1'); g.addColorStop(.5, '#d4cbb2'); g.addColorStop(1, '#c2b99f');
  d.fillStyle = g; d.fillRect(0, 0, W, H);
  for (let i = 0; i < 2500; i++) { d.fillStyle = `rgba(0,0,0,${Math.random() * .035})`; d.fillRect(Math.random() * W, Math.random() * H, 2, 2); }
  d.strokeStyle = 'rgba(0,0,0,.18)'; d.lineWidth = 10; d.strokeRect(5, 5, W - 10, H - 10);
  const screw = (x, y) => { d.fillStyle = '#9b9688'; d.beginPath(); d.arc(x, y, 9, 0, 7); d.fill();
    d.strokeStyle = '#6d695f'; d.lineWidth = 2; d.beginPath(); d.moveTo(x - 6, y); d.lineTo(x + 6, y); d.stroke(); };
  [[40, 40], [W - 40, 40], [40, H - 40], [W - 40, H - 40]].forEach(p => screw(...p));
  // coat hook
  d.fillStyle = '#8a8f94'; d.fillRect(W / 2 - 22, 70, 44, 60); d.strokeStyle = '#8a8f94'; d.lineWidth = 12; d.lineCap = 'round';
  d.beginPath(); d.moveTo(W / 2, 120); d.quadraticCurveTo(W / 2, 175, W / 2 + 40, 165); d.stroke();
  // slide lock
  d.fillStyle = '#9da2a7'; d.fillRect(W - 70, H / 2 - 50, 50, 100); d.fillStyle = '#c0392b'; d.fillRect(W - 62, H / 2 - 18, 34, 36);
})();

function resize() {
  const wrap = $('#wallWrap'), r = wrap.getBoundingClientRect();
  scale = Math.min((r.width - 16) / W, (r.height - 16) / H);
  dpr = window.devicePixelRatio || 1;
  cv.style.width = W * scale + 'px'; cv.style.height = H * scale + 'px';
  cv.width = Math.round(W * scale * dpr); cv.height = Math.round(H * scale * dpr);
  render();
}
window.addEventListener('resize', resize);

// ---- state ----
let tags = [];           // live drawings, oldest first (newer paint over older)
let maxId = 0, serverSkew = 0;
let draft = [], cur = null;
let color = COLORS[0], sizeIdx = 1, mode = 'draw', selected = null;

function drawStroke(s) {
  ctx.strokeStyle = s.c; ctx.fillStyle = s.c; ctx.lineWidth = s.w;
  const p = s.p;
  if (p.length === 2) { ctx.beginPath(); ctx.arc(p[0], p[1], s.w / 2, 0, 7); ctx.fill(); return; }
  ctx.beginPath(); ctx.moveTo(p[0], p[1]);
  for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
  ctx.stroke();
}
function render() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, 0);
  ctx.drawImage(door, 0, 0);
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const now = Date.now() + serverSkew;
  for (const t of tags) {
    if (!t.strokes) continue;
    const left = t.expires - now;
    ctx.globalAlpha = Math.max(.15, Math.min(1, left / FADE_MS));
    if (t === selected) { ctx.shadowColor = '#e8b04a'; ctx.shadowBlur = 25; }
    t.strokes.forEach(drawStroke);
    ctx.shadowBlur = 0;
  }
  ctx.globalAlpha = 1;
  draft.forEach(drawStroke);
}

// ---- drawing input ----
function wallPt(e) { const r = cv.getBoundingClientRect(); return [Math.round((e.clientX - r.left) / scale), Math.round((e.clientY - r.top) / scale)]; }
cv.addEventListener('pointerdown', e => {
  if (mode === 'vote') return pick(wallPt(e));
  cv.setPointerCapture(e.pointerId);
  cur = { c: color, w: SIZES[sizeIdx], p: wallPt(e) }; draft.push(cur); render();
});
cv.addEventListener('pointermove', e => {
  if (!cur) return;
  const [x, y] = wallPt(e), p = cur.p;
  if (Math.hypot(x - p[p.length - 2], y - p[p.length - 1]) < 3) return;
  p.push(x, y); render();
});
['pointerup', 'pointercancel'].forEach(ev => cv.addEventListener(ev, () => cur = null));

$('#swatches').innerHTML = COLORS.map(c => `<button class="sw${c === color ? ' sel' : ''}" data-c="${c}" title="${c === PAINT ? 'Stall paint (paint over)' : ''}" style="background:${c}"></button>`).join(' ');
$('#swatches').onclick = e => { const c = e.target.dataset.c; if (!c) return; color = c;
  document.querySelectorAll('.sw').forEach(s => s.classList.toggle('sel', s.dataset.c === c));
  if (c === PAINT) hint('Stall paint — cover up stuff you don\'t like'); setMode('draw'); };
$('#size').onclick = () => { sizeIdx = (sizeIdx + 1) % SIZES.length; $('#size').style.fontSize = [10, 16, 24][sizeIdx] + 'px'; };
$('#size').style.fontSize = '16px';
$('#undo').onclick = () => { draft.pop(); render(); };
$('#clear').onclick = () => { draft = []; render(); };
$('#post').onclick = async () => {
  if (!draft.length) return hint('Draw something first');
  if (!ensureNick()) return;
  try { await api('POST', '/api/tags', { strokes: draft }); draft = []; await loadWall(); hint('Posted to the stall ✍️'); }
  catch (e) { toast(e.message); }
};

// ---- voting ----
function setMode(m) { mode = m; $('#modeDraw').classList.toggle('sel', m === 'draw'); $('#modeVote').classList.toggle('sel', m === 'vote');
  if (m === 'draw') closeCard(); else hint('Tap a drawing to vote on it'); }
$('#modeDraw').onclick = () => setMode('draw');
$('#modeVote').onclick = () => setMode('vote');

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
function hits(t, x, y) {
  return t.strokes && t.strokes.some(s => {
    const p = s.p, r = s.w / 2 + 14;
    if (p.length === 2) return Math.hypot(x - p[0], y - p[1]) < r;
    for (let i = 2; i < p.length; i += 2) if (segDist(x, y, p[i - 2], p[i - 1], p[i], p[i + 1]) < r) return true;
    return false;
  });
}
function pick([x, y]) {
  for (let i = tags.length - 1; i >= 0; i--) if (hits(tags[i], x, y)) { selected = tags[i]; showCard(); render(); return; }
  closeCard();
}
function showCard() {
  const t = selected, now = Date.now() + serverSkew, c = $('#card');
  c.querySelector('.who').textContent = `${t.nick}${t.mine ? ' (you)' : ''}`;
  c.querySelector('.meta').textContent = `Drawn ${ago(now - t.created).replace(/^(\d+\w)$/, '$1 ago')} · ${t.score >= 0 ? '+' : ''}${t.score} votes · fades in ${ago(t.expires - now)}`;
  c.querySelectorAll('[data-vote]').forEach(b => { b.classList.toggle('sel', +b.dataset.vote === t.my_vote); b.disabled = t.mine; });
  c.style.display = 'block';
}
function closeCard() { selected = null; $('#card').style.display = 'none'; render(); }
$('#card').addEventListener('click', async e => {
  const v = e.target.closest('[data-vote]'); if (!v || !selected) return;
  const t = selected, val = +v.dataset.vote === t.my_vote ? 0 : +v.dataset.vote;   // tap again to undo
  try { const r = await api('POST', `/api/tags/${t.id}/vote`, { value: val }); t.my_vote = val || null; t.score = r.score; await loadWall(); if (selected) showCard(); }
  catch (err) { toast(err.message); }
});
$('#reportTag').onclick = async () => {
  if (!selected || !confirm('Report this drawing as offensive?')) return;
  try { await api('POST', `/api/report/tag/${selected.id}`); hint('Reported — thanks'); closeCard(); } catch (e) { toast(e.message); }
};

// ---- sync ----
async function loadWall() {
  const r = await api('GET', `/api/wall?since=${maxId}`);
  serverSkew = new Date(r.now) - Date.now();
  const old = new Map(tags.map(t => [t.id, t]));
  tags = r.tags.map(x => {
    const t = old.get(x.id) || { id: x.id };
    if (x.strokes) t.strokes = x.strokes;
    Object.assign(t, { nick: x.nick, score: x.score, my_vote: x.my_vote, mine: x.mine,
      created: +new Date(x.created_at), expires: +new Date(x.expires_at) });
    maxId = Math.max(maxId, x.id); return t;
  }).filter(t => t.strokes);
  if (selected) { selected = tags.find(t => t.id === selected.id) || null; if (!selected) closeCard(); }
  render();
}

// ---- thread ----
let lastPost = 0;
function scrollThread() { const t = $('#thread'); t.scrollTop = t.scrollHeight; }
async function loadPosts() {
  const posts = await api('GET', `/api/posts?since=${lastPost}`);
  if (!posts.length) return;
  const th = $('#thread'), atBottom = th.scrollHeight - th.scrollTop - th.clientHeight < 60;
  for (const p of posts) {
    lastPost = Math.max(lastPost, p.id);
    const el = document.createElement('div'); el.className = 'msg';
    el.innerHTML = `<div class="h"><b></b><span></span><a title="Report">🚩</a></div><div class="b"></div>`;
    el.querySelector('b').textContent = p.nick;
    el.querySelector('span').textContent = new Date(p.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    el.querySelector('.b').textContent = p.body;
    el.querySelector('a').onclick = async () => { if (confirm('Report this post?')) { await api('POST', `/api/report/post/${p.id}`).catch(() => {}); el.remove(); } };
    th.appendChild(el);
  }
  if (atBottom) scrollThread();
}
$('#compose').onsubmit = async e => {
  e.preventDefault(); const body = $('#msg').value.trim(); if (!body) return;
  if (!ensureNick()) return;
  try { await api('POST', '/api/posts', { body }); $('#msg').value = ''; await loadPosts(); scrollThread(); } catch (err) { toast(err.message); }
};

// ---- poop map ----
let map = null, dropLayer = null, myDropIds = new Set(JSON.parse(localStorage.getItem('stall.drops') || '[]'));
function openMap() {
  if (typeof L === 'undefined') return toast('Map failed to load — check your connection');
  if (!map) {
    map = L.map('map', { zoomControl: false, worldCopyJump: true }).setView([39.5, -98.35], 4);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
    dropLayer = L.layerGroup().addTo(map);
    let mv; map.on('moveend', () => { countNear(); clearTimeout(mv); mv = setTimeout(() => loadDrops().catch(() => {}), 400); });
    locate(false);
  }
  setTimeout(() => map.invalidateSize(), 50);
  loadDrops().catch(() => {});
}
function getPos() {
  return new Promise((ok, no) => {
    if (!navigator.geolocation) return no(new Error('Location not supported on this device'));
    navigator.geolocation.getCurrentPosition(p => ok([p.coords.latitude, p.coords.longitude]),
      () => no(new Error('Location permission denied')), { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 });
  });
}
async function locate(loud) {
  try { const [la, ln] = await getPos(); map.setView([la, ln], 12); countNear(); }
  catch (e) { if (loud) toast(e.message); }
}
let drops = [], dropTotal = 0;
async function loadDrops() {
  if (!map) return;
  const b = map.getBounds().pad(0.25), wrapLng = v => ((v + 540) % 360) - 180;
  const wide = b.getEast() - b.getWest() >= 360;
  const q = `s=${b.getSouth()}&n=${b.getNorth()}&w=${wide ? -180 : wrapLng(b.getWest())}&e=${wide ? 180 : wrapLng(b.getEast())}`;
  const r = await api('GET', '/api/drops?' + q); drops = r.drops; dropTotal = r.total;
  if (!dropLayer) return;
  dropLayer.clearLayers();
  const now = Date.now() + serverSkew;
  for (const d of drops) {
    const age = now - new Date(d.created_at), mine = myDropIds.has(d.id);
    const icon = L.divIcon({ className: '', html: `<div class="poo${mine ? ' mine' : ''}">💩</div>`, iconSize: [30, 30], iconAnchor: [15, 15] });
    const m = L.marker([d.lat, d.lng], { icon }).addTo(dropLayer);
    const pop = document.createElement('div');
    pop.innerHTML = '<b></b><br><small></small>';
    pop.querySelector('b').textContent = (mine ? 'You' : d.nick) + ' was here';
    pop.querySelector('small').textContent = new Date(d.created_at).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' · approx. area';
    m.bindPopup(pop);
  }
  countNear();
}
function countNear() {
  if (!map) return;
  const b = map.getBounds(), n = drops.filter(d => b.contains([d.lat, d.lng])).length;
  $('#mapStat').textContent = `${n} 💩 in view · ${dropTotal} all-time`;
}
$('#findMe').onclick = () => map && locate(true);
$('#drop').onclick = async () => {
  if (!map) return toast('Map is still loading');
  if (!ensureNick()) return;
  try {
    const [lat, lng] = await getPos();
    const d = await api('POST', '/api/drops', { lat, lng });
    myDropIds.add(d.id); localStorage.setItem('stall.drops', JSON.stringify([...myDropIds].slice(-50)));
    map.setView([d.lat, d.lng], 13); await loadDrops(); hint('Dropped 💩 (location blurred to ~1 km)');
  } catch (e) { toast(e.message); }
};

// ---- occupancy ----
async function checkin() {
  const s = await api('POST', '/api/checkin');
  $('#occNow').textContent = s.now; $('#occToday').textContent = s.today;
  document.querySelector('.lamp').classList.toggle('on', s.now > 1);
}

// ---- account settings ----
const sheet = $('#sheetBg');
$('#gear').onclick = () => { $('#nameInput').value = nick || ''; sheet.classList.add('open'); };
$('#closeSheet').onclick = () => sheet.classList.remove('open');
sheet.onclick = e => { if (e.target === sheet) sheet.classList.remove('open'); };
$('#saveName').onclick = async () => {
  const n = $('#nameInput').value.trim().slice(0, 20);
  if (!n) return toast('Pick a name');
  try {
    nick = (await api('POST', '/api/me/name', { nick: n })).nick;
    localStorage.setItem('stall.nick', nick); sheet.classList.remove('open'); hint(`You're now ${nick}`);
    $('#thread').innerHTML = ''; lastPost = 0;
    await Promise.all([loadWall(), loadPosts()]);
  } catch (e) { toast(e.message); }
};
$('#wipe').onclick = async () => {
  if (!confirm('Delete ALL your drawings, votes, posts, map pins and high score? This cannot be undone.')) return;
  if (prompt('Type DELETE to confirm') !== 'DELETE') return toast('Cancelled');
  try {
    await api('DELETE', '/api/me');
    Object.keys(localStorage).filter(k => k.startsWith('stall.')).forEach(k => localStorage.removeItem(k));
    alert('Your data is gone. Starting fresh!'); location.reload();
  } catch (e) { toast(e.message); }
};

// ---- recovery codes ----
async function redeem(code) {
  const r = await api('POST', '/api/recover', { code });
  Object.keys(localStorage).filter(k => k.startsWith('stall.')).forEach(k => localStorage.removeItem(k));
  localStorage.setItem('stall.device', r.device); localStorage.setItem('stall.nick', r.nick);
  alert(`Welcome back, ${r.nick}!`); location.reload();
}
$('#gateHaveCode').onclick = async e => {
  e.preventDefault();
  const c = prompt('Enter your recovery code (STALL-XXXX-XXXX-XXXX-XXXX):'); if (!c) return;
  try { await redeem(c); } catch (err) { $('#gateErr').textContent = err.message; }
};
$('#getCode').onclick = async () => {
  if (!confirm('Make a new recovery code? Any older code you saved will stop working.')) return;
  try { const r = await api('POST', '/api/me/recovery'); $('#codeText').textContent = r.code; $('#codeBox').classList.add('show'); }
  catch (e) { toast(e.message); }
};
$('#copyCode').onclick = async () => {
  try { await navigator.clipboard.writeText($('#codeText').textContent); hint('Copied — save it somewhere safe'); }
  catch { hint('Long-press the code to copy it'); }
};
$('#useCode').onclick = async () => {
  if (!confirm("Switch this device to another account? You'll lose access to the current one unless you've saved its recovery code.")) return;
  const c = prompt('Enter the recovery code:'); if (!c) return;
  try { await redeem(c); } catch (e) { toast(e.message); }
};
$('#gear').addEventListener('click', () => { $('#codeBox').classList.remove('show'); $('#codeText').textContent = ''; });

// ---- name gate ----
$('#gateGo').onclick = submitGate;
$('#gateInput').addEventListener('keydown', e => { if (e.key === 'Enter') submitGate(); });
api('GET', '/api/me').then(r => {
  if (r.nick) { nick = r.nick; localStorage.setItem('stall.nick', nick); }
  else { nick = null; localStorage.removeItem('stall.nick'); openGate(); }
}).catch(() => {});

// ---- boot ----
resize();
const safe = f => () => f().catch(() => {});
safe(loadWall)(); safe(loadPosts)(); safe(checkin)();
setInterval(() => { if (!document.hidden) safe(loadWall)(); }, 5000);
setInterval(() => { if (!document.hidden) safe(loadPosts)(); }, 5000);
setInterval(() => { if (!document.hidden) safe(checkin)(); }, 60000);
setInterval(render, 60000); // keep fades moving
setInterval(() => { if (!document.hidden && map && $('#mapTab').classList.contains('active')) loadDrops().catch(() => {}); }, 30000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
