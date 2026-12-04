// Shared game definitions + collision helpers. Used by both the server (Node) and the browser client.
(function (root, factory) {
  const mod = factory();
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else root.ZL = mod;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TILE = 32;
  const MAP_W = 50;
  const MAP_H = 36;
  const WORLD_W = TILE * MAP_W;
  const WORLD_H = TILE * MAP_H;

  // ---------- Map ----------
  // 0 = floor, 1 = wall, 2 = crate
  const grid = new Uint8Array(MAP_W * MAP_H);
  function fill(x, y, w, h, v) {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++)
        if (i >= 0 && j >= 0 && i < MAP_W && j < MAP_H) grid[j * MAP_W + i] = v;
  }
  // outer border
  fill(0, 0, MAP_W, 1, 1);
  fill(0, MAP_H - 1, MAP_W, 1, 1);
  fill(0, 0, 1, MAP_H, 1);
  fill(MAP_W - 1, 0, 1, MAP_H, 1);

  // Gates in the border where zombies pour in
  const GATES = [
    [11, 0, 3, 1], [36, 0, 3, 1],
    [11, MAP_H - 1, 3, 1], [36, MAP_H - 1, 3, 1],
    [0, 8, 1, 3], [0, 25, 1, 3],
    [MAP_W - 1, 8, 1, 3], [MAP_W - 1, 25, 1, 3],
  ];
  GATES.forEach((g) => fill(g[0], g[1], g[2], g[3], 0));

  const WALLS = [
    [5, 4, 8, 1], [5, 4, 1, 5],
    [37, 4, 8, 1], [44, 4, 1, 5],
    [5, 31, 8, 1], [5, 27, 1, 5],
    [37, 31, 8, 1], [44, 27, 1, 5],
    [14, 10, 1, 6], [35, 10, 1, 6], [14, 21, 1, 5], [35, 21, 1, 5],
    [20, 13, 2, 2], [28, 13, 2, 2], [20, 21, 2, 2], [28, 21, 2, 2],
  ];
  WALLS.forEach((w) => fill(w[0], w[1], w[2], w[3], 1));

  const CRATES = [
    [24, 6, 2, 1], [24, 29, 2, 1], [9, 17, 2, 2], [39, 17, 2, 2],
    [18, 27, 1, 1], [31, 8, 1, 1], [42, 12, 1, 1], [7, 23, 1, 1],
  ];
  CRATES.forEach((c) => fill(c[0], c[1], c[2], c[3], 2));

  const SPAWN_POINTS = [];
  GATES.forEach((g) => {
    for (let j = g[1]; j < g[1] + g[3]; j++)
      for (let i = g[0]; i < g[0] + g[2]; i++)
        SPAWN_POINTS.push({ x: (i + 0.5) * TILE, y: (j + 0.5) * TILE });
  });
  const isGate = new Uint8Array(MAP_W * MAP_H);
  GATES.forEach((g) => {
    for (let j = g[1]; j < g[1] + g[3]; j++)
      for (let i = g[0]; i < g[0] + g[2]; i++) isGate[j * MAP_W + i] = 1;
  });

  const PLAYER_SPAWN = { x: 25 * TILE, y: 18 * TILE };

  // ---------- Definitions ----------
  const PLAYER = { r: 13, speed: 175, hp: 100 };
  // One colour per seat: a room holds as many survivors as there are colours, and the client
  // picks the matching survivor model (cap, beanie, headband, mohawk) by index.
  const PLAYER_COLORS = ['#4fc3f7', '#ffb74d', '#aed581', '#f06292'];
  const MAX_PLAYERS = PLAYER_COLORS.length;

  // Weapons in slot order. unlock = wave number at which the team gets the weapon.
  const WEAPONS = {
    pistol:    { name: 'Pistol',    short: 'PST', kind: 'hitscan', dmg: 22, rate: 0.28, spread: 0.04, pellets: 1, range: 620, pierce: 1, knock: 60,  inf: true, unlock: 1 },
    uzi:       { name: 'Uzi',       short: 'UZI', kind: 'hitscan', dmg: 13, rate: 0.075, spread: 0.16, pellets: 1, range: 540, pierce: 1, knock: 35, max: 300, start: 160, unlock: 2 },
    shotgun:   { name: 'Shotgun',   short: 'SHG', kind: 'hitscan', dmg: 15, rate: 0.75, spread: 0.4, pellets: 8, range: 330, pierce: 1, knock: 70, max: 60, start: 30, unlock: 3 },
    barricade: { name: 'Barricade', short: 'BAR', kind: 'barricade', hp: 450, rate: 0.35, max: 15, start: 6, unlock: 3 },
    grenade:   { name: 'Grenade',   short: 'GRN', kind: 'grenade', dmg: 170, radius: 105, rate: 0.8, max: 15, start: 6, unlock: 4 },
    rifle:     { name: 'Rail Rifle',short: 'RAIL', kind: 'hitscan', dmg: 120, rate: 0.85, spread: 0, pellets: 1, range: 1100, pierce: 8, knock: 120, max: 40, start: 20, unlock: 5 },
    mine:      { name: 'Mine',      short: 'MINE', kind: 'mine', dmg: 220, radius: 95, rate: 0.5, max: 10, start: 4, unlock: 6 },
    rocket:    { name: 'Rocket',    short: 'RKT', kind: 'rocket', dmg: 200, radius: 100, rate: 1.0, speed: 540, max: 15, start: 6, unlock: 7 },
  };
  const WEAPON_ORDER = ['pistol', 'uzi', 'shotgun', 'barricade', 'grenade', 'rifle', 'mine', 'rocket'];

  const ENEMIES = {
    walker:  { hp: 45,  speed: 62,  r: 13, dmg: 10, atkRate: 1.0, score: 10 },
    runner:  { hp: 28,  speed: 120, r: 11, dmg: 7,  atkRate: 0.7, score: 15 },
    spitter: { hp: 75,  speed: 58,  r: 13, dmg: 8,  atkRate: 1.0, score: 30, ranged: { range: 300, rate: 2.2, speed: 250, dmg: 12 } },
    brute:   { hp: 340, speed: 50,  r: 20, dmg: 28, atkRate: 1.3, score: 60 },
  };
  const ENEMY_TYPES = ['walker', 'runner', 'spitter', 'brute'];
  const PROJ_KINDS = ['rocket', 'grenade', 'spit'];

  // ---------- First-person presentation ----------
  // The simulation stays flat (x, y). These give the renderer heights in the same
  // world units, where TILE = 32 is roughly one metre. Client-side only: the server
  // never reads this block, so it cannot desync the authoritative simulation.
  const FP = {
    EYE: 50,
    WALL_H: 96,
    CRATE_H: 40,
    BARRICADE_H: 62,
    PICKUP_H: 18,
    MINE_H: 3,
    EXPLODE_H: 34,
    PROJ_H: { rocket: 26, grenade: 26, spit: 48 },
    FOV: 75,
    VIEWMODEL_FOV: 55,
    NEAR: 1,
    FAR: 2400,
    FOG_NEAR: 240,
    FOG_FAR: 1500,
    // Hits are resolved on the flat plane, so vertical look is limited and the
    // crosshair is drawn where the horizontal aim ray actually goes.
    PITCH_LIMIT: 0.5,
    SENSITIVITY: 0.0022,
    BOB: 3.4,
    // scale: world units per model metre; height: top of the model's head. radius, hover and
    // bob size the shadow and effects, and the sphere stand-in used before the model loads.
    ENEMY: {
      walker:  { scale: 32, height: 64, radius: 22, hover: 48, bob: 5, bobRate: 1.6, color: 0x6f9450, emissive: 0x1e2c12, eye: 0xff1a1a },
      runner:  { scale: 30, height: 59, radius: 18, hover: 42, bob: 9, bobRate: 2.8, color: 0x9e9e63, emissive: 0x2c2c12, eye: 0xff1a1a },
      spitter: { scale: 33, height: 67, radius: 22, hover: 58, bob: 6, bobRate: 1.9, color: 0x7cb342, emissive: 0x3d660d, eye: 0xc6ff00 },
      brute:   { scale: 44, height: 82, radius: 34, hover: 54, bob: 4, bobRate: 1.1, color: 0x6d4c72, emissive: 0x301a36, eye: 0xff4081 },
    },
  };

  // ---------- Collision helpers ----------
  function isSolid(tx, ty) {
    if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) return true;
    return grid[ty * MAP_W + tx] !== 0;
  }
  function solidAt(x, y) {
    return isSolid(Math.floor(x / TILE), Math.floor(y / TILE));
  }

  // Push a circle out of solid tiles. `extra(tx,ty)` optionally marks more tiles as solid.
  function collideCircle(x, y, r, extra) {
    for (let iter = 0; iter < 3; iter++) {
      let moved = false;
      const tx0 = Math.floor((x - r) / TILE), tx1 = Math.floor((x + r) / TILE);
      const ty0 = Math.floor((y - r) / TILE), ty1 = Math.floor((y + r) / TILE);
      for (let ty = ty0; ty <= ty1; ty++) {
        for (let tx = tx0; tx <= tx1; tx++) {
          if (!(isSolid(tx, ty) || (extra && extra(tx, ty)))) continue;
          const rx = tx * TILE, ry = ty * TILE;
          const cx = x < rx ? rx : x > rx + TILE ? rx + TILE : x;
          const cy = y < ry ? ry : y > ry + TILE ? ry + TILE : y;
          const dx = x - cx, dy = y - cy;
          const d2 = dx * dx + dy * dy;
          if (d2 >= r * r) continue;
          if (d2 > 1e-6) {
            const d = Math.sqrt(d2);
            const push = r - d;
            x += (dx / d) * push;
            y += (dy / d) * push;
          } else {
            const l = x - rx, ri = rx + TILE - x, t = y - ry, b = ry + TILE - y;
            const m = Math.min(l, ri, t, b);
            if (m === l) x = rx - r;
            else if (m === ri) x = rx + TILE + r;
            else if (m === t) y = ry - r;
            else y = ry + TILE + r;
          }
          moved = true;
        }
      }
      if (!moved) break;
    }
    return { x, y };
  }

  // Distance along a ray until it hits a wall (or maxDist).
  function rayWall(x, y, dx, dy, maxDist) {
    for (let t = 0; t < maxDist; t += 4) {
      if (solidAt(x + dx * t, y + dy * t)) return t;
    }
    return maxDist;
  }

  function lineOfSight(x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const d = Math.hypot(dx, dy);
    if (d < 1) return true;
    return rayWall(x1, y1, dx / d, dy / d, d) >= d;
  }

  return {
    TILE, MAP_W, MAP_H, WORLD_W, WORLD_H, grid, isGate, GATES, SPAWN_POINTS, PLAYER_SPAWN,
    PLAYER, PLAYER_COLORS, MAX_PLAYERS, WEAPONS, WEAPON_ORDER, ENEMIES, ENEMY_TYPES, PROJ_KINDS, FP,
    isSolid, solidAt, collideCircle, rayWall, lineOfSight,
  };
});
