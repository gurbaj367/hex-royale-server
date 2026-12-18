const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  pingTimeout: 20000,
  pingInterval: 10000
});

const MAX_PLAYERS = 9;
const PUBLIC_WAIT_MS = 6000;
const INSTANT_WAIT_MS = 10000;
const REMATCH_WAIT_MS = 2000; // Fits safely inside client's 3500ms rematch timeout
const ROOM_STALE_MS = 15 * 60 * 1000;

const VALID_MAPS = new Set(['classic', 'donut', 'ice', 'turbo']);
const VALID_EMOTES = new Set(['👑', '😂', '🔥', 'GG', '😅', '😱']);
const rooms = {};

// Health routes so Render wake-up fetches & UptimeRobot receive 200 OK instead of 404
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'ok',
    game: 'Hex Drop Royale',
    rooms: Object.keys(rooms).length,
    players: io.engine.clientsCount
  });
});

app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

function sanitizeMapId(mapId) {
  return VALID_MAPS.has(mapId) ? mapId : 'classic';
}

function sanitizeName(name, fallbackId) {
  const clean = String(name || '')
    .replace(/[\r\n\t<>]/g, '')
    .trim()
    .slice(0, 20);
  return clean || ('Player_' + fallbackId.slice(0, 4).toUpperCase());
}

function sanitizeRoomId(roomId) {
  if (typeof roomId !== 'string') return null;
  const clean = roomId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  return clean || null;
}

function toNum(val, fallback = 0) {
  return (typeof val === 'number' && Number.isFinite(val)) ? val : fallback;
}

function createRoom(mapId, isPrivate = false) {
  let id;
  do {
    id = 'room_' + Math.random().toString(36).slice(2, 8);
  } while (rooms[id]);

  rooms[id] = {
    id,
    mapId: sanitizeMapId(mapId),
    isPrivate: !!isPrivate,
    status: 'waiting', // 'waiting' | 'playing'
    players: {},
    hostId: null,
    timer: null,
    rematchTimer: null,
    rematchReady: new Set(),
    lastActivity: Date.now()
  };
  return rooms[id];
}

function findPublicRoom(mapId) {
  const cleanMap = sanitizeMapId(mapId);
  for (const id in rooms) {
    const r = rooms[id];
    if (
      !r.isPrivate &&
      r.mapId === cleanMap &&
      r.status === 'waiting' &&
      Object.keys(r.players).length < MAX_PLAYERS
    ) {
      return r;
    }
  }
  return null;
}

function emitLobbyUpdate(room) {
  if (!room) return;
  io.to(room.id).emit('lobby_update', {
    roomId: room.id,
    count: Object.keys(room.players).length,
    max: MAX_PLAYERS,
    isPrivate: room.isPrivate,
    players: Object.values(room.players)
  });
}

function startRoomMatch(room) {
  if (!room) return;
  const playerList = Object.values(room.players);
  if (playerList.length === 0) {
    clearTimeout(room.timer);
    clearTimeout(room.rematchTimer);
    delete rooms[room.id];
    return;
  }

  clearTimeout(room.timer);
  clearTimeout(room.rematchTimer);
  room.timer = null;
  room.rematchTimer = null;
  room.rematchReady.clear();

  room.status = 'playing';
  room.lastActivity = Date.now();

  for (const p of playerList) {
    p.alive = true;
  }

  if (!room.hostId || !room.players[room.hostId]) {
    room.hostId = playerList[0].id;
  }

  const seed = Math.floor(Math.random() * 100000) + 1;
  io.to(room.id).emit('match_start', {
    roomId: room.id,
    mapId: room.mapId,
    hostId: room.hostId,
    seed,
    players: playerList
  });
}

function removeSocketFromRoom(socket, { emitEliminated = true } = {}) {
  const roomId = socket.roomId;
  if (!roomId) return;

  const room = rooms[roomId];
  if (!room || !room.players[socket.id]) {
    socket.leave(roomId);
    socket.roomId = null;
    return;
  }

  const wasAlive = room.players[socket.id].alive;
  if (room.status === 'playing' && emitEliminated && wasAlive) {
    socket.to(room.id).emit('remote_eliminated', { id: socket.id });
  }

  socket.leave(roomId);
  socket.roomId = null;

  delete room.players[socket.id];
  room.rematchReady.delete(socket.id);
  room.lastActivity = Date.now();

  const remainingIds = Object.keys(room.players);
  if (remainingIds.length === 0) {
    clearTimeout(room.timer);
    clearTimeout(room.rematchTimer);
    delete rooms[room.id];
    return;
  }

  if (room.hostId === socket.id) {
    room.hostId = remainingIds[0];
    io.to(room.id).emit('host_update', { hostId: room.hostId });
  }

  if (room.status === 'waiting') {
    emitLobbyUpdate(room);
  } else if (room.rematchTimer && remainingIds.every((id) => room.rematchReady.has(id))) {
    startRoomMatch(room);
  }
}

io.on('connection', (socket) => {
  console.log('Player connected:', socket.id);

  socket.on('join_matchmaking', (payload = {}) => {
    // Detach from any previous room so replay/cancel never orphans sockets
    removeSocketFromRoom(socket, { emitEliminated: false });

    const { name, skinId, trailId, winStyleId, mapId, roomId, isInstant } = payload;
    const cleanMap = sanitizeMapId(mapId);
    const requestedRoomId = sanitizeRoomId(roomId);
    let room = null;

    if (requestedRoomId) {
      room = rooms[requestedRoomId];
      if (!room) {
        socket.emit('room_unavailable', { reason: 'Room no longer exists.' });
        return;
      }
      if (room.status !== 'waiting') {
        socket.emit('room_unavailable', { reason: 'Match already started in this room.' });
        return;
      }
      if (Object.keys(room.players).length >= MAX_PLAYERS) {
        socket.emit('room_unavailable', { reason: 'This room is already full.' });
        return;
      }
    } else if (isInstant) {
      room = createRoom(cleanMap, true);
    } else {
      room = findPublicRoom(cleanMap) || createRoom(cleanMap, false);
    }

    socket.join(room.id);
    socket.roomId = room.id;
    room.lastActivity = Date.now();

    if (!room.hostId || !room.players[room.hostId]) {
      room.hostId = socket.id;
    }

    room.players[socket.id] = {
      id: socket.id,
      name: sanitizeName(name, socket.id),
      skinId: typeof skinId === 'string' ? skinId.slice(0, 24) : 'hero',
      trailId: typeof trailId === 'string' ? trailId.slice(0, 24) : 'none',
      winStyleId: typeof winStyleId === 'string' ? winStyleId.slice(0, 24) : 'backflip',
      alive: true
    };

    emitLobbyUpdate(room);

    const count = Object.keys(room.players).length;
    if (count === 1 && !room.timer) {
      const waitMs = room.isPrivate ? INSTANT_WAIT_MS : PUBLIC_WAIT_MS;
      room.timer = setTimeout(() => startRoomMatch(room), waitMs);
    }
    if (count >= MAX_PLAYERS) {
      startRoomMatch(room);
    }
  });

  // Same-room rematch: keeps the group together across rounds
  socket.on('request_rematch', (payload = {}) => {
    const roomId = socket.roomId || sanitizeRoomId(payload.roomId);
    const room = roomId ? rooms[roomId] : null;
    if (!room || !room.players[socket.id]) {
      socket.emit('room_unavailable', { reason: 'Room expired. Starting new match...' });
      return;
    }

    if (room.rematchReady.size === 0 && payload.mapId) {
      room.mapId = sanitizeMapId(payload.mapId);
    }

    room.rematchReady.add(socket.id);
    room.players[socket.id].alive = true;
    room.lastActivity = Date.now();

    const remainingIds = Object.keys(room.players);
    if (remainingIds.every((id) => room.rematchReady.has(id))) {
      startRoomMatch(room);
      return;
    }

    if (!room.rematchTimer) {
      room.rematchTimer = setTimeout(() => startRoomMatch(room), REMATCH_WAIT_MS);
    }
  });

  // Player position & animation sync (~20Hz) with field whitelist
  socket.on('player_state', (s) => {
    if (!socket.roomId || !s || typeof s !== 'object') return;
    const room = rooms[socket.roomId];
    if (!room || room.status !== 'playing') return;
    room.lastActivity = Date.now();

    socket.to(room.id).emit('remote_state', {
      id: socket.id,
      x: toNum(s.x),
      y: toNum(s.y),
      z: toNum(s.z),
      vx: toNum(s.vx),
      vy: toNum(s.vy),
      vz: toNum(s.vz),
      yaw: toNum(s.yaw),
      g: !!s.g,
      d: !!s.d,
      l: Math.max(0, Math.min(5, Math.floor(toNum(s.l))))
    });
  });

  // Host-only bot state relay
  socket.on('bots_state', (list) => {
    if (!socket.roomId || !Array.isArray(list)) return;
    const room = rooms[socket.roomId];
    if (!room || room.status !== 'playing' || room.hostId !== socket.id) return;
    room.lastActivity = Date.now();

    const safeList = list.slice(0, MAX_PLAYERS).map((b) => ({
      id: Math.floor(toNum(b && b.id, -1)),
      a: b && b.a ? 1 : 0,
      x: toNum(b && b.x),
      y: toNum(b && b.y),
      z: toNum(b && b.z),
      vx: toNum(b && b.vx),
      vy: toNum(b && b.vy),
      vz: toNum(b && b.vz),
      yaw: toNum(b && b.yaw),
      g: b && b.g ? 1 : 0,
      d: b && b.d ? 1 : 0,
      l: Math.max(0, Math.min(5, Math.floor(toNum(b && b.l))))
    })).filter((b) => b.id >= 0);

    if (safeList.length > 0) {
      socket.to(room.id).emit('remote_bots_state', safeList);
    }
  });

  // Hex tile collapse sync
  socket.on('tile_trigger', (payload) => {
    if (!socket.roomId || !payload || typeof payload.tileIndex !== 'number') return;
    const room = rooms[socket.roomId];
    if (!room || room.status !== 'playing') return;
    const idx = Math.floor(payload.tileIndex);
    if (idx < 0 || idx > 2000) return;
    socket.to(room.id).emit('remote_tile_trigger', { tileIndex: idx });
  });

  // Whitelisted emotes only (keeps free-text chat out of Socket.io)
  socket.on('player_emote', (payload) => {
    if (!socket.roomId || !payload || typeof payload.text !== 'string') return;
    if (!VALID_EMOTES.has(payload.text)) return;
    socket.to(socket.roomId).emit('remote_emote', {
      id: socket.id,
      text: payload.text
    });
  });

  // Elimination sync (deduplicated)
  socket.on('player_eliminated', () => {
    const room = rooms[socket.roomId];
    if (!room || !room.players[socket.id]) return;
    if (!room.players[socket.id].alive) return;
    room.players[socket.id].alive = false;
    room.lastActivity = Date.now();
    socket.to(room.id).emit('remote_eliminated', { id: socket.id });
  });

  // Explicit exit (menu / cancel / rematch timeout)
  socket.on('leave_room', () => {
    removeSocketFromRoom(socket, { emitEliminated: true });
  });

  socket.on('disconnect', () => {
    console.log('Player disconnected:', socket.id);
    removeSocketFromRoom(socket, { emitEliminated: true });
  });
});

// Cleanup empty or idle rooms every 60s
setInterval(() => {
  const now = Date.now();
  for (const id in rooms) {
    const r = rooms[id];
    const count = Object.keys(r.players).length;
    if (count === 0 || now - r.lastActivity > ROOM_STALE_MS) {
      clearTimeout(r.timer);
      clearTimeout(r.rematchTimer);
      delete rooms[id];
    }
  }
}, 60 * 1000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Hex Royale Server running on port ${PORT}`));
