const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
app.use(express.static("public"));
app.get("/healthz", (_req, res) => res.json({ ok: true, service: "five-game" }));

const rooms = new Map();
const matchmakingQueue = [];
const MODES = { LIGHT: 30, STRONG: 50, HARD: 100, INFINITY: 100 };
const code = () => String(crypto.randomInt(0, 1000000)).padStart(6, "0");
const cleanSettings = (s = {}) => ({
  mode: ["LIGHT", "STRONG", "HARD", "INFINITY"].includes(s.mode) ? s.mode : "LIGHT",
  hidden: !!s.hidden,
  duration: Math.max(1, Math.min(60, Number(s.duration) || 5)),
  placement: s.placement === "AUTO" ? "AUTO" : "MANUAL"
});
function publicRoom(room) {
  return { code: room.code, settings: room.settings, players: room.players.map(p => ({
    name: p.name, ready: p.ready, hasField: !!p.field
  })), phase: room.phase };
}
function emitRoom(room) { io.to(room.code).emit("room:update", publicRoom(room)); }
function fail(socket, message) { socket.emit("app:error", message); }
function getPlayer(room, id) { return room.players.find(p => p.id === id); }
function validField(field, count) {
  return Array.isArray(field) && field.length === count &&
    field.every((p, i) => p && p.n === i + 1 && Number.isFinite(p.x) &&
      Number.isFinite(p.y) && p.x >= 0.04 && p.x <= 0.96 && p.y >= 0.04 && p.y <= 0.96);
}
function startMatch(room) {
  room.phase = "countdown";
  room.players.forEach(p => { p.found = 0; p.errors = 0; p.startedAt = null; p.finishedAt = null; p.side = "palm"; });
  emitRoom(room);
  let remaining = 5;
  io.to(room.code).emit("match:countdown", { seconds: remaining });
  const countdown = setInterval(() => {
    remaining--;
    if (remaining > 0) io.to(room.code).emit("match:countdown", { seconds: remaining });
    else {
      clearInterval(countdown);
      io.to(room.code).emit("match:pleasant");
    }
  }, 1000);
  setTimeout(() => {
    if (!rooms.has(room.code) || room.phase !== "countdown") return;
    room.phase = "playing";
    room.startedAt = Date.now();
    room.players.forEach(p => p.startedAt = room.startedAt);
    room.players.forEach(player => {
      const opponent = room.players.find(other => other.id !== player.id);
      io.to(player.id).emit("match:start", {
        settings: room.settings,
        opponentField: opponent.field,
        ownField: player.field
      });
    });
    if (room.settings.mode === "INFINITY") {
      room.timer = setTimeout(() => finishMatch(room, "time"), room.settings.duration * 60000);
    }
    emitRoom(room);
  }, 6000);
}
function finishMatch(room, reason) {
  if (!room || room.phase !== "playing") return;
  room.phase = "finished";
  if (room.timer) clearTimeout(room.timer);
  const results = room.players.map(p => ({
    name: p.name, found: p.found, errors: p.errors,
    elapsedMs: p.finishedAt ? p.finishedAt - p.startedAt : Date.now() - p.startedAt
  }));
  io.to(room.code).emit("match:finished", { reason, results });
  emitRoom(room);
}
io.on("connection", socket => {
  socket.on("match:find", ({ name } = {}, acknowledge = () => {}) => {
    const cleanName = String(name || "Игрок").trim().slice(0,20) || "Игрок";
    const queuedIndex = matchmakingQueue.findIndex(x => x.id !== socket.id && x.connected);
    if (queuedIndex < 0) {
      if (!matchmakingQueue.some(x => x.id === socket.id)) matchmakingQueue.push({id:socket.id,name:cleanName,connected:true});
      socket.emit("match:searching");
      acknowledge({ok:true,status:"waiting",queuePosition:matchmakingQueue.length});
      return;
    }
    const waiting = matchmakingQueue.splice(queuedIndex,1)[0];
    const roomCode = code();
    const settings = cleanSettings({mode:"LIGHT",placement:"AUTO"});
    const room = {code:roomCode,settings,phase:"lobby",players:[
      {id:waiting.id,name:waiting.name,ready:false,field:null,found:0,errors:0},
      {id:socket.id,name:cleanName,ready:false,field:null,found:0,errors:0}
    ]};
    rooms.set(roomCode,room);
    for (const id of [waiting.id,socket.id]) {
      const peer = io.sockets.sockets.get(id);
      if (peer) {peer.join(roomCode);peer.data.roomCode=roomCode;}
    }
    io.to(waiting.id).emit("room:created",{code:roomCode,settings});
    io.to(socket.id).emit("room:joined",{code:roomCode,settings});
    io.to(roomCode).emit("match:found",{code:roomCode});
    acknowledge({ok:true,status:"matched",code:roomCode});
    emitRoom(room);
  });
  socket.on("match:cancel", () => {
    const i=matchmakingQueue.findIndex(x=>x.id===socket.id);
    if(i>=0) matchmakingQueue.splice(i,1);
  });
  socket.on("room:create", ({ name, settings } = {}, acknowledge = () => {}) => {
    const existing = rooms.get(socket.data.roomCode);
    if (existing && existing.phase === "lobby" && existing.players.length === 1 && getPlayer(existing, socket.id)) {
      socket.emit("room:created", { code: existing.code, settings: existing.settings });
      acknowledge({ ok: true, code: existing.code, reused: true });
      return;
    }
    let roomCode; do { roomCode = code(); } while (rooms.has(roomCode));
    const room = { code: roomCode, settings: cleanSettings(settings), phase: "lobby", players: [] };
    room.players.push({ id: socket.id, name: String(name || "Player 1").trim().slice(0, 20) || "Player 1", ready: false, field: null, found: 0, errors: 0 });
    rooms.set(roomCode, room); socket.join(roomCode); socket.data.roomCode = roomCode;
    socket.emit("room:created", { code: roomCode, settings: room.settings }); emitRoom(room); acknowledge({ok:true,code:roomCode});
  });
  socket.on("room:join", ({ code: input, name } = {}, acknowledge = () => {}) => {
    const room = rooms.get(String(input || "").replace(/\\D/g, "").trim());
    if (!room) { acknowledge({ ok: false, error: "notFound" }); return fail(socket, "Комната не найдена. Проверь код."); }
    if (room.players.length >= 2 || room.phase !== "lobby") { acknowledge({ ok: false, error: "full" }); return fail(socket, "Комната уже заполнена или матч начался."); }
    room.players.push({ id: socket.id, name: String(name || "Player 2").trim().slice(0, 20) || "Player 2", ready: false, field: null, found: 0, errors: 0 });
    socket.join(room.code); socket.data.roomCode = room.code;
    socket.emit("room:joined", { code: room.code, settings: room.settings }); emitRoom(room); acknowledge({ ok: true, code: room.code });
  });
  socket.on("room:settings", (settings, acknowledge = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "lobby") { acknowledge({ ok: false, error: "roomUnavailable" }); return; }
    const player = getPlayer(room, socket.id);
    if (!player) { acknowledge({ ok: false, error: "playerNotInRoom" }); return; }
    room.settings = cleanSettings(settings);
    room.players.forEach(p => { p.ready = false; p.field = null; });
    emitRoom(room);
    acknowledge({ ok: true, settings: room.settings });
  });
  socket.on("field:submit", (field, acknowledge = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "lobby") { acknowledge({ ok: false, error: "roomUnavailable" }); return; }
    const p = getPlayer(room, socket.id);
    if (!p) { acknowledge({ ok: false, error: "playerNotInRoom" }); return; }
    const count = MODES[room.settings.mode];
    if (!validField(field, count)) {
      fail(socket, "Игровое поле не прошло проверку.");
      acknowledge({ ok: false, error: "fieldInvalid" });
      return;
    }
    p.field = field.map(({n,x,y,side}) => ({n,x,y,...(side ? {side} : {})}));
    p.ready = false;
    emitRoom(room);
    acknowledge({ ok: true, count });
  });
  socket.on("player:ready", (acknowledge = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "lobby") { acknowledge({ ok: false, error: "roomUnavailable" }); return; }
    if (room.players.length !== 2) { acknowledge({ ok: false, error: "waitOpponent" }); return; }
    const p = getPlayer(room, socket.id);
    if (!p || !p.field) {
      fail(socket, "Сначала подготовь игровое поле.");
      acknowledge({ ok: false, error: "needField" });
      return;
    }
    p.ready = true;
    emitRoom(room);
    acknowledge({ ok: true, waiting: !room.players.every(x => x.ready && x.field) });
    if (room.players.every(x => x.ready && x.field)) startMatch(room);
  });
  socket.on("number:tap", n => {
    const room = rooms.get(socket.data.roomCode); if (!room || room.phase !== "playing") return;
    const p = getPlayer(room, socket.id); if (!p || p.finishedAt) return;
    const max = room.settings.mode === "INFINITY" ? 100 : MODES[room.settings.mode];
    const expected = room.settings.mode === "INFINITY" ? (p.found % 100) + 1 : p.found + 1;
    if (Number(n) !== expected) { p.errors++; socket.emit("number:wrong", { expected }); return; }
    p.found++;
    const nextNumber = room.settings.mode === "INFINITY" ? (p.found % 100) + 1 : p.found + 1;
    socket.emit("number:correct", { found: p.found, next: nextNumber });
    socket.to(room.code).emit("opponent:progress", { found: p.found, next: nextNumber });
    const target = room.settings.mode === "INFINITY" ? Infinity : max;
    if (p.found >= target) {
      p.finishedAt = Date.now();
      socket.emit("player:complete", { elapsedMs: p.finishedAt - p.startedAt });
      if (room.players.every(x => x.finishedAt)) finishMatch(room, "complete");
    }
  });
  socket.on("player:side", side => socket.to(socket.data.roomCode || "").emit("opponent:side", side === "back" ? "back" : "palm"));
  socket.on("chat:message", ({ text } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    const player = room && getPlayer(room, socket.id);
    const message = String(text || "").trim().slice(0, 500);
    if (!room || !player || !message) return;
    io.to(room.code).emit("chat:message", { name: player.name, text: message, at: Date.now() });
  });
  socket.on("voice:note", blob => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !blob || (blob.byteLength || blob.length || 0) > 12 * 1024 * 1024) return;
    socket.to(room.code).emit("voice:note", blob);
  });
  socket.on("rtc:signal", signal => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !signal || typeof signal !== "object") return;
    socket.to(room.code).emit("rtc:signal", signal);
  });
  socket.on("disconnect", () => {
    const qi=matchmakingQueue.findIndex(x=>x.id===socket.id); if(qi>=0) matchmakingQueue.splice(qi,1);
    const room = rooms.get(socket.data.roomCode); if (!room) return;
    room.players = room.players.filter(p => p.id !== socket.id);
    if (!room.players.length) { if (room.timer) clearTimeout(room.timer); rooms.delete(room.code); }
    else { room.phase = "lobby"; room.players[0].ready = false; room.players[0].field = null; io.to(room.code).emit("opponent:left"); emitRoom(room); }
  });
});
const port = process.env.PORT || 3000;
server.listen(port, "0.0.0.0", () => console.log("FIVE server listening on " + port));
