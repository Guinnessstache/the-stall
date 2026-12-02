// Poop Run — Chrome-dino-style runner. Tap / space / ↑ to jump (hold for a higher jump).
window.PoopRun = (() => {
  let W = 800; const H = 260, GROUND = 222;   // narrower world on phones so the game is taller on screen
  const GRAV = 2600, JUMP_V = -860, SPEED0 = 380, ACCEL = 12, SPEED_MAX = 950, PX_PER_POINT = 40;
  const cv = document.getElementById('game'), ctx = cv.getContext('2d');
  const EMOJI_FONT = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';

  // Pre-render emoji to sprites so drawing is cheap and sizes are consistent across phones.
  function sprite(ch, size) {
    const c = document.createElement('canvas'), s = Math.ceil(size * 1.25);
    c.width = c.height = s * 2; const g = c.getContext('2d'); g.scale(2, 2);
    g.font = `${size}px ${EMOJI_FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(ch, s / 2, s / 2 + size * 0.06); c.s = s; return c;
  }
  const SPR = { poo: sprite('💩', 46), tp: sprite('🧻', 38), plunger: sprite('🪠', 56), fly: sprite('🪰', 30), skull: sprite('💀', 22) };
  const KINDS = {
    tp:      { spr: 'tp', w: 30, h: 34, y: 0 },
    tp2:     { spr: 'tp', w: 62, h: 34, y: 0, double: true },
    plunger: { spr: 'plunger', w: 26, h: 52, y: 0 },
    fly:     { spr: 'fly', w: 26, h: 20, y: 64 },   // hovers at head height: stay down to pass under it
  };

  let state = 'ready', p, obs, speed, dist, nextGap, t0, best = +localStorage.getItem('stall.poorun.best') || 0;
  let last = 0, raf = 0, active = false, overAt = 0, holding = false, newBest = false, floorX = 0;

  function reset() {
    p = { y: 0, vy: 0, air: false, rot: 0 };   // y = height above ground
    obs = []; speed = SPEED0; dist = 0; nextGap = 500; newBest = false;
  }
  reset();

  function size() {
    const dpr = window.devicePixelRatio || 1, cssW = cv.clientWidth || 800;
    W = cssW < 600 ? 560 : 800;
    cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssW * H / W * dpr);
    cv.style.height = cssW * H / W + 'px';
  }
  window.addEventListener('resize', () => { if (active) { size(); draw(); } });

  function jump() {
    if (state === 'ready') { if (!ensureNick()) return; state = 'run'; t0 = performance.now(); }
    if (state === 'over') { if (performance.now() - overAt < 500) return; reset(); state = 'run'; t0 = performance.now(); }
    if (!p.air) { p.vy = JUMP_V; p.air = true; }
  }
  cv.addEventListener('pointerdown', e => { e.preventDefault(); holding = true; jump(); });
  // Big thumb button at the bottom of the screen — press = jump, hold = higher jump.
  const btn = document.getElementById('jumpBtn');
  btn.addEventListener('pointerdown', e => { e.preventDefault(); btn.setPointerCapture(e.pointerId); btn.classList.add('down'); holding = true; jump(); });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(ev => btn.addEventListener(ev, () => { btn.classList.remove('down'); holding = false; }));
  btn.addEventListener('contextmenu', e => e.preventDefault());
  window.addEventListener('pointerup', () => holding = false);
  window.addEventListener('keydown', e => {
    if (!active || !(e.code === 'Space' || e.code === 'ArrowUp')) return;
    if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
    e.preventDefault(); if (!e.repeat) { holding = true; jump(); }
  });
  window.addEventListener('keyup', e => { if (e.code === 'Space' || e.code === 'ArrowUp') holding = false; });

  function spawn() {
    const score = dist / PX_PER_POINT, r = Math.random();
    let kind = 'tp';
    if (score > 250 && r < 0.22) kind = 'fly';
    else if (score > 120 && r < 0.45) kind = 'tp2';
    else if (r < 0.7) kind = 'plunger';
    const k = KINDS[kind];
    obs.push({ ...k, kind, x: W + 20, bob: Math.random() * 6 });
    // Gaps widen with speed so every pattern stays jumpable.
    nextGap = speed * 0.62 + 140 + Math.random() * 320;
  }

  function update(dt) {
    speed = Math.min(SPEED_MAX, speed + ACCEL * dt);
    const dx = speed * dt; dist += dx; floorX = (floorX + dx) % 40;
    // physics — releasing early cuts the jump short
    if (p.air) {
      p.vy += GRAV * dt * (p.vy < 0 && !holding ? 2.2 : 1);
      p.y -= p.vy * dt; p.rot += dt * 9;
      if (p.y <= 0) { p.y = 0; p.vy = 0; p.air = false; p.rot = 0; }
    }
    nextGap -= dx; if (nextGap <= 0) spawn();
    for (const o of obs) o.x -= dx;
    obs = obs.filter(o => o.x > -80);
    // collisions (forgiving hitboxes)
    const px = 80, pw = 30, ph = 30, pb = p.y + 4;
    for (const o of obs) {
      const ob = o.y + (o.kind === 'fly' ? Math.sin(dist / 30 + o.bob) * 4 : 0);
      if (px + pw / 2 > o.x - o.w / 2 && px - pw / 2 < o.x + o.w / 2 && pb < ob + o.h && pb + ph > ob) return gameOver();
    }
  }

  async function gameOver() {
    state = 'over'; overAt = performance.now();
    const score = Math.floor(dist / PX_PER_POINT), ms = Math.round(overAt - t0);
    if (score > best) { best = score; newBest = true; localStorage.setItem('stall.poorun.best', best); }
    draw();
    try { renderBoard(await api('POST', '/api/scores', { score, ms })); } catch (e) { toast(e.message); }
  }

  function draw() {
    const k = cv.width / W; ctx.setTransform(k, 0, 0, k, 0, 0);
    // tiled bathroom wall
    ctx.fillStyle = '#f4efe2'; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = '#e3dccb'; ctx.lineWidth = 2;
    const wallX = (dist * 0.25) % 50;
    for (let x = -wallX; x < W; x += 50) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, GROUND); ctx.stroke(); }
    for (let y = 30; y < GROUND; y += 50) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
    // floor
    ctx.fillStyle = '#d9cfb8'; ctx.fillRect(0, GROUND, W, H - GROUND);
    ctx.fillStyle = '#8f8570'; ctx.fillRect(0, GROUND, W, 3);
    ctx.fillStyle = '#c7bca2';
    for (let x = -floorX; x < W; x += 40) ctx.fillRect(x, GROUND + 14, 18, 3);
    // obstacles
    for (const o of obs) {
      const s = SPR[o.spr], yb = GROUND - o.y - (o.kind === 'fly' ? Math.sin(dist / 30 + o.bob) * 4 : 0);
      const drawAt = x => ctx.drawImage(s, x - s.s / 2, yb - s.s + (o.kind === 'fly' ? s.s * 0.2 : s.s * 0.1), s.s, s.s);
      if (o.double) { drawAt(o.x - 15); drawAt(o.x + 15); } else drawAt(o.x);
    }
    // player
    const s = SPR.poo; ctx.save(); ctx.translate(80, GROUND - p.y - s.s / 2 + s.s * 0.08);
    if (state === 'over') ctx.rotate(Math.PI); else ctx.rotate(p.air ? p.rot : 0);
    ctx.drawImage(s, -s.s / 2, -s.s / 2, s.s, s.s); ctx.restore();
    // HUD
    const score = Math.floor(dist / PX_PER_POINT), pad = n => String(n).padStart(5, '0');
    ctx.fillStyle = '#5b5446'; ctx.font = 'bold 20px ui-monospace, Menlo, Consolas, monospace'; ctx.textAlign = 'right';
    ctx.fillText(`HI ${pad(best)}   ${pad(score)}`, W - 16, 32);
    ctx.textAlign = 'center';
    if (state === 'ready') { ctx.font = 'bold 26px system-ui, sans-serif'; ctx.fillText('Tap or press Space to run', W / 2, 105);
      ctx.font = '16px system-ui, sans-serif'; ctx.fillText('Jump the TP and plungers · stay low under flies · hold to jump higher', W / 2, 135); }
    if (state === 'over') { ctx.font = 'bold 30px system-ui, sans-serif'; ctx.fillText(newBest ? '💩 NEW BEST! 💩' : 'FLUSHED', W / 2, 100);
      ctx.font = '17px system-ui, sans-serif'; ctx.fillText('Tap to go again', W / 2, 130); }
  }

  function loop(now) {
    raf = requestAnimationFrame(loop);
    const dt = Math.min(0.05, (now - (last || now)) / 1000); last = now;
    if (state === 'run') update(dt);
    draw();
  }

  function renderBoard(r) {
    const list = document.getElementById('boardList'); list.innerHTML = '';
    if (!r.top.length) list.innerHTML = '<li><span>No scores yet — be the first!</span></li>';
    for (const row of r.top) {
      const li = document.createElement('li'); if (row.mine) li.className = 'me';
      li.innerHTML = '<span></span><b></b>'; li.querySelector('span').textContent = row.nick; li.querySelector('b').textContent = row.best;
      list.appendChild(li);
    }
    document.getElementById('boardMe').textContent = r.me ? `Your best: ${r.me.best} · rank #${r.me.rank}` : 'Finish a run to get on the board.';
    if (r.me && r.me.best > best) { best = r.me.best; localStorage.setItem('stall.poorun.best', best); }
  }

  return {
    open() { active = true; if (document.activeElement) document.activeElement.blur(); size(); last = 0; if (!raf) raf = requestAnimationFrame(loop);
      api('GET', '/api/scores').then(renderBoard).catch(() => {}); },
    pause() { active = false; cancelAnimationFrame(raf); raf = 0;
      if (state === 'run') { state = 'ready'; reset(); } },   // leaving mid-run forfeits it
  };
})();
document.addEventListener('visibilitychange', () => {
  if (document.hidden) PoopRun.pause();
  else if (document.getElementById('gameTab').classList.contains('active')) PoopRun.open();
});
