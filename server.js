const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*", // CrazyGames iframe aur local testing dono ke liye
    methods: ["GET", "POST"]
  }
});

const MAX_PLAYERS = 9;
const WAIT_TIME_MS = 6000; // 6 sec wait, phir bots fill honge
const rooms = {}; // { roomId: { id, mapId, status, players: {}, hostId, timer } }

function findOrCreateRoom(mapId) {
  for (const id in rooms) {
    const r = rooms[id];
    if (r.mapId === mapId && r.status === 'waiting' && Object.keys(r.players).length < MAX_PLAYERS) {
      return r;
    }
  }
  const newId = 'room_' + Math.random().toString(36).slice(2, 8);
  rooms[newId] = {
    id: newId,
    mapId,
    status: 'waiting',
    players: {},
    hostId: null,
    timer: null
  };
  return rooms[newId];
}

function startRoomMatch(room) {
  if (!room || room.status !== 'waiting') return;
  room.status = 'playing';
  clearTimeout(room.timer);

  // Deterministic seed taaki sabke PC par same spawn positions aayein
  const seed = Math.floor(Math.random() * 100000);
  io.to(room.id).emit('match_start', {
    roomId: room.id,
    mapId: room.mapId,
    hostId: room.hostId,
    seed,
    players: Object.values(room.players)
  });
}

io.on('connection', (socket) => {
  console.log('Player connected:', socket.id);

  socket.on('join_matchmaking', ({ name, skinId, trailId, winStyleId, mapId }) => {
    const room = findOrCreateRoom(mapId || 'classic');
    socket.join(room.id);
    socket.roomId = room.id;

    if (!room.hostId) room.hostId = socket.id;

    room.players[socket.id] = {
      id: socket.id,
      name: name || 'Player_' + socket.id.slice(0, 4),
      skinId: skinId || 'hero',
      trailId: trailId || 'none',
      winStyleId: winStyleId || 'backflip',
      alive: true
    };

    const count = Object.keys(room.players).length;
    io.to(room.id).emit('lobby_update', {
      count,
      max: MAX_PLAYERS,
      players: Object.values(room.players)
    });

    // Pehle player ke aate hi 6-second countdown start
    if (count === 1) {
      room.timer = setTimeout(() => startRoomMatch(room), WAIT_TIME_MS);
    }
    // Agar 9 real players full ho gaye to turant start
    if (count >= MAX_PLAYERS) {
      startRoomMatch(room);
    }
  });

  // Player position & animation sync (~20Hz)
  socket.on('player_state', (state) => {
    if (!socket.roomId) return;
    socket.to(socket.roomId).emit('remote_state', {
      id: socket.id,
      ...state
    });
  });

  // Hex tile collapse sync
  socket.on('tile_trigger', ({ tileIndex }) => {
    if (!socket.roomId) return;
    socket.to(socket.roomId).emit('remote_tile_trigger', { tileIndex });
  });

  // Emote sync
  socket.on('player_emote', ({ text }) => {
    if (!socket.roomId) return;
    socket.to(socket.roomId).emit('remote_emote', { id: socket.id, text });
  });

  // Elimination sync
  socket.on('player_eliminated', () => {
    const room = rooms[socket.roomId];
    if (!room || !room.players[socket.id]) return;
    room.players[socket.id].alive = false;
    socket.to(room.id).emit('remote_eliminated', { id: socket.id });
  });

  socket.on('disconnect', () => {
    const room = rooms[socket.roomId];
    if (!room) return;
    delete room.players[socket.id];
    socket.to(room.id).emit('remote_eliminated', { id: socket.id });

    const remaining = Object.keys(room.players);
    if (remaining.length === 0) {
      clearTimeout(room.timer);
      delete rooms[room.id];
    } else if (room.hostId === socket.id) {
      room.hostId = remaining[0];
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Hex Royale Server running on port ${PORT}`));