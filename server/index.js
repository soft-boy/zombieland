'use strict';
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { Room, MAX_PLAYERS } = require('./game');

const PORT = process.env.PORT || 3000;
const TICK_RATE = 30;      // simulation ticks per second
const SNAPSHOT_EVERY = 2;  // send a snapshot every N ticks (15 Hz)

const app = express();
app.use(express.static(path.join(__dirname, '..', 'public')));
// The browser imports three as an ES module via the import map in index.html. Serving it
// straight from node_modules keeps `npm install && npm start` a complete deployment;
// scripts/build-config.js copies the same files into public/ for the static-site build.
app.use('/vendor/three/addons', express.static(path.join(__dirname, '..', 'node_modules', 'three', 'examples', 'jsm')));
app.use('/vendor/three', express.static(path.join(__dirname, '..', 'node_modules', 'three', 'build')));
app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: process.env.CORS_ORIGIN || '*' },
  pingInterval: 10000,
  pingTimeout: 8000,
});

/** @type {Map<string, Room>} */
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0];
  } while (rooms.has(code));
  return code;
}

function cleanName(n) {
  const s = String(n || '').replace(/[^\w \-.!?']/g, '').trim().slice(0, 16);
  return s || 'Survivor';
}

io.on('connection', (socket) => {
  let room = null;

  socket.on('join', (msg, ack) => {
    if (typeof ack !== 'function') return;
    if (room) return ack({ error: 'Already in a room' });
    msg = msg || {};
    const name = cleanName(msg.name);
    const mode = msg.mode;
    let target = null;

    if (mode === 'create') {
      target = new Room(newCode(), false);
      rooms.set(target.code, target);
    } else if (mode === 'join') {
      const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (!code) return ack({ error: 'Enter a room code' });
      target = rooms.get(code);
      if (!target) return ack({ error: `Room ${code} not found` });
    } else {
      // quick play: fill the busiest public room that still has space
      let best = null;
      for (const r of rooms.values()) {
        if (r.isPublic && !r.full && (!best || r.players.size > best.players.size)) best = r;
      }
      target = best || new Room(newCode(), true);
      rooms.set(target.code, target);
    }

    if (target.full) {
      return ack({ error: `Room ${target.code} is full — rooms hold ${MAX_PLAYERS} players max. Try Quick Play or create a new room.` });
    }
    room = target;
    room.addPlayer(socket.id, name);
    socket.join(room.code);
    ack({ ok: true, id: socket.id, code: room.code });
  });

  socket.on('i', (m) => { if (room) room.input(socket.id, m); });
  socket.on('pg', (t, ack) => { if (typeof ack === 'function') ack(t); });

  const leave = () => {
    if (!room) return;
    room.removePlayer(socket.id);
    socket.leave(room.code);
    if (room.players.size === 0) rooms.delete(room.code);
    room = null;
  };
  socket.on('leave', leave);
  socket.on('disconnect', leave);
});

let last = process.hrtime.bigint();
let tickN = 0;
setInterval(() => {
  const now = process.hrtime.bigint();
  const dt = Math.min(0.1, Number(now - last) / 1e9);
  last = now;
  tickN++;
  for (const room of rooms.values()) {
    room.tick(dt);
    if (tickN % SNAPSHOT_EVERY === 0) {
      io.to(room.code).emit('s', room.snapshot());
      room.events = [];
    }
  }
}, 1000 / TICK_RATE);

server.listen(PORT, () => console.log(`Zombieland server listening on :${PORT}`));
