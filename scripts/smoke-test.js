// Connects two bot players to a running server and checks that the game loop works.
// Usage: npm start (in another terminal), then: npm run smoke   [SERVER_URL=http://localhost:3000]
const { io } = require('socket.io-client');
const URL = process.env.SERVER_URL || 'http://localhost:3000';

function bot(name, mode, code) {
  return new Promise((resolve, reject) => {
    const s = io(URL, { transports: ['websocket'] });
    const st = { s, snaps: 0, last: null, id: null, code: null, tp: -1, x: 0, y: 0 };
    s.on('connect_error', reject);
    s.on('s', (d) => {
      st.snaps++; st.last = d;
      const me = d.p.find((p) => p.id === st.id);
      if (me && me.tp !== st.tp) { st.tp = me.tp; st.x = me.x; st.y = me.y; }
    });
    s.emit('join', { name, mode, code }, (res) => {
      if (!res || res.error) return reject(new Error(res && res.error));
      st.id = res.id; st.code = res.code;
      resolve(st);
    });
  });
}

(async () => {
  const a = await bot('BotA', 'create');
  const b = await bot('BotB', 'join', a.code);
  console.log('room', a.code);
  let t = 0;
  // spin in place shooting at the nearest zombie
  const iv = setInterval(() => {
    t += 0.033;
    for (const st of [a, b]) {
      const d = st.last;
      let ang = t;
      if (d && d.z.length) {
        let best = null, bd = 1e9;
        for (const z of d.z) { const dd = Math.hypot(z[2] - st.x, z[3] - st.y); if (dd < bd) { bd = dd; best = z; } }
        ang = Math.atan2(best[3] - st.y, best[2] - st.x);
      }
      st.s.emit('i', { x: st.x, y: st.y, a: ang, d: 200, f: true, w: d && d.wv >= 2 ? 'uzi' : 'pistol', tp: st.tp });
    }
  }, 33);
  await new Promise((r) => setTimeout(r, 25000));
  clearInterval(iv);
  const d = a.last;
  console.log('snapshots:', a.snaps, b.snaps);
  console.log('state:', d.s, 'wave:', d.wv, 'zombies alive:', d.z.length, 'remaining:', d.rem);
  for (const p of d.p) console.log(` ${p.n}: hp=${p.hp} st=${p.st} kills=${p.k} score=${p.sc} w=${p.w} ammo=${JSON.stringify(p.am)}`);
  const kills = d.p.reduce((s, p) => s + p.k, 0);
  const ok = a.snaps > 100 && d.wv >= 1 && kills > 0;
  console.log(ok ? 'SMOKE TEST PASSED' : 'SMOKE TEST FAILED');
  a.s.close(); b.s.close();
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
