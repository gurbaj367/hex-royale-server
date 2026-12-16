const http = require("http");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 9;
const MATCHMAKING_WAIT_MS = 6000;

const httpServer = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Access-Control-Allow-Origin": "*"
  });
  res.end("Hex Drop Royale Multiplayer Server is Live!");
});

const io = new Server(httpServer, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  },
  pingInterval: 15000,
  pingTimeout: 25000
});

const rooms = new Map();
let roomSeq = 1;

function createRoom(mapId) {
  const id = "room_" + roomSeq++;
  const room = {
    id,
    mapId: mapId || "classic",
    seed: Math.floor(Math.random() * 2147483646) + 1,
    players: new Map(),
    hostId: null,
    started: false,
    timer: null
  };
  rooms.set(id, room);
  return room;
}

function getOrCreateOpenRoom(mapId) {
  const targetMap = mapId || "classic";
  for (const room of rooms.values()) {
    if (!room.started && room.mapId === targetMap && room.players.size < MAX_PLAYERS) {
      return room;
    }
  }
  return createRoom(targetMap);
}

function broadcastLobbyCount(room) {
  const count = room.players.size;
  for (const socketId of room.players.keys()) {
    io.to(socketId).emit("lobby_update", { count });
  }
}

function startRoomMatch(room) {
  if (!room || room.started) return;
  room.started = true;
  if (room.timer) {
    clearTimeout(room.timer);
    room.timer = null;
  }

  const playerIds = Array.from(room.players.keys());
  if (playerIds.length === 0) {
    rooms.delete(room.id);
    return;
  }

  room.hostId = playerIds[0];
  const payload = {
    roomId: room.id,
    mapId: room.mapId,
    seed: room.seed,
    hostId: room.hostId,
    players: Array.from(room.players.values())
  };

  for (const socketId of playerIds) {
    io.to(socketId).emit("match_start", payload);
  }
}

io.on("connection", (socket) => {
  socket.roomId = null;

  socket.on("join_matchmaking", (data = {}) => {
    if (socket.roomId && rooms.has(socket.roomId)) {
      const oldRoom = rooms.get(socket.roomId);
      oldRoom.players.delete(socket.id);
      socket.leave(oldRoom.id);
      broadcastLobbyCount(oldRoom);
      if (oldRoom.players.size === 0 && !oldRoom.started) {
        if (oldRoom.timer) clearTimeout(oldRoom.timer);
        rooms.delete(oldRoom.id);
      }
    }

    const room = getOrCreateOpenRoom(data.mapId);
    const playerInfo = {
      id: socket.id,
      name: String(data.name || ("Player_" + socket.id.slice(0, 4).toUpperCase())).slice(0, 18),
      skinId: String(data.skinId || "hero").slice(0, 20),
      trailId: String(data.trailId || "none").slice(0, 20),
      winStyleId: String(data.winStyleId || "backflip").slice(0, 20)
    };

    room.players.set(socket.id, playerInfo);
    socket.roomId = room.id;
    socket.join(room.id);

    broadcastLobbyCount(room);

    if (room.players.size >= MAX_PLAYERS) {
      startRoomMatch(room);
    } else if (!room.timer) {
      room.timer = setTimeout(() => {
        startRoomMatch(room);
      }, MATCHMAKING_WAIT_MS);
    }
  });

  socket.on("player_state", (state) => {
    if (!socket.roomId || !state) return;
    socket.to(socket.roomId).emit("remote_state", {
      id: socket.id,
      x: state.x,
      y: state.y,
      z: state.z,
      vx: state.vx,
      vy: state.vy,
      vz: state.vz,
      yaw: state.yaw,
      g: state.g,
      d: state.d,
      l: state.l
    });
  });

  socket.on("bots_state", (list) => {
    if (!socket.roomId || !Array.isArray(list)) return;
    socket.to(socket.roomId).emit("remote_bots_state", list);
  });

  socket.on("tile_trigger", (data) => {
    if (!socket.roomId || !data || typeof data.tileIndex !== "number") return;
    socket.to(socket.roomId).emit("remote_tile_trigger", { tileIndex: data.tileIndex });
  });

  socket.on("player_emote", (data) => {
    if (!socket.roomId || !data || !data.text) return;
    socket.to(socket.roomId).emit("remote_emote", {
      id: socket.id,
      text: String(data.text).slice(0, 10)
    });
  });

  socket.on("player_eliminated", () => {
    if (!socket.roomId) return;
    socket.to(socket.roomId).emit("remote_eliminated", { id: socket.id });
  });

  socket.on("disconnect", () => {
    if (!socket.roomId || !rooms.has(socket.roomId)) return;
    const room = rooms.get(socket.roomId);
    room.players.delete(socket.id);
    socket.to(room.id).emit("remote_eliminated", { id: socket.id });

    if (room.players.size === 0) {
      if (room.timer) clearTimeout(room.timer);
      rooms.delete(room.id);
      return;
    }

    if (!room.started) {
      broadcastLobbyCount(room);
    } else if (room.hostId === socket.id) {
      const remaining = Array.from(room.players.keys());
      room.hostId = remaining[0] || null;
      if (room.hostId) {
        io.to(room.id).emit("host_update", { hostId: room.hostId });
      }
    }
  });
});

httpServer.listen(PORT, () => {
  console.log("Server running on port " + PORT);
});
