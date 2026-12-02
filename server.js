const http = require("node:http");
const { randomUUID } = require("node:crypto");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT || 3000);
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "";
const ALLOWED_ORIGINS = (process.env.FRONTEND_ORIGIN || "*")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error("Missing SUPABASE_URL or SUPABASE_ANON_KEY environment variable.");
  process.exit(1);
}

const httpServer = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "alokimo-realtime" }));
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

const io = new Server(httpServer, {
  cors: {
    origin: ALLOWED_ORIGINS.includes("*") ? true : ALLOWED_ORIGINS,
    methods: ["GET", "POST"]
  },
  transports: ["websocket", "polling"],
  pingInterval: 25000,
  pingTimeout: 20000
});

// Validate every socket with Supabase Auth. The publishable key is not a secret.
io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token || typeof token !== "string") {
      return next(new Error("AUTH_REQUIRED"));
    }

    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`
      }
    });

    if (!response.ok) return next(new Error("INVALID_SESSION"));

    const user = await response.json();
    if (!user?.id) return next(new Error("INVALID_SESSION"));

    socket.data.user = {
      id: user.id,
      username: String(user.user_metadata?.username || "Kullanıcı").slice(0, 32)
    };

    next();
  } catch (error) {
    console.error("Socket authentication failed:", error.message);
    next(new Error("AUTH_CHECK_FAILED"));
  }
});

// In-memory state: run one server instance unless a shared adapter/store is added.
const waiting = new Set();                 // socket IDs
const userSockets = new Map();             // user ID -> socket ID
const matches = new Map();                 // match ID -> { a, b }
const socketMatches = new Map();           // socket ID -> match ID
const recentPartners = new Map();          // user ID -> recent user IDs

function rememberPartner(userId, partnerId) {
  const list = recentPartners.get(userId) || [];
  const next = [partnerId, ...list.filter((id) => id !== partnerId)].slice(0, 8);
  recentPartners.set(userId, next);
}

function removeFromQueue(socketId) {
  waiting.delete(socketId);
}

function endMatch(socketId, reason = "ended") {
  const matchId = socketMatches.get(socketId);
  if (!matchId) return null;

  const match = matches.get(matchId);
  matches.delete(matchId);

  if (!match) {
    socketMatches.delete(socketId);
    return null;
  }

  const partnerId = match.a === socketId ? match.b : match.a;
  socketMatches.delete(match.a);
  socketMatches.delete(match.b);

  const partnerSocket = io.sockets.sockets.get(partnerId);
  if (partnerSocket) {
    partnerSocket.emit("match:ended", { reason });
  }

  return { matchId, partnerId };
}

function makePair(socketA, socketB) {
  const matchId = randomUUID();
  const userA = socketA.data.user;
  const userB = socketB.data.user;

  matches.set(matchId, { a: socketA.id, b: socketB.id });
  socketMatches.set(socketA.id, matchId);
  socketMatches.set(socketB.id, matchId);

  rememberPartner(userA.id, userB.id);
  rememberPartner(userB.id, userA.id);

  socketA.emit("match:found", {
    matchId,
    partnerId: userB.id,
    partnerName: userB.username,
    initiator: true
  });

  socketB.emit("match:found", {
    matchId,
    partnerId: userA.id,
    partnerName: userA.username,
    initiator: false
  });
}

function findWaitingPartner(socket) {
  const candidates = [];

  for (const id of waiting) {
    if (id === socket.id) continue;
    const candidate = io.sockets.sockets.get(id);
    if (!candidate || candidate.data.user.id === socket.data.user.id) {
      waiting.delete(id);
      continue;
    }
    if (!socketMatches.has(id)) candidates.push(candidate);
  }

  if (!candidates.length) return null;

  const recent = new Set(recentPartners.get(socket.data.user.id) || []);
  const fresh = candidates.filter((candidate) => !recent.has(candidate.data.user.id));
  const pool = fresh.length ? fresh : candidates;
  return pool[Math.floor(Math.random() * pool.length)];
}

function enterQueue(socket) {
  if (!socket.connected) return;
  if (socketMatches.has(socket.id)) return;

  removeFromQueue(socket.id);

  const partner = findWaitingPartner(socket);
  if (partner) {
    removeFromQueue(partner.id);
    makePair(socket, partner);
    return;
  }

  waiting.add(socket.id);
  socket.emit("queue:waiting");
}

io.on("connection", (socket) => {
  const userId = socket.data.user.id;
  const oldSocketId = userSockets.get(userId);

  // One active tab/session per account prevents self-matching and stale queue entries.
  if (oldSocketId && oldSocketId !== socket.id) {
    const oldSocket = io.sockets.sockets.get(oldSocketId);
    if (oldSocket) oldSocket.disconnect(true);
  }
  userSockets.set(userId, socket.id);

  socket.on("queue:join", () => {
    if (socketMatches.has(socket.id)) return;
    enterQueue(socket);
  });

  socket.on("queue:leave", () => {
    removeFromQueue(socket.id);
    endMatch(socket.id, "left");
    socket.emit("queue:left");
  });

  socket.on("match:next", () => {
    endMatch(socket.id, "next");
    enterQueue(socket);
  });

  socket.on("match:end", () => {
    removeFromQueue(socket.id);
    endMatch(socket.id, "ended");
  });

  socket.on("rtc:signal", (payload) => {
    if (!payload || typeof payload !== "object") return;
    const matchId = socketMatches.get(socket.id);
    if (!matchId || payload.matchId !== matchId) return;

    const match = matches.get(matchId);
    if (!match) return;
    const partnerId = match.a === socket.id ? match.b : match.a;
    const partner = io.sockets.sockets.get(partnerId);
    if (!partner) return;

    const type = payload.signal?.type;
    if (!["offer", "answer", "candidate"].includes(type)) return;

    partner.emit("rtc:signal", {
      matchId,
      from: socket.data.user.id,
      signal: payload.signal
    });
  });

  socket.on("disconnect", () => {
    removeFromQueue(socket.id);
    endMatch(socket.id, "disconnected");
    if (userSockets.get(userId) === socket.id) userSockets.delete(userId);
  });
});

httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`AloKimo realtime server listening on ${PORT}`);
});
