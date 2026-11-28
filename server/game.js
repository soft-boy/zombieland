'use strict';
const ZL = require('../public/js/shared.js');
const {
  TILE, MAP_W, MAP_H, grid, WEAPONS, WEAPON_ORDER, ENEMIES, ENEMY_TYPES, PROJ_KINDS,
  PLAYER, SPAWN_POINTS, PLAYER_SPAWN,
} = ZL;

const COLORS = ['#4fc3f7', '#ffb74d', '#aed581', '#f06292'];
const MAX_PLAYERS = 4;
const REVIVE_TIME = 2.5;
const BLEED_TIME = 30;
const REVIVE_RANGE = 48;

const rd = (v) => Math.round(v);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

class Room {
  constructor(code, isPublic) {
    this.code = code;
    this.isPublic = isPublic;
    this.players = new Map();
    this.nextId = 1;
    this.events = [];
    this.gameId = 0;
    this.spawnIdx = 0;
    this.flow = new Int16Array(MAP_W * MAP_H);
    this.flowQueue = new Int32Array(MAP_W * MAP_H);
    this.flowTimer = 0;
    this.barricades = new Map();
    this.barricadeBlocked = (tx, ty) => this.barricades.has(ty * MAP_W + tx);
    this.resetGame();
  }

  uid() { return this.nextId++; }

  resetGame() {
    this.gameId++;
    this.wave = 0;
    this.state = 'intermission';
    this.timer = 6;
    this.zombies = [];
    this.projectiles = [];
    this.pickups = [];
    this.barricades.clear();
    this.mines = [];
    this.toSpawn = 0;
    this.spawnTimer = 0;
    this.flowTimer = 0;
    for (const p of this.players.values()) {
      Object.assign(p, {
        hp: PLAYER.hp, down: false, dead: false, bleed: 0, revive: 0, w: 'pistol', ammo: {},
        cd: 0, score: 0, kills: 0, combo: 0, comboT: 0,
      });
      this.grantUnlocks(p);
      this.placeAtSpawn(p);
    }
  }

  // ---------- players ----------
  get full() { return this.players.size >= MAX_PLAYERS; }

  addPlayer(id, name) {
    const used = new Set([...this.players.values()].map((p) => p.color));
    const color = COLORS.find((c) => !used.has(c)) || COLORS[0];
    const p = {
      id, name, color, x: 0, y: 0, a: 0, aimD: 100, hp: PLAYER.hp, down: false, dead: false,
      bleed: 0, revive: 0, w: 'pistol', ammo: {}, cd: 0, fire: false, score: 0, kills: 0,
      combo: 0, comboT: 0, tp: 0, invuln: 0, moveBudget: 0, lastIn: Date.now(),
    };
    this.players.set(id, p);
    this.grantUnlocks(p);
    this.placeAtSpawn(p);
    this.events.push(['j', name]);
    return p;
  }

  removePlayer(id) {
    const p = this.players.get(id);
    if (!p) return;
    this.players.delete(id);
    this.events.push(['l', p.name]);
  }

  placeAtSpawn(p) {
    const offs = [[0, 0], [44, 0], [-44, 0], [0, 44], [0, -44], [44, 44], [-44, -44], [44, -44], [-44, 44]];
    const o = offs[this.spawnIdx++ % offs.length];
    const c = ZL.collideCircle(PLAYER_SPAWN.x + o[0], PLAYER_SPAWN.y + o[1], PLAYER.r);
    p.x = c.x; p.y = c.y;
    p.tp++;
    p.invuln = 2;
    p.moveBudget = 0;
  }

  isUnlocked(k) { return WEAPONS[k] && WEAPONS[k].unlock <= Math.max(1, this.wave); }
  hasAmmo(p, k) { return WEAPONS[k].inf || (p.ammo[k] | 0) > 0; }

  grantUnlocks(p) {
    for (const k of WEAPON_ORDER) {
      const W = WEAPONS[k];
      if (!W.inf && this.isUnlocked(k) && p.ammo[k] === undefined) p.ammo[k] = W.start;
    }
  }

  input(id, m) {
    const p = this.players.get(id);
    if (!p || !m || typeof m !== 'object') return;
    const now = Date.now();
    const el = Math.min(0.5, (now - p.lastIn) / 1000);
    p.lastIn = now;
    p.moveBudget = Math.min(PLAYER.speed * 0.6, p.moveBudget + el * PLAYER.speed * 1.3);

    if (Number.isFinite(m.a)) p.a = m.a;
    if (Number.isFinite(m.d)) p.aimD = clamp(m.d, 0, 800);
    p.fire = !!m.f;
    if (typeof m.w === 'string' && this.isUnlocked(m.w) && this.hasAmmo(p, m.w)) p.w = m.w;

    // Movement is client-predicted; the server only accepts plausible moves.
    if (!p.down && !p.dead && m.tp === p.tp && Number.isFinite(m.x) && Number.isFinite(m.y)) {
      let dx = m.x - p.x, dy = m.y - p.y;
      const d = Math.hypot(dx, dy);
      if (d > p.moveBudget) {
        const s = p.moveBudget / d;
        dx *= s; dy *= s;
      }
      const c = ZL.collideCircle(p.x + dx, p.y + dy, PLAYER.r);
      p.moveBudget -= Math.hypot(c.x - p.x, c.y - p.y);
      p.x = c.x; p.y = c.y;
    }
  }

  alivePlayers() {
    const out = [];
    for (const p of this.players.values()) if (!p.down && !p.dead) out.push(p);
    return out;
  }

  // ---------- main tick ----------
  tick(dt) {
    if (this.state === 'intermission') {
      this.timer -= dt;
      if (this.timer <= 0) this.startWave();
    } else if (this.state === 'playing') {
      this.updateSpawner(dt);
      if (this.toSpawn <= 0 && this.zombies.length === 0) this.endWave();
    } else if (this.state === 'gameover') {
      this.timer -= dt;
      if (this.timer <= 0) { this.resetGame(); this.events.push(['rs']); }
    }

    this.updatePlayers(dt);

    this.flowTimer -= dt;
    if (this.flowTimer <= 0) { this.computeFlow(); this.flowTimer = 0.3; }

    this.updateZombies(dt);
    this.updateProjectiles(dt);
    this.updateMines(dt);
    this.updatePickups(dt);

    if (this.zombies.some((z) => z.dead)) this.zombies = this.zombies.filter((z) => !z.dead);

    if (this.state !== 'gameover' && this.players.size > 0 && this.alivePlayers().length === 0) {
      this.state = 'gameover';
      this.timer = 10;
      this.events.push(['go']);
    }
  }

  startWave() {
    this.wave++;
    this.state = 'playing';
    const n = Math.max(1, this.players.size);
    this.toSpawn = Math.round((8 + this.wave * 5) * (1 + 0.5 * (n - 1)));
    this.spawnTimer = 1;
    for (const p of this.players.values()) {
      if (p.dead || p.down) {
        p.dead = false; p.down = false; p.hp = 60; p.revive = 0;
        this.placeAtSpawn(p);
      }
      this.grantUnlocks(p);
    }
    this.events.push(['w', this.wave]);
    for (const k of WEAPON_ORDER) if (WEAPONS[k].unlock === this.wave && this.wave > 1) this.events.push(['u', k]);
  }

  endWave() {
    this.state = 'intermission';
    this.timer = 8;
    this.events.push(['c', this.wave]);
    for (const p of this.players.values()) {
      if (p.dead || p.down) {
        const wasDead = p.dead;
        p.dead = false; p.down = false; p.hp = 60; p.revive = 0;
        if (wasDead) this.placeAtSpawn(p);
      }
      p.score += 100 * this.wave;
      for (const k of WEAPON_ORDER) {
        const W = WEAPONS[k];
        if (!W.inf && p.ammo[k] !== undefined) p.ammo[k] = Math.min(W.max, p.ammo[k] + Math.ceil(W.max * 0.2));
      }
    }
  }

  updateSpawner(dt) {
    this.spawnTimer -= dt;
    const n = Math.max(1, this.players.size);
    const maxAlive = 30 + 15 * n;
    if (this.toSpawn > 0 && this.spawnTimer <= 0 && this.zombies.length < maxAlive) {
      this.spawnZombie();
      this.toSpawn--;
      this.spawnTimer = Math.max(0.12, 1.1 - this.wave * 0.06) / Math.sqrt(n);
    }
  }

  pickEnemyType() {
    const w = this.wave;
    const table = [['walker', 10]];
    if (w >= 3) table.push(['runner', Math.min(7, w - 1)]);
    if (w >= 4) table.push(['spitter', Math.min(3, w - 3)]);
    if (w >= 5) table.push(['brute', Math.min(3, (w - 4) * 0.7)]);
    let total = table.reduce((s, t) => s + t[1], 0);
    let r = Math.random() * total;
    for (const [k, wt] of table) { if ((r -= wt) <= 0) return k; }
    return 'walker';
  }

  spawnZombie(type) {
    type = type || this.pickEnemyType();
    const E = ENEMIES[type];
    const alive = this.alivePlayers();
    let sp = SPAWN_POINTS[(Math.random() * SPAWN_POINTS.length) | 0];
    for (let tries = 0; tries < 10; tries++) {
      const c = SPAWN_POINTS[(Math.random() * SPAWN_POINTS.length) | 0];
      if (!alive.some((p) => Math.hypot(p.x - c.x, p.y - c.y) < 180)) { sp = c; break; }
    }
    const hpMul = 1 + 0.12 * (this.wave - 1);
    const spdMul = (1 + Math.min(0.3, 0.02 * this.wave)) * (0.9 + Math.random() * 0.2);
    const z = {
      id: this.uid(), type, tIdx: ENEMY_TYPES.indexOf(type),
      x: sp.x + (Math.random() - 0.5) * 10, y: sp.y + (Math.random() - 0.5) * 10, a: 0,
      hp: E.hp * hpMul, maxHp: E.hp * hpMul, speed: E.speed * spdMul, r: E.r,
      atk: 0, kx: 0, ky: 0, shoot: 1 + Math.random() * 2, wander: 0, wa: 0, dead: false,
    };
    this.zombies.push(z);
  }

  // ---------- players ----------
  updatePlayers(dt) {
    for (const p of this.players.values()) {
      p.cd -= dt;
      p.invuln -= dt;
      if (p.comboT > 0) { p.comboT -= dt; if (p.comboT <= 0) p.combo = 0; }

      if (p.down) {
        p.bleed -= dt;
        let reviver = null;
        for (const o of this.players.values()) {
          if (o !== p && !o.down && !o.dead && Math.hypot(o.x - p.x, o.y - p.y) < REVIVE_RANGE) { reviver = o; break; }
        }
        if (reviver) p.revive += dt; else p.revive = Math.max(0, p.revive - dt * 0.5);
        if (p.revive >= REVIVE_TIME) {
          p.down = false; p.hp = 50; p.revive = 0; p.invuln = 2;
          reviver.score += 50;
          this.events.push(['r', p.id, reviver.id]);
        } else if (p.bleed <= 0) {
          p.down = false; p.dead = true; p.revive = 0;
          this.events.push(['d', p.id]);
        }
        continue;
      }
      if (p.dead) continue;
      if (p.fire && p.cd <= 0 && this.state !== 'gameover') this.fire(p);
    }
  }

  damagePlayer(p, dmg) {
    if (p.invuln > 0 || p.down || p.dead) return;
    p.hp -= dmg;
    this.events.push(['h', p.id]);
    if (p.hp <= 0) {
      p.hp = 0; p.down = true; p.bleed = BLEED_TIME; p.revive = 0; p.fire = false;
      this.events.push(['dn', p.id]);
    }
  }

  // ---------- weapons ----------
  fire(p) {
    const W = WEAPONS[p.w];
    if (!W) { p.w = 'pistol'; return; }
    if (!W.inf && (p.ammo[p.w] | 0) <= 0) { p.w = 'pistol'; return; }
    let ok = true;
    switch (W.kind) {
      case 'hitscan': this.fireHitscan(p, W); break;
      case 'rocket': this.fireRocket(p, W); break;
      case 'grenade': this.throwGrenade(p, W); break;
      case 'mine': ok = this.placeMine(p, W); break;
      case 'barricade': ok = this.placeBarricade(p, W); break;
    }
    if (!ok) { p.cd = 0.2; return; }
    p.cd = W.rate;
    if (!W.inf) {
      p.ammo[p.w]--;
      if (p.ammo[p.w] <= 0) p.w = 'pistol';
    }
  }

  fireHitscan(p, W) {
    const ca = Math.cos(p.a), sa = Math.sin(p.a);
    let ox = p.x + ca * 16, oy = p.y + sa * 16;
    if (ZL.solidAt(ox, oy)) { ox = p.x; oy = p.y; }
    const pierce = W.pierce || 1;
    for (let i = 0; i < W.pellets; i++) {
      const ang = p.a + (Math.random() - 0.5) * W.spread;
      const dx = Math.cos(ang), dy = Math.sin(ang);
      const wallD = ZL.rayWall(ox, oy, dx, dy, W.range);
      const hits = [];
      for (const z of this.zombies) {
        if (z.dead) continue;
        const cx = z.x - ox, cy = z.y - oy;
        const t = cx * dx + cy * dy;
        if (t < -z.r || t > wallD + z.r) continue;
        const perp2 = cx * cx + cy * cy - t * t;
        if (perp2 > z.r * z.r) continue;
        const th = t - Math.sqrt(z.r * z.r - perp2);
        if (th > wallD) continue;
        hits.push([th, z]);
      }
      hits.sort((a, b) => a[0] - b[0]);
      let end = wallD, n = 0;
      for (const [th, z] of hits) {
        if (z.dead) continue;
        this.damageZombie(z, W.dmg, p, dx * W.knock, dy * W.knock);
        n++;
        if (n >= pierce) { end = Math.max(0, th); break; }
      }
      this.events.push(['t', rd(ox), rd(oy), rd(ox + dx * end), rd(oy + dy * end), p.w, p.id]);
    }
    this.events.push(['f', p.id, p.w]);
  }

  fireRocket(p, W) {
    const dx = Math.cos(p.a), dy = Math.sin(p.a);
    this.projectiles.push({
      id: this.uid(), kind: 'rocket', x: p.x + dx * 16, y: p.y + dy * 16,
      vx: dx * W.speed, vy: dy * W.speed, life: 2.5, owner: p, W,
    });
    this.events.push(['f', p.id, p.w]);
  }

  throwGrenade(p, W) {
    const dx = Math.cos(p.a), dy = Math.sin(p.a);
    const dist = clamp(p.aimD, 40, 380);
    const k = 3;
    this.projectiles.push({
      id: this.uid(), kind: 'grenade', x: p.x + dx * 12, y: p.y + dy * 12,
      vx: dx * dist * k, vy: dy * dist * k, k, fuse: 1.3, owner: p, W,
    });
    this.events.push(['f', p.id, p.w]);
  }

  placeMine(p, W) {
    if (this.mines.some((m) => Math.hypot(m.x - p.x, m.y - p.y) < 26)) return false;
    this.mines.push({ id: this.uid(), x: p.x, y: p.y, arm: 0.7, owner: p, W });
    this.events.push(['f', p.id, p.w]);
    return true;
  }

  placeBarricade(p, W) {
    const tx = Math.floor((p.x + Math.cos(p.a) * 36) / TILE);
    const ty = Math.floor((p.y + Math.sin(p.a) * 36) / TILE);
    const idx = ty * MAP_W + tx;
    if (ZL.isSolid(tx, ty) || this.barricades.has(idx)) return false;
    // don't trap anyone inside
    for (const o of this.players.values()) {
      const cx = clamp(o.x, tx * TILE, tx * TILE + TILE), cy = clamp(o.y, ty * TILE, ty * TILE + TILE);
      if (Math.hypot(o.x - cx, o.y - cy) < PLAYER.r + 1) return false;
    }
    this.barricades.set(idx, { id: this.uid(), tx, ty, hp: W.hp, max: W.hp });
    this.flowTimer = 0;
    this.events.push(['f', p.id, p.w]);
    return true;
  }

  damageZombie(z, dmg, p, kx, ky) {
    if (z.dead) return;
    z.hp -= dmg;
    const mass = (z.r / 13) * (z.r / 13);
    z.kx += kx / mass; z.ky += ky / mass;
    if (Math.random() < 0.5) this.events.push(['b', rd(z.x), rd(z.y)]);
    if (z.hp <= 0) {
      z.dead = true;
      this.events.push(['k', rd(z.x), rd(z.y), z.tIdx, +z.a.toFixed(2)]);
      if (p) {
        p.kills++;
        p.combo++;
        p.comboT = 3;
        const mult = Math.min(8, 1 + Math.floor(p.combo / 5));
        p.score += ENEMIES[z.type].score * mult;
      }
      this.maybeDrop(z);
    }
  }

  maybeDrop(z) {
    if (this.pickups.length >= 30) return;
    const r = Math.random();
    let kind = null;
    if (z.type === 'brute' || r < 0.09) kind = 'ammo';
    else if (r < 0.13) kind = 'health';
    if (kind) this.pickups.push({ id: this.uid(), kind, x: z.x, y: z.y, t: 25 });
  }

  explode(x, y, R, dmg, owner) {
    this.events.push(['x', rd(x), rd(y), R]);
    for (const z of this.zombies) {
      if (z.dead) continue;
      const dx = z.x - x, dy = z.y - y;
      const d = Math.hypot(dx, dy);
      if (d > R + z.r) continue;
      const f = 1 - 0.5 * clamp(d / R, 0, 1);
      const nx = d > 0.01 ? dx / d : 0, ny = d > 0.01 ? dy / d : 0;
      this.damageZombie(z, dmg * f, owner, nx * 350, ny * 350);
    }
  }

  // ---------- projectiles / mines / pickups ----------
  updateProjectiles(dt) {
    for (const pr of this.projectiles) {
      if (pr.kind === 'rocket') {
        const steps = 3;
        for (let s = 0; s < steps && !pr.gone; s++) {
          pr.x += (pr.vx * dt) / steps;
          pr.y += (pr.vy * dt) / steps;
          let hit = ZL.solidAt(pr.x, pr.y);
          if (!hit) for (const z of this.zombies) {
            if (!z.dead && Math.hypot(z.x - pr.x, z.y - pr.y) < z.r + 5) { hit = true; break; }
          }
          if (hit) { pr.gone = true; this.explode(pr.x, pr.y, pr.W.radius, pr.W.dmg, pr.owner); }
        }
        pr.life -= dt;
        if (!pr.gone && pr.life <= 0) { pr.gone = true; this.explode(pr.x, pr.y, pr.W.radius, pr.W.dmg, pr.owner); }
      } else if (pr.kind === 'grenade') {
        const nx = pr.x + pr.vx * dt;
        if (ZL.solidAt(nx, pr.y)) pr.vx = -pr.vx * 0.5; else pr.x = nx;
        const ny = pr.y + pr.vy * dt;
        if (ZL.solidAt(pr.x, ny)) pr.vy = -pr.vy * 0.5; else pr.y = ny;
        const f = Math.exp(-pr.k * dt);
        pr.vx *= f; pr.vy *= f;
        pr.fuse -= dt;
        if (pr.fuse <= 0) { pr.gone = true; this.explode(pr.x, pr.y, pr.W.radius, pr.W.dmg, pr.owner); }
      } else if (pr.kind === 'spit') {
        pr.x += pr.vx * dt;
        pr.y += pr.vy * dt;
        pr.life -= dt;
        if (ZL.solidAt(pr.x, pr.y) || pr.life <= 0) {
          pr.gone = true;
          this.events.push(['ss', rd(pr.x), rd(pr.y)]);
          continue;
        }
        for (const p of this.players.values()) {
          if (p.down || p.dead) continue;
          if (Math.hypot(p.x - pr.x, p.y - pr.y) < PLAYER.r + 6) {
            this.damagePlayer(p, pr.dmg);
            pr.gone = true;
            this.events.push(['ss', rd(pr.x), rd(pr.y)]);
            break;
          }
        }
      }
    }
    if (this.projectiles.some((p) => p.gone)) this.projectiles = this.projectiles.filter((p) => !p.gone);
  }

  updateMines(dt) {
    for (const m of this.mines) {
      m.arm -= dt;
      if (m.arm > 0) continue;
      for (const z of this.zombies) {
        if (!z.dead && Math.hypot(z.x - m.x, z.y - m.y) < z.r + 14) {
          m.gone = true;
          this.explode(m.x, m.y, m.W.radius, m.W.dmg, m.owner);
          break;
        }
      }
    }
    if (this.mines.some((m) => m.gone)) this.mines = this.mines.filter((m) => !m.gone);
  }

  updatePickups(dt) {
    for (const pk of this.pickups) {
      pk.t -= dt;
      if (pk.t <= 0) { pk.gone = true; continue; }
      for (const p of this.players.values()) {
        if (p.down || p.dead) continue;
        if (Math.hypot(p.x - pk.x, p.y - pk.y) > PLAYER.r + 12) continue;
        if (pk.kind === 'health') {
          if (p.hp >= PLAYER.hp) continue;
          p.hp = Math.min(PLAYER.hp, p.hp + 40);
        } else {
          for (const k of WEAPON_ORDER) {
            const W = WEAPONS[k];
            if (!W.inf && this.isUnlocked(k)) {
              p.ammo[k] = Math.min(W.max, (p.ammo[k] | 0) + Math.ceil(W.max * 0.35));
            }
          }
        }
        pk.gone = true;
        this.events.push(['pk', p.id, pk.kind]);
        break;
      }
    }
    if (this.pickups.some((p) => p.gone)) this.pickups = this.pickups.filter((p) => !p.gone);
  }

  // ---------- zombie AI ----------
  // Multi-source BFS from every living player's tile: zombies walk downhill.
  computeFlow() {
    const f = this.flow, q = this.flowQueue;
    f.fill(-1);
    let h = 0, t = 0;
    for (const p of this.alivePlayers()) {
      const tx = clamp(Math.floor(p.x / TILE), 0, MAP_W - 1), ty = clamp(Math.floor(p.y / TILE), 0, MAP_H - 1);
      const idx = ty * MAP_W + tx;
      if (f[idx] !== 0) { f[idx] = 0; q[t++] = idx; }
    }
    while (h < t) {
      const c = q[h++];
      const cx = c % MAP_W, cy = (c / MAP_W) | 0;
      const d = f[c] + 1;
      for (let k = 0; k < 4; k++) {
        let ni;
        if (k === 0) { if (cx === 0) continue; ni = c - 1; }
        else if (k === 1) { if (cx === MAP_W - 1) continue; ni = c + 1; }
        else if (k === 2) { if (cy === 0) continue; ni = c - MAP_W; }
        else { if (cy === MAP_H - 1) continue; ni = c + MAP_W; }
        if (f[ni] !== -1 || grid[ni] || this.barricades.has(ni)) continue;
        f[ni] = d;
        q[t++] = ni;
      }
    }
  }

  flowDir(z) {
    const tx = Math.floor(z.x / TILE), ty = Math.floor(z.y / TILE);
    if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) return null;
    const f = this.flow;
    const cur = f[ty * MAP_W + tx];
    if (cur < 0) return null;
    let best = cur, bx = 0, by = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = tx + dx, ny = ty + dy;
        if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
        const v = f[ny * MAP_W + nx];
        if (v < 0) continue;
        if (dx && dy && (f[ty * MAP_W + nx] < 0 || f[ny * MAP_W + tx] < 0)) continue;
        if (v < best) { best = v; bx = dx; by = dy; }
      }
    }
    if (!bx && !by) return null;
    const cx = (tx + bx + 0.5) * TILE - z.x, cy = (ty + by + 0.5) * TILE - z.y;
    const d = Math.hypot(cx, cy) || 1;
    return { x: cx / d, y: cy / d };
  }

  updateZombies(dt) {
    const alive = this.alivePlayers();
    const zs = this.zombies;
    const kdecay = Math.exp(-8 * dt);

    // 1. steering + integrate
    for (const z of zs) {
      if (z.dead) continue;
      z.atk -= dt;
      const E = ENEMIES[z.type];
      let tgt = null, td = Infinity;
      for (const p of alive) {
        const d = Math.hypot(p.x - z.x, p.y - z.y);
        if (d < td) { td = d; tgt = p; }
      }
      let mx = 0, my = 0;
      if (tgt) {
        const dx = (tgt.x - z.x) / (td || 1), dy = (tgt.y - z.y) / (td || 1);
        const los = td < 320 && ZL.lineOfSight(z.x, z.y, tgt.x, tgt.y);
        if (E.ranged && los && td < E.ranged.range) {
          z.shoot -= dt;
          if (z.shoot <= 0) {
            z.shoot = E.ranged.rate * (0.8 + Math.random() * 0.4);
            this.projectiles.push({
              id: this.uid(), kind: 'spit', x: z.x + dx * 14, y: z.y + dy * 14,
              vx: dx * E.ranged.speed, vy: dy * E.ranged.speed, life: 2.5, dmg: E.ranged.dmg,
            });
            this.events.push(['sp', rd(z.x), rd(z.y)]);
          }
          if (td < E.ranged.range * 0.5) { mx = -dx * 0.6; my = -dy * 0.6; }
          z.a = Math.atan2(dy, dx);
        } else if (td < 40 || (los && td < 220)) {
          mx = dx; my = dy;
          z.a = Math.atan2(dy, dx);
        } else {
          const fd = this.flowDir(z);
          if (fd) { mx = fd.x; my = fd.y; } else { mx = dx; my = dy; }
          z.a = Math.atan2(my, mx);
        }
      } else {
        z.wander -= dt;
        if (z.wander <= 0) { z.wander = 1 + Math.random() * 2; z.wa = Math.random() * Math.PI * 2; }
        mx = Math.cos(z.wa) * 0.3; my = Math.sin(z.wa) * 0.3;
        z.a = z.wa;
      }
      z.x += (mx * z.speed + z.kx) * dt;
      z.y += (my * z.speed + z.ky) * dt;
      z.kx *= kdecay; z.ky *= kdecay;
    }

    // 2. separation between zombies
    for (let i = 0; i < zs.length; i++) {
      const a = zs[i];
      if (a.dead) continue;
      for (let j = i + 1; j < zs.length; j++) {
        const b = zs[j];
        if (b.dead) continue;
        const dx = b.x - a.x, dy = b.y - a.y;
        const rr = a.r + b.r;
        if (dx > rr || dx < -rr || dy > rr || dy < -rr) continue;
        const d2 = dx * dx + dy * dy;
        if (d2 >= rr * rr || d2 < 1e-4) continue;
        const d = Math.sqrt(d2);
        const ov = rr - d;
        const ma = a.r * a.r, mb = b.r * b.r;
        const wa = mb / (ma + mb), wb = ma / (ma + mb);
        const nx = dx / d, ny = dy / d;
        a.x -= nx * ov * wa; a.y -= ny * ov * wa;
        b.x += nx * ov * wb; b.y += ny * ov * wb;
      }
    }

    // 3. players, walls, barricades, attacks
    for (const z of zs) {
      if (z.dead) continue;
      const E = ENEMIES[z.type];
      for (const p of alive) {
        const dx = z.x - p.x, dy = z.y - p.y;
        const rr = z.r + PLAYER.r;
        const d = Math.hypot(dx, dy);
        if (d < rr && d > 0.01) { z.x = p.x + (dx / d) * rr; z.y = p.y + (dy / d) * rr; }
        if (d < rr + 6 && z.atk <= 0) {
          this.damagePlayer(p, E.dmg);
          z.atk = E.atkRate;
          this.events.push(['za', rd(z.x), rd(z.y)]);
        }
      }
      const c = ZL.collideCircle(z.x, z.y, z.r, this.barricadeBlocked);
      z.x = c.x; z.y = c.y;

      if (z.atk <= 0 && this.barricades.size) {
        const tx = Math.floor(z.x / TILE), ty = Math.floor(z.y / TILE);
        outer: for (let j = ty - 1; j <= ty + 1; j++) {
          for (let i = tx - 1; i <= tx + 1; i++) {
            const b = this.barricades.get(j * MAP_W + i);
            if (!b) continue;
            const cx = clamp(z.x, i * TILE, i * TILE + TILE), cy = clamp(z.y, j * TILE, j * TILE + TILE);
            if (Math.hypot(z.x - cx, z.y - cy) < z.r + 3) {
              b.hp -= E.dmg;
              z.atk = E.atkRate;
              if (b.hp <= 0) {
                this.barricades.delete(j * MAP_W + i);
                this.flowTimer = 0;
                this.events.push(['bx', i, j]);
              }
              break outer;
            }
          }
        }
      }
    }
  }

  // ---------- network snapshot ----------
  snapshot() {
    const players = [];
    for (const p of this.players.values()) {
      players.push({
        id: p.id, n: p.name, x: rd(p.x), y: rd(p.y), a: +p.a.toFixed(2), hp: Math.ceil(p.hp), w: p.w,
        st: p.down ? 1 : p.dead ? 2 : 0, sc: p.score, k: p.kills, cb: p.combo, col: p.color, tp: p.tp,
        am: p.ammo, rv: +(p.revive / REVIVE_TIME).toFixed(2), bl: Math.ceil(p.bleed),
      });
    }
    return {
      s: this.state, wv: this.wave, tm: Math.ceil(this.timer), rem: this.toSpawn + this.zombies.length, g: this.gameId,
      p: players,
      z: this.zombies.map((z) => [z.id, z.tIdx, rd(z.x), rd(z.y), +z.a.toFixed(2), Math.ceil((z.hp / z.maxHp) * 100)]),
      pr: this.projectiles.map((p) => [p.id, PROJ_KINDS.indexOf(p.kind), rd(p.x), rd(p.y)]),
      pk: this.pickups.map((p) => [p.id, p.kind === 'ammo' ? 0 : 1, rd(p.x), rd(p.y)]),
      b: [...this.barricades.values()].map((b) => [b.id, b.tx, b.ty, Math.ceil((b.hp / b.max) * 100)]),
      m: this.mines.map((m) => [m.id, rd(m.x), rd(m.y), m.arm <= 0 ? 1 : 0]),
      ev: this.events,
    };
  }
}

module.exports = { Room, MAX_PLAYERS };
