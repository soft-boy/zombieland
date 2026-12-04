// Zombieland — first-person 3D client.
//
// Three.js renders the arena; the server is still a flat 2D simulation. Everything in
// this file is presentation: world x -> three X, world y -> three Z, height -> three Y.
// Bullets are resolved by the server on the flat plane, so vertical look is limited and
// the crosshair is drawn where the horizontal aim ray actually goes (see crosshairPos).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';

const {
  TILE, MAP_W, MAP_H, WORLD_W, WORLD_H, grid, isGate, GATES,
  WEAPONS, WEAPON_ORDER, ENEMIES, ENEMY_TYPES, PROJ_KINDS, PLAYER, PLAYER_COLORS, MAX_PLAYERS, FP,
} = window.ZL;

const CFG = window.ZL_CONFIG || {};
const SERVER_URL = String(CFG.SERVER_URL || '').replace(/\/+$/, '');
const INTERP_DELAY = 110; // ms behind the newest snapshot that we render remote entities

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
function lerpAngle(a, b, t) {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}
function normalizeAngle(a) {
  a = (a + Math.PI) % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a - Math.PI;
}
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// World (x, y) -> three (X, Z), centred on the origin so depth precision stays good.
const OX = WORLD_W / 2, OZ = WORLD_H / 2;
const WX = (x) => x - OX;
const WZ = (y) => y - OZ;
// A three camera at yaw 0 looks down -Z; these map to/from the server's 2D aim angle.
const yawOf = (a) => -a - Math.PI / 2;
const angleOf = (yaw) => -yaw - Math.PI / 2;

// ------------------------------------------------------------------ 2D HUD canvas
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
let cw = 1, ch = 1, dpr = 1;

// ------------------------------------------------------------------ renderer / scene
const viewEl = document.getElementById('view');
let renderer = null;
let glError = '';
try {
  renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
} catch (err) {
  renderer = null;
  glError = 'WebGL is unavailable in this browser, so the 3D view cannot start.';
}
if (renderer) {
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.autoClear = false;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  viewEl.appendChild(renderer.domElement);
}
const MAX_ANISO = renderer ? renderer.capabilities.getMaxAnisotropy() : 1;

const SKY = 0x0b0e09;
const scene = new THREE.Scene();
scene.background = new THREE.Color(SKY);
scene.fog = new THREE.Fog(SKY, FP.FOG_NEAR, FP.FOG_FAR);

const camera = new THREE.PerspectiveCamera(FP.FOV, 1, FP.NEAR, FP.FAR);
camera.rotation.order = 'YXZ';
scene.add(camera);

scene.add(new THREE.HemisphereLight(0x8ea3bb, 0x453b2a, 1.25));
const sun = new THREE.DirectionalLight(0xffe6bd, 1.35);
sun.position.set(460, 760, -300);
scene.add(sun);
scene.add(new THREE.AmbientLight(0x4b5140, 0.6));

// One reusable light so explosions briefly light the nearby geometry.
const boomLight = new THREE.PointLight(0xffa040, 0, 900, 2);
scene.add(boomLight);

// ------------------------------------------------------------------ procedural textures
function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}
function canvasTex(c, repX, repY) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  if (repX) t.repeat.set(repX, repY);
  t.anisotropy = MAX_ANISO;
  return t;
}

// 10 x 12 tiles per patch so the repeat count is a whole number and the seams line up.
function buildFloorTexture() {
  const PW = 10, PH = 12, S = 64;
  const c = makeCanvas(PW * S, PH * S), g = c.getContext('2d');
  const rnd = mulberry32(1337);
  for (let j = 0; j < PH; j++) {
    for (let i = 0; i < PW; i++) {
      const x = i * S, y = j * S, v = rnd();
      g.fillStyle = `hsl(${75 + v * 25}, ${8 + v * 6}%, ${14 + v * 4}%)`;
      g.fillRect(x, y, S, S);
      g.strokeStyle = 'rgba(0,0,0,0.24)'; g.lineWidth = 2;
      g.strokeRect(x + 1, y + 1, S - 2, S - 2);
      if (rnd() < 0.35) {
        g.strokeStyle = 'rgba(0,0,0,0.3)'; g.lineWidth = 1;
        g.beginPath();
        g.moveTo(x + rnd() * S, y + rnd() * S);
        g.lineTo(x + rnd() * S, y + rnd() * S);
        g.lineTo(x + rnd() * S, y + rnd() * S);
        g.stroke();
      }
      if (rnd() < 0.22) {
        g.fillStyle = 'rgba(72,102,42,0.4)';
        for (let k = 0; k < 7; k++) g.fillRect(x + rnd() * S, y + rnd() * S, 3, 7);
      }
      if (rnd() < 0.12) {
        g.fillStyle = 'rgba(126,114,84,0.22)';
        g.beginPath(); g.arc(x + rnd() * S, y + rnd() * S, 3 + rnd() * 8, 0, Math.PI * 2); g.fill();
      }
    }
  }
  return canvasTex(c, MAP_W / PW, MAP_H / PH);
}

function buildWallTexture() {
  const S = 128, c = makeCanvas(S, S), g = c.getContext('2d'), rnd = mulberry32(99);
  g.fillStyle = '#332b26'; g.fillRect(0, 0, S, S);
  const rows = 6, rh = S / rows, bw = S / 4;
  for (let r = 0; r < rows; r++) {
    const off = (r % 2) ? bw / 2 : 0;
    for (let b = -1; b < 4; b++) {
      const x = b * bw + off, y = r * rh, v = rnd();
      g.fillStyle = `hsl(${16 + v * 16}, ${9 + v * 9}%, ${27 + v * 14}%)`;
      g.fillRect(x + 2, y + 2, bw - 4, rh - 4);
      g.fillStyle = 'rgba(255,255,255,0.05)'; g.fillRect(x + 2, y + 2, bw - 4, 2);
      g.fillStyle = 'rgba(0,0,0,0.2)'; g.fillRect(x + 2, y + rh - 4, bw - 4, 2);
    }
  }
  for (let i = 0; i < 320; i++) {
    g.fillStyle = `rgba(0,0,0,${0.03 + rnd() * 0.08})`;
    g.fillRect(rnd() * S, rnd() * S, 2 + rnd() * 9, 2 + rnd() * 9);
  }
  for (let i = 0; i < 44; i++) {
    g.fillStyle = 'rgba(92,112,52,0.16)';
    g.fillRect(rnd() * S, rnd() * S, 2 + rnd() * 5, 3 + rnd() * 9);
  }
  return canvasTex(c);
}

function buildCrateTexture() {
  const S = 128, c = makeCanvas(S, S), g = c.getContext('2d'), rnd = mulberry32(7);
  g.fillStyle = '#4e3920'; g.fillRect(0, 0, S, S);
  g.fillStyle = '#8a6537'; g.fillRect(8, 8, S - 16, S - 16);
  g.strokeStyle = '#5d4225'; g.lineWidth = 10;
  g.beginPath();
  g.moveTo(14, 14); g.lineTo(S - 14, S - 14);
  g.moveTo(S - 14, 14); g.lineTo(14, S - 14);
  g.stroke();
  g.strokeStyle = '#3e2c17'; g.lineWidth = 8; g.strokeRect(4, 4, S - 8, S - 8);
  for (let i = 0; i < 200; i++) {
    g.fillStyle = `rgba(0,0,0,${0.02 + rnd() * 0.07})`;
    g.fillRect(rnd() * S, rnd() * S, 2 + rnd() * 12, 2);
  }
  return canvasTex(c);
}

function buildBarricadeTexture() {
  const S = 128, c = makeCanvas(S, S), g = c.getContext('2d'), rnd = mulberry32(21);
  g.fillStyle = '#3b2a20'; g.fillRect(0, 0, S, S);
  for (let i = 0; i < 3; i++) {
    const y = 6 + i * 40, v = rnd();
    g.fillStyle = `hsl(${22 + v * 10}, ${28 + v * 10}%, ${32 + v * 10}%)`;
    g.fillRect(4, y, S - 8, 34);
    g.fillStyle = 'rgba(255,255,255,0.07)'; g.fillRect(4, y, S - 8, 3);
    g.fillStyle = 'rgba(0,0,0,0.3)'; g.fillRect(4, y + 30, S - 8, 4);
    g.fillStyle = '#9e9e9e';
    g.fillRect(14, y + 14, 5, 5); g.fillRect(S - 19, y + 14, 5, 5);
  }
  for (let i = 0; i < 180; i++) {
    g.fillStyle = `rgba(0,0,0,${0.02 + rnd() * 0.08})`;
    g.fillRect(rnd() * S, rnd() * S, 2 + rnd() * 10, 2);
  }
  return canvasTex(c);
}

function buildGlowTexture() {
  const S = 128, c = makeCanvas(S, S), g = c.getContext('2d');
  const grd = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.25, 'rgba(255,255,255,0.55)');
  grd.addColorStop(0.6, 'rgba(255,255,255,0.14)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, S, S);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function buildDotTexture() {
  const S = 32, c = makeCanvas(S, S), g = c.getContext('2d');
  const grd = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.55, 'rgba(255,255,255,0.75)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, S, S);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function buildPickupTexture(kind) {
  const S = 64, c = makeCanvas(S, S), g = c.getContext('2d');
  if (kind === 'ammo') {
    g.fillStyle = '#4a571d'; g.fillRect(0, 0, S, S);
    g.fillStyle = '#6d7f2a'; g.fillRect(4, 6, S - 8, S - 12);
    g.fillStyle = '#ffd54f';
    g.fillRect(12, 16, 8, 32); g.fillRect(28, 16, 8, 32); g.fillRect(44, 16, 8, 32);
  } else {
    g.fillStyle = '#cfd2cf'; g.fillRect(0, 0, S, S);
    g.fillStyle = '#f5f7f5'; g.fillRect(4, 6, S - 8, S - 12);
    g.fillStyle = '#e53935';
    g.fillRect(26, 14, 12, 36); g.fillRect(14, 26, 36, 12);
  }
  g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 4; g.strokeRect(2, 2, S - 4, S - 4);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function buildNameTexture(text, color) {
  const g0 = makeCanvas(8, 8).getContext('2d');
  g0.font = 'bold 26px "Trebuchet MS", sans-serif';
  const w = Math.max(64, Math.ceil(g0.measureText(text).width) + 24);
  const c = makeCanvas(w, 40), g = c.getContext('2d');
  g.font = 'bold 26px "Trebuchet MS", sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillStyle = 'rgba(0,0,0,0.6)'; g.fillText(text, w / 2 + 2, 21);
  g.fillStyle = color; g.fillText(text, w / 2, 20);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const floorTex = buildFloorTexture();
const wallTex = buildWallTexture();
const crateTex = buildCrateTexture();
const barricadeTex = buildBarricadeTexture();
const glowTex = buildGlowTexture();
const dotTex = buildDotTexture();
const pickupTex = { 0: buildPickupTexture('ammo'), 1: buildPickupTexture('health') };
const nameTexCache = new Map();
function nameTexture(text, color) {
  const k = text + '|' + color;
  let t = nameTexCache.get(k);
  if (!t) { t = buildNameTexture(text, color); nameTexCache.set(k, t); }
  return t;
}

// ------------------------------------------------------------------ static arena
// Give a box world-scale UVs so the texture tiles every `unit` world units on every face.
// BoxGeometry emits six 4-vertex planes in the order +X, -X, +Y, -Y, +Z, -Z.
function scaleBoxUVs(geo, w, h, d, unit) {
  const uv = geo.attributes.uv;
  const faces = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  for (let f = 0; f < 6; f++) {
    const su = faces[f][0] / unit, sv = faces[f][1] / unit;
    for (let v = 0; v < 4; v++) {
      const i = f * 4 + v;
      uv.setXY(i, uv.getX(i) * su, uv.getY(i) * sv);
    }
  }
  uv.needsUpdate = true;
  return geo;
}

const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(WORLD_W, WORLD_H),
  new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.97, metalness: 0 })
);
ground.rotation.x = -Math.PI / 2;
scene.add(ground);

function buildInstanced(tileValue, height, map) {
  let count = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === tileValue) count++;
  const geo = scaleBoxUVs(new THREE.BoxGeometry(TILE, height, TILE), TILE, height, TILE, TILE);
  const mesh = new THREE.InstancedMesh(geo, new THREE.MeshStandardMaterial({ map, roughness: 0.92, metalness: 0 }), Math.max(1, count));
  mesh.frustumCulled = false;
  const dummy = new THREE.Object3D();
  let n = 0;
  for (let ty = 0; ty < MAP_H; ty++) {
    for (let tx = 0; tx < MAP_W; tx++) {
      if (grid[ty * MAP_W + tx] !== tileValue) continue;
      dummy.position.set(WX((tx + 0.5) * TILE), height / 2, WZ((ty + 0.5) * TILE));
      dummy.updateMatrix();
      mesh.setMatrixAt(n++, dummy.matrix);
    }
  }
  mesh.count = n;
  mesh.instanceMatrix.needsUpdate = true;
  scene.add(mesh);
  return mesh;
}
buildInstanced(1, FP.WALL_H, wallTex);
buildInstanced(2, FP.CRATE_H, crateTex);

// Amber beams and floor strips marking the gates the horde pours through.
(function buildGates() {
  const beamMat = new THREE.MeshStandardMaterial({ color: 0x2a2418, emissive: 0xffb300, emissiveIntensity: 0.85, roughness: 0.6 });
  const stripMat = new THREE.MeshBasicMaterial({ color: 0xffb300, transparent: true, opacity: 0.2, depthWrite: false });
  for (const g of GATES) {
    const gw = g[2] * TILE, gh = g[3] * TILE;
    const cx = WX(g[0] * TILE + gw / 2), cz = WZ(g[1] * TILE + gh / 2);
    const wide = gw >= gh;
    const beam = new THREE.Mesh(new THREE.BoxGeometry(wide ? gw : 8, 7, wide ? 8 : gh), beamMat);
    beam.position.set(cx, FP.WALL_H - 7, cz);
    scene.add(beam);
    const strip = new THREE.Mesh(new THREE.PlaneGeometry(gw, gh), stripMat);
    strip.rotation.x = -Math.PI / 2;
    strip.position.set(cx, 0.7, cz);
    scene.add(strip);
  }
})();

// ------------------------------------------------------------------ dynamic pools
const shadowGeo = new THREE.CircleGeometry(1, 20);
shadowGeo.rotateX(-Math.PI / 2);
const shadowMat = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.4, depthWrite: false });

function addShadow(parent, radius, y) {
  const m = new THREE.Mesh(shadowGeo, shadowMat);
  m.scale.setScalar(radius);
  m.position.y = y === undefined ? 0.6 : y;
  parent.add(m);
  return m;
}

// ---- zombies ----
// Chunky rigged models from public/models/zombies.glb (built by scripts/blender/characters.py):
// one skeleton shared by one mesh per enemy type, plus Walk / Attack / Die clips. Until the
// file has loaded, or if it fails to, zombies fall back to the original floating spheres.
const sphereGeo = new THREE.SphereGeometry(1, 24, 16);
const eyeGeo = new THREE.SphereGeometry(1, 8, 6);
const DAMAGE_TINT = new THREE.Color(0x5a0d0d);
const zombies = new Map();
const corpses = []; // model zombies playing their death clip before being removed
const MAX_CORPSES = 40;
// One Walk cycle covers about this many world units at scale 32 (two ~0.85 m steps).
const WALK_STRIDE = 53;

let zombieAsset = null;
new GLTFLoader().load('models/zombies.glb', (gltf) => {
  const clips = {};
  for (const c of gltf.animations) clips[c.name] = c;
  if (clips.Walk && clips.Attack && clips.Die) zombieAsset = { scene: gltf.scene, clips };
  else console.warn('zombies.glb is missing a Walk/Attack/Die clip; using spheres');
}, undefined, (err) => console.warn('zombie model failed to load; using spheres', err));

// Eyes and acid boils are unlit so they glow through the fog; shared per colour.
const unlitMats = new Map();
function unlitMat(color) {
  let m = unlitMats.get(color);
  if (!m) { m = new THREE.MeshBasicMaterial({ color }); unlitMats.set(color, m); }
  return m;
}

function makeZombie(type, seed) {
  return zombieAsset ? makeModelZombie(type, seed) : makeSphereZombie(type);
}

function makeModelZombie(type, seed) {
  const S = FP.ENEMY[type] || FP.ENEMY.walker;
  const holder = new THREE.Group();
  const body = cloneSkinned(zombieAsset.scene);

  // The file holds every variant on the one skeleton; keep only this type's mesh.
  const keep = `Zombie_${FP.ENEMY[type] ? type : 'walker'}`;
  const drop = [];
  body.traverse((o) => { if (o.name.startsWith('Zombie_') && !o.name.startsWith(keep)) drop.push(o); });
  for (const o of drop) o.removeFromParent();

  const mats = [];
  body.traverse((o) => {
    if (!o.isMesh) return;
    o.frustumCulled = false; // bounds are for the rest pose, not a lunging or fallen body
    const src = o.material;
    if (src.name.startsWith('Eye') || src.name.startsWith('Glow')) { o.material = unlitMat(S.eye); return; }
    const m = src.clone(); // per zombie, so damage tint and hit flash stay individual
    if (src.name.startsWith('Skin')) m.color.setHex(S.color);
    m.userData.base = m.color.clone();
    m.emissive.copy(m.color);
    m.emissiveIntensity = 0.2;
    mats.push(m);
    o.material = m;
  });

  const mixer = new THREE.AnimationMixer(body);
  const walk = mixer.clipAction(zombieAsset.clips.Walk);
  const attack = mixer.clipAction(zombieAsset.clips.Attack);
  walk.play();
  attack.play();
  attack.setEffectiveWeight(0);
  walk.time = ((seed || 0) * 0.37) % zombieAsset.clips.Walk.duration; // keep the horde out of step

  body.scale.setScalar(S.scale);
  holder.add(body);
  const shadow = addShadow(holder, S.radius * 0.85);
  scene.add(holder);
  return {
    type, S, model: true, holder, body, mats, mixer, walk, attack, shadow,
    lastHp: 100, flash: 0, atk: 0, px: null, pz: null, speed: (ENEMIES[type] || ENEMIES.walker).speed, t: 0,
  };
}

function makeSphereZombie(type) {
  const S = FP.ENEMY[type] || FP.ENEMY.walker;
  const holder = new THREE.Group();
  const body = new THREE.Group();

  const mat = new THREE.MeshStandardMaterial({
    color: S.color, emissive: S.emissive, emissiveIntensity: 1, roughness: 0.5, metalness: 0.1,
  });
  const mesh = new THREE.Mesh(sphereGeo, mat);
  mesh.scale.setScalar(S.radius);
  body.add(mesh);

  // Eyes sit on local -Z, which yawOf() points along the server's facing angle.
  const eyeMat = new THREE.MeshBasicMaterial({ color: S.eye });
  for (const sx of [-1, 1]) {
    const e = new THREE.Mesh(eyeGeo, eyeMat);
    e.scale.setScalar(S.radius * 0.22);
    e.position.set(sx * S.radius * 0.4, S.radius * 0.22, -S.radius * 0.88);
    body.add(e);
  }
  const glowMat = new THREE.SpriteMaterial({
    map: glowTex, color: S.eye, transparent: true, opacity: 0.1,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const glow = new THREE.Sprite(glowMat);
  glow.scale.setScalar(S.radius * 2.1);
  body.add(glow);

  holder.add(body);
  const shadow = addShadow(holder, S.radius * 1.2);
  scene.add(holder);
  return { type, S, model: false, holder, body, mesh, mat, mats: [mat, eyeMat, glowMat], glowMat, shadow, lastHp: 100, flash: 0 };
}

function disposeZombie(rec) {
  scene.remove(rec.holder);
  for (const m of rec.mats) m.dispose();
  if (rec.mixer) { rec.mixer.stopAllAction(); rec.mixer.uncacheRoot(rec.body); }
}

// A zombie that left the snapshot: model zombies topple over, then sink into the floor.
function killZombie(rec) {
  if (!rec.model) { disposeZombie(rec); return; }
  rec.walk.stop();
  rec.attack.stop();
  const die = rec.mixer.clipAction(zombieAsset.clips.Die);
  die.setLoop(THREE.LoopOnce, 1);
  die.clampWhenFinished = true;
  die.play();
  rec.shadow.visible = false;
  rec.body.scale.setScalar(rec.S.scale);
  for (const m of rec.mats) { m.color.copy(m.userData.base).lerp(DAMAGE_TINT, 0.45); m.emissiveIntensity = 0.2; }
  rec.t = 0;
  corpses.push(rec);
  if (corpses.length > MAX_CORPSES) disposeZombie(corpses.shift());
}

function updateCorpses(dt) {
  for (let i = corpses.length - 1; i >= 0; i--) {
    const rec = corpses[i];
    rec.t += dt;
    rec.mixer.update(dt);
    if (rec.t > 1.4) rec.holder.position.y = -(rec.t - 1.4) * rec.S.scale * 0.8;
    if (rec.t > 2.1) { disposeZombie(rec); corpses.splice(i, 1); }
  }
}

// True when a living survivor is within a zombie's melee reach.
function survivorWithin(st, x, y, reach) {
  for (const p of st.players) {
    if (p.st !== 2 && Math.hypot(p.x - x, p.y - y) < reach) return true;
  }
  return false;
}

// ---- other survivors ----
const capsuleGeo = new THREE.CapsuleGeometry(9, 26);
const headGeo = new THREE.SphereGeometry(8, 14, 10);
const gunBoxGeo = new THREE.BoxGeometry(2.2, 2.2, 12);
const ringGeo = new THREE.RingGeometry(1, 1.35, 28);
ringGeo.rotateX(-Math.PI / 2);
const players = new Map();

// Chunky rigged survivors from public/models/survivors.glb (scripts/blender/characters.py):
// four looks on one skeleton, one per PLAYER_COLORS seat, with Idle / Run / Down clips.
// Capsule figures stand in until the file has loaded, or if it fails to.
let survivorAsset = null;
new GLTFLoader().load('models/survivors.glb', (gltf) => {
  const clips = {};
  for (const c of gltf.animations) clips[c.name] = c;
  if (clips.Idle && clips.Run && clips.Down) survivorAsset = { scene: gltf.scene, clips };
  else console.warn('survivors.glb is missing an Idle/Run/Down clip; using capsules');
}, undefined, (err) => console.warn('survivor model failed to load; using capsules', err));
// One Run cycle covers about this many world units per second at full stride.
const RUN_PACE = 117;

function makePlayer(p) {
  const holder = new THREE.Group();
  const col = new THREE.Color(p.col || PLAYER_COLORS[0]);
  const rec = { holder, col, model: !!survivorAsset, mats: [], flash: 0 };

  if (survivorAsset) {
    const figure = cloneSkinned(survivorAsset.scene);
    const seat = Math.max(0, PLAYER_COLORS.indexOf(p.col));
    const keep = `Survivor_${seat}`;
    const drop = [];
    figure.traverse((o) => { if (o.name.startsWith('Survivor_') && !o.name.startsWith(keep)) drop.push(o); });
    for (const o of drop) o.removeFromParent();
    rec.tints = [];
    figure.traverse((o) => {
      if (!o.isMesh) return;
      o.frustumCulled = false; // bounds are for the rest pose, not a downed body
      if (!o.material.name.startsWith('Tint')) return;
      const m = o.material.clone(); // per player: carries their colour and muzzle flash
      // Pastel seat colours blow out to near-white under the scene lights, so deepen them.
      m.color.copy(col).multiplyScalar(0.55);
      rec.tints.push(m);
      rec.mats.push(m);
      o.material = m;
    });
    figure.scale.setScalar(32);
    rec.figure = figure;
    rec.mixer = new THREE.AnimationMixer(figure);
    rec.idle = rec.mixer.clipAction(survivorAsset.clips.Idle);
    rec.run = rec.mixer.clipAction(survivorAsset.clips.Run);
    rec.down = rec.mixer.clipAction(survivorAsset.clips.Down);
    rec.down.setLoop(THREE.LoopOnce, 1);
    rec.down.clampWhenFinished = true;
    rec.idle.play();
    rec.run.play();
    rec.run.setEffectiveWeight(0);
    rec.downW = 0; rec.wasDown = false; rec.px = null; rec.pz = null; rec.speed = 0;
    holder.add(figure);
  } else {
    const figure = new THREE.Group();
    const bodyMat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.75, metalness: 0.05 });
    const body = new THREE.Mesh(capsuleGeo, bodyMat);
    body.position.y = 22;
    figure.add(body);

    const headMat = new THREE.MeshStandardMaterial({ color: 0xe0b48a, roughness: 0.85 });
    const head = new THREE.Mesh(headGeo, headMat);
    head.position.y = 50;
    figure.add(head);

    const gunMat = new THREE.MeshStandardMaterial({ color: 0x24262a, roughness: 0.5, metalness: 0.6 });
    const gun = new THREE.Mesh(gunBoxGeo, gunMat);
    gun.position.set(5, 34, -10);
    figure.add(gun);
    rec.figure = figure;
    rec.bodyMat = bodyMat;
    rec.mats.push(bodyMat, headMat, gunMat);
    holder.add(figure);
  }
  addShadow(holder, 15, 0.5);

  const downMat = new THREE.MeshBasicMaterial({
    color: 0xff5252, transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
  });
  const ring = new THREE.Mesh(ringGeo, downMat);
  ring.scale.setScalar(30);
  ring.position.y = 0.8;
  holder.add(ring);

  const nameMat = new THREE.SpriteMaterial({ map: nameTexture(p.n, p.col || PLAYER_COLORS[0]), transparent: true, depthWrite: false });
  const name = new THREE.Sprite(nameMat);
  name.scale.set(52, 52 * (nameMat.map.image.height / nameMat.map.image.width), 1);
  name.position.y = 76;
  holder.add(name);

  rec.mats.push(downMat, nameMat);
  Object.assign(rec, { ring, downMat, name, nameMat });
  scene.add(holder);
  return rec;
}

function disposePlayer(rec) {
  scene.remove(rec.holder);
  for (const m of rec.mats) m.dispose();
  if (rec.mixer) { rec.mixer.stopAllAction(); rec.mixer.uncacheRoot(rec.figure); }
}

// ---- pickups / mines / barricades / projectiles ----
const pickupGeo = new THREE.BoxGeometry(18, 14, 14);
const pickupMats = [
  new THREE.MeshStandardMaterial({ map: pickupTex[0], roughness: 0.8 }),
  new THREE.MeshStandardMaterial({ map: pickupTex[1], roughness: 0.7 }),
];
const pickupPool = new Map();

const mineGeo = new THREE.CylinderGeometry(7, 8, 4, 14);
const mineMat = new THREE.MeshStandardMaterial({ color: 0x37474f, roughness: 0.5, metalness: 0.6 });
const mineDotMat = new THREE.MeshBasicMaterial({ color: 0x7a1f1f });
const mineDotGeo = new THREE.SphereGeometry(2.2, 8, 6);
const minePool = new Map();

const barricadeGeo = scaleBoxUVs(new THREE.BoxGeometry(TILE, FP.BARRICADE_H, TILE), TILE, FP.BARRICADE_H, TILE, TILE);
const barricadePool = new Map();
const barricadeSet = new Set(); // tiles the local prediction must treat as solid

const ghostMat = new THREE.MeshBasicMaterial({ color: 0xaed581, transparent: true, opacity: 0.28, depthWrite: false });
const ghost = new THREE.Mesh(new THREE.BoxGeometry(TILE, FP.BARRICADE_H, TILE), ghostMat);
ghost.visible = false;
scene.add(ghost);

const projGeo = new THREE.SphereGeometry(1, 12, 10);
const PROJ_STYLE = [
  { color: 0xff9800, emissive: 0xff6d00, r: 5, glow: 0xffb74d },  // rocket
  { color: 0x33691e, emissive: 0x1b3a0f, r: 5, glow: 0xff5252 },  // grenade
  { color: 0xc6ff00, emissive: 0x9ccc00, r: 6, glow: 0xc6ff00 },  // spit
];
const projPool = new Map();

function poolGet(pool, id, factory) {
  let rec = pool.get(id);
  if (!rec) { rec = factory(); pool.set(id, rec); scene.add(rec.obj); }
  rec.obj.visible = true;
  return rec;
}
function poolReap(pool, seen) {
  const gone = [];
  for (const id of pool.keys()) if (!seen.has(id)) gone.push(id);
  for (const id of gone) {
    const rec = pool.get(id);
    scene.remove(rec.obj);
    if (rec.dispose) rec.dispose();
    pool.delete(id);
  }
}

// ---- tracers (one pooled LineSegments) ----
const MAX_TRACERS = 96;
const trPos = new Float32Array(MAX_TRACERS * 6);
const trCol = new Float32Array(MAX_TRACERS * 6);
const tracerGeo = new THREE.BufferGeometry();
tracerGeo.setAttribute('position', new THREE.BufferAttribute(trPos, 3).setUsage(THREE.DynamicDrawUsage));
tracerGeo.setAttribute('color', new THREE.BufferAttribute(trCol, 3).setUsage(THREE.DynamicDrawUsage));
const tracerLines = new THREE.LineSegments(
  tracerGeo,
  new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
);
tracerLines.frustumCulled = false;
scene.add(tracerLines);

// ---- explosions (pooled additive sprites) ----
const explosionPool = [];
function getExplosionSprite() {
  for (const s of explosionPool) if (!s.visible) { s.visible = true; return s; }
  const mat = new THREE.SpriteMaterial({
    map: glowTex, color: 0xffb347, transparent: true,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const s = new THREE.Sprite(mat);
  s.visible = true;
  scene.add(s);
  explosionPool.push(s);
  return s;
}

// ---- particles: three pooled Points systems (debris, smoke, sparks) ----
const PART_CHANS = [
  { max: 700, size: 5, blending: THREE.NormalBlending, opacity: 1 },
  { max: 220, size: 30, blending: THREE.NormalBlending, opacity: 0.55 },
  { max: 500, size: 7, blending: THREE.AdditiveBlending, opacity: 1 },
];
const partSys = PART_CHANS.map((cfg) => {
  const pos = new Float32Array(cfg.max * 3);
  const col = new Float32Array(cfg.max * 3);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setDrawRange(0, 0);
  const mat = new THREE.PointsMaterial({
    size: cfg.size, map: dotTex, vertexColors: true, transparent: true,
    opacity: cfg.opacity, depthWrite: false, sizeAttenuation: true, blending: cfg.blending,
  });
  const mesh = new THREE.Points(geo, mat);
  mesh.frustumCulled = false;
  scene.add(mesh);
  return { cfg, pos, col, geo, n: 0 };
});

const colorCache = new Map();
function rgbOf(css) {
  let c = colorCache.get(css);
  if (!c) { c = new THREE.Color(css); colorCache.set(css, c); }
  return c;
}

// ------------------------------------------------------------------ viewmodel
const vmScene = new THREE.Scene();
const vmCamera = new THREE.PerspectiveCamera(FP.VIEWMODEL_FOV, 1, 0.5, 400);
vmScene.add(vmCamera);
vmScene.add(new THREE.HemisphereLight(0xa6b8ca, 0x35311f, 1.6));
const vmKey = new THREE.DirectionalLight(0xfff0d8, 2.2);
vmKey.position.set(-0.7, 1.3, 0.9);
vmScene.add(vmKey);
const vmFill = new THREE.DirectionalLight(0x7f9dff, 0.55);
vmFill.position.set(1, -0.5, -0.7);
vmScene.add(vmFill);

const VM_BASE = { x: 7.5, y: -7, z: -19 };
const viewmodel = new THREE.Group();
viewmodel.position.set(VM_BASE.x, VM_BASE.y, VM_BASE.z);
vmCamera.add(viewmodel);

const UNIT_BOX = new THREE.BoxGeometry(1, 1, 1);
const UNIT_CYL = new THREE.CylinderGeometry(1, 1, 1, 14);
const UNIT_SPH = new THREE.SphereGeometry(1, 12, 10);
const mMetalDark = new THREE.MeshStandardMaterial({ color: 0x24262a, roughness: 0.42, metalness: 0.72 });
const mMetalMid = new THREE.MeshStandardMaterial({ color: 0x4d5158, roughness: 0.5, metalness: 0.6 });
const mWood = new THREE.MeshStandardMaterial({ color: 0x5b3d22, roughness: 0.88, metalness: 0.04 });
const mOlive = new THREE.MeshStandardMaterial({ color: 0x556b2f, roughness: 0.7, metalness: 0.2 });
const mSkin = new THREE.MeshStandardMaterial({ color: 0xe0b48a, roughness: 0.82 });
const mRed = new THREE.MeshBasicMaterial({ color: 0xff1744 });

function bx(w, h, d, mat, x, y, z, rx) {
  const m = new THREE.Mesh(UNIT_BOX, mat);
  m.scale.set(w, h, d); m.position.set(x, y, z);
  if (rx) m.rotation.x = rx;
  return m;
}
function cy(r, h, mat, x, y, z) {
  const m = new THREE.Mesh(UNIT_CYL, mat);
  m.scale.set(r, h, r); m.position.set(x, y, z);
  m.rotation.x = Math.PI / 2; // align the cylinder with -Z, the barrel direction
  return m;
}
function sp(r, mat, x, y, z) {
  const m = new THREE.Mesh(UNIT_SPH, mat);
  m.scale.setScalar(r); m.position.set(x, y, z);
  return m;
}

// Each builder returns the gun group and the muzzle point in viewmodel space.
const GUN_BUILDERS = {
  pistol() {
    const g = new THREE.Group();
    g.add(bx(1.8, 2.0, 8.0, mMetalDark, 0, 0.3, -3.0));
    g.add(bx(1.5, 1.3, 2.2, mMetalMid, 0, 1.2, -6.2));
    g.add(bx(1.6, 4.4, 2.2, mMetalDark, 0, -2.0, 0.9, 0.28));
    g.add(sp(1.6, mSkin, 0, -1.3, 1.7));
    return { g, mz: [0, 0.3, -7.3] };
  },
  uzi() {
    const g = new THREE.Group();
    g.add(bx(2.0, 2.6, 11, mMetalDark, 0, 0.2, -3.5));
    g.add(cy(0.5, 3.6, mMetalMid, 0, 0.4, -9.6));
    g.add(bx(1.2, 4.4, 1.8, mMetalDark, 0, -2.3, -2.6));
    g.add(bx(1.6, 4.0, 1.8, mMetalDark, 0, -2.0, 0.9, 0.2));
    g.add(bx(1.2, 1.4, 4.6, mMetalMid, 0, 0.2, 3.7));
    g.add(sp(1.6, mSkin, 0, -1.0, 1.5));
    return { g, mz: [0, 0.4, -11.6] };
  },
  shotgun() {
    const g = new THREE.Group();
    g.add(cy(0.85, 16, mMetalDark, -0.95, 0.55, -6));
    g.add(cy(0.85, 16, mMetalDark, 0.95, 0.55, -6));
    g.add(bx(2.7, 2.4, 6, mMetalMid, 0, 0.1, -0.5));
    g.add(bx(2.4, 1.8, 4.2, mWood, 0, -1.0, -5.5));
    g.add(bx(1.9, 2.6, 6, mWood, 0, -0.5, 4.6, -0.14));
    g.add(sp(1.7, mSkin, 0, -1.4, -4.6));
    g.add(sp(1.6, mSkin, 0, -1.0, 1.9));
    return { g, mz: [0, 0.55, -14.3] };
  },
  rifle() {
    const g = new THREE.Group();
    g.add(bx(2.2, 2.4, 12, mMetalDark, 0, 0, -1));
    g.add(cy(0.55, 22, mMetalMid, 0, 0.35, -11));
    g.add(cy(0.75, 5.5, mMetalDark, 0, 1.9, -2));
    g.add(bx(1.3, 3.8, 2.2, mMetalDark, 0, -2.3, -1.5));
    g.add(bx(1.6, 3.6, 2.0, mMetalDark, 0, -1.9, 1.4, 0.22));
    g.add(bx(1.6, 2.2, 5, mMetalMid, 0, -0.2, 5.2));
    g.add(sp(1.6, mSkin, 0, -1.0, 1.9));
    return { g, mz: [0, 0.35, -22.3] };
  },
  rocket() {
    const g = new THREE.Group();
    g.add(cy(3.2, 22, mOlive, 0, 0.5, -6));
    g.add(cy(3.5, 1.6, mMetalDark, 0, 0.5, -16.6));
    g.add(bx(1.4, 2.8, 1.4, mMetalDark, 0, 3.4, -8));
    g.add(bx(2.0, 4.0, 2.4, mMetalDark, 0, -2.2, 0.6, 0.2));
    g.add(sp(1.8, mSkin, 0, -1.4, 1.2));
    return { g, mz: [0, 0.5, -17.6] };
  },
  grenade() {
    const g = new THREE.Group();
    g.add(sp(2.7, mOlive, 0, -0.4, -3.6));
    g.add(cy(0.8, 1.3, mMetalMid, 0, 2.0, -3.6));
    g.add(sp(2.0, mSkin, 0, -2.3, -1.6));
    return { g, mz: [0, 0.8, -3.8] };
  },
  mine() {
    const g = new THREE.Group();
    g.add(cy(3.4, 1.6, mMetalDark, 0, -0.6, -3.8));
    g.add(sp(0.7, mRed, 0, 0.4, -3.8));
    g.add(sp(1.9, mSkin, 0, -1.7, -1.6));
    return { g, mz: [0, 0, -3.8] };
  },
  barricade() {
    const g = new THREE.Group();
    for (let i = 0; i < 3; i++) g.add(bx(10, 1.6, 3, mWood, 0, 1.8 - i * 2.0, -4.2 - i * 0.5, 0));
    g.add(sp(1.7, mSkin, 0, -1.5, -1.5));
    return { g, mz: [0, 0, -5.2] };
  },
};

const vmGuns = {};
for (const k of WEAPON_ORDER) {
  const built = GUN_BUILDERS[k]();
  built.g.visible = false;
  viewmodel.add(built.g);
  vmGuns[k] = built;
}

const muzzleMat = new THREE.SpriteMaterial({
  map: glowTex, color: 0xffe08a, transparent: true, opacity: 0,
  blending: THREE.AdditiveBlending, depthWrite: false,
});
const muzzle = new THREE.Sprite(muzzleMat);
muzzle.scale.setScalar(14);
viewmodel.add(muzzle);
const muzzleLight = new THREE.PointLight(0xffcc77, 0, 800, 2);
viewmodel.add(muzzleLight);

let vmKick = 0, vmSwap = 1, vmShown = null;
function showGun(k) {
  if (vmShown === k) return;
  if (vmShown && vmGuns[vmShown]) vmGuns[vmShown].g.visible = false;
  vmShown = k;
  const g = vmGuns[k];
  if (!g) return;
  g.g.visible = true;
  muzzle.position.set(g.mz[0], g.mz[1], g.mz[2]);
  muzzleLight.position.set(g.mz[0], g.mz[1], g.mz[2] - 1);
  vmSwap = 1;
}

// ------------------------------------------------------------------ state
let socket = null;
let myId = null;
let roomCode = '';
let inGame = false;
let connecting = false;
let ping = 0;

const me = { x: WORLD_W / 2, y: WORLD_H / 2, a: 0, aimD: 200, w: 'pistol', tp: -1 };
let meState = null; // my entry in the latest snapshot
let latest = null;  // latest snapshot data
const snaps = [];   // {t, d}
let rendered = null; // interpolated state used by the current frame (HUD reads it)

const keys = {};
const mouse = { down: false };
let yaw = 0, pitch = 0, pointerLocked = false;
let eyeY = FP.EYE, bobPhase = 0, moving = false;

const fx = {
  tracers: [], particles: [], explosions: [], floaters: [], banners: [], feed: [],
  flash: {}, hurt: 0, shake: 0,
};

// ------------------------------------------------------------------ lobby UI
const $ = (id) => document.getElementById(id);
const lobby = $('lobby'), pauseEl = $('pause'), pauseTitle = $('pause-title');
const statusEl = $('status'), nameEl = $('name'), codeEl = $('code');
nameEl.value = localStorage.getItem('zl_name') || '';
const setStatus = (s) => { statusEl.textContent = s || ''; };

if (!renderer) {
  setStatus(glError);
  for (const b of [$('quick'), $('create'), $('join')]) b.disabled = true;
}

$('quick').onclick = () => start('quick');
$('create').onclick = () => start('create');
$('join').onclick = () => start('join', codeEl.value);
$('resume').onclick = () => requestLock();
$('leave').onclick = () => leaveGame('You left the game.');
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
  if (!renderer || connecting || inGame) return;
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
  latest = null; meState = null; rendered = null;
  me.tp = -1; me.w = 'pistol';
  yaw = 0; pitch = 0; eyeY = FP.EYE;
  fx.feed.length = 0;
  showGun('pistol');
  pushFeed(`Joined room ${roomCode}. Share the code with friends (up to ${MAX_PLAYERS} players).`, '#c5e1a5');
  setPause('CLICK TO PLAY');
}

function setPause(title) {
  pauseTitle.textContent = title;
  pauseEl.style.display = 'flex';
}

function leaveGame(msg) {
  inGame = false;
  connecting = false;
  mouse.down = false;
  pauseEl.style.display = 'none';
  lobby.style.display = 'flex';
  setStatus(msg || '');
  if (document.pointerLockElement) document.exitPointerLock();
  if (socket && socket.connected) socket.emit('leave');
}

// ------------------------------------------------------------------ input
function requestLock() {
  if (!renderer || !inGame) return;
  try {
    const r = renderer.domElement.requestPointerLock();
    if (r && typeof r.catch === 'function') r.catch(() => {});
  } catch (e) { /* the browser refuses for ~1s after Esc; the next click retries */ }
}

document.addEventListener('pointerlockchange', () => {
  pointerLocked = document.pointerLockElement === (renderer && renderer.domElement);
  if (!pointerLocked) mouse.down = false;
  if (inGame) {
    if (pointerLocked) pauseEl.style.display = 'none';
    else setPause('PAUSED');
  }
});

if (renderer) {
  renderer.domElement.addEventListener('click', () => { if (inGame && !pointerLocked) requestLock(); });
  renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());
}

document.addEventListener('mousemove', (e) => {
  if (!pointerLocked) return;
  yaw = normalizeAngle(yaw - (e.movementX || 0) * FP.SENSITIVITY);
  pitch = clamp(pitch - (e.movementY || 0) * FP.SENSITIVITY, -FP.PITCH_LIMIT, FP.PITCH_LIMIT);
});
document.addEventListener('mousedown', (e) => { if (e.button === 0 && pointerLocked) mouse.down = true; });
document.addEventListener('mouseup', (e) => { if (e.button === 0) mouse.down = false; });

window.addEventListener('keydown', (e) => {
  if (!inGame) return;
  keys[e.code] = true;
  if (e.code.startsWith('Digit')) {
    const k = WEAPON_ORDER[+e.code.slice(5) - 1];
    if (k) selectWeapon(k);
  }
  if (e.code === 'KeyQ') cycleWeapon(-1);
  if (e.code === 'KeyE') cycleWeapon(1);
  if (e.code === 'Space' || e.code === 'Tab') e.preventDefault();
});
window.addEventListener('keyup', (e) => { keys[e.code] = false; });
window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; mouse.down = false; });
window.addEventListener('wheel', (e) => {
  if (inGame && pointerLocked) { cycleWeapon(e.deltaY > 0 ? 1 : -1); e.preventDefault(); }
}, { passive: false });

const curWave = () => (latest ? Math.max(1, latest.wv) : 1);
const isUnlocked = (k) => WEAPONS[k].unlock <= curWave();
const hasAmmo = (k) => WEAPONS[k].inf || (meState && (meState.am[k] | 0) > 0);
const available = (k) => isUnlocked(k) && hasAmmo(k);

function selectWeapon(k) { if (available(k)) { me.w = k; showGun(k); } }
function cycleWeapon(dir) {
  const i = WEAPON_ORDER.indexOf(me.w);
  for (let s = 1; s <= WEAPON_ORDER.length; s++) {
    const k = WEAPON_ORDER[(i + dir * s + WEAPON_ORDER.length * 2) % WEAPON_ORDER.length];
    if (available(k)) { me.w = k; showGun(k); return; }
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
  meState = d.p.find((p) => p.id === myId) || null;
  if (meState) {
    if (meState.tp !== me.tp) { me.x = meState.x; me.y = meState.y; me.tp = meState.tp; }
    else if (Math.hypot(meState.x - me.x, meState.y - me.y) > 160) { me.x = meState.x; me.y = meState.y; }
    if (!available(me.w)) {
      me.w = available(meState.w) ? meState.w : 'pistol';
      showGun(me.w);
    }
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

const hoverOf = (type) => ((FP.ENEMY[type] || FP.ENEMY.walker).hover);

function handleEvent(ev) {
  switch (ev[0]) {
    case 't': { // tracer: [t, x1, y1, x2, y2, weapon, playerId]
      let [, x1, y1, x2, y2, w, pid] = ev;
      const mine = pid === myId;
      if (mine) { x1 = me.x + Math.cos(me.a) * 16; y1 = me.y + Math.sin(me.a) * 16; }
      const z1 = FP.EYE - 2, z2 = w === 'rifle' ? FP.EYE : FP.EYE - 2;
      addTracer(x1, y1, z1, x2, y2, z2, w);
      spark(x2, y2, z2, 3, '#ffd27a');
      break;
    }
    case 'f': {
      const [, pid, w] = ev;
      fx.flash[pid] = 0.07;
      const p = pid === myId ? me : playerById(pid);
      const v = p ? volAt(p.x, p.y) : 0.5;
      sfxWeapon(w, v);
      if (pid === myId) {
        vmKick = w === 'shotgun' ? 1.6 : w === 'rocket' ? 1.8 : w === 'rifle' ? 1.5 : w === 'uzi' ? 0.45 : 0.8;
        if (WEAPONS[w] && WEAPONS[w].kind === 'hitscan') {
          muzzleMat.opacity = 1;
          muzzle.scale.setScalar(w === 'shotgun' ? 22 : w === 'rifle' ? 18 : 13);
          muzzleLight.intensity = 5;
        }
        if (w === 'shotgun' || w === 'rocket' || w === 'rifle') fx.shake = Math.max(fx.shake, w === 'rifle' ? 3 : 5);
      } else {
        const rec = players.get(pid);
        if (rec) rec.flash = 1;
      }
      break;
    }
    case 'b': blood(ev[1], ev[2], FP.EYE, 5); break;
    case 'k': {
      const [, x, y, ti, a] = ev;
      const type = ENEMY_TYPES[ti] || 'walker';
      const S = FP.ENEMY[type] || FP.ENEMY.walker;
      blood(x, y, S.hover, 14);
      const c = new THREE.Color(S.color);
      burst(x, y, S.hover, 10, `#${c.getHexString()}`);
      if (Math.random() < 0.5) sfxSquish(volAt(x, y));
      break;
    }
    case 'x': {
      const [, x, y, R] = ev;
      fx.explosions.push({ x, y, R, life: 0.45, max: 0.45 });
      for (let i = 0; i < 30; i++) {
        const ang = Math.random() * Math.PI * 2, sp2 = 60 + Math.random() * 260;
        pushParticle({
          x, y, z: FP.EXPLODE_H, vx: Math.cos(ang) * sp2, vy: Math.sin(ang) * sp2, vz: (Math.random() - 0.2) * 220,
          life: 0.4 + Math.random() * 0.5, max: 0.9, drag: 3, grav: 260, chan: 2,
          color: Math.random() < 0.5 ? '#ffb74d' : '#ff7043',
        });
      }
      for (let i = 0; i < 10; i++) {
        const ang = Math.random() * Math.PI * 2, sp2 = 20 + Math.random() * 60;
        pushParticle({
          x, y, z: FP.EXPLODE_H, vx: Math.cos(ang) * sp2, vy: Math.sin(ang) * sp2, vz: 30 + Math.random() * 70,
          life: 1 + Math.random(), max: 2, drag: 1, grav: -20, chan: 1, color: '#6a6a63',
        });
      }
      const near = volAt(x, y);
      if (near > 0.05) {
        boomLight.position.set(WX(x), FP.EXPLODE_H + 20, WZ(y));
        boomLight.intensity = Math.max(boomLight.intensity, 14 * near);
      }
      fx.shake = Math.max(fx.shake, 12 * near + 2);
      sfxBoom(near);
      break;
    }
    case 'h':
      if (ev[1] === myId) { fx.hurt = 0.35; sfxHurt(); fx.shake = Math.max(fx.shake, 4); }
      else { const p = playerById(ev[1]); if (p) blood(p.x, p.y, FP.EYE, 4, '#b71c1c'); }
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
        fx.floaters.push({ text: ev[2] === 'health' ? '+40 HP' : 'AMMO', color: ev[2] === 'health' ? '#81c784' : '#ffd54f', life: 1.2 });
      }
      break;
    case 'bx': {
      const x = (ev[1] + 0.5) * TILE, y = (ev[2] + 0.5) * TILE;
      for (let i = 0; i < 16; i++) {
        const ang = Math.random() * Math.PI * 2, sp2 = 40 + Math.random() * 140;
        pushParticle({
          x, y, z: FP.BARRICADE_H * (0.3 + Math.random() * 0.7),
          vx: Math.cos(ang) * sp2, vy: Math.sin(ang) * sp2, vz: 40 + Math.random() * 120,
          life: 0.7, max: 0.7, drag: 3, grav: 420, chan: 0, color: '#8d6e63',
        });
      }
      sfxThunk(volAt(x, y));
      break;
    }
    case 'sp': {
      sfxSpit(volAt(ev[1], ev[2]));
      burst(ev[1], ev[2], hoverOf('spitter'), 4, '#c6ff00');
      break;
    }
    case 'ss': blood(ev[1], ev[2], FP.EYE, 6, '#9ccc65'); break;
    case 'j': {
      const n = snaps.length ? snaps[snaps.length - 1].d.p.length : 0;
      pushFeed(n ? `${ev[1]} joined (${n}/${MAX_PLAYERS} players)` : `${ev[1]} joined`, '#81d4fa');
      break;
    }
    case 'l': pushFeed(`${ev[1]} left`, '#90a4ae'); break;
  }
}

// ------------------------------------------------------------------ particles
function pushParticle(p) {
  if (fx.particles.length >= 900) fx.particles.shift();
  // Point sprites scale with 1/distance, so an impact right at the camera would fill the
  // screen. Keep spawn origins on a ring at least this far out.
  const dx = p.x - me.x, dy = p.y - me.y;
  const d = Math.hypot(dx, dy);
  if (d > 0.001 && d < 30) {
    const s = 30 / d;
    p.x = me.x + dx * s;
    p.y = me.y + dy * s;
  }
  const c = rgbOf(p.color);
  p.cr = c.r; p.cg = c.g; p.cb = c.b;
  if (p.chan === undefined) p.chan = 0;
  if (!p.grav) p.grav = 0;
  fx.particles.push(p);
}
function spark(x, y, z, n, color) {
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, s = 40 + Math.random() * 90;
    pushParticle({ x, y, z, vx: Math.cos(a) * s, vy: Math.sin(a) * s, vz: (Math.random() - 0.3) * 90,
      life: 0.18, max: 0.18, color, drag: 6, chan: 2 });
  }
}
function blood(x, y, z, n, color) {
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, s = 30 + Math.random() * 140;
    pushParticle({ x, y, z, vx: Math.cos(a) * s, vy: Math.sin(a) * s, vz: (Math.random() - 0.15) * 150,
      life: 0.4 + Math.random() * 0.35, max: 0.75, drag: 4, grav: 460, chan: 0,
      color: color || (Math.random() < 0.5 ? '#7f0000' : '#4e342e') });
  }
}
function burst(x, y, z, n, color) {
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, s = 70 + Math.random() * 190;
    pushParticle({ x, y, z, vx: Math.cos(a) * s, vy: Math.sin(a) * s, vz: (Math.random() - 0.5) * 190,
      life: 0.3, max: 0.3, color, drag: 5, chan: 2 });
  }
}

function addTracer(x1, y1, z1, x2, y2, z2, w) {
  const life = w === 'rifle' ? 0.25 : 0.07;
  fx.tracers.push({ x1, y1, z1, x2, y2, z2, w, life, max: life });
  if (fx.tracers.length > MAX_TRACERS) fx.tracers.shift();
}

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
  const zombiesOut = B.z.map((z) => {
    const o = zA.get(z[0]);
    if (!o) return { id: z[0], t: z[1], x: z[2], y: z[3], a: z[4], hp: z[5] };
    return { id: z[0], t: z[1], x: lerp(o[2], z[2], alpha), y: lerp(o[3], z[3], alpha), a: lerpAngle(o[4], z[4], alpha), hp: z[5] };
  });
  const pA = new Map(); for (const p of A.p) pA.set(p.id, p);
  const playersOut = B.p.map((p) => {
    const o = pA.get(p.id);
    if (!o || o.tp !== p.tp) return { ...p };
    return { ...p, x: lerp(o.x, p.x, alpha), y: lerp(o.y, p.y, alpha), a: lerpAngle(o.a, p.a, alpha) };
  });
  const prA = new Map(); for (const p of A.pr) prA.set(p[0], p);
  const projs = B.pr.map((p) => {
    const o = prA.get(p[0]);
    return o ? [p[0], p[1], lerp(o[2], p[2], alpha), lerp(o[3], p[3], alpha)] : p;
  });
  return { zombies: zombiesOut, players: playersOut, projs };
}

// ------------------------------------------------------------------ update
const barricadeBlocked = (tx, ty) => barricadeSet.has(ty * MAP_W + tx);

function update(dt, now) {
  if (inGame) {
    me.a = angleOf(yaw);

    // local predicted movement, relative to where we are looking
    moving = false;
    if (meState && meState.st === 0 && pointerLocked) {
      const fwd = (keys.KeyW || keys.ArrowUp ? 1 : 0) - (keys.KeyS || keys.ArrowDown ? 1 : 0);
      const str = (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
      if (fwd || str) {
        const l = Math.hypot(fwd, str);
        const ca = Math.cos(me.a), sa = Math.sin(me.a);
        // right of the facing direction in a y-down world plane
        const dx = (ca * fwd - sa * str) / l, dy = (sa * fwd + ca * str) / l;
        me.x += dx * PLAYER.speed * dt;
        me.y += dy * PLAYER.speed * dt;
        moving = true;
      }
      const c = window.ZL.collideCircle(me.x, me.y, PLAYER.r, barricadeBlocked);
      me.x = c.x; me.y = c.y;
    }

    // grenades are thrown as far as the wall we are looking at
    const wallD = window.ZL.rayWall(me.x, me.y, Math.cos(me.a), Math.sin(me.a), 380);
    me.aimD = clamp(wallD * 0.9, 40, 380);
  }

  // ---- camera placement
  const st = meState ? meState.st : 0;
  const targetEye = !inGame ? 0 : st === 2 ? 10 : st === 1 ? 17 : FP.EYE;
  eyeY = lerp(eyeY, targetEye, 1 - Math.exp(-9 * dt));

  bobPhase += dt * (moving ? 9.5 : 1.7);
  const bobAmt = moving ? FP.BOB : FP.BOB * 0.16;
  const bobY = Math.sin(bobPhase * 2) * bobAmt * 0.5;
  const roll = (moving ? Math.sin(bobPhase) * 0.014 : 0) + (st === 1 ? 0.5 : 0);

  if (inGame) {
    camera.position.set(WX(me.x), eyeY + bobY, WZ(me.y));
    camera.rotation.set(pitch + (st === 1 ? 0.12 : 0), yaw, roll);
  } else {
    // slow orbit over the arena behind the lobby
    const t = now / 9000;
    camera.position.set(Math.cos(t) * 540, 210, Math.sin(t) * 540);
    camera.rotation.set(0, 0, 0);
    camera.lookAt(0, 40, 0);
  }

  const sh = fx.shake;
  if (sh > 0) {
    camera.position.x += (Math.random() - 0.5) * sh;
    camera.position.y += (Math.random() - 0.5) * sh;
    camera.position.z += (Math.random() - 0.5) * sh;
  }

  // ---- viewmodel
  vmKick *= Math.exp(-13 * dt);
  vmSwap = Math.max(0, vmSwap - dt * 5);
  const sway = Math.sin(bobPhase) * (moving ? 1.3 : 0.25);
  const lift = Math.abs(Math.cos(bobPhase)) * (moving ? 1.0 : 0.18);
  viewmodel.position.set(VM_BASE.x + sway, VM_BASE.y + lift - vmSwap * 11, VM_BASE.z + vmKick * 2.6);
  viewmodel.rotation.set(vmKick * 0.16 + vmSwap * 0.5, vmSwap * 0.25, 0);
  muzzleMat.opacity = Math.max(0, muzzleMat.opacity - dt * 22);
  muzzleLight.intensity = Math.max(0, muzzleLight.intensity - dt * 90);
  showGun(me.w);

  // ---- fx bookkeeping
  for (const k in fx.flash) { fx.flash[k] -= dt; if (fx.flash[k] <= 0) delete fx.flash[k]; }
  fx.tracers = fx.tracers.filter((t) => (t.life -= dt) > 0);
  fx.explosions = fx.explosions.filter((e) => (e.life -= dt) > 0);
  fx.floaters = fx.floaters.filter((f) => (f.life -= dt) > 0);
  fx.banners = fx.banners.filter((b) => (b.t -= dt) > 0);
  fx.feed = fx.feed.filter((f) => (f.t -= dt) > 0);
  for (const p of fx.particles) {
    p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
    p.vz -= p.grav * dt;
    if (p.z < 1) { p.z = 1; p.vz = Math.abs(p.vz) * 0.25; p.vx *= 0.7; p.vy *= 0.7; }
    const f = Math.exp(-p.drag * dt); p.vx *= f; p.vy *= f; p.vz *= f;
    p.life -= dt;
  }
  fx.particles = fx.particles.filter((p) => p.life > 0);
  fx.hurt = Math.max(0, fx.hurt - dt);
  fx.shake = Math.max(0, fx.shake - dt * 30);
  boomLight.intensity = Math.max(0, boomLight.intensity - dt * 45);

  groanTimer -= dt;
  if (groanTimer <= 0 && latest && latest.z.length) {
    groanTimer = 1.5 + Math.random() * 3;
    const z = latest.z[(Math.random() * latest.z.length) | 0];
    sfxGrowl(volAt(z[2], z[3]));
  }
}

// ------------------------------------------------------------------ scene sync
function syncWorld(dt, now) {
  const st = interpState();
  rendered = st;

  // ---- zombies
  updateCorpses(dt);
  if (st) {
    const seenZ = new Set();
    for (const z of st.zombies) {
      seenZ.add(z.id);
      const type = ENEMY_TYPES[z.t] || 'walker';
      let rec = zombies.get(z.id);
      if (!rec || rec.type !== type || rec.model !== !!zombieAsset) {
        if (rec) disposeZombie(rec);
        rec = makeZombie(type, z.id);
        zombies.set(z.id, rec);
      }
      const S = rec.S;
      const wx = WX(z.x), wz = WZ(z.y);
      rec.holder.position.set(wx, 0, wz);
      rec.body.rotation.y = yawOf(z.a);
      if (z.hp < rec.lastHp - 0.5) rec.flash = 1;
      rec.lastHp = z.hp;
      rec.flash = Math.max(0, rec.flash - dt * 4.5);
      const dmg = clamp(1 - z.hp / 100, 0, 1);

      if (rec.model) {
        // Legs keep pace with how fast it is really moving; a zombie that has reached a
        // survivor, or is stuck clawing at a barricade, blends into the attack clip.
        if (rec.px !== null && dt > 0) {
          const v = Math.hypot(wx - rec.px, wz - rec.pz) / dt;
          rec.speed += (v - rec.speed) * Math.min(1, dt * 6);
        }
        rec.px = wx; rec.pz = wz;
        const E = ENEMIES[type] || ENEMIES.walker;
        const attacking = rec.speed < 6 || survivorWithin(st, z.x, z.y, E.r + PLAYER.r + 16);
        rec.atk += ((attacking ? 1 : 0) - rec.atk) * Math.min(1, dt * 8);
        rec.walk.setEffectiveWeight(1 - rec.atk);
        rec.attack.setEffectiveWeight(rec.atk);
        rec.walk.timeScale = clamp(rec.speed / (WALK_STRIDE * S.scale / 32), 0.4, 3);
        rec.mixer.update(dt);
        for (const m of rec.mats) {
          m.color.copy(m.userData.base).lerp(DAMAGE_TINT, dmg * 0.45);
          m.emissiveIntensity = 0.2 + rec.flash * 2.2;
        }
        rec.body.scale.setScalar(S.scale * (1 + rec.flash * 0.06));
      } else {
        const hover = S.hover + Math.sin(now / 1000 * S.bobRate + z.id * 1.7) * S.bob;
        rec.body.position.y = hover;
        rec.mat.color.setHex(S.color).lerp(DAMAGE_TINT, dmg * 0.55);
        rec.mat.emissiveIntensity = 0.7 + rec.flash * 4;
        rec.mesh.scale.setScalar(S.radius * (1 + rec.flash * 0.12));
        rec.glowMat.opacity = 0.1 + rec.flash * 0.4;
        rec.shadow.scale.setScalar(S.radius * (1.2 - (hover - S.hover + S.bob) * 0.012));
      }
    }
    const deadZ = [];
    for (const id of zombies.keys()) if (!seenZ.has(id)) deadZ.push(id);
    for (const id of deadZ) {
      killZombie(zombies.get(id));
      zombies.delete(id);
    }

    // ---- other survivors (first person: never draw ourselves)
    const seenP = new Set();
    for (const p of st.players) {
      if (p.id === myId) continue;
      seenP.add(p.id);
      let rec = players.get(p.id);
      if (!rec || rec.model !== !!survivorAsset) {
        if (rec) disposePlayer(rec);
        rec = makePlayer(p);
        players.set(p.id, rec);
      }
      rec.holder.visible = p.st !== 2;
      if (p.st === 2) continue;
      const wx = WX(p.x), wz = WZ(p.y);
      rec.holder.position.set(wx, 0, wz);
      rec.holder.rotation.y = yawOf(p.a);
      const down = p.st === 1;
      const fl = fx.flash[p.id] > 0 ? 1 : 0;
      rec.flash = Math.max(fl, rec.flash - dt * 6);

      if (rec.model) {
        // Blend idle and run by how fast they are really moving; going down plays the
        // collapse once and holds it until a teammate gets them back up.
        if (rec.px !== null && dt > 0) {
          const v = Math.hypot(wx - rec.px, wz - rec.pz) / dt;
          rec.speed += (v - rec.speed) * Math.min(1, dt * 8);
        }
        rec.px = wx; rec.pz = wz;
        if (down && !rec.wasDown) rec.down.reset().play();
        rec.wasDown = down;
        rec.downW += ((down ? 1 : 0) - rec.downW) * Math.min(1, dt * 10);
        const runW = clamp(rec.speed / 70, 0, 1);
        rec.idle.setEffectiveWeight((1 - rec.downW) * (1 - runW));
        rec.run.setEffectiveWeight((1 - rec.downW) * runW);
        rec.down.setEffectiveWeight(rec.downW);
        rec.run.timeScale = clamp(rec.speed / RUN_PACE, 0.6, 1.8);
        rec.mixer.update(dt);
        // A faint self-glow keeps teammates readable in the dark; firing flashes it warm.
        for (const m of rec.tints) {
          m.emissive.copy(rec.col).multiplyScalar(0.06);
          m.emissive.r += rec.flash * 0.28; m.emissive.g += rec.flash * 0.22; m.emissive.b += rec.flash * 0.1;
        }
      } else {
        rec.figure.rotation.z = down ? Math.PI / 2 : 0;
        rec.figure.position.y = down ? 11 : 0;
        rec.bodyMat.emissive.setRGB(rec.flash * 0.9, rec.flash * 0.8, rec.flash * 0.5);
      }
      rec.downMat.opacity = down ? 0.45 + Math.sin(now / 150) * 0.25 : 0;
      rec.ring.visible = down;
      rec.name.visible = !down;
    }
    const deadP = [];
    for (const id of players.keys()) if (!seenP.has(id)) deadP.push(id);
    for (const id of deadP) {
      disposePlayer(players.get(id));
      players.delete(id);
    }

    // ---- projectiles
    const seenPr = new Set();
    for (const pr of st.projs) {
      const id = pr[0], kind = PROJ_KINDS[pr[1]] || 'rocket';
      seenPr.add(id);
      const style = PROJ_STYLE[pr[1]] || PROJ_STYLE[0];
      const rec = poolGet(projPool, id, () => {
        const obj = new THREE.Group();
        const mat = new THREE.MeshStandardMaterial({ color: style.color, emissive: style.emissive, emissiveIntensity: 2.2, roughness: 0.4 });
        const ball = new THREE.Mesh(projGeo, mat);
        ball.scale.setScalar(style.r);
        obj.add(ball);
        const gm = new THREE.SpriteMaterial({ map: glowTex, color: style.glow, transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false });
        const glow = new THREE.Sprite(gm);
        glow.scale.setScalar(style.r * 7);
        obj.add(glow);
        return { obj, mat, gm, kind, dispose: () => { mat.dispose(); gm.dispose(); } };
      });
      rec.obj.position.set(WX(pr[2]), FP.PROJ_H[kind] || 26, WZ(pr[3]));
      if (kind === 'rocket' || kind === 'spit') {
        rec.gm.opacity = 0.6 + Math.sin(now / 60 + id) * 0.2;
      } else {
        rec.gm.opacity = Math.floor(now / 120) % 2 ? 0.8 : 0.1;
      }
    }
    poolReap(projPool, seenPr);
  }

  if (!latest) return;

  // ---- pickups
  const seenPk = new Set();
  for (const pk of latest.pk) {
    const id = pk[0], kind = pk[1];
    seenPk.add(id);
    const rec = poolGet(pickupPool, id, () => ({ obj: new THREE.Mesh(pickupGeo, pickupMats[kind] || pickupMats[0]) }));
    const h = FP.PICKUP_H + Math.sin(now / 200 + id) * 3;
    rec.obj.position.set(WX(pk[2]), h, WZ(pk[3]));
    rec.obj.rotation.set(0, now / 700 + id, 0.18);
  }
  poolReap(pickupPool, seenPk);

  // ---- mines
  const seenM = new Set();
  for (const m of latest.m) {
    seenM.add(m[0]);
    const rec = poolGet(minePool, m[0], () => {
      const obj = new THREE.Group();
      obj.add(new THREE.Mesh(mineGeo, mineMat));
      const dot = new THREE.Mesh(mineDotGeo, mineDotMat.clone());
      dot.position.y = 2.6;
      obj.add(dot);
      return { obj, dot, dispose: () => dot.material.dispose() };
    });
    rec.obj.position.set(WX(m[1]), FP.MINE_H, WZ(m[2]));
    const armed = m[3] === 1;
    rec.dot.material.color.setHex(armed && Math.floor(now / 300) % 2 ? 0xff1744 : 0x7a1f1f);
  }
  poolReap(minePool, seenM);

  // ---- barricades
  barricadeSet.clear();
  const seenB = new Set();
  for (const b of latest.b) {
    const tx = b[1], ty = b[2], hp = b[3] / 100, idx = ty * MAP_W + tx;
    seenB.add(idx);
    barricadeSet.add(idx);
    const rec = poolGet(barricadePool, idx, () => ({
      obj: new THREE.Mesh(barricadeGeo, new THREE.MeshStandardMaterial({ map: barricadeTex, roughness: 0.92 })),
      dispose() { this.obj.material.dispose(); },
    }));
    const s = 0.5 + 0.5 * hp;
    rec.obj.scale.y = s;
    rec.obj.position.set(WX((tx + 0.5) * TILE), (FP.BARRICADE_H * s) / 2, WZ((ty + 0.5) * TILE));
    rec.obj.material.color.setRGB(1, 0.55 + 0.45 * hp, 0.45 + 0.55 * hp);
  }
  poolReap(barricadePool, seenB);

  // ---- barricade placement ghost
  const canPlace = meState && meState.st === 0 && me.w === 'barricade' && pointerLocked;
  ghost.visible = !!canPlace;
  if (canPlace) {
    const tx = Math.floor((me.x + Math.cos(me.a) * 36) / TILE);
    const ty = Math.floor((me.y + Math.sin(me.a) * 36) / TILE);
    const ok = !window.ZL.isSolid(tx, ty) && !barricadeSet.has(ty * MAP_W + tx);
    ghost.position.set(WX((tx + 0.5) * TILE), FP.BARRICADE_H / 2, WZ((ty + 0.5) * TILE));
    ghostMat.color.setHex(ok ? 0xaed581 : 0xef5350);
  }

  // ---- tracers
  let tn = 0;
  for (const t of fx.tracers) {
    if (tn >= MAX_TRACERS) break;
    const a = t.life / t.max;
    const i = tn++ * 6;
    trPos[i] = WX(t.x1); trPos[i + 1] = t.z1; trPos[i + 2] = WZ(t.y1);
    trPos[i + 3] = WX(t.x2); trPos[i + 4] = t.z2; trPos[i + 5] = WZ(t.y2);
    let r, g, b2;
    if (t.w === 'rifle') { r = 0.5 * a; g = 0.87 * a; b2 = 0.92 * a; }
    else { r = 1.0 * a; g = 0.92 * a; b2 = 0.58 * a; }
    trCol[i] = r; trCol[i + 1] = g; trCol[i + 2] = b2;
    trCol[i + 3] = r; trCol[i + 4] = g; trCol[i + 5] = b2;
  }
  for (let i = tn * 6; i < trPos.length; i++) { trPos[i] = 0; trCol[i] = 0; }
  tracerGeo.setDrawRange(0, tn * 2);
  tracerGeo.attributes.position.needsUpdate = true;
  tracerGeo.attributes.color.needsUpdate = true;

  // ---- explosions
  for (const s of explosionPool) s.visible = false;
  for (const e of fx.explosions) {
    const k = 1 - e.life / e.max;
    const s = getExplosionSprite();
    s.position.set(WX(e.x), FP.EXPLODE_H, WZ(e.y));
    s.scale.setScalar(e.R * (0.5 + 2.2 * Math.sqrt(k)));
    s.material.opacity = 1 - k;
    s.material.color.setRGB(1, 0.72 - k * 0.45, 0.3 - k * 0.25);
  }

  // ---- particles
  for (const sys of partSys) sys.n = 0;
  for (const p of fx.particles) {
    const chan = p.chan | 0;
    const sys = partSys[chan];
    if (!sys || sys.n >= sys.cfg.max) continue;
    const i = sys.n++;
    const a = clamp(p.life / p.max, 0, 1);
    const fade = chan === 2 ? a : 0.3 + 0.7 * a;
    sys.pos[i * 3] = WX(p.x);
    sys.pos[i * 3 + 1] = p.z;
    sys.pos[i * 3 + 2] = WZ(p.y);
    sys.col[i * 3] = p.cr * fade;
    sys.col[i * 3 + 1] = p.cg * fade;
    sys.col[i * 3 + 2] = p.cb * fade;
  }
  for (const sys of partSys) {
    sys.geo.setDrawRange(0, sys.n);
    sys.geo.attributes.position.needsUpdate = true;
    sys.geo.attributes.color.needsUpdate = true;
  }
}

// ------------------------------------------------------------------ screen projection
const _pv = new THREE.Vector3(), _vv = new THREE.Vector3();
// Returns {x, y, d} in CSS pixels, or null when the point is behind us / off screen.
function toScreen(x3, y3, z3) {
  _vv.set(x3, y3, z3).applyMatrix4(camera.matrixWorldInverse);
  if (_vv.z > -2) return null;
  const d = -_vv.z;
  _pv.set(x3, y3, z3).project(camera);
  if (_pv.x < -1.2 || _pv.x > 1.2 || _pv.y < -1.2 || _pv.y > 1.2) return null;
  return { x: (_pv.x * 0.5 + 0.5) * cw, y: (-_pv.y * 0.5 + 0.5) * ch, d };
}

// The server resolves shots on the flat plane, so the crosshair marks where the
// horizontal aim ray goes rather than the centre of the screen.
function crosshairPos() {
  const dx = Math.cos(me.a), dy = Math.sin(me.a);
  return toScreen(camera.position.x + dx * 2000, camera.position.y, camera.position.z + dy * 2000);
}

// ------------------------------------------------------------------ HUD
function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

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

function drawWorldLabels() {
  if (!rendered) return;
  ctx.textAlign = 'center';

  // enemy health bars, only when they are hurt
  for (const z of rendered.zombies) {
    if (z.hp >= 100) continue;
    const S = FP.ENEMY[ENEMY_TYPES[z.t] || 'walker'] || FP.ENEMY.walker;
    const p = toScreen(WX(z.x), zombieAsset ? S.height + 8 : S.hover + S.radius + 12, WZ(z.y));
    if (!p) continue;
    const w = clamp(900 / p.d, 12, 60);
    ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(p.x - w / 2, p.y, w, 4);
    ctx.fillStyle = '#e53935'; ctx.fillRect(p.x - w / 2, p.y, (w * clamp(z.hp, 0, 100)) / 100, 4);
  }

  // teammate health + downed markers
  for (const p of rendered.players) {
    if (p.id === myId) continue;
    const s = toScreen(WX(p.x), p.st === 1 ? 26 : 66, WZ(p.y));
    if (!s) continue;
    const w = clamp(1400 / s.d, 16, 70);
    if (p.st === 1) {
      ctx.fillStyle = '#ff8a80'; ctx.font = 'bold 12px sans-serif';
      ctx.fillText(`HELP! ${p.bl}s`, s.x, s.y);
      if (p.rv > 0) {
        ctx.strokeStyle = '#aed581'; ctx.lineWidth = 4;
        ctx.beginPath(); ctx.arc(s.x, s.y + 16, 13, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * p.rv); ctx.stroke();
      }
    } else if (p.st === 0) {
      ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(s.x - w / 2, s.y, w, 4);
      ctx.fillStyle = p.hp > 50 ? '#66bb6a' : p.hp > 25 ? '#ffca28' : '#ef5350';
      ctx.fillRect(s.x - w / 2, s.y, (w * clamp(p.hp, 0, 100)) / 100, 4);
    }
  }
}

function drawHUD(now) {
  if (!latest) {
    ctx.fillStyle = '#ccc'; ctx.font = '18px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('Waiting for server…', cw / 2, ch / 2);
    return;
  }
  const d = latest;
  ctx.textBaseline = 'alphabetic';

  drawWorldLabels();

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
  const seats = rendered ? ` · ${rendered.players.length}/${MAX_PLAYERS} players` : '';
  ctx.fillText(`Room ${roomCode}${seats} · ${ping}ms · Esc to pause`, 24, 80);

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
    ctx.fillText('HEALTH', hx + 4, hy - 8);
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

    // bottom-centre: weapons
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

    // pickups float up from the lower middle of the screen
    ctx.textAlign = 'center'; ctx.font = 'bold 15px sans-serif';
    let oy = 0;
    for (const f of fx.floaters) {
      ctx.globalAlpha = clamp(f.life, 0, 1);
      ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillText(f.text, cw / 2 + 1, ch * 0.62 - oy + 1);
      ctx.fillStyle = f.color; ctx.fillText(f.text, cw / 2, ch * 0.62 - oy);
      oy += 20;
    }
    ctx.globalAlpha = 1;
  }

  // minimap with a view cone
  const mx = cw - mini.width - 14, my = ch - mini.height - 14;
  ctx.drawImage(mini, mx, my);
  ctx.strokeStyle = '#3d4a2a'; ctx.lineWidth = 2; ctx.strokeRect(mx, my, mini.width, mini.height);
  const ms = MM_SCALE / TILE;
  const mpx = mx + me.x * ms, mpy = my + me.y * ms;
  ctx.save();
  ctx.beginPath(); ctx.moveTo(mpx, mpy);
  ctx.arc(mpx, mpy, 34, me.a - 0.6, me.a + 0.6);
  ctx.closePath();
  ctx.fillStyle = 'rgba(197,225,165,0.22)'; ctx.fill();
  ctx.restore();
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
  let by = ch * 0.24;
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
    ctx.fillText(`You're down! Bleeding out in ${meState.bl}s — wait for a teammate`, cw / 2, ch * 0.72);
    if (meState.rv > 0) {
      ctx.fillStyle = '#222'; ctx.fillRect(cw / 2 - 100, ch * 0.72 + 14, 200, 10);
      ctx.fillStyle = '#aed581'; ctx.fillRect(cw / 2 - 100, ch * 0.72 + 14, 200 * meState.rv, 10);
    }
  } else if (meState && meState.st === 2 && d.s !== 'gameover') {
    ctx.font = 'bold 20px sans-serif'; ctx.fillStyle = '#e57373';
    ctx.fillText('You bled out. You will respawn when this wave is cleared.', cw / 2, ch * 0.72);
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
  if (!pointerLocked) return;
  const p = crosshairPos();
  const x = p ? p.x : cw / 2, y = p ? p.y : ch / 2;
  const spread = 4 + (fx.shake > 0 ? 3 : 0) + (moving ? 3 : 0);
  ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x - 10 - spread, y); ctx.lineTo(x - spread, y);
  ctx.moveTo(x + spread, y); ctx.lineTo(x + 10 + spread, y);
  ctx.moveTo(x, y - 10 - spread); ctx.lineTo(x, y - spread);
  ctx.moveTo(x, y + spread); ctx.lineTo(x, y + 10 + spread);
  ctx.stroke();
  ctx.fillStyle = '#ef5350'; ctx.fillRect(x - 1, y - 1, 2, 2);
}

// ------------------------------------------------------------------ resize + main loop
function resize() {
  dpr = Math.min(2, window.devicePixelRatio || 1);
  cw = window.innerWidth; ch = window.innerHeight;
  canvas.width = Math.floor(cw * dpr); canvas.height = Math.floor(ch * dpr);
  canvas.style.width = cw + 'px'; canvas.style.height = ch + 'px';
  if (renderer) {
    renderer.setPixelRatio(dpr);
    renderer.setSize(cw, ch);
    camera.aspect = cw / ch; camera.updateProjectionMatrix();
    vmCamera.aspect = cw / ch; vmCamera.updateProjectionMatrix();
  }
}
window.addEventListener('resize', resize);
resize();

let lastT = performance.now();
function frame(now) {
  const dt = Math.min(0.05, (now - lastT) / 1000);
  lastT = now;
  update(dt, now);
  syncWorld(dt, now);

  if (renderer) {
    renderer.clear();
    renderer.render(scene, camera);
    renderer.clearDepth();
    renderer.render(vmScene, vmCamera);
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);

  // vignette / atmosphere
  const vg = ctx.createRadialGradient(cw / 2, ch / 2, Math.min(cw, ch) * 0.34, cw / 2, ch / 2, Math.max(cw, ch) * 0.78);
  vg.addColorStop(0, 'rgba(0,0,0,0)');
  vg.addColorStop(1, 'rgba(0,0,0,0.5)');
  ctx.fillStyle = vg; ctx.fillRect(0, 0, cw, ch);
  if (fx.hurt > 0) { ctx.fillStyle = `rgba(200,0,0,${fx.hurt * 0.6})`; ctx.fillRect(0, 0, cw, ch); }
  if (meState && meState.st === 1) { ctx.fillStyle = 'rgba(80,0,0,0.25)'; ctx.fillRect(0, 0, cw, ch); }

  if (inGame) { drawHUD(now); drawCrosshair(); }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
