require("dotenv").config();
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { nanoid } = require("nanoid");
const fetch = require("node-fetch");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const rateLimit = require("express-rate-limit");


app.use(express.json());
app.use(express.static("public"));

const searchLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 min
  max: 30,             // 30 buscas/min por IP
  standardHeaders: true,
  legacyHeaders: false,
});

app.use("/api/search", searchLimiter);


const PORT = process.env.PORT || 3000;
const YT_KEY = (process.env.YOUTUBE_API_KEY || "").trim();

// --------- Estado em memória (MVP) ----------
/**
 * rooms[roomCode] = {
 *   leaderId: socket.id,
 *   leaderKey: string,
 *   members: { [socketId]: { name } },
 *   queue: [track],
 *   isPaused: boolean,
 *   log: [ { ts, text } ]
 * }
 */
const rooms = Object.create(null);
const leaderCloseTimers = Object.create(null); // roomCode -> timeout

// ====== CACHE / LIMITES YT ======
const searchCache = new Map(); // key -> { exp, data }
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 min
const MAX_CACHE_ITEMS = 800;

function cacheGet(key) {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.exp) { searchCache.delete(key); return null; }
  return hit.data;
}

function cacheSet(key, data) {
  if (searchCache.size >= MAX_CACHE_ITEMS) {
    // remove o mais antigo (simples e eficiente pro MVP)
    const firstKey = searchCache.keys().next().value;
    if (firstKey) searchCache.delete(firstKey);
  }
  searchCache.set(key, { exp: Date.now() + CACHE_TTL_MS, data });
}



function now() {
  return new Date().toISOString();
}

function pushLog(room, text) {
  room.log.unshift({ ts: now(), text });
  if (room.log.length > 200) room.log.pop();
}

function sanitizeName(name) {
  const n = String(name || "").trim();
  if (!n) return null;
  return n.slice(0, 24);
}

function isLeader(room, socket, leaderKey) {
  return room && room.leaderId === socket.id && room.leaderKey === leaderKey;
}

function broadcastRoom(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;
  io.to(roomCode).emit("room:update", {
    roomCode,
    queue: room.queue,
    isPaused: room.isPaused,
    log: room.log,
    membersCount: Object.keys(room.members).length,
    playback: getPlaybackNow(room),
  });

}

function getPlaybackNow(room) {
  const pb = room.playback;
  if (!pb?.videoId) return { videoId: null, isPlaying: false, positionSec: 0 };
  let pos = pb.positionSec || 0;
  if (pb.isPlaying) {
    pos += (Date.now() - (pb.updatedAtMs || Date.now())) / 1000;
  }
  return { videoId: pb.videoId, isPlaying: pb.isPlaying, positionSec: Math.max(0, pos) };
}


// --------- Busca (mock por padrão; YouTube opcional) ----------
async function searchTracks(q) {
  const query = String(q || "").trim();
  if (!query) return [];

  // mock (sem key)
  if (!YT_KEY) {
    return [
      {
        id: "dQw4w9WgXcQ",
        title: `Resultado: ${query} (demo)`,
        artists: "YouTube",
        duration: "3:33",
        views: 1234567,
        thumbnail: "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg",
      },
      {
        id: "kJQP7kiw5Fk",
        title: `${query} (demo 2)`,
        artists: "YouTube",
        duration: "4:42",
        views: 987654,
        thumbnail: "https://i.ytimg.com/vi/kJQP7kiw5Fk/mqdefault.jpg",
      },
      {
        id: "9bZkp7q19f0",
        title: `${query} (demo 3)`,
        artists: "YouTube",
        duration: "4:13",
        views: 543210,
        thumbnail: "https://i.ytimg.com/vi/9bZkp7q19f0/mqdefault.jpg",
      },
    ];
  }

  // ✅ só Search (barato)
  const searchUrl =
    "https://www.googleapis.com/youtube/v3/search" +
    `?part=snippet&type=video&maxResults=8&q=${encodeURIComponent(query)}&key=${YT_KEY}`;

  const sRes = await fetch(searchUrl);
  const sJson = await sRes.json();

  return (sJson.items || [])
    .map((it) => ({
      id: it?.id?.videoId,
      title: it?.snippet?.title || "Sem título",
      artists: it?.snippet?.channelTitle || "Canal",
      duration: "—", // vai vir no "detalhe"
      views: 0,      // vai vir no "detalhe"
      thumbnail:
        it?.snippet?.thumbnails?.medium?.url ||
        it?.snippet?.thumbnails?.default?.url ||
        "",
    }))
    .filter((x) => x.id);
}

app.get("/api/video", async (req, res) => {
  try {
    const id = String(req.query.id || "").trim();
    if (!id) return res.status(400).json({ ok: false, error: "missing_id" });

    // sem key: devolve básico
    if (!YT_KEY) return res.json({ ok: true, video: { id, duration: "—", views: 0 } });

    const url =
      "https://www.googleapis.com/youtube/v3/videos" +
      `?part=contentDetails,statistics&id=${encodeURIComponent(id)}&key=${YT_KEY}`;

    const r = await fetch(url);
    const j = await r.json();
    const v = (j.items || [])[0];
    if (!v) return res.json({ ok: false, error: "not_found" });

    // converte ISO8601 (PT#M#S) pra mm:ss
    const iso = v.contentDetails?.duration || "PT0S";
    const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    const h = Number(m?.[1] || 0);
    const min = Number(m?.[2] || 0);
    const sec = Number(m?.[3] || 0);
    const total = h * 3600 + min * 60 + sec;
    const mm = String(Math.floor(total / 60)).padStart(2, "0");
    const ss = String(total % 60).padStart(2, "0");

    res.json({
      ok: true,
      video: {
        id,
        duration: `${mm}:${ss}`,
        views: Number(v.statistics?.viewCount || 0),
      },
    });
  } catch {
    res.status(500).json({ ok: false, error: "video_failed" });
  }
});


app.get("/api/search", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (!q) return res.json({ ok: true, results: [] });

    // normaliza pra cache (reduz variações)
    const key = q.toLowerCase().replace(/\s+/g, " ").slice(0, 60);

    const cached = cacheGet(key);
    if (cached) return res.json({ ok: true, results: cached, cached: true });

    const results = await searchTracks(q);
    cacheSet(key, results);
    res.json({ ok: true, results, cached: false });
  } catch (e) {
    res.status(500).json({ ok: false, error: "search_failed" });
  }
});


// --------- Socket.IO ----------
io.on("connection", (socket) => {
  socket.on("room:create", ({ name }, cb) => {
    const userName = sanitizeName(name);
    if (!userName) return cb?.({ ok: false, error: "invalid_name" });

    const roomCode = nanoid(6).toUpperCase();
    const leaderKey = nanoid(16);

    socket.on("player:requestSync", ({ roomCode }, cb) => {
      const code = String(roomCode || "").trim().toUpperCase();
      const room = rooms[code];
      if (!room) return cb?.({ ok: false, error: "room_not_found" });

      socket.emit("player:sync", { playback: getPlaybackNow(room) });
      cb?.({ ok: true });
    });


    rooms[roomCode] = {
      leaderId: socket.id,
      leaderKey,
      members: { [socket.id]: { name: userName } },
      queue: [],
      isPaused: false,
      log: [],
      playback: {
        videoId: null,
        isPlaying: false,
        positionSec: 0,
        updatedAtMs: Date.now(),
      },

    };


    socket.join(roomCode);

    const room = rooms[roomCode];
    pushLog(room, `👑 ${userName} criou a sala (${roomCode}).`);
    broadcastRoom(roomCode);

    cb?.({ ok: true, roomCode, leaderKey });
  });

  socket.on("room:claimLeader", ({ roomCode, name, leaderKey }, cb) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const userName = sanitizeName(name);
    if (!code) return cb?.({ ok: false, error: "invalid_room" });
    if (!userName) return cb?.({ ok: false, error: "invalid_name" });

    const room = rooms[code];
    if (!room) return cb?.({ ok: false, error: "room_not_found" });

    if (!leaderKey || room.leaderKey !== leaderKey)
      return cb?.({ ok: false, error: "invalid_leader_key" });

    // cancela fechamento pendente (se tinha)
    if (leaderCloseTimers[code]) {
      clearTimeout(leaderCloseTimers[code]);
      delete leaderCloseTimers[code];
    }

    room.leaderId = socket.id;
    room.members[socket.id] = { name: userName };
    socket.join(code);

    pushLog(room, `👑 ${userName} reassumiu como líder.`);
    broadcastRoom(code);

    cb?.({ ok: true, roomCode: code, isLeader: true });
  });


  socket.on("room:join", ({ roomCode, name }, cb) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const userName = sanitizeName(name);
    if (!code) return cb?.({ ok: false, error: "invalid_room" });
    if (!userName) return cb?.({ ok: false, error: "invalid_name" });

    const room = rooms[code];
    if (!room) return cb?.({ ok: false, error: "room_not_found" });

    room.members[socket.id] = { name: userName };
    socket.join(code);

    pushLog(room, `✅ ${userName} entrou na sala.`);
    broadcastRoom(code);

    cb?.({
      ok: true,
      roomCode: code,
      isLeader: room.leaderId === socket.id,
    });
  });

  socket.on("queue:add", ({ roomCode, track }, cb) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const room = rooms[code];
    if (!room) return cb?.({ ok: false, error: "room_not_found" });

    const member = room.members[socket.id];
    if (!member) return cb?.({ ok: false, error: "not_in_room" });

    if (!track || !track.id || !track.title) return cb?.({ ok: false, error: "invalid_track" });

    const item = {
      ...track,
      addedBy: member.name,
      addedAt: now(),
    };
    room.queue.push(item);

    if (!room.playback.videoId && room.queue[0]) {
      room.playback.videoId = room.queue[0].id;
      room.playback.isPlaying = !room.isPaused;
      room.playback.positionSec = 0;
      room.playback.updatedAtMs = Date.now();
    }

    // se acabou de iniciar playback (primeira música), manda sync pra todo mundo
    if (room.playback.videoId === room.queue[0]?.id && room.playback.positionSec === 0) {
      io.to(code).emit("player:sync", { playback: getPlaybackNow(room) });
    }

    pushLog(room, `➕ ${member.name} adicionou "${item.title}" na posição #${room.queue.length}.`);
    broadcastRoom(code);

    cb?.({ ok: true });
  });

  socket.on("leader:remove", ({ roomCode, leaderKey, index }, cb) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const room = rooms[code];
    if (!room) return cb?.({ ok: false, error: "room_not_found" });

    if (!isLeader(room, socket, leaderKey))
      return cb?.({ ok: false, error: "not_leader" });

    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= room.queue.length)
      return cb?.({ ok: false, error: "invalid_index" });

    const removed = room.queue.splice(i, 1)[0];
    const leaderName = room.members[socket.id]?.name || "Líder";

    pushLog(room, `🗑️ ${leaderName} removeu "${removed.title}" (posição #${i + 1}).`);
    broadcastRoom(code);

    cb?.({ ok: true });
  });

  socket.on("leader:move", ({ roomCode, leaderKey, from, to }, cb) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const room = rooms[code];
    if (!room) return cb?.({ ok: false, error: "room_not_found" });

    if (!isLeader(room, socket, leaderKey))
      return cb?.({ ok: false, error: "not_leader" });

    const a = Number(from);
    const b = Number(to);
    if (![a, b].every(Number.isInteger)) return cb?.({ ok: false, error: "invalid_index" });
    if (a < 0 || a >= room.queue.length || b < 0 || b >= room.queue.length)
      return cb?.({ ok: false, error: "invalid_index" });

    const [item] = room.queue.splice(a, 1);
    room.queue.splice(b, 0, item);

    const leaderName = room.members[socket.id]?.name || "Líder";
    pushLog(room, `🔀 ${leaderName} mudou a ordem: "${item.title}" foi para a posição #${b + 1}.`);
    broadcastRoom(code);

    cb?.({ ok: true });
  });

  socket.on("leader:pause", ({ roomCode, leaderKey }, cb) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const room = rooms[code];
    if (!room) return cb?.({ ok: false, error: "room_not_found" });

    if (!isLeader(room, socket, leaderKey))
      return cb?.({ ok: false, error: "not_leader" });

    const pbNow = getPlaybackNow(room);
    room.playback.positionSec = pbNow.positionSec;
    room.playback.isPlaying = false;
    room.playback.updatedAtMs = Date.now();


    room.isPaused = true;
    const leaderName = room.members[socket.id]?.name || "Líder";
    pushLog(room, `⏸️ ${leaderName} pausou.`);
    broadcastRoom(code);

    cb?.({ ok: true });
  });

  socket.on("leader:resume", ({ roomCode, leaderKey }, cb) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const room = rooms[code];
    if (!room) return cb?.({ ok: false, error: "room_not_found" });

    if (!isLeader(room, socket, leaderKey))
      return cb?.({ ok: false, error: "not_leader" });

    room.playback.isPlaying = true;
    room.playback.updatedAtMs = Date.now();


    room.isPaused = false;
    const leaderName = room.members[socket.id]?.name || "Líder";
    pushLog(room, `▶️ ${leaderName} retomou.`);
    broadcastRoom(code);

    cb?.({ ok: true });
  });

  socket.on("leader:skip", ({ roomCode, leaderKey }, cb) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const room = rooms[code];
    if (!room) return cb?.({ ok: false, error: "room_not_found" });

    if (!isLeader(room, socket, leaderKey))
      return cb?.({ ok: false, error: "not_leader" });

    const leaderName = room.members[socket.id]?.name || "Líder";
    const current = room.queue.shift();

    const next = room.queue[0];
    room.playback.videoId = next ? next.id : null;
    room.playback.positionSec = 0;
    room.playback.isPlaying = next ? !room.isPaused : false;
    room.playback.updatedAtMs = Date.now();


    if (current) {
      pushLog(room, `⏭️ ${leaderName} pulou "${current.title}".`);
    } else {
      pushLog(room, `⏭️ ${leaderName} tentou pular, mas a fila estava vazia.`);
    }

    broadcastRoom(code);
    cb?.({ ok: true });
  });

  socket.on("leader:sync", ({ roomCode, leaderKey, videoId, isPlaying, positionSec }, cb) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const room = rooms[code];
    if (!room) return cb?.({ ok: false, error: "room_not_found" });
    if (!isLeader(room, socket, leaderKey)) return cb?.({ ok: false, error: "not_leader" });

    if (videoId) room.playback.videoId = videoId;
    room.playback.isPlaying = Boolean(isPlaying);
    room.playback.positionSec = Number(positionSec || 0);
    room.playback.updatedAtMs = Date.now();

    // mantém isPaused coerente (opcional)
    room.isPaused = !room.playback.isPlaying;

    // manda sync imediato pros outros (e pro líder também)
    io.to(code).emit("player:sync", { playback: getPlaybackNow(room) });

    cb?.({ ok: true });
  });


  socket.on("disconnect", () => {
    for (const code of Object.keys(rooms)) {
      const room = rooms[code];
      if (!room.members[socket.id]) continue;

      const leftName = room.members[socket.id]?.name || "Usuário";
      delete room.members[socket.id];

      // se líder saiu, encerra sala
      // se líder saiu, dá um tempo pra ele recarregar a página e reassumir
      if (room.leaderId === socket.id) {
        pushLog(room, `⚠️ ${leftName} (líder) desconectou. Aguardando reconexão...`);

        // evita múltiplos timers
        if (leaderCloseTimers[code]) clearTimeout(leaderCloseTimers[code]);

        leaderCloseTimers[code] = setTimeout(() => {
          // se ainda existe e ainda não tem novo líder, encerra
          const still = rooms[code];
          if (still && still.leaderId === socket.id) {
            pushLog(still, `👋 Líder não voltou a tempo. Sala encerrada.`);
            io.to(code).emit("room:closed", { reason: "leader_timeout" });
            delete rooms[code];
          }
          delete leaderCloseTimers[code];
        }, 15000); // 15s

        broadcastRoom(code);
      } else {
        pushLog(room, `👋 ${leftName} saiu da sala.`);
        broadcastRoom(code);
      }

    }
  });
});

server.listen(PORT, () => {
  console.log(`Server rodando em http://localhost:${PORT}`);
});