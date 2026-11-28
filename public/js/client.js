(function () {
  'use strict';
  const {
    TILE, MAP_W, MAP_H, WORLD_W, WORLD_H, grid, isGate, WEAPONS, WEAPON_ORDER, ENEMY_TYPES, PROJ_KINDS, PLAYER,
  } = window.ZL;

  const CFG = window.ZL_CONFIG || {};
  const SERVER_URL = String(CFG.SERVER_URL || '').replace(/\/+$/, '');
  const INTERP_DELAY = 110; // ms behind the newest snapshot that we render remote entities

  // ------------------------------------------------------------------ canvas
  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  let cw = 0, ch = 0, dpr = 1;
  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    cw = window.innerWidth; ch = window.innerHeight;
    canvas.width = Math.floor(cw * dpr); canvas.height = Math.floor(ch * dpr);
    canvas.style.width = cw + 'px'; canvas.style.height = ch + 'px';
  }
  window.addEventListener('resize', resize);
  resize();

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  function lerpAngle(a, b, t) {
    let d = b - a;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    return a + d * t;
  }
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ------------------------------------------------------------------ state
  let socket = null;
  let myId = null;
  let roomCode = '';
  let inGame = false;
  let connecting = false;
  let ping = 0;

  const me = { x: WORLD_W / 2, y: WORLD_H / 2, a: 0, aimD: 100, w: 'pistol', tp: -1 };
  let meState = null; // my entry in the latest snapshot
  let latest = null;  // latest snapshot data
  let lastGameId = -1;
  const snaps = [];   // {t, d}

  const keys = {};
  const mouse = { x: 0, y: 0, down: false };
  let camX = WORLD_W / 2, camY = WORLD_H / 2, zoom = 1;

  const fx = {
    tracers: [], particles: [], explosions: [], floaters: [], banners: [], feed: [],
    flash: {}, hurt: 0, shake: 0,
  };

  // ------------------------------------------------------------------ lobby UI
  const $ = (id) => document.getElementById(id);
  const lobby = $('lobby'), statusEl = $('status'), nameEl = $('name'), codeEl = $('code');
  nameEl.value = localStorage.getItem('zl_name') || '';
  const setStatus = (s) => { statusEl.textContent = s || ''; };

  $('quick').onclick = () => start('quick');
  $('create').onclick = () => start('create');
  $('join').onclick = () => start('join', codeEl.value);
  codeEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') start('join', codeEl.value); });
  nameEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') start('quick'); });

  function loadSocketIO() {
    return new Promise((resolve, reject) => {
      if (window.io) return resolve();
      const s = document.createElement('script');
      s.src = SERVER_URL + '/socket.io/socket.io.js';
      s.onload = () => resolve();
      s.onerror = () => { s.remove(); reject(new Error('Could not reach the game server. Try again in a moment.')); };
      document.head.appendChild(s);
    });
  }

  function connect() {
    socket = window.io(SERVER_URL || undefined, { transports: ['websocket', 'polling'] });
    socket.on('s', onSnapshot);
    socket.on('disconnect', () => { if (inGame) leaveGame('Disconnected from server.'); });
    socket.on('connect_error', () => { if (connecting) setStatus('Waiting for server to respond…'); });
  }

  async function start(mode, code) {
    if (connecting || inGame) return;
    initAudio();
    const name = (nameEl.value.trim() || 'Survivor' + Math.floor(100 + Math.random() * 900)).slice(0, 16);
    localStorage.setItem('zl_name', name);
    if (mode === 'join' && !String(code || '').trim()) { setStatus('Enter a room code.'); return; }
    connecting = true;
    setStatus('Connecting… (a sleeping server can take up to a minute to wake up)');
    try {
      await loadSocketIO();
    } catch (e) {
      setStatus(e.message); connecting = false; return;
    }
    if (!socket) connect();
    const doJoin = () => {
      socket.emit('join', { name, mode, code }, (res) => {
        connecting = false;
        if (!res || res.error) { setStatus(res ? res.error : 'Could not join.'); return; }
        onJoined(res);
      });
    };
    if (socket.connected) doJoin(); else socket.once('connect', doJoin);
  }

  function onJoined(res) {
    myId = res.id;
    roomCode = res.code;
    inGame = true;
    setStatus('');
    lobby.style.display = 'none';
    snaps.length = 0;
    latest = null; meState = null;
    me.tp = -1; me.w = 'pistol';
    lastGameId = -1;
    fx.feed.length = 0;
    pushFeed(`Joined room ${roomCode}. Share the code with friends!`, '#c5e1a5');
  }

  function leaveGame(msg) {
    inGame = false;
    connecting = false;
    lobby.style.display = 'flex';
    setStatus(msg || '');
    if (socket && socket.connected) socket.emit('leave');
  }

  // ------------------------------------------------------------------ input
  window.addEventListener('keydown', (e) => {
    if (!inGame) return;
    keys[e.code] = true;
    if (e.code.startsWith('Digit')) {
      const k = WEAPON_ORDER[+e.code.slice(5) - 1];
      if (k) selectWeapon(k);
    }
    if (e.code === 'KeyQ') cycleWeapon(-1);
    if (e.code === 'KeyE') cycleWeapon(1);
    if (e.code === 'Escape') leaveGame('You left the game.');
    if (e.code === 'Space' || e.code === 'Tab') e.preventDefault();
  });
  window.addEventListener('keyup', (e) => { keys[e.code] = false; });
  window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; mouse.down = false; });
  canvas.addEventListener('mousemove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; });
  canvas.addEventListener('mousedown', (e) => { if (e.button === 0) mouse.down = true; });
  window.addEventListener('mouseup', (e) => { if (e.button === 0) mouse.down = false; });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('wheel', (e) => { if (inGame) { cycleWeapon(e.deltaY > 0 ? 1 : -1); e.preventDefault(); } }, { passive: false });

  const curWave = () => (latest ? Math.max(1, latest.wv) : 1);
  const isUnlocked = (k) => WEAPONS[k].unlock <= curWave();
  const hasAmmo = (k) => WEAPONS[k].inf || (meState && (meState.am[k] | 0) > 0);
  const available = (k) => isUnlocked(k) && hasAmmo(k);

  function selectWeapon(k) { if (available(k)) me.w = k; }
  function cycleWeapon(dir) {
    const i = WEAPON_ORDER.indexOf(me.w);
    for (let s = 1; s <= WEAPON_ORDER.length; s++) {
      const k = WEAPON_ORDER[(i + dir * s + WEAPON_ORDER.length * 2) % WEAPON_ORDER.length];
      if (available(k)) { me.w = k; return; }
    }
  }

  setInterval(() => {
    if (!inGame || !socket || !socket.connected) return;
    socket.emit('i', {
      x: Math.round(me.x * 10) / 10, y: Math.round(me.y * 10) / 10, a: +me.a.toFixed(3), d: Math.round(me.aimD),
      f: mouse.down || !!keys.Space, w: me.w, tp: me.tp,
    });
  }, 33);

  setInterval(() => {
    if (!inGame || !socket || !socket.connected) return;
    const t = performance.now();
    socket.emit('pg', t, () => { ping = Math.round(performance.now() - t); });
  }, 2000);

  // ------------------------------------------------------------------ snapshots + events
  function onSnapshot(d) {
    if (!inGame) return;
    snaps.push({ t: performance.now(), d });
    if (snaps.length > 40) snaps.shift();
    latest = d;
    if (d.g !== lastGameId) { lastGameId = d.g; clearDecals(); }
    meState = d.p.find((p) => p.id === myId) || null;
    if (meState) {
      if (meState.tp !== me.tp) { me.x = meState.x; me.y = meState.y; me.tp = meState.tp; }
      else if (Math.hypot(meState.x - me.x, meState.y - me.y) > 160) { me.x = meState.x; me.y = meState.y; }
      if (!available(me.w)) me.w = available(meState.w) ? meState.w : 'pistol';
    }
    for (const ev of d.ev) handleEvent(ev);
  }

  const playerById = (id) => (latest ? latest.p.find((p) => p.id === id) : null);
  const nameOf = (id) => { const p = playerById(id); return p ? p.n : '?'; };

  function pushFeed(text, color) {
    fx.feed.push({ text, color: color || '#ddd', t: 6 });
    if (fx.feed.length > 6) fx.feed.shift();
  }
  function banner(text, sub, color) {
    fx.banners.push({ text, sub: sub || '', color: color || '#fff', t: 3 });
    if (fx.banners.length > 3) fx.banners.shift();
  }

  function distToMe(x, y) { return Math.hypot(x - me.x, y - me.y); }
  function volAt(x, y) { return clamp(1 - distToMe(x, y) / 900, 0, 1); }

  function handleEvent(ev) {
    switch (ev[0]) {
      case 't': { // tracer
        let [, x1, y1, x2, y2, w, pid] = ev;
        if (pid === myId) { x1 = me.x + Math.cos(me.a) * 16; y1 = me.y + Math.sin(me.a) * 16; }
        fx.tracers.push({ x1, y1, x2, y2, w, life: w === 'rifle' ? 0.25 : 0.07, max: w === 'rifle' ? 0.25 : 0.07 });
        spark(x2, y2, 2, '#ffd27a');
        break;
      }
      case 'f': {
        const [, pid, w] = ev;
        fx.flash[pid] = 0.06;
        const p = pid === myId ? me : playerById(pid);
        const v = p ? volAt(p.x, p.y) : 0.5;
        sfxWeapon(w, v);
        if (pid === myId && (w === 'shotgun' || w === 'rocket' || w === 'rifle')) fx.shake = Math.max(fx.shake, w === 'rifle' ? 3 : 4);
        break;
      }
      case 'b': blood(ev[1], ev[2], 5); break;
      case 'k': {
        const [, x, y, ti, a] = ev;
        blood(x, y, 14);
        splatDecal(x, y, ti === 3 ? 26 : 16);
        corpseDecal(x, y, ti, a);
        if (Math.random() < 0.5) sfxSquish(volAt(x, y));
        break;
      }
      case 'x': {
        const [, x, y, R] = ev;
        fx.explosions.push({ x, y, R, life: 0.45, max: 0.45 });
        for (let i = 0; i < 30; i++) {
          const ang = Math.random() * Math.PI * 2, sp = 60 + Math.random() * 260;
          fx.particles.push({ x, y, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, life: 0.4 + Math.random() * 0.5, max: 0.9,
            color: Math.random() < 0.5 ? '#ffb74d' : '#ff7043', size: 2 + Math.random() * 3, drag: 3 });
        }
        for (let i = 0; i < 10; i++) {
          const ang = Math.random() * Math.PI * 2, sp = 20 + Math.random() * 60;
          fx.particles.push({ x, y, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, life: 1 + Math.random(), max: 2,
            color: 'rgba(60,60,60,0.6)', size: 8 + Math.random() * 10, drag: 1, smoke: true });
        }
        scorchDecal(x, y, R * 0.55);
        fx.shake = Math.max(fx.shake, 12 * volAt(x, y) + 2);
        sfxBoom(volAt(x, y));
        break;
      }
      case 'h':
        if (ev[1] === myId) { fx.hurt = 0.35; sfxHurt(); }
        else { const p = playerById(ev[1]); if (p) blood(p.x, p.y, 4, '#b71c1c'); }
        break;
      case 'za': if (Math.random() < 0.4) sfxGrowl(volAt(ev[1], ev[2]) * 0.7); break;
      case 'dn':
        pushFeed(`${nameOf(ev[1])} is down!`, '#ff7043');
        if (ev[1] === myId) banner('YOU ARE DOWN', 'Hang on — a teammate can revive you', '#ff5252');
        break;
      case 'r':
        pushFeed(`${nameOf(ev[2])} revived ${nameOf(ev[1])}`, '#aed581');
        if (ev[1] === myId) sfxPickup(true);
        break;
      case 'd': pushFeed(`${nameOf(ev[1])} bled out`, '#e57373'); break;
      case 'u': {
        const W = WEAPONS[ev[1]];
        banner('NEW WEAPON', `${W.name}  [${WEAPON_ORDER.indexOf(ev[1]) + 1}]`, '#ffd54f');
        pushFeed(`Unlocked: ${W.name}`, '#ffd54f');
        break;
      }
      case 'w': banner(`WAVE ${ev[1]}`, ev[1] === 1 ? 'Here they come…' : 'Hold the line', '#ef5350'); sfxWave(); break;
      case 'c': banner(`WAVE ${ev[1]} CLEARED`, `+${100 * ev[1]} bonus · ammo resupplied`, '#9ccc65'); break;
      case 'go': banner('GAME OVER', '', '#ff1744'); break;
      case 'rs': pushFeed('New game starting', '#c5e1a5'); break;
      case 'pk':
        if (ev[1] === myId) {
          sfxPickup(ev[2] === 'health');
          fx.floaters.push({ x: me.x, y: me.y - 24, text: ev[2] === 'health' ? '+40 HP' : 'AMMO', color: ev[2] === 'health' ? '#81c784' : '#ffd54f', life: 1 });
        }
        break;
      case 'bx': {
        const x = (ev[1] + 0.5) * TILE, y = (ev[2] + 0.5) * TILE;
        for (let i = 0; i < 14; i++) {
          const ang = Math.random() * Math.PI * 2, sp = 40 + Math.random() * 120;
          fx.particles.push({ x, y, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, life: 0.6, max: 0.6, color: '#8d6e63', size: 3, drag: 4 });
        }
        sfxThunk(volAt(x, y));
        break;
      }
      case 'sp': sfxSpit(volAt(ev[1], ev[2])); break;
      case 'ss': blood(ev[1], ev[2], 6, '#9ccc65'); break;
      case 'j': pushFeed(`${ev[1]} joined`, '#81d4fa'); break;
      case 'l': pushFeed(`${ev[1]} left`, '#90a4ae'); break;
    }
  }

  // ------------------------------------------------------------------ particles
  function spark(x, y, n, color) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, s = 40 + Math.random() * 80;
      fx.particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 0.15, max: 0.15, color, size: 1.5, drag: 6 });
    }
  }
  function blood(x, y, n, color) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, s = 30 + Math.random() * 140;
      fx.particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 0.35 + Math.random() * 0.3, max: 0.65,
        color: color || (Math.random() < 0.5 ? '#7f0000' : '#4e342e'), size: 1.5 + Math.random() * 2.5, drag: 5, decal: !color || color === '#b71c1c' });
    }
  }

  // ------------------------------------------------------------------ decal layer (blood, corpses, scorch marks)
  const decal = document.createElement('canvas');
  decal.width = WORLD_W; decal.height = WORLD_H;
  const dctx = decal.getContext('2d');
  function clearDecals() { dctx.clearRect(0, 0, WORLD_W, WORLD_H); }
  function splatDecal(x, y, r) {
    dctx.fillStyle = 'rgba(90,10,10,0.35)';
    for (let i = 0; i < 6; i++) {
      dctx.beginPath();
      dctx.arc(x + (Math.random() - 0.5) * r * 1.6, y + (Math.random() - 0.5) * r * 1.6, r * (0.2 + Math.random() * 0.5), 0, Math.PI * 2);
      dctx.fill();
    }
  }
  function corpseDecal(x, y, ti, a) {
    const type = ENEMY_TYPES[ti] || 'walker';
    dctx.save();
    dctx.globalAlpha = 0.55;
    dctx.translate(x, y);
    dctx.rotate(a + Math.PI + (Math.random() - 0.5));
    drawZombieBody(dctx, type, 0, true);
    dctx.restore();
  }
  function scorchDecal(x, y, r) {
    const g = dctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(0,0,0,0.55)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    dctx.fillStyle = g;
    dctx.beginPath(); dctx.arc(x, y, r, 0, Math.PI * 2); dctx.fill();
  }

  // ------------------------------------------------------------------ static floor / walls
  const floor = document.createElement('canvas');
  floor.width = WORLD_W; floor.height = WORLD_H;
  (function buildFloor() {
    const g = floor.getContext('2d');
    const rnd = mulberry32(1337);
    for (let ty = 0; ty < MAP_H; ty++) {
      for (let tx = 0; tx < MAP_W; tx++) {
        const x = tx * TILE, y = ty * TILE;
        const v = rnd();
        g.fillStyle = `hsl(${75 + v * 25}, ${8 + v * 6}%, ${14 + v * 4}%)`;
        g.fillRect(x, y, TILE, TILE);
        g.strokeStyle = 'rgba(0,0,0,0.18)';
        g.strokeRect(x + 0.5, y + 0.5, TILE - 1, TILE - 1);
        if (rnd() < 0.1) {
          g.strokeStyle = 'rgba(0,0,0,0.35)';
          g.beginPath();
          g.moveTo(x + rnd() * TILE, y + rnd() * TILE);
          g.lineTo(x + rnd() * TILE, y + rnd() * TILE);
          g.lineTo(x + rnd() * TILE, y + rnd() * TILE);
          g.stroke();
        }
        if (rnd() < 0.06) {
          g.fillStyle = 'rgba(70,100,40,0.35)';
          for (let i = 0; i < 5; i++) g.fillRect(x + rnd() * TILE, y + rnd() * TILE, 2, 4);
        }
        if (isGate[ty * MAP_W + tx]) {
          g.save();
          g.beginPath(); g.rect(x, y, TILE, TILE); g.clip();
          for (let s = -TILE; s < TILE * 2; s += 12) {
            g.fillStyle = 'rgba(255,193,7,0.35)';
            g.beginPath();
            g.moveTo(x + s, y); g.lineTo(x + s + 6, y); g.lineTo(x + s + 6 - TILE, y + TILE); g.lineTo(x + s - TILE, y + TILE);
            g.fill();
          }
          g.restore();
        }
      }
    }
    // shadows
    g.fillStyle = 'rgba(0,0,0,0.45)';
    for (let ty = 0; ty < MAP_H; ty++)
      for (let tx = 0; tx < MAP_W; tx++)
        if (grid[ty * MAP_W + tx]) g.fillRect(tx * TILE + 7, ty * TILE + 7, TILE, TILE);
    // walls and crates
    for (let ty = 0; ty < MAP_H; ty++) {
      for (let tx = 0; tx < MAP_W; tx++) {
        const t = grid[ty * MAP_W + tx];
        if (!t) continue;
        const x = tx * TILE, y = ty * TILE;
        if (t === 1) {
          g.fillStyle = '#2e2724'; g.fillRect(x, y, TILE, TILE);
          g.fillStyle = '#5d4d45'; g.fillRect(x, y, TILE, TILE - 7);
          g.strokeStyle = 'rgba(0,0,0,0.35)'; g.lineWidth = 1;
          for (let r = 0; r < 3; r++) {
            const by = y + r * 8.3;
            g.beginPath(); g.moveTo(x, by + 0.5); g.lineTo(x + TILE, by + 0.5); g.stroke();
            const off = r % 2 ? 0 : 8;
            for (let bx = off; bx < TILE; bx += 16) { g.beginPath(); g.moveTo(x + bx + 0.5, by); g.lineTo(x + bx + 0.5, by + 8.3); g.stroke(); }
          }
          g.fillStyle = 'rgba(255,255,255,0.06)'; g.fillRect(x, y, TILE, 2);
        } else {
          g.fillStyle = '#4e3920'; g.fillRect(x + 1, y + 1, TILE - 2, TILE - 2);
          g.fillStyle = '#8a6537'; g.fillRect(x + 3, y + 3, TILE - 6, TILE - 8);
          g.strokeStyle = '#5d4225'; g.lineWidth = 3;
          g.beginPath(); g.moveTo(x + 4, y + 4); g.lineTo(x + TILE - 4, y + TILE - 6);
          g.moveTo(x + TILE - 4, y + 4); g.lineTo(x + 4, y + TILE - 6); g.stroke();
          g.lineWidth = 1;
        }
      }
    }
  })();

  // minimap base
  const MM_SCALE = 3.4;
  const mini = document.createElement('canvas');
  mini.width = MAP_W * MM_SCALE; mini.height = MAP_H * MM_SCALE;
  (function buildMini() {
    const g = mini.getContext('2d');
    g.fillStyle = 'rgba(20,24,16,0.85)'; g.fillRect(0, 0, mini.width, mini.height);
    for (let ty = 0; ty < MAP_H; ty++)
      for (let tx = 0; tx < MAP_W; tx++) {
        const t = grid[ty * MAP_W + tx];
        if (t) { g.fillStyle = t === 1 ? '#6d5d55' : '#8a6537'; g.fillRect(tx * MM_SCALE, ty * MM_SCALE, MM_SCALE, MM_SCALE); }
        else if (isGate[ty * MAP_W + tx]) { g.fillStyle = '#8d6e1f'; g.fillRect(tx * MM_SCALE, ty * MM_SCALE, MM_SCALE, MM_SCALE); }
      }
  })();

  // ------------------------------------------------------------------ audio (synthesized, no assets)
  let ac = null, master = null, noiseBuf = null;
  function initAudio() {
    if (ac) { if (ac.state === 'suspended') ac.resume(); return; }
    try {
      ac = new (window.AudioContext || window.webkitAudioContext)();
      master = ac.createGain(); master.gain.value = 0.35; master.connect(ac.destination);
      noiseBuf = ac.createBuffer(1, ac.sampleRate, ac.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    } catch (e) { ac = null; }
  }
  function noise(dur, freq, vol, type, endFreq) {
    if (!ac || vol <= 0.01) return;
    const t = ac.currentTime;
    const src = ac.createBufferSource(); src.buffer = noiseBuf;
    const f = ac.createBiquadFilter(); f.type = type || 'lowpass';
    f.frequency.setValueAtTime(freq, t);
    f.frequency.exponentialRampToValueAtTime(endFreq || 120, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(f).connect(g).connect(master);
    src.start(t, Math.random() * 0.5); src.stop(t + dur);
  }
  function tone(freq, endFreq, dur, vol, type) {
    if (!ac || vol <= 0.01) return;
    const t = ac.currentTime;
    const o = ac.createOscillator(); o.type = type || 'square';
    o.frequency.setValueAtTime(freq, t);
    o.frequency.exponentialRampToValueAtTime(endFreq, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(master); o.start(t); o.stop(t + dur);
  }
  function sfxWeapon(w, v) {
    switch (w) {
      case 'pistol': noise(0.12, 3000, 0.5 * v); break;
      case 'uzi': noise(0.07, 2600, 0.35 * v); break;
      case 'shotgun': noise(0.3, 2200, 0.9 * v, 'lowpass', 80); break;
      case 'rifle': noise(0.35, 6000, 0.6 * v, 'lowpass', 200); tone(1800, 200, 0.25, 0.15 * v, 'sawtooth'); break;
      case 'rocket': noise(0.5, 900, 0.6 * v, 'bandpass', 200); break;
      case 'grenade': tone(300, 150, 0.12, 0.2 * v, 'triangle'); break;
      case 'mine': tone(900, 1200, 0.08, 0.2 * v); break;
      case 'barricade': sfxThunk(v); break;
    }
  }
  const sfxBoom = (v) => { noise(1.0, 700, 1.0 * v + 0.1, 'lowpass', 40); tone(90, 30, 0.6, 0.5 * v, 'sine'); };
  const sfxThunk = (v) => { tone(160, 60, 0.15, 0.4 * v, 'triangle'); noise(0.08, 800, 0.3 * v); };
  const sfxHurt = () => { tone(220, 110, 0.18, 0.25, 'sawtooth'); };
  const sfxSquish = (v) => noise(0.15, 600, 0.3 * v, 'bandpass', 150);
  const sfxSpit = (v) => noise(0.2, 1500, 0.25 * v, 'bandpass', 400);
  const sfxPickup = (hp) => { tone(hp ? 500 : 700, hp ? 1000 : 1400, 0.15, 0.2, 'square'); };
  const sfxWave = () => { tone(110, 55, 1.2, 0.35, 'sawtooth'); tone(165, 80, 1.2, 0.2, 'sawtooth'); };
  function sfxGrowl(v) {
    if (!ac || v <= 0.02) return;
    const t = ac.currentTime;
    const o = ac.createOscillator(); o.type = 'sawtooth';
    const base = 60 + Math.random() * 50;
    o.frequency.setValueAtTime(base, t);
    o.frequency.linearRampToValueAtTime(base * 0.7, t + 0.6);
    const lfo = ac.createOscillator(); lfo.frequency.value = 9 + Math.random() * 8;
    const lg = ac.createGain(); lg.gain.value = 12; lfo.connect(lg).connect(o.frequency);
    const f = ac.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 500;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.001, t); g.gain.linearRampToValueAtTime(0.18 * v, t + 0.1); g.gain.exponentialRampToValueAtTime(0.001, t + 0.7);
    o.connect(f).connect(g).connect(master);
    o.start(t); lfo.start(t); o.stop(t + 0.7); lfo.stop(t + 0.7);
  }
  let groanTimer = 2;

  // ------------------------------------------------------------------ interpolation
  function interpState() {
    if (!snaps.length) return null;
    const rt = performance.now() - INTERP_DELAY;
    let a = snaps[0], b = null;
    for (let i = snaps.length - 1; i >= 0; i--) {
      if (snaps[i].t <= rt) { a = snaps[i]; b = snaps[i + 1] || null; break; }
    }
    const alpha = b ? clamp((rt - a.t) / (b.t - a.t || 1), 0, 1) : 0;
    const A = a.d, B = b ? b.d : a.d;
    const zA = new Map(); for (const z of A.z) zA.set(z[0], z);
    const zombies = B.z.map((z) => {
      const o = zA.get(z[0]);
      if (!o) return { id: z[0], t: z[1], x: z[2], y: z[3], a: z[4], hp: z[5] };
      return { id: z[0], t: z[1], x: lerp(o[2], z[2], alpha), y: lerp(o[3], z[3], alpha), a: lerpAngle(o[4], z[4], alpha), hp: z[5] };
    });
    const pA = new Map(); for (const p of A.p) pA.set(p.id, p);
    const players = B.p.map((p) => {
      const o = pA.get(p.id);
      if (!o || o.tp !== p.tp) return { ...p };
      return { ...p, x: lerp(o.x, p.x, alpha), y: lerp(o.y, p.y, alpha), a: lerpAngle(o.a, p.a, alpha) };
    });
    const prA = new Map(); for (const p of A.pr) prA.set(p[0], p);
    const projs = B.pr.map((p) => {
      const o = prA.get(p[0]);
      return o ? [p[0], p[1], lerp(o[2], p[2], alpha), lerp(o[3], p[3], alpha)] : p;
    });
    return { zombies, players, projs };
  }

  // ------------------------------------------------------------------ update
  function update(dt) {
    // aim
    const wx = (mouse.x - cw / 2) / zoom + camX;
    const wy = (mouse.y - ch / 2) / zoom + camY;
    me.a = Math.atan2(wy - me.y, wx - me.x);
    me.aimD = Math.hypot(wx - me.x, wy - me.y);

    // local predicted movement
    if (inGame && meState && meState.st === 0) {
      let mx = (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
      let my = (keys.KeyS || keys.ArrowDown ? 1 : 0) - (keys.KeyW || keys.ArrowUp ? 1 : 0);
      if (mx || my) {
        const l = Math.hypot(mx, my);
        me.x += (mx / l) * PLAYER.speed * dt;
        me.y += (my / l) * PLAYER.speed * dt;
        const c = window.ZL.collideCircle(me.x, me.y, PLAYER.r);
        me.x = c.x; me.y = c.y;
      }
    }

    // fx
    for (const k in fx.flash) { fx.flash[k] -= dt; if (fx.flash[k] <= 0) delete fx.flash[k]; }
    fx.tracers = fx.tracers.filter((t) => (t.life -= dt) > 0);
    fx.explosions = fx.explosions.filter((e) => (e.life -= dt) > 0);
    fx.floaters = fx.floaters.filter((f) => { f.y -= 30 * dt; return (f.life -= dt) > 0; });
    fx.banners = fx.banners.filter((b) => (b.t -= dt) > 0);
    fx.feed = fx.feed.filter((f) => (f.t -= dt) > 0);
    for (const p of fx.particles) {
      p.x += p.vx * dt; p.y += p.vy * dt;
      const f = Math.exp(-p.drag * dt); p.vx *= f; p.vy *= f;
      p.life -= dt;
      if (p.life <= 0 && p.decal) {
        dctx.fillStyle = 'rgba(100,10,10,0.5)';
        dctx.fillRect(p.x, p.y, p.size, p.size);
      }
    }
    fx.particles = fx.particles.filter((p) => p.life > 0);
    if (fx.particles.length > 900) fx.particles.splice(0, fx.particles.length - 900);
    fx.hurt = Math.max(0, fx.hurt - dt);
    fx.shake = Math.max(0, fx.shake - dt * 30);

    // ambient groans
    groanTimer -= dt;
    if (groanTimer <= 0 && latest && latest.z.length) {
      groanTimer = 1.5 + Math.random() * 3;
      const z = latest.z[(Math.random() * latest.z.length) | 0];
      sfxGrowl(volAt(z[2], z[3]));
    }
  }

  // ------------------------------------------------------------------ drawing: entities
  const ZSTYLE = {
    walker:  { body: '#5d7f43', arm: '#6f9450', head: '#8fb36a', scale: 1 },
    runner:  { body: '#8a8a52', arm: '#9e9e63', head: '#c2c47f', scale: 0.85 },
    spitter: { body: '#7cb342', arm: '#689f38', head: '#c6ff00', scale: 1 },
    brute:   { body: '#5e3f63', arm: '#6d4c72', head: '#9c7aa1', scale: 1.55 },
  };

  function drawZombieBody(g, type, t, dead) {
    const s = ZSTYLE[type] || ZSTYLE.walker;
    const k = s.scale;
    const swing = dead ? 0 : Math.sin(t * 8) * 3;
    g.fillStyle = dead ? '#2b2b20' : s.arm;
    // arms reaching forward
    g.fillRect(4 * k, -10 * k + swing * 0.5, 14 * k, 5 * k);
    g.fillRect(4 * k, 5 * k - swing * 0.5, 14 * k, 5 * k);
    g.fillStyle = dead ? '#33332a' : s.body;
    g.beginPath(); g.ellipse(0, 0, 10 * k, 13 * k, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = dead ? '#3d3d30' : s.head;
    g.beginPath(); g.arc(2 * k, 0, 7 * k, 0, Math.PI * 2); g.fill();
    if (!dead) {
      g.fillStyle = type === 'spitter' ? '#ff1744' : '#d50000';
      g.fillRect(6 * k, -3.5 * k, 2.2 * k, 2.2 * k);
      g.fillRect(6 * k, 1.5 * k, 2.2 * k, 2.2 * k);
      if (type === 'brute') {
        g.strokeStyle = 'rgba(0,0,0,0.35)'; g.lineWidth = 2;
        g.beginPath(); g.moveTo(-6 * k, -8 * k); g.lineTo(-2 * k, 6 * k); g.stroke();
      }
    }
  }

  function drawZombie(z, now) {
    const type = ENEMY_TYPES[z.t];
    ctx.save();
    ctx.translate(z.x, z.y);
    // shadow
    const s = (ZSTYLE[type] || ZSTYLE.walker).scale;
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.beginPath(); ctx.ellipse(3, 4, 12 * s, 11 * s, 0, 0, Math.PI * 2); ctx.fill();
    if (type === 'spitter') {
      ctx.fillStyle = 'rgba(198,255,0,0.12)';
      ctx.beginPath(); ctx.arc(0, 0, 22, 0, Math.PI * 2); ctx.fill();
    }
    ctx.rotate(z.a);
    drawZombieBody(ctx, type, now / 1000 + z.id, false);
    ctx.restore();
    if (z.hp < 100) {
      const w = type === 'brute' ? 34 : 22;
      ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(z.x - w / 2, z.y - 22 * s - 4, w, 3);
      ctx.fillStyle = '#e53935'; ctx.fillRect(z.x - w / 2, z.y - 22 * s - 4, (w * z.hp) / 100, 3);
    }
  }

  const GUN_LEN = { pistol: 10, uzi: 13, shotgun: 18, rifle: 24, rocket: 22, grenade: 6, mine: 6, barricade: 6 };

  function drawPlayer(p, isMe, now) {
    const x = p.x, y = p.y, a = p.a;
    if (p.st === 2) {
      ctx.globalAlpha = 0.35;
      ctx.strokeStyle = p.col; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x - 6, y - 6); ctx.lineTo(x + 6, y + 6); ctx.moveTo(x + 6, y - 6); ctx.lineTo(x - 6, y + 6); ctx.stroke();
      ctx.globalAlpha = 1;
      return;
    }
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = 'rgba(0,0,0,0.4)';
    ctx.beginPath(); ctx.ellipse(3, 4, 14, 12, 0, 0, Math.PI * 2); ctx.fill();
    if (p.st === 1) {
      // downed: lying on the ground, pulsing ring
      ctx.rotate(a);
      ctx.fillStyle = '#555';
      ctx.beginPath(); ctx.ellipse(0, 0, 15, 9, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = p.col;
      ctx.beginPath(); ctx.ellipse(-2, 0, 11, 7, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#e0b48a';
      ctx.beginPath(); ctx.arc(10, 0, 5, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
      const pulse = 22 + Math.sin(now / 150) * 3;
      ctx.strokeStyle = 'rgba(255,82,82,0.7)'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, pulse, 0, Math.PI * 2); ctx.stroke();
      if (p.rv > 0) {
        ctx.strokeStyle = '#aed581'; ctx.lineWidth = 4;
        ctx.beginPath(); ctx.arc(x, y, 28, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * p.rv); ctx.stroke();
      }
      ctx.fillStyle = '#ff8a80'; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(`HELP! ${p.bl}s`, x, y + 42);
      return;
    }
    ctx.rotate(a);
    // gun
    const gl = GUN_LEN[p.w] || 10;
    ctx.fillStyle = '#222';
    ctx.fillRect(6, 1, gl + 4, p.w === 'rocket' ? 7 : 4);
    if (p.w === 'rocket') { ctx.fillStyle = '#556b2f'; ctx.fillRect(6, 0, gl, 8); }
    if (fx.flash[p.id] > 0 && WEAPONS[p.w] && WEAPONS[p.w].kind === 'hitscan') {
      ctx.fillStyle = '#fff59d';
      ctx.beginPath(); ctx.moveTo(gl + 10, 3); ctx.lineTo(gl + 24, -2); ctx.lineTo(gl + 20, 3); ctx.lineTo(gl + 24, 8); ctx.closePath(); ctx.fill();
    }
    // arms
    ctx.fillStyle = '#e0b48a';
    ctx.beginPath(); ctx.arc(9, 4, 3.5, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(7, -6, 3.5, 0, Math.PI * 2); ctx.fill();
    // body
    ctx.fillStyle = p.col;
    ctx.beginPath(); ctx.ellipse(0, 0, 10, 13, 0, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.4)'; ctx.lineWidth = 1.5; ctx.stroke();
    // head + cap
    ctx.fillStyle = '#e0b48a';
    ctx.beginPath(); ctx.arc(1, 0, 7, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.beginPath(); ctx.arc(-1, 0, 6.5, Math.PI / 2, (Math.PI * 3) / 2); ctx.fill();
    ctx.restore();

    // name + health
    if (!isMe) {
      ctx.fillStyle = p.col; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(p.n, x, y - 24);
    }
    ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(x - 14, y - 20, 28, 4);
    ctx.fillStyle = p.hp > 50 ? '#66bb6a' : p.hp > 25 ? '#ffca28' : '#ef5350';
    ctx.fillRect(x - 14, y - 20, (28 * p.hp) / 100, 4);
  }

  function drawWorld(now) {
    const st = interpState();
    ctx.drawImage(floor, 0, 0);
    ctx.drawImage(decal, 0, 0);
    if (!latest || !st) return;

    // pickups
    for (const pk of latest.pk) {
      const [, kind, x, y] = pk;
      const bob = Math.sin(now / 200 + pk[0]) * 2;
      ctx.save(); ctx.translate(x, y + bob);
      ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(-7, -4 - bob, 16, 14);
      if (kind === 0) {
        ctx.fillStyle = '#6d7f2a'; ctx.fillRect(-9, -7, 18, 14);
        ctx.fillStyle = '#ffd54f'; ctx.fillRect(-6, -4, 3, 8); ctx.fillRect(-1, -4, 3, 8); ctx.fillRect(4, -4, 3, 8);
      } else {
        ctx.fillStyle = '#eee'; ctx.fillRect(-9, -7, 18, 14);
        ctx.fillStyle = '#e53935'; ctx.fillRect(-2, -5, 4, 10); ctx.fillRect(-5, -2, 10, 4);
      }
      ctx.restore();
    }

    // mines
    for (const m of latest.m) {
      const [, x, y, armed] = m;
      ctx.fillStyle = '#37474f';
      ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = armed && Math.floor(now / 300) % 2 ? '#ff1744' : '#7a1f1f';
      ctx.beginPath(); ctx.arc(x, y, 2.5, 0, Math.PI * 2); ctx.fill();
    }

    // barricades
    for (const b of latest.b) {
      const [, tx, ty, hp] = b;
      const x = tx * TILE, y = ty * TILE;
      ctx.fillStyle = 'rgba(0,0,0,0.4)'; ctx.fillRect(x + 5, y + 5, TILE, TILE);
      ctx.fillStyle = '#6d4c41'; ctx.fillRect(x + 1, y + 1, TILE - 2, TILE - 2);
      ctx.fillStyle = '#a1887f';
      for (let i = 0; i < 3; i++) ctx.fillRect(x + 2, y + 3 + i * 10, TILE - 4, 6);
      ctx.fillStyle = '#9e9e9e';
      ctx.fillRect(x + 5, y + 5, 2, 2); ctx.fillRect(x + TILE - 7, y + 5, 2, 2);
      if (hp < 100) {
        ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(x + 2, y - 5, TILE - 4, 3);
        ctx.fillStyle = '#ffa726'; ctx.fillRect(x + 2, y - 5, ((TILE - 4) * hp) / 100, 3);
      }
    }

    // zombies
    for (const z of st.zombies) drawZombie(z, now);

    // players (others interpolated, me predicted)
    for (const p of st.players) {
      if (p.id === myId) continue;
      drawPlayer(p, false, now);
    }
    if (meState) drawPlayer({ ...meState, x: me.x, y: me.y, a: meState.st === 0 ? me.a : meState.a, w: me.w }, true, now);

    // projectiles
    for (const pr of st.projs) {
      const [, ki, x, y] = pr;
      const kind = PROJ_KINDS[ki];
      if (kind === 'rocket') {
        fx.particles.push({ x, y, vx: (Math.random() - 0.5) * 30, vy: (Math.random() - 0.5) * 30, life: 0.5, max: 0.5, color: 'rgba(120,120,120,0.5)', size: 5, drag: 2, smoke: true });
        ctx.fillStyle = '#ff9800'; ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#fff3e0'; ctx.beginPath(); ctx.arc(x, y, 2.5, 0, Math.PI * 2); ctx.fill();
      } else if (kind === 'grenade') {
        ctx.fillStyle = '#33691e'; ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = Math.floor(now / 120) % 2 ? '#ff5252' : '#222'; ctx.fillRect(x - 1, y - 1, 2, 2);
      } else {
        ctx.fillStyle = 'rgba(198,255,0,0.35)'; ctx.beginPath(); ctx.arc(x, y, 9, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#c6ff00'; ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
      }
    }

    // tracers
    for (const t of fx.tracers) {
      const a = t.life / t.max;
      if (t.w === 'rifle') {
        ctx.strokeStyle = `rgba(128,222,234,${a})`; ctx.lineWidth = 4 * a + 1;
      } else {
        ctx.strokeStyle = `rgba(255,236,150,${0.9 * a})`; ctx.lineWidth = t.w === 'shotgun' ? 1.2 : 1.6;
      }
      ctx.beginPath(); ctx.moveTo(t.x1, t.y1); ctx.lineTo(t.x2, t.y2); ctx.stroke();
    }

    // particles
    for (const p of fx.particles) {
      const a = clamp(p.life / p.max, 0, 1);
      if (p.smoke) {
        ctx.globalAlpha = a * 0.6;
        ctx.fillStyle = p.color;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.size * (1.5 - a * 0.5), 0, Math.PI * 2); ctx.fill();
      } else {
        ctx.globalAlpha = a;
        ctx.fillStyle = p.color;
        ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
      }
    }
    ctx.globalAlpha = 1;

    // explosions
    for (const e of fx.explosions) {
      const k = 1 - e.life / e.max;
      const r = e.R * (0.3 + 0.7 * Math.sqrt(k));
      const g = ctx.createRadialGradient(e.x, e.y, 0, e.x, e.y, r);
      g.addColorStop(0, `rgba(255,255,220,${1 - k})`);
      g.addColorStop(0.4, `rgba(255,160,40,${0.9 * (1 - k)})`);
      g.addColorStop(1, 'rgba(120,30,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(e.x, e.y, r, 0, Math.PI * 2); ctx.fill();
    }

    // floaters
    ctx.textAlign = 'center'; ctx.font = 'bold 13px sans-serif';
    for (const f of fx.floaters) {
      ctx.globalAlpha = clamp(f.life, 0, 1);
      ctx.fillStyle = f.color; ctx.fillText(f.text, f.x, f.y);
    }
    ctx.globalAlpha = 1;

    // barricade placement preview
    if (meState && meState.st === 0 && me.w === 'barricade') {
      const tx = Math.floor((me.x + Math.cos(me.a) * 36) / TILE), ty = Math.floor((me.y + Math.sin(me.a) * 36) / TILE);
      const ok = !window.ZL.isSolid(tx, ty) && !latest.b.some((b) => b[1] === tx && b[2] === ty);
      ctx.strokeStyle = ok ? 'rgba(174,213,129,0.8)' : 'rgba(239,83,80,0.8)';
      ctx.setLineDash([4, 4]); ctx.lineWidth = 2;
      ctx.strokeRect(tx * TILE + 1, ty * TILE + 1, TILE - 2, TILE - 2);
      ctx.setLineDash([]);
    }
  }

  // ------------------------------------------------------------------ HUD
  function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  function drawHUD(now) {
    if (!latest) {
      ctx.fillStyle = '#ccc'; ctx.font = '18px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('Waiting for server…', cw / 2, ch / 2);
      return;
    }
    const d = latest;
    ctx.textBaseline = 'alphabetic';

    // top-left: wave info
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(0,0,0,0.5)'; roundRect(12, 12, 210, 74, 8); ctx.fill();
    ctx.fillStyle = '#ef5350'; ctx.font = 'bold 26px "Trebuchet MS", sans-serif';
    ctx.fillText(d.wv > 0 ? `WAVE ${d.wv}` : 'GET READY', 24, 42);
    ctx.font = '14px sans-serif'; ctx.fillStyle = '#ddd';
    if (d.s === 'playing') ctx.fillText(`Zombies left: ${d.rem}`, 24, 64);
    else if (d.s === 'intermission') ctx.fillText(`Next wave in ${d.tm}s`, 24, 64);
    else ctx.fillText(`Restarting in ${d.tm}s`, 24, 64);
    ctx.fillStyle = '#888'; ctx.font = '11px sans-serif';
    ctx.fillText(`Room ${roomCode} · ${ping}ms · Esc to leave`, 24, 80);

    // kill feed
    let fy = 112;
    ctx.font = '13px sans-serif';
    for (const f of fx.feed) {
      ctx.globalAlpha = clamp(f.t, 0, 1);
      ctx.fillStyle = 'rgba(0,0,0,0.45)';
      const w = ctx.measureText(f.text).width + 14;
      ctx.fillRect(12, fy - 14, w, 19);
      ctx.fillStyle = f.color; ctx.fillText(f.text, 19, fy);
      fy += 22;
    }
    ctx.globalAlpha = 1;

    // top-right: team
    const tw = 220;
    let ty = 12;
    const sorted = [...d.p].sort((a, b) => b.sc - a.sc);
    ctx.fillStyle = 'rgba(0,0,0,0.5)'; roundRect(cw - tw - 12, ty, tw, 20 + sorted.length * 30, 8); ctx.fill();
    ty += 20;
    for (const p of sorted) {
      ctx.fillStyle = p.col; ctx.beginPath(); ctx.arc(cw - tw + 4, ty - 4, 5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = p.id === myId ? '#fff' : '#ccc'; ctx.font = (p.id === myId ? 'bold ' : '') + '13px sans-serif'; ctx.textAlign = 'left';
      ctx.fillText(p.n + (p.st === 1 ? ' (DOWN)' : p.st === 2 ? ' (DEAD)' : ''), cw - tw + 16, ty);
      ctx.textAlign = 'right'; ctx.fillStyle = '#ffd54f';
      ctx.fillText(p.sc.toLocaleString(), cw - 22, ty);
      ctx.fillStyle = 'rgba(255,255,255,0.15)'; ctx.fillRect(cw - tw + 16, ty + 5, tw - 40, 4);
      ctx.fillStyle = p.st ? '#ef5350' : p.col; ctx.fillRect(cw - tw + 16, ty + 5, ((tw - 40) * p.hp) / 100, 4);
      ty += 30;
    }

    if (meState) {
      // bottom-left: health + combo
      const hx = 16, hy = ch - 58;
      ctx.fillStyle = 'rgba(0,0,0,0.55)'; roundRect(hx - 4, hy - 26, 236, 66, 8); ctx.fill();
      ctx.fillStyle = '#ddd'; ctx.font = 'bold 13px sans-serif'; ctx.textAlign = 'left';
      ctx.fillText(`HEALTH`, hx + 4, hy - 8);
      ctx.fillStyle = '#ffd54f'; ctx.textAlign = 'right';
      ctx.fillText(`${meState.k} kills`, hx + 224, hy - 8);
      ctx.fillStyle = '#222'; ctx.fillRect(hx + 4, hy, 220, 18);
      const hpc = meState.hp > 50 ? '#66bb6a' : meState.hp > 25 ? '#ffca28' : '#ef5350';
      ctx.fillStyle = hpc; ctx.fillRect(hx + 4, hy, (220 * meState.hp) / 100, 18);
      ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.font = 'bold 13px sans-serif';
      ctx.fillText(`${meState.hp}`, hx + 114, hy + 14);
      if (meState.cb >= 2) {
        const mult = Math.min(8, 1 + Math.floor(meState.cb / 5));
        ctx.textAlign = 'left';
        ctx.font = `bold ${20 + Math.min(14, meState.cb / 2)}px "Trebuchet MS", sans-serif`;
        ctx.fillStyle = '#ffab40';
        ctx.fillText(`${meState.cb} COMBO  x${mult}`, hx, hy - 38);
      }

      // bottom-center: weapons
      const sw = 64, sh = 54, gap = 6;
      const total = WEAPON_ORDER.length * (sw + gap) - gap;
      let sx = cw / 2 - total / 2;
      const sy = ch - sh - 14;
      WEAPON_ORDER.forEach((k, i) => {
        const W = WEAPONS[k];
        const unl = isUnlocked(k);
        const sel = me.w === k;
        const ammo = W.inf ? '∞' : String(meState.am[k] | 0);
        ctx.fillStyle = sel ? 'rgba(124,179,66,0.85)' : 'rgba(0,0,0,0.55)';
        roundRect(sx, sy, sw, sh, 6); ctx.fill();
        if (sel) { ctx.strokeStyle = '#c5e1a5'; ctx.lineWidth = 2; ctx.stroke(); }
        ctx.textAlign = 'left'; ctx.font = 'bold 11px sans-serif';
        ctx.fillStyle = sel ? '#111' : '#999';
        ctx.fillText(String(i + 1), sx + 5, sy + 13);
        ctx.textAlign = 'center';
        if (unl) {
          ctx.font = 'bold 13px sans-serif';
          ctx.fillStyle = sel ? '#111' : (hasAmmo(k) ? '#eee' : '#777');
          ctx.fillText(W.short, sx + sw / 2, sy + 30);
          ctx.font = '12px sans-serif';
          ctx.fillStyle = sel ? '#1b1b1b' : (hasAmmo(k) ? '#ffd54f' : '#b71c1c');
          ctx.fillText(ammo, sx + sw / 2, sy + 46);
        } else {
          ctx.font = '11px sans-serif'; ctx.fillStyle = '#666';
          ctx.fillText('LOCKED', sx + sw / 2, sy + 30);
          ctx.fillText(`wave ${W.unlock}`, sx + sw / 2, sy + 45);
        }
        sx += sw + gap;
      });
    }

    // minimap
    const mx = cw - mini.width - 14, my = ch - mini.height - 14;
    ctx.drawImage(mini, mx, my);
    ctx.strokeStyle = '#3d4a2a'; ctx.lineWidth = 2; ctx.strokeRect(mx, my, mini.width, mini.height);
    const ms = MM_SCALE / TILE;
    ctx.fillStyle = '#e53935';
    for (const z of d.z) ctx.fillRect(mx + z[2] * ms - 1, my + z[3] * ms - 1, 2.5, 2.5);
    ctx.fillStyle = '#ffd54f';
    for (const pk of d.pk) ctx.fillRect(mx + pk[2] * ms - 1, my + pk[3] * ms - 1, 2.5, 2.5);
    for (const p of d.p) {
      if (p.st === 2) continue;
      const px = p.id === myId ? me.x : p.x, py = p.id === myId ? me.y : p.y;
      ctx.fillStyle = p.st === 1 && Math.floor(now / 250) % 2 ? '#fff' : p.col;
      ctx.beginPath(); ctx.arc(mx + px * ms, my + py * ms, 3.5, 0, Math.PI * 2); ctx.fill();
    }

    // banners
    ctx.textAlign = 'center';
    let by = ch * 0.28;
    for (const b of fx.banners) {
      const a = clamp(b.t, 0, 1);
      const pop = 1 + Math.max(0, b.t - 2.7) * 1.5;
      ctx.globalAlpha = a;
      ctx.font = `bold ${Math.round(48 * pop)}px "Trebuchet MS", sans-serif`;
      ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillText(b.text, cw / 2 + 3, by + 3);
      ctx.fillStyle = b.color; ctx.fillText(b.text, cw / 2, by);
      if (b.sub) { ctx.font = '18px sans-serif'; ctx.fillStyle = '#eee'; ctx.fillText(b.sub, cw / 2, by + 30); }
      by += 80;
    }
    ctx.globalAlpha = 1;

    // downed / dead message
    if (meState && meState.st === 1 && d.s !== 'gameover') {
      ctx.font = 'bold 20px sans-serif'; ctx.fillStyle = '#ff8a80';
      ctx.fillText(`You're down! Bleeding out in ${meState.bl}s — wait for a teammate`, cw / 2, ch * 0.68);
      if (meState.rv > 0) {
        ctx.fillStyle = '#222'; ctx.fillRect(cw / 2 - 100, ch * 0.68 + 14, 200, 10);
        ctx.fillStyle = '#aed581'; ctx.fillRect(cw / 2 - 100, ch * 0.68 + 14, 200 * meState.rv, 10);
      }
    } else if (meState && meState.st === 2 && d.s !== 'gameover') {
      ctx.font = 'bold 20px sans-serif'; ctx.fillStyle = '#e57373';
      ctx.fillText('You bled out. You will respawn when this wave is cleared.', cw / 2, ch * 0.68);
    }

    // game over scoreboard
    if (d.s === 'gameover') {
      const w = 420, h = 110 + sorted.length * 30;
      const x = cw / 2 - w / 2, y = ch / 2 - h / 2 + 40;
      ctx.fillStyle = 'rgba(10,10,10,0.85)'; roundRect(x, y, w, h, 10); ctx.fill();
      ctx.strokeStyle = '#b71c1c'; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = '#ff5252'; ctx.font = 'bold 26px "Trebuchet MS", sans-serif';
      ctx.fillText(`Survived ${Math.max(0, d.wv - 1)} wave${d.wv - 1 === 1 ? '' : 's'}`, cw / 2, y + 38);
      ctx.font = '13px sans-serif'; ctx.fillStyle = '#999';
      ctx.fillText(`New game in ${d.tm}s`, cw / 2, y + 60);
      let ry = y + 92;
      for (const p of sorted) {
        ctx.textAlign = 'left'; ctx.fillStyle = p.col; ctx.font = 'bold 15px sans-serif';
        ctx.fillText(p.n, x + 30, ry);
        ctx.textAlign = 'right'; ctx.fillStyle = '#ccc'; ctx.font = '14px sans-serif';
        ctx.fillText(`${p.k} kills`, x + w - 140, ry);
        ctx.fillStyle = '#ffd54f'; ctx.fillText(p.sc.toLocaleString(), x + w - 30, ry);
        ry += 30;
      }
      ctx.textAlign = 'center';
    }
  }

  function drawCrosshair() {
    const x = mouse.x, y = mouse.y;
    ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x - 10, y); ctx.lineTo(x - 4, y); ctx.moveTo(x + 4, y); ctx.lineTo(x + 10, y);
    ctx.moveTo(x, y - 10); ctx.lineTo(x, y - 4); ctx.moveTo(x, y + 4); ctx.lineTo(x, y + 10);
    ctx.stroke();
    ctx.fillStyle = '#ef5350'; ctx.fillRect(x - 1, y - 1, 2, 2);
  }

  // ------------------------------------------------------------------ main loop
  let lastT = performance.now();
  function frame(now) {
    const dt = Math.min(0.05, (now - lastT) / 1000);
    lastT = now;
    update(dt);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#070806';
    ctx.fillRect(0, 0, cw, ch);

    zoom = clamp(Math.min(cw / 960, ch / 640), 0.6, 1.6);
    const vw = cw / zoom, vh = ch / zoom;
    const tx = inGame ? me.x : WORLD_W / 2 + Math.cos(now / 6000) * 300;
    const ty = inGame ? me.y : WORLD_H / 2 + Math.sin(now / 6000) * 200;
    camX = vw >= WORLD_W ? WORLD_W / 2 : clamp(tx, vw / 2, WORLD_W - vw / 2);
    camY = vh >= WORLD_H ? WORLD_H / 2 : clamp(ty, vh / 2, WORLD_H - vh / 2);
    const sx = (Math.random() - 0.5) * fx.shake, sy = (Math.random() - 0.5) * fx.shake;

    ctx.save();
    ctx.translate(cw / 2, ch / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-camX + sx, -camY + sy);
    drawWorld(now);
    ctx.restore();

    // vignette / atmosphere
    const vg = ctx.createRadialGradient(cw / 2, ch / 2, Math.min(cw, ch) * 0.35, cw / 2, ch / 2, Math.max(cw, ch) * 0.75);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, 'rgba(0,0,0,0.7)');
    ctx.fillStyle = vg; ctx.fillRect(0, 0, cw, ch);
    if (fx.hurt > 0) { ctx.fillStyle = `rgba(200,0,0,${fx.hurt * 0.6})`; ctx.fillRect(0, 0, cw, ch); }
    if (meState && meState.st === 1) { ctx.fillStyle = 'rgba(80,0,0,0.25)'; ctx.fillRect(0, 0, cw, ch); }

    if (inGame) { drawHUD(now); drawCrosshair(); }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
