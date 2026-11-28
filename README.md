# 🧟 Zombieland

A cooperative, top-down multiplayer zombie survival shooter for the browser. Up to 4 players
team up in a walled arena and hold out against endless waves of the undead, unlocking
heavier weapons as the waves get harder.

## How to play

| Control | Action |
|---|---|
| **WASD** / arrows | Move |
| **Mouse** | Aim |
| **Left click** / **Space** | Fire / place |
| **1–8**, **Q/E**, **mouse wheel** | Switch weapon |
| **Esc** | Leave the game |

- **Quick Play** puts you in a public room with other players.
- **Create Private Room** gives you a 4-letter code to share with friends, who use **Join Room**.
- When your health hits 0 you're **downed**. A teammate standing next to you for 2.5s revives you.
  If nobody does within 30s you bleed out and respawn after the wave is cleared.
- If the whole team is down, it's game over. A new game starts automatically after 10 seconds.
- Kill quickly to build a **combo** (score multiplier up to x8).
- Zombies drop **ammo crates** and **med kits**.

### Weapons (team unlocks by wave)

| # | Weapon | Unlocks | Notes |
|---|---|---|---|
| 1 | Pistol | wave 1 | Infinite ammo |
| 2 | Uzi | wave 2 | Very fast fire rate |
| 3 | Shotgun | wave 3 | 8 pellets, short range |
| 4 | Barricade | wave 3 | Places a wall that zombies must chew through |
| 5 | Grenade | wave 4 | Thrown to your cursor, bounces, 1.3s fuse |
| 6 | Rail Rifle | wave 5 | Pierces up to 8 zombies |
| 7 | Mine | wave 6 | Proximity explosive |
| 8 | Rocket | wave 7 | Explodes on impact |

### Enemies

- **Walker**: slow and steady.
- **Runner** (wave 3+): fast and fragile.
- **Spitter** (wave 4+): keeps its distance and spits acid.
- **Brute** (wave 5+): huge, tanky, hits hard, always drops ammo.

## Architecture

```
server/index.js   Express + Socket.IO; rooms, matchmaking, 30 Hz game loop, 15 Hz snapshots
server/game.js    Authoritative simulation: waves, zombie AI (BFS flow field), weapons, damage
public/js/shared.js  Map, weapon/enemy stats, collision (used by both server and client)
public/js/client.js  Canvas renderer, input, client-side prediction, interpolation, synthesized audio
public/config.js     SERVER_URL for when the frontend is hosted separately
```

- The server is authoritative for zombies, damage, ammo, pickups and scoring.
- Your own movement is predicted locally so it feels instant. The server checks each move
  against a speed budget and wall collision.
- Other players and zombies are rendered ~110ms in the past and interpolated for smooth motion.
- All art is drawn with canvas primitives and all sound is synthesized with WebAudio, so there are no asset files.

## Run locally

```bash
npm install
npm start            # http://localhost:3000
```

Open it in several browser windows (or on other machines on your LAN via `http://<your-ip>:3000`)
to play together.

`npm run smoke` connects two bots to a running server and checks that waves start and kills register.

## Deploy to Render

### Option A: a single web service (simplest, recommended)

The server also serves the frontend, so one service is a complete deployment.

1. Push this folder to a GitHub/GitLab repo.
2. On Render: **New → Web Service** and pick the repo.
   - Runtime: **Node**
   - Build command: `npm install --omit=dev`
   - Start command: `npm start`
   - Health check path: `/health`
3. Open `https://<your-service>.onrender.com` and play.

### Option B: separate frontend (Static Site) + server (Web Service)

`render.yaml` is a Blueprint that defines both services. On Render choose
**New → Blueprint**, select the repo, and when prompted set `SERVER_URL` for
`zombieland-web` to the server's public URL, e.g. `https://zombieland-server.onrender.com`.

To create them by hand instead:

- **Server**: same as Option A.
- **Static Site**: build command `node scripts/build-config.js`, publish directory `public`,
  env var `SERVER_URL=https://<your-server>.onrender.com`.

To restrict which sites can connect, set `CORS_ORIGIN` on the server to the static site's URL
(the default `*` allows any origin).

### Notes

- Render's **free** web services sleep after ~15 minutes idle and take up to a minute to wake.
  The lobby shows a "waking up" message while it connects. Use a paid instance for an always-on server.
- Game state is in memory and rooms are lost when the service restarts, which is fine for drop-in sessions.
- Run a single instance. Rooms live in one process, so scaling horizontally would need sticky
  sessions plus a shared room directory.
