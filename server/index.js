// server/index.js
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Room } = require("./gameState");
const { loadRooms, saveRooms } = require("./persistence");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" }, maxHttpBufferSize: 512e3 });

const PORT = process.env.PORT || 3000;
const CLIENT_DIR = path.join(__dirname, "..", "client");
// PWA (Paquete 4): tipos y cache correctos para manifest, service worker e iconos.
app.get("/manifest.webmanifest", (req, res) => {
  res.type("application/manifest+json");
  res.set("Cache-Control", "public, max-age=3600");
  res.sendFile(path.join(CLIENT_DIR, "manifest.webmanifest"));
});
app.get("/sw.js", (req, res) => {
  res.type("application/javascript");
  res.set("Cache-Control", "no-cache");
  res.set("Service-Worker-Allowed", "/");
  res.sendFile(path.join(CLIENT_DIR, "sw.js"));
});
app.use("/icons", express.static(path.join(CLIENT_DIR, "icons"), {
  maxAge: "30d", immutable: true,
  setHeaders: (res) => res.type("image/png"),
}));
app.use(express.static(CLIENT_DIR));

// Paquete 6: salas restauradas del disco (si el proceso se reinicio).
const rooms = loadRooms();
let persistTimer = null;
function persistSoon(room) {
  if (room) room.updatedAt = Date.now();
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    try { saveRooms(rooms); } catch (e) { console.warn("No se pudieron guardar las salas:", e.message); }
  }, 150);
}
function persistNow() {
  clearTimeout(persistTimer);
  try { saveRooms(rooms); } catch (e) { console.warn("No se pudieron guardar las salas:", e.message); }
}
process.on("SIGTERM", () => { persistNow(); process.exit(0); });
process.on("SIGINT", () => { persistNow(); process.exit(0); });

const MAX_PLAYERS = 20;

// Temporizadores por preset (segundos). "normal" = los valores de siempre.
const TIMER_PRESETS = {
  rapida: { start: 10, night: 25, day: 45, voting: 15, announcement: 3 },
  normal: { start: 20, night: 45, day: 90, voting: 30, announcement: 4 },
  lenta: { start: 30, night: 75, day: 150, voting: 45, announcement: 5 },
};
// HL_TIMER_SCALE solo para pruebas locales (acorta todas las fases).
const TIMER_SCALE = parseFloat(process.env.HL_TIMER_SCALE) || 1;
function durations(room) {
  const preset = TIMER_PRESETS[room.timerPreset] || TIMER_PRESETS.normal;
  const out = {};
  for (const [k, v] of Object.entries(preset)) out[k] = Math.round(v * 1000 * TIMER_SCALE);
  out.startSeconds = preset.start;
  return out;
}

// Reconexion: ventana de gracia para volver con tu token tras desconectarte.
const RECONNECT_GRACE_MS = parseInt(process.env.HL_RECONNECT_GRACE_MS, 10) || 15 * 60 * 1000;
// Si el host se desconecta en lobby, tras esta espera otro humano hereda el host.
const HOST_GRACE_MS = parseInt(process.env.HL_HOST_GRACE_MS, 10) || 30 * 1000;
// Margen tras la ultima accion/voto antes de avanzar de fase (permite cambiar).
const EARLY_ADVANCE_DELAY_MS = parseInt(process.env.HL_EARLY_ADVANCE_MS, 10) || 1500;

function newPlayerId() { return crypto.randomUUID(); }
function newToken() { return crypto.randomBytes(32).toString("hex"); }
function hashToken(token) { return crypto.createHash("sha256").update(String(token)).digest("hex"); }
function tokenMatches(player, token) {
  if (!player.tokenHash || typeof token !== "string") return false;
  const a = Buffer.from(player.tokenHash);
  const b = Buffer.from(hashToken(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function issueSession(room, player) {
  const token = newToken();
  player.tokenHash = hashToken(token);
  return { code: room.code, playerId: player.id, token };
}
// --- Paquete 6: contrasena de sala (scrypt con sal, nunca en claro) ---
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 32).toString("hex");
  return salt + ":" + hash;
}
function passwordMatches(room, password) {
  if (!room.passwordHash) return true;
  if (typeof password !== "string" || !password) return false;
  const [salt, expected] = room.passwordHash.split(":");
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(password, salt, 32);
  const wanted = Buffer.from(expected, "hex");
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}
function validPassword(password) {
  return typeof password === "string" && password.length >= 4 && password.length <= 64;
}
// --- Paquete 6: silencio de moderacion ---
function mutedInfo(room, playerId) {
  const entry = room.mutedPlayers && room.mutedPlayers[playerId];
  if (!entry) return null;
  if (entry.until && Date.now() >= entry.until) {
    delete room.mutedPlayers[playerId];
    return null;
  }
  return entry;
}
function chatBlockedByMute(socket, room, player) {
  const mute = mutedInfo(room, player.id);
  if (!mute) return false;
  io.to(socket.id).emit("chat_rejected", {
    message: mute.until
      ? `Estas silenciado hasta las ${new Date(mute.until).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })}.`
      : "Estas silenciado por el anfitrion.",
    mutedUntil: mute.until || null,
  });
  return true;
}
// --- Paquete 6: lista de salas publicas en espera ---
function publicRoomsList() {
  return Object.values(rooms)
    .filter((room) => room.isPublic && room.phase === "lobby")
    .map((room) => ({
      code: room.code,
      players: room.playerList().length,
      maxPlayers: MAX_PLAYERS,
      mode: room.effectiveMode(),
      timerPreset: room.timerPreset,
      hasPassword: !!room.passwordHash,
    }))
    .sort((a, b) => b.players - a.players);
}
function broadcastPublicRooms() {
  io.emit("public_rooms", { rooms: publicRoomsList() });
}
// --- Paquete 6: historial de la partida ---
function recordHistory(room, type, text, extra) {
  room.history = room.history || [];
  room.history.push({
    ts: Date.now(), type, text,
    day: room.dayNumber || 0, night: room.nightCount || 0,
    ...(extra || {}),
  });
  if (room.history.length > 300) room.history.splice(0, room.history.length - 300);
}
function finalRoles(room) {
  return room.playerList().map((p) => ({
    playerId: p.id, name: p.name, role: p.role ? p.role.name : "?",
    roleId: p.role ? p.role.id : null, team: p.role ? p.role.team : "good",
    isLover: room.isLover(p.id), isBot: !!p.isBot, alive: !!p.alive,
  }));
}
function gameHistoryPayload(room) {
  const nameOf = (id) => (room.players[id] ? room.players[id].name : "?");
  return {
    gameId: room.gameId,
    winner: room.winner || null,
    mvp: room.mvp || null,
    roles: finalRoles(room),
    lovers: (room.lovePairs || []).map((pair) => pair.map(nameOf)),
    events: room.history || [],
    votes: (room.publicVoteHistory || []).map((round) => ({
      day: round.day, round: round.round, annulled: !!round.annulled,
      votes: Object.entries(round.votes || {}).map(([voterId, targetId]) => ({
        voter: nameOf(voterId), target: nameOf(targetId),
      })),
      counts: Object.entries(round.counts || {}).map(([targetId, count]) => ({
        target: nameOf(targetId), count,
      })),
    })),
  };
}
function gameOverPayload(room) {
  return {
    winner: room.winner, gameId: room.gameId, mvp: room.mvp || null,
    roles: finalRoles(room), history: gameHistoryPayload(room),
  };
}
function getPlayer(socket, code) {
  const room = rooms[(code || socket.data.code || "").toUpperCase()];
  if (!room || !socket.data.playerId) return { room: null, player: null };
  return { room, player: room.players[socket.data.playerId] || null };
}
function isHost(room, player) { return !!player && room.hostId === player.id; }
function isWolfRole(role) {
  return role && ["werewolf", "alpha_wolf", "white_wolf"].includes(role.id);
}
function rolePayload(room, p) {
  const partnerId = room.getLoverPartner(p.id);
  return {
    role: p.role.id, roleName: p.role.name, team: p.role.team,
    description: p.role.description, hasDayActionOnce: !!p.role.hasDayActionOnce,
    isLover: !!partnerId,
    loverPartnerName: partnerId && room.players[partnerId] ? room.players[partnerId].name : null,
    isEnchanted: room.enchantedIds.has(p.id),
  };
}
function broadcastRoomSettings(room) {
  io.to(room.code).emit("room_settings", {
    timerPreset: room.timerPreset, hostId: room.hostId,
    gameMode: room.gameMode, effectiveMode: room.effectiveMode(),
    customRoles: room.customRoles,
    isPublic: !!room.isPublic, hasPassword: !!room.passwordHash,
  });
  broadcastPublicRooms();
  persistSoon(room);
}
function broadcastComposition(room) {
  io.to(room.code).emit("composition_update", { composition: room.compositionSummary() });
  persistSoon(room);
}
function addScore(room, playerId, points) {
  if (!playerId) return;
  room.scoreboard[playerId] = (room.scoreboard[playerId] || 0) + points;
}
function normalizeText(text) {
  return String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}
function recordPublicAccusation(room, author, text) {
  const clean = normalizeText(text);
  const trust = /(no es (un )?lobo|es bueno|es inocente|confio en)/.test(clean);
  const accuse = /(lobo|sospech|culpable|es malo|vota|votar|linch|seguro que es)/.test(clean);
  if (!trust && !accuse) return;
  room.alivePlayers().forEach((target) => {
    if (target.id === author.id) return;
    if (clean.includes(normalizeText(target.name))) {
      room.publicAccusations.push({ authorId: author.id, targetId: target.id, kind: trust ? "trust" : "accuse", ts: Date.now() });
    }
  });
  if (room.publicAccusations.length > 100) room.publicAccusations.splice(0, room.publicAccusations.length - 100);
}
function closeRoom(room) {
  clearTimeout(room.phaseTimer);
  clearTimeout(room.cleanupTimer);
  clearTimeout(room.hostMigrationTimer);
  clearTimeout(room.earlyAdvanceTimer);
  io.to(room.code).emit("room_closed", {});
  delete rooms[room.code];
  broadcastPublicRooms();
  persistSoon();
}
function scheduleCleanup(room) {
  clearTimeout(room.cleanupTimer);
  const audience = room.connectedHumans().length + Object.keys(room.spectators).length;
  if (audience > 0) return;
  room.cleanupTimer = setTimeout(() => {
    const still = room.connectedHumans().length + Object.keys(room.spectators).length;
    if (still === 0 && rooms[room.code] === room) closeRoom(room);
  }, RECONNECT_GRACE_MS);
}
function migrateHost(room) {
  const humans = room.humanPlayers();
  if (humans.length === 0) return;
  const next = humans.find((p) => p.connected) || humans[0];
  if (next.id === room.hostId) return;
  room.hostId = next.id;
  broadcastRoomSettings(room);
  broadcastPlayerList(room);
  sendSystemMessage(room, `👑 ${next.name} es ahora el anfitrion de la sala.`);
}
function scheduleHostMigration(room) {
  clearTimeout(room.hostMigrationTimer);
  room.hostMigrationTimer = setTimeout(() => {
    const host = room.players[room.hostId];
    if (!host || !host.connected) migrateHost(room);
  }, HOST_GRACE_MS);
}

// --- Validacion de datos de jugador (anti-trampa / anti-XSS) ---
function sanitizeName(name) {
  const clean = String(name || "").replace(/[<>&"'`\u0000-\u001f]/g, "").trim().replace(/\s+/g, " ").slice(0, 24);
  return clean || "Jugador";
}

function sanitizeChatText(text) {
  if (typeof text !== "string") return null;
  const clean = text.trim().slice(0, 300);
  return clean || null;
}

function sanitizeAvatar(avatar) {
  if (typeof avatar !== "string") return null;
  if (avatar.length > 200000) return null;
  if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar)) return null;
  return avatar;
}

// Ritmo de chat por socket: maximo 10 mensajes cada 10 segundos.
function chatRateOk(socket) {
  const now = Date.now();
  socket.data.chatTimes = (socket.data.chatTimes || []).filter((t) => now - t < 10000);
  if (socket.data.chatTimes.length >= 10) return false;
  socket.data.chatTimes.push(now);
  return true;
}

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do {
    code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  } while (rooms[code]);
  return code;
}

// Paquete 7: cada cliente solo recibe los roles que puede saber de verdad:
// muertos (rol anunciado), revelaciones publicas, su propio rol y, si es del
// bando malo, los roles de su manada (ya comparten chat de manada). El amante
// se marca con corazon pero su rol NO se revela: solo se conoce su nombre.
function revealedRoleFor(room, viewer, p) {
  if (!p.role) return null;
  const pub = !p.alive || (room.knownGoodRoles && room.knownGoodRoles[p.id]) ||
    (room.knownEvilIds && room.knownEvilIds.has(p.id));
  const mine = viewer && viewer.id === p.id;
  const pack = viewer && viewer.role && viewer.role.team === "evil" && p.role.team === "evil";
  if (!pub && !mine && !pack) return null;
  return { id: p.role.id, name: p.role.name, team: p.role.team };
}
function publicPlayerList(room, viewer) {
  return room.playerList().map((p) => ({
    id: p.id, name: p.name, alive: p.alive, avatar: p.avatar, isBot: p.isBot,
    connected: p.isBot ? true : !!p.connected, isHost: room.hostId === p.id,
    // El rol del muerto se anuncia (decision de Keiri): se muestra en su ficha gris.
    deadRoleName: !p.alive && p.role ? p.role.name : null,
    revealedRole: revealedRoleFor(room, viewer || null, p),
    isLoverPartner: !!(viewer && room.getLoverPartner(viewer.id) === p.id),
    muted: !!mutedInfo(room, p.id),
    expelled: !!p.expelled,
  }));
}

function broadcastPlayerList(room) {
  // Lista personalizada por cliente (roles revelados segun quien mira).
  room.playerList().forEach((p) => {
    if (p.socketId) io.to(p.socketId).emit("player_list", publicPlayerList(room, p));
  });
  Object.values(room.spectators || {}).forEach((spec) => {
    io.to(spec.id).emit("player_list", publicPlayerList(room, null));
  });
  broadcastPublicRooms();
  persistSoon(room);
}

function sendSystemMessage(room, text) {
  const msg = { author: "Sistema", text, ts: Date.now() };
  room.chatLog.push(msg);
  if (room.chatLog.length > 200) room.chatLog.splice(0, room.chatLog.length - 200);
  io.to(room.code).emit("chat_message", msg);
  persistSoon(room);
}

// --- Paquete 8: anuncios de evento a pantalla completa ---
// El chat/historial sigue guardando el texto de siempre; esto es la
// presentacion grande y estructurada. Cada anuncio lleva id unico para que
// el cliente lo ponga en cola una sola vez, y solo contiene informacion que
// su destinatario puede saber (publica, o privada si va a un jugador).
function announcementCard(player, cause) {
  if (!player) return null;
  return {
    playerId: player.id, name: player.name,
    roleId: player.role ? player.role.id : null,
    roleName: player.role ? player.role.name : "Sin rol",
    team: player.role ? player.role.team : "good",
    cause: cause || null,
  };
}
function emitEventAnnouncement(room, event, options) {
  const opts = options || {};
  room.eventSeq = (room.eventSeq || 0) + 1;
  const base = {
    id: `${room.gameId || room.code}:${room.eventSeq}`,
    seq: room.eventSeq, ts: Date.now(), dayNumber: room.dayNumber || 0,
    nightCount: room.nightCount || 0, ...event,
  };
  const payloadFor = (viewer) => ({
    ...base,
    subtitle: opts.subtitleFor ? opts.subtitleFor(viewer) : base.subtitle,
  });
  if (opts.onlyPlayerIds) {
    opts.onlyPlayerIds.forEach((pid) => {
      const target = room.players[pid];
      if (target && target.socketId) io.to(target.socketId).emit("event_announcement", payloadFor(target));
    });
    return base;
  }
  // Publico: se guarda solo el ultimo para reconexion/espectador reciente,
  // sin reproducir avalanchas de anuncios viejos.
  room.lastEventAnnouncement = { ...base };
  room.playerList().forEach((player) => {
    if (player.socketId) io.to(player.socketId).emit("event_announcement", payloadFor(player));
  });
  Object.values(room.spectators || {}).forEach((spec) => {
    io.to(spec.id).emit("event_announcement", payloadFor(null));
  });
  persistSoon(room);
  return base;
}
function phaseSubtitle(room, viewer, phase) {
  if (!viewer) return "Mira la mesa: las cartas tapadas guardan su secreto.";
  if (!viewer.alive) return "Estás muerto: mira en silencio cómo sigue el pueblo.";
  if (phase === "night") {
    return canActAtNight(room, viewer)
      ? "Te toca actuar esta noche. Al cerrarse el aviso, toca una carta."
      : "Duerme… y escucha. Tu carta sigue tapada para los demás.";
  }
  if (phase === "voting") return "Te toca votar. Al cerrarse el aviso, toca la carta de tu sospechoso.";
  if (phase === "day") return "Debate con el pueblo y busca al lobo antes de votar.";
  return "";
}

function sendWolfChatMessage(room, author, text, authorId) {
  const msg = { author, text, ts: Date.now(), wolfOnly: true, authorId: authorId || null };
  room.wolfChatLog.push(msg);
  if (room.wolfChatLog.length > 200) room.wolfChatLog.splice(0, room.wolfChatLog.length - 200);
  room.wolvesAlive().forEach((w) => {
    if (w.socketId) io.to(w.socketId).emit("chat_message", msg);
  });
}

function sendLoverChatMessage(room, authorId, author, text) {
  const partnerId = room.getLoverPartner(authorId);
  if (!partnerId) return;
  const msg = { author, text, ts: Date.now(), loverOnly: true, authorId };
  room.loverChatLog.push(msg);
  if (room.loverChatLog.length > 200) room.loverChatLog.splice(0, room.loverChatLog.length - 200);
  [authorId, partnerId].forEach((pid) => {
    const p = room.players[pid];
    if (p && p.socketId) io.to(p.socketId).emit("chat_message", msg);
  });
}

function broadcastWolfVoteTally(room) {
  const tally = {};
  Object.entries(room.nightState.wolfVotes || {}).forEach(([voterId, targetId]) => {
    tally[targetId] = (tally[targetId] || 0) + 1;
  });
  room.wolvesAlive().forEach((w) => {
    if (w.socketId) io.to(w.socketId).emit("wolf_vote_tally", { tally });
  });
}

function getDayActionTargets(room, role, actorId) {
  // Sin filtrar por bando: la lista no debe revelar quien es bueno o malo.
  // El bando valido se comprueba en servidor al confirmar (validateDayTarget).
  return room.alivePlayers()
    .filter((p) => p.id !== actorId)
    .map((p) => ({ id: p.id, name: p.name }));
}

function validateDayTarget(room, player, targetId) {
  const target = room.players[targetId];
  if (!target || !target.alive || targetId === player.id) return false;
  if (player.role.id === "witch") return target.role.team === "good";
  if (player.role.id === "wolf_shaman") return target.role.team === "evil";
  return true;
}

function validateNightTarget(room, player, targetId) {
  const role = player.role;
  if (typeof targetId !== "string") return false;
  if (role.id === "necromancer") {
    const dead = room.deadPlayers[targetId];
    return !!dead && dead.role.team === "good";
  }
  const target = room.players[targetId];
  if (!target || !target.alive) return false;
  if (targetId === player.id && !["doctor", "druid", "cupid"].includes(role.id)) return false;
  if (role.id === "piper" && room.enchantedIds.has(targetId)) return false;
  if (isWolfRole(role)) {
    if (target.role.team !== "good") return false;
    if (target.role.id === "king" && room.isKingImmuneAtNight()) return false;
  }
  return true;
}
// Segundo objetivo de Cupido/Flautista/Lobo blanco.
function validateSecondNightTarget(room, player, firstTargetId, targetId) {
  const role = player.role;
  const target = room.players[targetId];
  if (!target || !target.alive || targetId === firstTargetId) return false;
  if (role.id === "cupid") return true; // puede incluirse a si mismo en uno de los dos
  if (role.id === "piper") return targetId !== player.id && !room.enchantedIds.has(targetId);
  if (role.id === "white_wolf") return targetId !== player.id && target.role.team === "evil";
  return false;
}
function whiteWolfCanKill(room, player) {
  return player.role.id === "white_wolf" && room.nightCount % 2 === 0 &&
    room.alivePlayers().some((p) => p.id !== player.id && p.role.team === "evil");
}
function canActAtNight(room, player) {
  const role = player.role;
  if (!role || !player.alive) return false;
  if (!role.hasNightAction && !role.hasNightActionOnce) return false;
  if (role.hasNightActionOnce && room.usedOnceAbilities.has(player.id)) return false;
  if (role.firstNightOnly && room.nightCount !== 1) return false;
  if (room.nightState.goodActionsBlocked && role.team === "good") return false;
  return true;
}

function sendDayActionRequests(room) {
  room.alivePlayers().filter((p) => !p.isBot).forEach((player) => {
    const role = player.role;
    if (!role.hasDayActionOnce) return;
    if (room.usedOnceAbilities.has(player.id)) return;

    const targets = getDayActionTargets(room, role, player.id);
    io.to(player.socketId).emit("day_action_request", {
      role: role.id,
      roleName: role.name,
      targets,
    });
  });
}

// --- Bots con sospechas (solo informacion publica o la suya propia) ---
// Publica: votos anteriores y actuales, acusaciones/defensas en el chat,
// roles ya anunciados al morir y revelaciones publicas (Bruja/Princesa/
// Caballero/Licantropo transformado). Propia: su bando si es malo, su pareja
// de Amantes y lo que el propio bot investigo (Vidente/Mistico/Bardo).
// Nunca mira el rol oculto de otro jugador para decidir su voto.
function botMemory(room, bot) {
  return room.botMemory[bot.id] || (room.botMemory[bot.id] = { knownEvil: {}, knownGood: {} });
}
function rememberBotResult(room, bot, result) {
  if (!result || !result.targetId) return;
  const mem = botMemory(room, bot);
  if (result.type === "seer_result" || result.type === "little_girl_result") {
    if (result.alignment === "malo") mem.knownEvil[result.targetId] = true;
    else mem.knownGood[result.targetId] = true;
  }
  if (result.type === "mystic_reveal" || result.type === "bard_exchange") {
    const { ROLES } = require("./roles");
    const role = Object.values(ROLES).find((r) => r.name === result.roleName || r.name === result.targetRoleName);
    if (role) {
      if (role.team === "evil") mem.knownEvil[result.targetId] = true;
      else mem.knownGood[result.targetId] = true;
    }
  }
}
function suspicionScores(room, bot, candidates) {
  const mem = botMemory(room, bot);
  const partnerId = room.getLoverPartner(bot.id);
  const scores = {};
  candidates.forEach((c) => { scores[c.id] = Math.random() * 0.6; });
  const add = (id, pts) => { if (id in scores) scores[id] += pts; };

  candidates.forEach((c) => {
    if (room.knownEvilIds.has(c.id) || mem.knownEvil[c.id]) add(c.id, 9);
    if (room.knownGoodIds.has(c.id) || mem.knownGood[c.id]) add(c.id, -9);
    if (c.id === partnerId) add(c.id, -50);
    if (bot.role.team === "evil" && c.role && c.role.team === "evil") add(c.id, -50);
  });
  // Acusaciones y defensas publicas en el chat.
  room.publicAccusations.forEach((a) => {
    if (a.kind === "accuse") {
      add(a.targetId, 1.6);
      if (bot.role.team === "evil" && room.players[a.targetId] && room.players[a.targetId].role.team === "evil") add(a.authorId, 2.5);
    } else add(a.targetId, -1.6);
  });
  // Votos de rondas anteriores: votar a un bueno ya anunciado genera
  // sospecha; votar a un malo ya anunciado genera confianza (y los malos
  // quieren quitarse de en medio a quien acerto).
  room.publicVoteHistory.forEach((round) => {
    Object.entries(round.votes).forEach(([voterId, targetId]) => {
      const target = room.players[targetId];
      if (!target || target.alive) return;
      if (target.role.team === "good") add(voterId, 2);
      else add(voterId, bot.role.team === "evil" ? 3 : -2.5);
    });
  });
  // Seguir un poco la corriente de la votacion actual, sin pasarse.
  const tally = {};
  Object.values(room.votes).forEach((t) => { tally[t] = (tally[t] || 0) + 1; });
  Object.entries(tally).forEach(([id, n]) => add(id, Math.min(1.5, n * 0.35)));
  return scores;
}
function pickByScore(candidates, scores) {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => (scores[b.id] || 0) - (scores[a.id] || 0));
  const top = sorted.slice(0, Math.min(3, sorted.length));
  const weights = top.map((c) => Math.exp(Math.max(-6, Math.min(6, (scores[c.id] || 0) - (scores[top[0].id] || 0))) / 0.9));
  let roll = Math.random() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < top.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return top[i].id;
  }
  return top[0].id;
}
function botVoteTarget(room, bot) {
  let candidates = room.alivePlayers().filter((p) => p.id !== bot.id);
  if (room.voteRound === 2 && room.runoffCandidateIds) {
    candidates = candidates.filter((p) => room.runoffCandidateIds.includes(p.id));
  }
  if (candidates.length === 0) return null;
  const scores = suspicionScores(room, bot, candidates);
  if (bot.role.team === "evil") {
    // El malo no vota a su manada y prefiere a quien ya se sabe bueno
    // (sobre todo si su rol poderoso se revelo) o a quien acerto antes.
    candidates.forEach((c) => {
      if (room.knownGoodIds.has(c.id)) scores[c.id] += 14;
      if (room.knownGoodRoles[c.id]) scores[c.id] += 3;
    });
  }
  if (bot.role.id === "jester") {
    // El Bufon quiere lio: se suma al candidato con mas votos.
    const tally = {};
    Object.values(room.votes).forEach((t) => { tally[t] = (tally[t] || 0) + 1; });
    candidates.forEach((c) => { scores[c.id] += (tally[c.id] || 0) * 1.5; });
  }
  return pickByScore(candidates, scores);
}

function botChooseNightTarget(room, bot) {
  const role = bot.role;
  let candidates = room.alivePlayers().filter((p) => p.id !== bot.id || ["doctor", "druid"].includes(role.id));

  if (role.id === "necromancer") {
    // Los roles de los muertos se anuncian: puede elegir al bueno mas util.
    candidates = Object.values(room.deadPlayers).filter((p) => p.role.team === "good");
    if (candidates.length === 0) return null;
    const power = { seer: 5, doctor: 5, hunter: 3, mayor: 3, assassin: 3, mystic: 3 };
    return [...candidates].sort((a, b) => (power[b.role.id] || 0) - (power[a.role.id] || 0))[0].id;
  }
  if (role.team === "evil" && isWolfRole(role)) {
    candidates = candidates.filter((p) => validateNightTarget(room, bot, p.id));
    if (candidates.length === 0) return null;
    const scores = suspicionScores(room, bot, candidates);
    candidates.forEach((c) => {
      if (room.knownGoodIds.has(c.id)) scores[c.id] += 14;
      if (room.knownGoodRoles[c.id]) scores[c.id] += 4;
    });
    return pickByScore(candidates, scores);
  }
  candidates = candidates.filter((p) => validateNightTarget(room, bot, p.id));
  if (candidates.length === 0) return null;
  const scores = suspicionScores(room, bot, candidates);
  if (role.id === "doctor") {
    // Protege a quien se sabe bueno; si no, a si mismo o a quien mas votos
    // recibio (probable objetivo), nunca a un sospechoso claro.
    candidates.forEach((c) => {
      scores[c.id] = -scores[c.id];
      if (room.knownGoodIds.has(c.id)) scores[c.id] += 12;
      if (c.id === bot.id) scores[c.id] += 2;
    });
    return pickByScore(candidates, scores);
  }
  if (["seer", "mystic", "bard", "assassin", "thief", "nightmare", "vampire", "little_girl", "raven"].includes(role.id)) {
    const mem = botMemory(room, bot);
    candidates.forEach((c) => {
      if (mem.knownEvil[c.id] || mem.knownGood[c.id]) scores[c.id] -= 6;
    });
    return pickByScore(candidates, scores);
  }
  return candidates[Math.floor(Math.random() * candidates.length)].id;
}

// Registra la intencion nocturna de un jugador (humano o bot). No aplica
// efectos todavia: se resuelven por fases al amanecer (bloqueos ->
// protecciones -> investigaciones -> muertes -> efectos), asi un bloqueo
// que llega tarde sigue bloqueando. Cupido/Flautista/Lobo blanco eligen dos
// objetivos seguidos; devuelve needsSecond con la peticion del segundo.
function registerNightIntent(room, player, targetId) {
  const ns = room.nightState;
  ns.intents = ns.intents || {};
  ns.partialActions = ns.partialActions || {};
  ns.actedPlayerIds = ns.actedPlayerIds || new Set();
  const role = player.role;

  const partial = ns.partialActions[player.id];
  if (partial) {
    if (!validateSecondNightTarget(room, player, partial.firstTargetId, targetId)) return { ok: false };
    ns.intents[player.id] = { roleId: role.id, targetId: partial.firstTargetId, secondTargetId: targetId };
    delete ns.partialActions[player.id];
    ns.actedPlayerIds.add(player.id);
    return { ok: true, complete: true };
  }
  if (ns.actedPlayerIds.has(player.id) && !isWolfRole(role)) return { ok: false };
  if (!validateNightTarget(room, player, targetId)) return { ok: false };

  if (isWolfRole(role)) {
    ns.wolfVotes[player.id] = targetId; // voto de manada visible en vivo
    broadcastWolfVoteTally(room);
  }
  const needsSecond =
    role.id === "cupid" ||
    (role.id === "piper" && room.alivePlayers().some((p) =>
      p.id !== player.id && p.id !== targetId && !room.enchantedIds.has(p.id))) ||
    (role.id === "white_wolf" && whiteWolfCanKill(room, player));
  if (needsSecond) {
    ns.partialActions[player.id] = { firstTargetId: targetId };
    return { ok: true, complete: false, needsSecond: true };
  }
  ns.intents[player.id] = { roleId: role.id, targetId };
  ns.actedPlayerIds.add(player.id);
  return { ok: true, complete: true };
}

function botSecondNightTarget(room, bot, firstTargetId) {
  const role = bot.role;
  let candidates = room.alivePlayers().filter((p) =>
    validateSecondNightTarget(room, bot, firstTargetId, p.id));
  if (candidates.length === 0) return null;
  if (role.id === "white_wolf") {
    // Elimina al companero malo mas sospechoso para el pueblo.
    const scores = suspicionScores(room, bot, candidates);
    return pickByScore(candidates, scores);
  }
  if (role.id === "cupid") {
    // Enamora a dos al azar (a veces incluyendose).
    return candidates[Math.floor(Math.random() * candidates.length)].id;
  }
  return candidates[Math.floor(Math.random() * candidates.length)].id;
}

function runBotNightActions(room) {
  room.botsAlive().forEach((bot) => {
    if (!canActAtNight(room, bot)) return;
    const targetId = botChooseNightTarget(room, bot);
    if (!targetId) return;
    const res = registerNightIntent(room, bot, targetId);
    if (res.ok && res.needsSecond) {
      const secondId = botSecondNightTarget(room, bot, targetId);
      if (secondId) registerNightIntent(room, bot, secondId);
      else {
        // Sin segundo objetivo valido: la primera eleccion cuenta sola
        // (Flautista encanta a uno; Cupido sin pareja no crea vinculo).
        const ns = room.nightState;
        ns.intents[bot.id] = { roleId: bot.role.id, targetId };
        delete ns.partialActions[bot.id];
        ns.actedPlayerIds.add(bot.id);
      }
    }
  });
}

function runBotDayActions(room) {
  room.botsAlive().forEach((bot) => {
    const role = bot.role;
    if (!role.hasDayActionOnce) return;
    if (room.usedOnceAbilities.has(bot.id)) return;
    if (room.botDayAttemptDay[bot.id] === room.dayNumber) return;
    room.botDayAttemptDay[bot.id] = room.dayNumber;

    const all = getDayActionTargets(room, role, bot.id)
      .map((t) => room.players[t.id]).filter(Boolean);
    if (all.length === 0) return;
    let targetId = null;
    if (role.id === "witch") {
      // Elige a quien cree bueno con la informacion publica; si se equivoca,
      // el servidor lo rechaza y no reintenta ese dia (no pesca informacion).
      const scores = suspicionScores(room, bot, all);
      all.forEach((c) => { scores[c.id] = -scores[c.id]; if (room.knownGoodIds.has(c.id)) scores[c.id] -= 20; });
      targetId = pickByScore(all, scores);
    } else if (role.id === "wolf_shaman") {
      // Protege al companero malo mas sospechoso/votado (conoce a su manada).
      const mates = all.filter((c) => c.role.team === "evil");
      if (mates.length === 0) return;
      const scores = suspicionScores(room, bot, mates);
      targetId = pickByScore(mates, scores);
    }
    if (!targetId || !validateDayTarget(room, bot, targetId)) return;

    const result = role.resolveDayAction ? role.resolveDayAction(room, bot.id, targetId) : null;
    if (!result) return;
    room.usedOnceAbilities.add(bot.id);

    if (result.type === "witch_reveal") {
      room.knownGoodIds.add(targetId);
      room.knownGoodRoles[targetId] = room.players[targetId].role.id;
      addScore(room, bot.id, 1);
      sendSystemMessage(room, `🧙 La Bruja revela que ${result.targetName} es ${result.roleName}.`);
    emitEventAnnouncement(room, {
      kind: "reveal", icon: "🧙", kicker: "Revelación pública",
      title: `${result.targetName} es ${result.roleName}`,
      subtitle: "La Bruja ha revelado su carta frente a todo el pueblo.",
      cards: [announcementCard(room.players[targetId], "Carta revelada por la Bruja")],
      durationMs: 3400, minMs: 900, sound: "turn", vibrate: true,
    });
      emitEventAnnouncement(room, {
        kind: "reveal", icon: "🧙", kicker: "Revelación pública",
        title: `${result.targetName} es ${result.roleName}`,
        subtitle: "La Bruja ha revelado su carta frente a todo el pueblo.",
        cards: [announcementCard(room.players[targetId], "Carta revelada por la Bruja")],
        durationMs: 3400, minMs: 900, sound: "turn", vibrate: true,
      });
    }
    if (result.type === "wolf_shaman_protect") {
      room.dayState.protectedBy = bot.id;
      sendSystemMessage(room, "El Chamán Lobo ha protegido a alguien del linchamiento de hoy.");
    emitEventAnnouncement(room, {
      kind: "protection", icon: "🪶", kicker: "Protección oculta",
      title: "Alguien está protegido",
      subtitle: "El Chamán Lobo ha protegido a un jugador del linchamiento de hoy. No se sabe a quién.",
      durationMs: 2800, minMs: 800, sound: "turn",
    });
      emitEventAnnouncement(room, {
        kind: "protection", icon: "🪶", kicker: "Protección oculta",
        title: "Alguien está protegido",
        subtitle: "El Chamán Lobo ha protegido a un jugador del linchamiento de hoy. No se sabe a quién.",
        durationMs: 2800, minMs: 800, sound: "turn",
      });
    }
  });
}

function runBotVotes(room) {
  room.botsAlive().forEach((bot) => {
    const targetId = botVoteTarget(room, bot);
    if (targetId) registerVote(room, bot.id, targetId);
  });
}

function registerVote(room, voterId, targetId) {
  const voter = room.players[voterId];
  const targetPlayer = room.players[targetId];
  if (!voter || !voter.alive) return false;
  if (!targetPlayer || !targetPlayer.alive || targetId === voterId) return false;
  if (room.voteRound === 2 && room.runoffCandidateIds && !room.runoffCandidateIds.includes(targetId)) return false;
  room.votes[voterId] = targetId;

  const target = room.players[targetId];
  if (target) {
    sendSystemMessage(room, `🗳️ ${voter.name} vota por ${target.name}.`);
  }

  broadcastVoteTally(room);
  persistSoon(room);
  checkEarlyAdvanceVoting(room);
  return true;
}

function broadcastVoteTally(room) {
  const tally = {};
  const detail = [];

  Object.entries(room.votes).forEach(([voterId, targetId]) => {
    tally[targetId] = (tally[targetId] || 0) + 1;
    const voter = room.players[voterId];
    const target = room.players[targetId];
    if (voter && target) {
      detail.push({ voterId, voterName: voter.name, targetId, targetName: target.name });
    }
  });

  // Marca del Cuervo: +2 votos visibles en el recuento de hoy.
  if (room.ravenMarkId && room.players[room.ravenMarkId] && room.players[room.ravenMarkId].alive) {
    tally[room.ravenMarkId] = (tally[room.ravenMarkId] || 0) + 2;
  }
  const pending = room.alivePlayers()
    .filter((p) => !room.votes[p.id])
    .map((p) => ({ id: p.id, name: p.name }));
  io.to(room.code).emit("vote_tally", {
    tally, detail, pending, ravenMarkId: room.ravenMarkId,
    round: room.voteRound || 1,
    candidateIds: room.voteRound === 2 ? room.runoffCandidateIds : null,
  });
}

// --- Avance anticipado de fase ---
// Letra pequena: que la fase avance en cuanto todos actuan puede dar una pista
// de que ya no quedaba nadie por actuar; a cambio no se espera al temporizador.
function scheduleEarlyAdvance(room, fn) {
  clearTimeout(room.earlyAdvanceTimer);
  room.earlyAdvanceTimer = setTimeout(() => {
    clearTimeout(room.phaseTimer);
    fn(room);
  }, EARLY_ADVANCE_DELAY_MS);
}
function hasValidNightTarget(room, player) {
  if (player.role.id === "cupid") return room.alivePlayers().length >= 2;
  if (player.role.id === "piper") {
    return room.alivePlayers().some((p) => p.id !== player.id && !room.enchantedIds.has(p.id));
  }
  const candidates = player.role.id === "necromancer"
    ? Object.keys(room.deadPlayers)
    : room.alivePlayers().map((p) => p.id);
  return candidates.some((id) => validateNightTarget(room, player, id));
}
function expectedNightActors(room) {
  return room.alivePlayers().filter((p) =>
    canActAtNight(room, p) && hasValidNightTarget(room, p));
}
function checkEarlyAdvanceNight(room) {
  if (room.phase !== "night" || room._resolving) return;
  const acted = room.nightState.actedPlayerIds || new Set();
  const expected = expectedNightActors(room);
  if (expected.every((p) => acted.has(p.id))) {
    scheduleEarlyAdvance(room, resolveNight);
  }
}
function checkEarlyAdvanceVoting(room) {
  if (room.phase !== "voting" || room._resolving) return;
  const alive = room.alivePlayers();
  if (alive.length > 0 && alive.every((p) => room.votes[p.id])) {
    scheduleEarlyAdvance(room, resolveVoting);
  }
}

// --- Foto del estado para reconectar / espectador ---
const NIGHT_ACTION_LABELS = {
  werewolf: "Votar victima con la manada", alpha_wolf: "Votar victima con la manada",
  white_wolf: "Votar victima con la manada", seer: "Investigar a", doctor: "Proteger a",
  nightmare: "Dormir a", vampire: "Bloquear a", thief: "Robar el voto a",
  mystic: "Descubrir el rol de", bard: "Descubrir el rol de", assassin: "Eliminar a",
  necromancer: "Revivir a", druid: "Vincular tu vida a", courtesan: "Tentar a",
  town_crier: "Vigilar a", cupid: "Cupido: elige al primer enamorado",
  little_girl: "Espiar a", raven: "Marcar con +2 votos a", piper: "Encantar a",
};
function nightActionRequestFor(room, player, step) {
  const role = player.role;
  const kingImmune = room.isKingImmuneAtNight();
  const partial = room.nightState.partialActions && room.nightState.partialActions[player.id];
  let targets;
  let label = NIGHT_ACTION_LABELS[role.id] || `${role.name}: usar habilidad en`;
  if (step === 2 && partial) {
    targets = room.alivePlayers()
      .filter((p) => validateSecondNightTarget(room, player, partial.firstTargetId, p.id))
      .map((p) => ({ id: p.id, name: p.name }));
    label = role.id === "cupid" ? "Cupido: elige al segundo enamorado"
      : role.id === "piper" ? "Encantar tambien a"
      : "Lobo blanco: eliminar a otro malo";
  } else if (role.id === "necromancer") {
    targets = Object.values(room.deadPlayers)
      .filter((p) => p.role.team === "good")
      .map((p) => ({ id: p.id, name: p.name }));
  } else {
    targets = room.alivePlayers()
      .filter((p) => validateNightTarget(room, player, p.id))
      .map((p) => ({ id: p.id, name: p.name }));
  }
  return {
    role: role.id, roleName: role.name, isOnce: !!role.hasNightActionOnce,
    targets, isWolfVote: isWolfRole(role) && step !== 2, label, step: step || 1,
  };
}
function pendingActionFor(room, player) {
  if (!player.alive || !player.role) return null;
  if (room.phase === "night") {
    if (!expectedNightActors(room).some((p) => p.id === player.id)) return null;
    const acted = room.nightState.actedPlayerIds || new Set();
    const partial = room.nightState.partialActions && room.nightState.partialActions[player.id];
    if (partial) return { event: "night_action_request", data: nightActionRequestFor(room, player, 2) };
    if (acted.has(player.id) && !isWolfRole(player.role)) return null;
    return { event: "night_action_request", data: nightActionRequestFor(room, player) };
  }
  if (room.phase === "voting" && player.role.id === "judge" && !room.usedOnceAbilities.has(player.id)) {
    return { event: "judge_annul_available", data: {} };
  }
  if (room.phase === "day" && player.role.hasDayActionOnce && !room.usedOnceAbilities.has(player.id)) {
    return { event: "day_action_request", data: {
      role: player.role.id, roleName: player.role.name,
      targets: getDayActionTargets(room, player.role, player.id),
    } };
  }
  return null;
}
function chatHistoryFor(room, player) {
  const msgs = [...room.chatLog];
  if (player && player.role && player.role.team === "evil") msgs.push(...room.wolfChatLog);
  if (player && room.isLover(player.id)) {
    const partnerId = room.getLoverPartner(player.id);
    msgs.push(...room.loverChatLog.filter((m) => m.authorId === player.id || m.authorId === partnerId));
  }
  return msgs.sort((a, b) => a.ts - b.ts).slice(-200);
}
function snapshotFor(room, player) {
  const remaining = room.phaseEndsAt ? Math.max(0, room.phaseEndsAt - Date.now()) : 0;
  const snap = {
    code: room.code, phase: room.phase, dayNumber: room.dayNumber,
    durationMs: remaining, timerPreset: room.timerPreset, hostId: room.hostId,
    gameMode: room.gameMode, effectiveMode: room.effectiveMode(), customRoles: room.customRoles,
    isPublic: !!room.isPublic, hasPassword: !!room.passwordHash,
    ravenMarkId: room.ravenMarkId,
    players: publicPlayerList(room, player || null),
    chatLog: chatHistoryFor(room, player),
    composition: room.compositionSummary(),
    voteRound: room.voteRound || 1,
    runoffCandidateIds: room.voteRound === 2 ? room.runoffCandidateIds : null,
    // Solo el ultimo evento si es muy reciente: nada de avalancha al volver.
    latestEventAnnouncement: room.lastEventAnnouncement &&
      Date.now() - room.lastEventAnnouncement.ts < 8000
      ? room.lastEventAnnouncement : null,
  };
  if (player) {
    snap.playerId = player.id;
    snap.isHost = isHost(room, player);
    snap.alive = player.alive;
    snap.usedOnceAbility = room.usedOnceAbilities.has(player.id);
    if (player.role) snap.role = rolePayload(room, player);
    snap.pendingAction = pendingActionFor(room, player);
    snap.myVote = room.votes[player.id] || null;
    const mute = mutedInfo(room, player.id);
    snap.muted = !!mute;
    snap.mutedUntil = mute ? mute.until : null;
    if (player.role && isWolfRole(player.role)) {
      const tally = {};
      Object.values(room.nightState.wolfVotes || {}).forEach((t) => { tally[t] = (tally[t] || 0) + 1; });
      snap.wolfVoteTally = tally;
    }
  }
  if (room.phase === "voting") {
    const tally = {};
    Object.values(room.votes).forEach((t) => { tally[t] = (tally[t] || 0) + 1; });
    if (room.ravenMarkId && room.players[room.ravenMarkId] && room.players[room.ravenMarkId].alive) {
      tally[room.ravenMarkId] = (tally[room.ravenMarkId] || 0) + 2;
    }
    snap.voteTally = tally;
    snap.votePending = room.alivePlayers().filter((p) => !room.votes[p.id]).map((p) => ({ id: p.id, name: p.name }));
  }
  if (room.phase === "ended" && room.winner) {
    snap.gameOver = gameOverPayload(room);
  }
  return snap;
}
function setPhaseTimer(room, ms, fn, action) {
  clearTimeout(room.phaseTimer);
  clearTimeout(room.earlyAdvanceTimer);
  room._resolving = false;
  room.phaseEndsAt = Date.now() + ms;
  room.pendingTransition = action || null;
  room.phaseTimer = setTimeout(fn, ms);
  persistSoon(room);
}

function startInitialCountdown(room) {
  room.phase = "starting";
  const d = durations(room);
  io.to(room.code).emit("phase_change", { phase: "starting", dayNumber: 0, durationMs: d.start });
  sendSystemMessage(room, `⏳ La partida comienza en ${d.startSeconds} segundos. Revisa tu rol.`);

  setPhaseTimer(room, d.start, () => {
    room.dayNumber = 1;
    startVotingPhase(room);
  }, "starting_done");
}

function startNightPhase(room) {
  room.phase = "night";
  room.dayNumber += 1;
  room.nightCount += 1;
  room.resetNightState();
  room.ravenMarkId = null;

  recordHistory(room, "night", `Cae la noche ${room.nightCount}.`);
  io.to(room.code).emit("phase_change", { phase: "night", dayNumber: room.dayNumber, durationMs: durations(room).night });
  sendSystemMessage(room, `🌙 Cae la noche ${room.nightCount}. Los roles con accion nocturna deben actuar.`);

  const cursed = room.nightState.sirenCurseActive || room.nightState.kingCurseActive ||
    room.nightState.elderCurseActive;
  room.nightState.goodActionsBlocked = !!cursed;
  if (cursed) sendSystemMessage(room, "🌀 Una maldicion anula las habilidades buenas esta noche.");
  emitEventAnnouncement(room, {
    kind: "night", icon: "🌙", kicker: `Noche ${room.nightCount}`,
    title: "Cae la noche",
    subtitle: "El pueblo duerme… y los malos despiertan.",
    details: cursed ? ["🌀 Una maldición anula las habilidades buenas esta noche."] : [],
    durationMs: 2200, minMs: 700, sound: "night", vibrate: true,
  }, { subtitleFor: (viewer) => phaseSubtitle(room, viewer, "night") });

  room.alivePlayers().filter((p) => !p.isBot).forEach((player) => {
    if (canActAtNight(room, player) && player.socketId) {
      io.to(player.socketId).emit("night_action_request", nightActionRequestFor(room, player));
    }
  });

  runBotNightActions(room);
  broadcastWolfVoteTally(room);

  room.nightState.sirenCurseActive = false;
  room.nightState.kingCurseActive = false;
  room.nightState.elderCurseActive = false;

  setPhaseTimer(room, durations(room).night, () => resolveNight(room), "resolve_night");
  checkEarlyAdvanceNight(room);
}

// Un ataque nocturno concreto, con protecciones e inmunidades en orden.
function applyNightAttack(room, targetId, source, deaths, summaryParts) {
  const ns = room.nightState;
  const victim = room.players[targetId];
  if (!victim || !victim.alive) return;
  if (source === "wolves" && ns.courtesanTarget && ns.courtesanTarget.targetId === targetId) {
    const courtesan = room.players[ns.courtesanTarget.actorId];
    if (courtesan && courtesan.alive) applyDeath(room, courtesan.id, deaths);
    return;
  }
  if (ns.protectedPlayerIds.has(targetId)) {
    if (ns.protectedBy && ns.protectedBy[targetId]) addScore(room, ns.protectedBy[targetId], 2);
    return;
  }
  if (victim.role.id === "king" && room.isKingImmuneAtNight()) return;
  if (victim.role.id === "elder" && !room.elderShieldUsed) {
    room.elderShieldUsed = true;
    room.knownGoodIds.add(targetId);
    room.knownGoodRoles[targetId] = "elder";
    summaryParts.push(`${victim.name} sobrevivió a un ataque: es el Anciano`);
    (ns.announcementCards = ns.announcementCards || []).push(announcementCard(victim, "Sobrevive al ataque: es el Anciano"));
    sendSystemMessage(room, `🧓 ${victim.name} sobrevive al ataque nocturno: es el Anciano.`);
    return;
  }
  if (victim.role.passiveShieldOnce && victim.role.id === "knight" && !room.usedShields.has(targetId)) {
    room.usedShields.add(targetId);
    room.knownGoodIds.add(targetId);
    room.knownGoodRoles[targetId] = victim.role.id;
    summaryParts.push(`${victim.name} sobrevivió a un ataque gracias a su armadura`);
    (ns.announcementCards = ns.announcementCards || []).push(announcementCard(victim, "Sobrevive gracias a su armadura"));
    sendSystemMessage(room, `🛡️ ${victim.name} sobrevive al ataque gracias a su armadura.`);
    return;
  }
  if (source === "wolves" && victim.role.id === "lycan") {
    victim.role = require("./roles").ROLES.werewolf;
    room.knownEvilIds.add(targetId);
    summaryParts.push(`${victim.name} se transformó en Hombre Lobo`);
    (ns.announcementCards = ns.announcementCards || []).push(announcementCard(victim, "Se ha transformado en Hombre Lobo"));
    if (victim.socketId) io.to(victim.socketId).emit("role_changed", { role: "werewolf", roleName: "Hombre Lobo", team: "evil" });
    sendSystemMessage(room, `🐺 Los lobos atacaron a ${victim.name} en la noche, pero se ha transformado en Hombre Lobo y ahora es parte de la manada.`);
    return;
  }
  applyDeath(room, targetId, deaths);
}

// Cadenas de muerte completas (amantes, Druida, Cazador, Pregonero), tambien
// al linchar: cada muerte nueva puede arrastrar a otra.
function processDeathChains(room, deaths, cause) {
  const queue = [...deaths];
  const notes = room._chainNotes || (room._chainNotes = []);
  const processed = new Set();
  while (queue.length) {
    const deadPlayer = queue.shift();
    if (processed.has(deadPlayer.id)) continue;
    processed.add(deadPlayer.id);
    const before = deaths.length;

    const partnerId = room.getLoverPartner(deadPlayer.id);
    if (partnerId && room.players[partnerId] && room.players[partnerId].alive) {
      applyDeath(room, partnerId, deaths);
      notes.push(`💔 ${room.players[partnerId].name} muere de pena junto a su amante.`);
      sendSystemMessage(room, `💔 ${room.players[partnerId].name} muere de pena junto a su amante.`);
    }
    const druidLinks = (room.nightState && room.nightState.druidLinks) || {};
    Object.entries(druidLinks).forEach(([druidId, linkedId]) => {
      if (druidId === deadPlayer.id && room.players[linkedId] && room.players[linkedId].alive) {
        applyDeath(room, linkedId, deaths);
        notes.push(`🌿 La vida de ${room.players[linkedId].name} estaba vinculada a la del Druida y muere con él.`);
        sendSystemMessage(room, `🌿 La vida de ${room.players[linkedId].name} estaba vinculada a la del Druida y muere con el.`);
      }
    });
    if (deadPlayer.role.id === "hunter") {
      const shot = deadPlayer.role.onDeathNight ? deadPlayer.role.onDeathNight(room, deadPlayer.id) : null;
      if (shot && room.players[shot.targetId] && room.players[shot.targetId].alive) {
        applyDeath(room, shot.targetId, deaths);
        addScore(room, deadPlayer.id, 2);
        notes.push(`🏹 ${deadPlayer.name} (Cazador) disparó antes de morir y eliminó a ${shot.targetName}.`);
        sendSystemMessage(room, `${deadPlayer.name} (Cazador) disparó antes de morir y eliminó a ${shot.targetName}.`);
      }
    }
    if (cause === "night" && room.nightState.townCrierWatchId === deadPlayer.id) {
      notes.push(`📢 El Pregonero revela: ${deadPlayer.name} era ${deadPlayer.role.name}.`);
      sendSystemMessage(room, `📢 El Pregonero revela: ${deadPlayer.name} era ${deadPlayer.role.name}.`);
    }
    for (let i = before; i < deaths.length; i++) queue.push(deaths[i]);
  }
}

function resolveNight(room) {
  if (room.phase !== "night" || room._resolving) return;
  room._resolving = true;
  clearTimeout(room.earlyAdvanceTimer);
  const ns = room.nightState;
  const intents = ns.intents || {};
  const summaryParts = [];
  const deaths = [];
  const intentOf = (player) => intents[player.id] || null;
  const actorsWith = (roleIds) => room.playerList().filter((p) =>
    roleIds.includes(p.role.id) && intents[p.id]);
  const blocked = (player) =>
    ns.disabledPlayerIds.has(player.id) ||
    (ns.goodActionsBlocked && player.role.team === "good");

  // Fase 1: bloqueos (Pesadilla, Vampiro, Ladron). Llegar tarde no importa:
  // la intencion se aplica ahora, antes que protecciones e investigaciones.
  actorsWith(["nightmare"]).forEach((p) => {
    if (ns.goodActionsBlocked && p.role.team === "good") return;
    ns.disabledPlayerIds.add(intents[p.id].targetId);
  });
  actorsWith(["vampire"]).forEach((p) => {
    if (blocked(p)) return;
    const target = room.players[intents[p.id].targetId];
    if (target && target.role.id === "doctor") ns.doctorBlocked = true;
  });
  actorsWith(["thief"]).forEach((p) => {
    if (!blocked(p)) ns.stolenVoteIds.add(intents[p.id].targetId);
  });

  // Fase 2: protecciones, vinculos y marcas.
  actorsWith(["doctor"]).forEach((p) => {
    if (blocked(p) || ns.doctorBlocked) return;
    const targetId = intents[p.id].targetId;
    ns.protectedPlayerIds.add(targetId);
    (ns.protectedBy = ns.protectedBy || {})[targetId] = p.id;
  });
  actorsWith(["druid"]).forEach((p) => {
    if (!blocked(p)) ns.druidLinks[p.id] = intents[p.id].targetId;
  });
  actorsWith(["courtesan"]).forEach((p) => {
    if (!blocked(p)) ns.courtesanTarget = { actorId: p.id, targetId: intents[p.id].targetId };
  });
  actorsWith(["raven"]).forEach((p) => {
    if (blocked(p)) return;
    ns.ravenMarkId = intents[p.id].targetId;
    room.ravenMarkId = ns.ravenMarkId;
  });
  actorsWith(["cupid"]).forEach((p) => {
    if (blocked(p) || room.lovePairs.length > 0) return;
    const { targetId, secondTargetId } = intents[p.id];
    if (!secondTargetId) return;
    room.lovePairs.push([targetId, secondTargetId]);
    ns.cupidPair = [targetId, secondTargetId];
    addScore(room, p.id, 1);
    [targetId, secondTargetId].forEach((pid) => {
      const lover = room.players[pid];
      const partner = room.players[pid === targetId ? secondTargetId : targetId];
      if (lover && lover.socketId) {
        io.to(lover.socketId).emit("lover_assigned", { loverPartnerName: partner ? partner.name : null });
      }
    });
  });
  actorsWith(["piper"]).forEach((p) => {
    if (blocked(p)) return;
    const { targetId, secondTargetId } = intents[p.id];
    [targetId, secondTargetId].filter(Boolean).forEach((tid) => {
      if (!room.enchantedIds.has(tid)) {
        room.enchantedIds.add(tid);
        ns.piperCharmedIds.push(tid);
        addScore(room, p.id, 1);
      }
    });
  });

  // Fase 3: investigaciones (resultado privado al amanecer).
  const investigationResults = {};
  actorsWith(["seer", "mystic", "bard", "little_girl", "town_crier"]).forEach((p) => {
    if (blocked(p)) return;
    const targetId = intents[p.id].targetId;
    if (p.role.id === "town_crier") { ns.townCrierWatchId = targetId; return; }
    const result = p.role.resolveNightAction(room, p.id, targetId);
    if (!result) return;
    investigationResults[p.id] = result;
    if (p.isBot) rememberBotResult(room, p, result);
    if (p.socketId) io.to(p.socketId).emit("night_action_result", result);
    const target = room.players[targetId];
    if (target && target.role.team === "evil") addScore(room, p.id, 1);
    // Riesgo de la Nina pequena: espiar a un malo puede costarle la vida.
    if (p.role.id === "little_girl" && target && target.role.team === "evil" && Math.random() < 0.25) {
      ns.littleGirlCaughtId = p.id;
    }
  });

  // Fase 4: muertes. Votos de manada sin los lobos dormidos por la Pesadilla.
  const voteCounts = {};
  room.playerList().filter((p) => isWolfRole(p.role) && ns.wolfVotes[p.id]).forEach((p) => {
    if (ns.disabledPlayerIds.has(p.id)) return;
    const targetId = ns.wolfVotes[p.id];
    voteCounts[targetId] = (voteCounts[targetId] || 0) + 1;
  });
  let victimId = null;
  const entries = Object.entries(voteCounts);
  if (entries.length > 0) {
    const maxVotes = Math.max(...entries.map(([, c]) => c));
    const topTargets = entries.filter(([, c]) => c === maxVotes).map(([id]) => id);
    victimId = topTargets[Math.floor(Math.random() * topTargets.length)];
  }
  const attacks = [];
  if (victimId) attacks.push({ targetId: victimId, source: "wolves" });
  actorsWith(["assassin"]).forEach((p) => {
    if (blocked(p)) return;
    room.usedOnceAbilities.add(p.id);
    ns.assassinTargetId = intents[p.id].targetId;
    if (ns.assassinTargetId !== victimId) {
      attacks.push({ targetId: ns.assassinTargetId, source: "assassin", actorId: p.id });
    }
  });
  actorsWith(["white_wolf"]).forEach((p) => {
    if (blocked(p)) return;
    const second = intents[p.id].secondTargetId;
    if (second) attacks.push({ targetId: second, source: "white_wolf", actorId: p.id });
  });
  if (ns.littleGirlCaughtId) {
    attacks.push({ targetId: ns.littleGirlCaughtId, source: "spy" });
  }
  attacks.forEach(({ targetId, source }) => applyNightAttack(room, targetId, source, deaths, summaryParts));

  // Puntos de ataque.
  attacks.forEach(({ targetId, source, actorId }) => {
    const victim = room.players[targetId];
    if (!victim || victim.alive) return;
    if (source === "wolves") {
      Object.entries(ns.wolfVotes).forEach(([voterId, t]) => {
        if (t === targetId && !ns.disabledPlayerIds.has(voterId)) addScore(room, voterId, 1);
      });
    }
    if (source === "assassin" && actorId) {
      addScore(room, actorId, victim.role.team === "evil" ? 3 : -2);
    }
    if (source === "white_wolf" && actorId) addScore(room, actorId, 2);
  });

  // Fase 5: efectos (revivir, cadenas de muerte, avisos).
  actorsWith(["necromancer"]).forEach((p) => {
    if (blocked(p)) return;
    const targetId = intents[p.id].targetId;
    const dead = room.deadPlayers[targetId];
    if (!dead || dead.role.team !== "good") return;
    room.usedOnceAbilities.add(p.id);
    const revived = room.revivePlayer(targetId);
    if (revived) {
      ns.revivedPlayerId = targetId;
      addScore(room, p.id, 2);
      recordHistory(room, "revive", `${revived.name} volvio de entre los muertos.`);
      summaryParts.push(`${revived.name} volvió de entre los muertos`);
      (ns.announcementCards = ns.announcementCards || []).push(announcementCard(revived, "Vuelve de entre los muertos"));
      sendSystemMessage(room, `✨ Una fuerza misteriosa trae de vuelta a ${revived.name}.`);
    }
  });

  room._chainNotes = [];
  processDeathChains(room, deaths, "night");
  const chainNotes = room._chainNotes || [];
  room._chainNotes = [];

  if (ns.cupidPair) {
    sendSystemMessage(room, "💕 Cupido ha unido dos corazones esta noche.");
  }
  if (ns.ravenMarkId && room.players[ns.ravenMarkId] && room.players[ns.ravenMarkId].alive) {
    sendSystemMessage(room, `🐦‍⬛ El Cuervo ha marcado a ${room.players[ns.ravenMarkId].name}: recibira +2 votos en la votacion de hoy.`);
  }

  if (deaths.length === 0) {
    sendSystemMessage(room, "☀️ Amanece. Nadie murió esta noche. El pueblo puede debatir.");
  } else {
    deaths.forEach((p) => {
      sendSystemMessage(room, `💀 Amanece. ${p.name} fue atacado durante la noche. Su rol era: ${p.role.name}.`);
    });
  }
  const deathSummary = deaths.length
    ? `murieron ${deaths.map((p) => `${p.name} (${p.role.name})`).join(", ")}`
    : "nadie murió";
  const extraSummary = summaryParts.length ? ` Además: ${summaryParts.join("; ")}.` : "";
  sendSystemMessage(room, `🌅 Resumen de la noche ${room.nightCount}: ${deathSummary}.${extraSummary}`);

  const dawnDetails = [...chainNotes];
  summaryParts.forEach((part) => dawnDetails.push(part + "."));
  if (ns.cupidPair) dawnDetails.push("💕 Cupido ha unido dos corazones esta noche.");
  if (ns.ravenMarkId && room.players[ns.ravenMarkId] && room.players[ns.ravenMarkId].alive) {
    dawnDetails.push(`🐦‍⬛ El Cuervo ha marcado a ${room.players[ns.ravenMarkId].name}: recibirá +2 votos en la votación de hoy.`);
  }
  emitEventAnnouncement(room, {
    kind: deaths.length ? "dawn_deaths" : "dawn_safe",
    icon: deaths.length ? "💀" : "☀️",
    kicker: `Amanece · Día ${room.dayNumber}`,
    title: deaths.length === 1
      ? `Ha muerto ${deaths[0].name}`
      : deaths.length > 1 ? `Han muerto ${deaths.length} jugadores` : "Nadie murió esta noche",
    subtitle: deaths.length
      ? deaths.map((p) => `${p.name} era ${p.role.name}.`).join(" ")
      : "El pueblo despierta completo. A debatir: ¿quién es el lobo?",
    details: dawnDetails,
    cards: [
      ...deaths.map((p) => announcementCard(p, "Murió durante la noche")),
      ...(ns.announcementCards || []).filter((c) => !deaths.some((p) => p.id === c.playerId)),
    ],
    durationMs: deaths.length ? 4200 + Math.min(1600, (deaths.length - 1) * 700 + dawnDetails.length * 250) : 3000,
    minMs: deaths.length ? 1100 : 800,
    sound: deaths.length ? "death" : "dawn", vibrate: true,
  });
  // Avisos privados despues del amanecer publico, para no adelantarlo.
  if (ns.cupidPair) {
    ns.cupidPair.forEach((pid) => {
      const lover = room.players[pid];
      const partner = room.players[pid === ns.cupidPair[0] ? ns.cupidPair[1] : ns.cupidPair[0]];
      if (!lover || !lover.socketId || lover.isBot) return;
      emitEventAnnouncement(room, {
        kind: "lover", icon: "💕", kicker: "Solo para ti",
        title: `Cupido te ha enamorado de ${partner ? partner.name : "alguien"}`,
        subtitle: "Si uno de los dos muere, el otro muere de pena. Si sois los dos últimos, ganáis juntos.",
        durationMs: 3600, minMs: 1000, sound: "turn", vibrate: true,
      }, { onlyPlayerIds: [pid] });
    });
  }
  (ns.piperCharmedIds || []).forEach((tid) => {
    const charmed = room.players[tid];
    if (charmed && charmed.socketId && charmed.alive) {
      io.to(charmed.socketId).emit("enchanted", {});
      if (!charmed.isBot) {
        emitEventAnnouncement(room, {
          kind: "enchanted", icon: "🪈", kicker: "Solo para ti",
          title: "Una melodía te ha encantado",
          subtitle: "El Flautista te ha encantado esta noche. No sabes quién es.",
          durationMs: 3200, minMs: 900, sound: "turn", vibrate: true,
        }, { onlyPlayerIds: [tid] });
      }
    }
  });

  broadcastPlayerList(room);
  const winner = room.checkWinCondition();
  room.winner = winner || null;
  recordHistory(room, "night_summary", `Resumen de la noche ${room.nightCount}: ${deathSummary}.${extraSummary}`);
  setPhaseTimer(room, durations(room).announcement, () => {
    if (winner) return endGame(room, winner);
    startDayPhaseAfterAnnouncement(room);
  }, "after_night");
}

function applyDeath(room, playerId, deathsArray, cause) {
  const player = room.players[playerId];
  if (!player || !player.alive) return;
  room.killPlayer(playerId);
  deathsArray.push(player);
  recordHistory(room, "death",
    `${player.name} murio (${player.role ? player.role.name : "sin rol"})${cause ? " · " + cause : ""}.`,
    { playerId, roleId: player.role ? player.role.id : null, cause: cause || room.phase });
}

function startDayPhaseAfterAnnouncement(room) {
  room.phase = "day";
  recordHistory(room, "day", `Amanece el dia ${room.dayNumber}: debate del pueblo.`);
  io.to(room.code).emit("phase_change", { phase: "day", dayNumber: room.dayNumber, durationMs: durations(room).day });
  emitEventAnnouncement(room, {
    kind: "debate", icon: "☀️", kicker: `Día ${room.dayNumber}`,
    title: "Empieza el debate",
    subtitle: `Tenéis ${Math.round(durations(room).day / 1000)} segundos para encontrar al lobo.`,
    durationMs: 1900, minMs: 650, sound: "day",
  }, { subtitleFor: (viewer) => viewer && viewer.alive
    ? `Tenéis ${Math.round(durations(room).day / 1000)} segundos. Debate con el pueblo y busca al lobo.`
    : phaseSubtitle(room, viewer, "day") });

  broadcastPlayerList(room);

  sendDayActionRequests(room);
  runBotDayActions(room);

  setPhaseTimer(room, durations(room).day, () => startVotingPhase(room), "start_voting");
}

function startVotingPhase(room) {
  room.phase = "voting";
  room.voteRound = 1;
  room.runoffCandidateIds = null;
  room.resetVotes();
  room.dayState = room.dayState || {};

  recordHistory(room, "voting", `Votacion del dia ${room.dayNumber}.`);
  io.to(room.code).emit("phase_change", { phase: "voting", dayNumber: room.dayNumber, durationMs: durations(room).voting, round: 1, candidateIds: null });
  sendSystemMessage(room, "🗳️ Comienza la votación. Elige a quien crees que es un lobo.");
  emitEventAnnouncement(room, {
    kind: "voting", icon: "🗳️", kicker: `Día ${room.dayNumber}`,
    title: "¡Hora de votar!",
    subtitle: `Tenéis ${Math.round(durations(room).voting / 1000)} segundos. Elige a quien crees que es un lobo.`,
    durationMs: 2100, minMs: 700, sound: "voting", vibrate: true,
  }, { subtitleFor: (viewer) => viewer && viewer.alive
    ? `Te toca votar: tienes ${Math.round(durations(room).voting / 1000)} segundos. Al cerrarse el aviso, toca una carta.`
    : phaseSubtitle(room, viewer, "voting") });
  broadcastVoteTally(room);

  setPhaseTimer(room, durations(room).voting, () => resolveVoting(room), "resolve_voting");
  runBotVotes(room);
  notifyJudge(room);
  maybeBotJudge(room);
  checkEarlyAdvanceVoting(room);
}

function notifyJudge(room) {
  room.alivePlayers().filter((p) => !p.isBot && p.role.id === "judge" &&
    !room.usedOnceAbilities.has(p.id) && p.socketId)
    .forEach((p) => io.to(p.socketId).emit("judge_annul_available", {}));
}
function maybeBotJudge(room) {
  const judge = room.botsAlive().find((p) => p.role.id === "judge" && !room.usedOnceAbilities.has(p.id));
  if (!judge) return;
  // Anula si el mas votado es el mismo o alguien que se sabe bueno.
  const tally = {};
  Object.values(room.votes).forEach((t) => { tally[t] = (tally[t] || 0) + 1; });
  if (room.ravenMarkId) tally[room.ravenMarkId] = (tally[room.ravenMarkId] || 0) + 2;
  const entries = Object.entries(tally).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return;
  const leaderId = entries[0][0];
  if (leaderId === judge.id || room.knownGoodIds.has(leaderId)) {
    annulVoting(room, judge);
  }
}
function annulVoting(room, judge) {
  if (room.phase !== "voting" || room._resolving) return false;
  if (!judge || !judge.alive || judge.role.id !== "judge") return false;
  if (room.usedOnceAbilities.has(judge.id)) return false;
  room.usedOnceAbilities.add(judge.id);
  room._resolving = true;
  clearTimeout(room.earlyAdvanceTimer);
  addScore(room, judge.id, 1);
  room.publicVoteHistory.push({
    day: room.dayNumber, round: room.voteRound || 1,
    votes: { ...room.votes }, counts: {}, annulled: true,
  });
  recordHistory(room, "vote_annulled", "El Juez anulo la votacion: nadie fue linchado.");
  sendSystemMessage(room, "⚖️ El Juez anula la votacion: nadie es linchado hoy.");
  emitEventAnnouncement(room, {
    kind: "vote_annulled", icon: "⚖️", kicker: "Fin de la votación",
    title: "El Juez anula la votación",
    subtitle: "Nadie es linchado hoy. El pueblo se va a dormir sin culpable.",
    durationMs: 3400, minMs: 900, sound: "voting", vibrate: true,
  });
  broadcastPlayerList(room);
  const winner = room.checkWinCondition();
  room.winner = winner || null;
  setPhaseTimer(room, durations(room).announcement, () => {
    if (winner) return endGame(room, winner);
    room.dayState = {};
    room.ravenMarkId = null;
    room.voteRound = 1;
    room.runoffCandidateIds = null;
    startNightPhase(room);
  }, "after_annul");
  return true;
}

function startRunoffPhase(room, candidateIds) {
  room.phase = "voting";
  room.voteRound = 2;
  room.runoffCandidateIds = candidateIds;
  room.resetVotes();
  const durationMs = Math.ceil(durations(room).voting / 2);
  const names = candidateIds.map((id) => room.players[id] ? room.players[id].name : "?").join(" y ");
  io.to(room.code).emit("phase_change", {
    phase: "voting", dayNumber: room.dayNumber, durationMs, round: 2, candidateIds,
  });
  recordHistory(room, "runoff", `Empate entre ${names}: segunda ronda de desempate.`);
  sendSystemMessage(room, `⚖️ Empate entre ${names}. Segunda ronda corta: solo se puede votar a los empatados. Si vuelve a haber empate, nadie muere.`);
  emitEventAnnouncement(room, {
    kind: "runoff", icon: "⚖️", kicker: "Empate en la votación",
    title: "Segunda ronda de desempate",
    subtitle: `Empate entre ${names}. Tenéis ${Math.round(durationMs / 1000)} segundos y solo se puede votar a los empatados.`,
    details: ["Si vuelve a haber empate, nadie muere."],
    cards: candidateIds.map((id) => {
      const p = room.players[id];
      return p ? { playerId: p.id, name: p.name, roleId: null, roleName: "Carta tapada", team: "good", cause: "Empatado en la votación", covered: true } : null;
    }).filter(Boolean),
    durationMs: 3000, minMs: 900, sound: "voting", vibrate: true,
  });
  broadcastVoteTally(room);
  setPhaseTimer(room, durationMs, () => resolveVoting(room), "resolve_voting");
  runBotVotes(room);
  notifyJudge(room);
  maybeBotJudge(room);
  checkEarlyAdvanceVoting(room);
}

function resolveVoting(room) {
  if (room.phase !== "voting" || room._resolving) return;
  room._resolving = true;
  clearTimeout(room.earlyAdvanceTimer);
  const voteCounts = {};
  const stolenVotes = room.nightState.stolenVoteIds || new Set();

  Object.entries(room.votes).forEach(([voterId, targetId]) => {
    if (stolenVotes.has(voterId)) return;
    const voter = room.players[voterId];
    const weight = voter && voter.role.dayVoteWeight !== undefined ? voter.role.dayVoteWeight : 1;
    voteCounts[targetId] = (voteCounts[targetId] || 0) + weight;
  });
  // Marca del Cuervo: +2 votos al marcado en la votacion de hoy.
  if (room.ravenMarkId && room.players[room.ravenMarkId] && room.players[room.ravenMarkId].alive) {
    voteCounts[room.ravenMarkId] = (voteCounts[room.ravenMarkId] || 0) + 2;
  }

  let lynchedId = null;
  const entries = Object.entries(voteCounts);
  let tiedIds = [];
  if (entries.length > 0) {
    const maxVotes = Math.max(...entries.map(([, c]) => c));
    const topTargets = entries.filter(([, c]) => c === maxVotes).map(([id]) => id);
    if (topTargets.length === 1) lynchedId = topTargets[0];
    else tiedIds = topTargets;
  }
  room.publicVoteHistory.push({
    day: room.dayNumber, round: room.voteRound || 1,
    votes: { ...room.votes }, counts: { ...voteCounts },
  });
  if (room.publicVoteHistory.length > 30) room.publicVoteHistory.splice(0, room.publicVoteHistory.length - 30);

  if (tiedIds.length > 1 && (room.voteRound || 1) === 1) {
    room._resolving = false;
    return startRunoffPhase(room, tiedIds);
  }

  let voteOutcome = null;
  if (lynchedId && room.dayState.lynchImmuneId === lynchedId) {
    const protectedPlayer = room.players[lynchedId];
    sendSystemMessage(room, "🌀 Una fuerza oscura protege al acusado. El linchamiento no tiene efecto.");
    addScore(room, room.dayState.protectedBy, 2);
    voteOutcome = {
      kind: "lynch_blocked", icon: "🌀", title: "El linchamiento no tiene efecto",
      subtitle: `Una fuerza oscura protege a ${protectedPlayer.name}. Nadie muere.`,
      cards: [{ playerId: protectedPlayer.id, name: protectedPlayer.name, roleId: null, roleName: "Carta tapada", team: "good", cause: "Protegido del linchamiento", covered: true }],
    };
    lynchedId = null;
  }
  if (lynchedId && room.players[lynchedId]) {
    const lynchedTeam = room.players[lynchedId].role.team;
    Object.entries(room.votes).forEach(([voterId, targetId]) => {
      if (targetId === lynchedId) addScore(room, voterId, lynchedTeam === "evil" ? 2 : -1);
    });
  }

  if (lynchedId && room.players[lynchedId]) {
    const target = room.players[lynchedId];

    if (target.role.id === "princess" && !room.usedOnceAbilities.has(target.id)) {
      room.usedOnceAbilities.add(target.id);
      room.knownGoodIds.add(target.id);
      room.knownGoodRoles[target.id] = target.role.id;
      sendSystemMessage(room, `👑 ${target.name} revela ser la Princesa y sobrevive al linchamiento.`);
      voteOutcome = {
        kind: "reveal", icon: "👑", title: `${target.name} es la Princesa`,
        subtitle: "Revela su carta y sobrevive al linchamiento.",
        cards: [announcementCard(target, "Sobrevive al linchamiento")],
      };
    } else {
      const deaths = [];
      applyDeath(room, lynchedId, deaths);
      sendSystemMessage(room, `⚖️ ${target.name} fue linchado por el pueblo. Su rol era: ${target.role.name}.`);
      const voteDetails = [];

      if (target.role.id === "siren") room.nightState.sirenCurseActive = true;
      if (target.role.id === "king") room.nightState.kingCurseActive = true;
      if (target.role.id === "elder") {
        room.nightState.elderCurseActive = true;
        sendSystemMessage(room, "🧓 El pueblo lincho al Anciano: las habilidades buenas se anulan la noche siguiente.");
        voteDetails.push("🧓 El pueblo linchó al Anciano: las habilidades buenas se anulan la noche siguiente.");
      }
      if (target.role.id === "siren") voteDetails.push("🧜‍♀️ La Sirena ha sido linchada: las habilidades buenas se anulan la noche siguiente.");
      if (target.role.id === "king") voteDetails.push("👑 El Rey ha sido linchado: las habilidades buenas se anulan la noche siguiente.");
      // Cadenas completas tambien al linchar (amantes, Druida, Cazador).
      room._chainNotes = [];
      processDeathChains(room, deaths, "lynch");
      voteDetails.push(...(room._chainNotes || []));
      room._chainNotes = [];
      voteOutcome = {
        kind: "lynch", icon: "⚖️",
        title: deaths.length > 1 ? `${target.name} ha sido linchado… y no cae solo` : `${target.name} ha sido linchado`,
        subtitle: deaths.map((p) => `${p.name} era ${p.role.name}.`).join(" "),
        details: voteDetails,
        cards: deaths.map((p) => announcementCard(p, p.id === target.id ? "Linchado por el pueblo" : "Muere en la cadena")),
      };
    }
  } else if (!voteOutcome) {
    sendSystemMessage(room, "🤷 El pueblo no logra ponerse de acuerdo. Nadie es linchado.");
    voteOutcome = {
      kind: "no_lynch", icon: "🤷", title: "Nadie es linchado",
      subtitle: (room.voteRound || 1) === 2
        ? "Segundo empate: el pueblo no logra ponerse de acuerdo y nadie muere."
        : "El pueblo no logra ponerse de acuerdo. Nadie muere hoy.",
    };
  }
  if (voteOutcome) {
    emitEventAnnouncement(room, {
      kicker: "Fin de la votación", durationMs: voteOutcome.cards ? 4300 : 3200,
      minMs: 1000, sound: voteOutcome.kind === "lynch" ? "death" : "voting", vibrate: true,
      ...voteOutcome,
    });
  }

  recordHistory(room, "vote_result", lynchedId && room.players[lynchedId]
    ? `Votacion del dia ${room.dayNumber}: linchado ${room.players[lynchedId].name} (${room.players[lynchedId].role.name}).`
    : `Votacion del dia ${room.dayNumber}: nadie fue linchado.`);
  broadcastPlayerList(room);

  const winner = room.checkWinCondition();

  room.winner = winner || null;
  setPhaseTimer(room, durations(room).announcement, () => {
    if (winner) return endGame(room, winner);
    room.dayState = {};
    room.ravenMarkId = null;
    room.voteRound = 1;
    room.runoffCandidateIds = null;
    startNightPhase(room);
  }, "after_voting");
}

function endGame(room, winner) {
  if (room.phase === "ended" && room.winner === winner) return;
  room.phase = "ended";
  room.pendingTransition = null;
  room.winner = winner;
  room.phaseEndsAt = null;
  clearTimeout(room.phaseTimer);
  clearTimeout(room.earlyAdvanceTimer);

  const winnerLabels = {
    good: "El pueblo gana la partida.",
    evil: "Los lobos ganan la partida.",
    jester: "El Bufón gana la partida.",
    lovers: "Los Amantes ganan la partida: son los ultimos dos en pie.",
    piper: "El Flautista gana en solitario: todos los vivos estan encantados.",
    white_wolf: "El Lobo blanco gana en solitario: es el ultimo lobo en pie.",
  };

  room.alivePlayers().forEach((p) => addScore(room, p.id, 1));
  const ranked = room.playerList()
    .map((p) => ({ playerId: p.id, name: p.name, score: room.scoreboard[p.id] || 0 }))
    .sort((a, b) => b.score - a.score);
  room.mvp = ranked.length ? ranked[0] : null;

  recordHistory(room, "game_over", winnerLabels[winner] || "La partida ha terminado.");
  const winnerTitles = {
    good: "¡El pueblo ha ganado!", evil: "¡Los malos han ganado!",
    jester: "¡El Bufón ha ganado!", lovers: "¡Los Amantes han ganado!",
    piper: "¡El Flautista ha ganado!", white_wolf: "¡El Lobo blanco ha ganado!",
  };
  emitEventAnnouncement(room, {
    kind: "game_over", icon: "🏁", kicker: "Fin de la partida",
    title: winnerTitles[winner] || "La partida ha terminado",
    subtitle: winnerLabels[winner] || "La partida ha terminado.",
    details: room.mvp ? [`⭐ MVP de la partida: ${room.mvp.name} (${room.mvp.score} puntos).`] : [],
    durationMs: 4600, minMs: 1200, sound: "win", vibrate: true,
  });
  io.to(room.code).emit("game_over", gameOverPayload(room));
  broadcastPublicRooms();
  persistSoon(room);
  sendSystemMessage(room, `🏁 ${winnerLabels[winner] || "La partida ha terminado."}`);
}

io.on("connection", (socket) => {
  socket.data = {};

  socket.on("list_public_rooms", (payload, callback) => {
    const list = publicRoomsList();
    if (typeof callback === "function") callback({ ok: true, rooms: list });
    else socket.emit("public_rooms", { rooms: list });
  });

  socket.on("create_room", ({ playerName, avatar, isPublic, password }, callback) => {
    if (typeof callback !== "function") return;
    if (password && !validPassword(password)) {
      return callback({ ok: false, error: "La contrasena debe tener entre 4 y 64 caracteres." });
    }
    const code = generateRoomCode();
    const playerId = newPlayerId();
    const room = new Room(code, playerId);
    room.isPublic = !!isPublic;
    if (password) room.passwordHash = hashPassword(password);
    const player = room.addPlayer(playerId, sanitizeName(playerName), sanitizeAvatar(avatar), socket.id);
    const session = issueSession(room, player);
    rooms[code] = room;
    socket.data = { code, playerId };
    socket.join(code);
    callback({ ok: true, ...session, isHost: true, timerPreset: room.timerPreset, phase: room.phase, isPublic: room.isPublic, hasPassword: !!room.passwordHash, composition: room.compositionSummary() });
    broadcastPlayerList(room);
    broadcastRoomSettings(room);
    broadcastComposition(room);
  });

  socket.on("join_room", ({ code, playerName, avatar, password }, callback) => {
    if (typeof callback !== "function") return;
    const room = rooms[(code || "").toUpperCase()];
    if (!room) return callback({ ok: false, error: "La sala no existe." });
    if (room.passwordHash && !passwordMatches(room, password)) {
      const now = Date.now();
      socket.data.joinAttempts = (socket.data.joinAttempts || []).filter((t) => now - t < 60000);
      socket.data.joinAttempts.push(now);
      if (socket.data.joinAttempts.length > 5) {
        return callback({ ok: false, error: "Demasiados intentos. Espera un minuto.", needsPassword: true });
      }
      return callback({ ok: false, error: password ? "Contrasena incorrecta." : "Esta sala pide contrasena.", needsPassword: true });
    }
    const cleanName = sanitizeName(playerName);

    // Partida en curso: entras como espectador (miras, sin hablar ni ver roles).
    if (room.phase !== "lobby") {
      room.spectators[socket.id] = { id: socket.id, name: cleanName, avatar: sanitizeAvatar(avatar) };
      socket.data = { code: room.code, spectator: true };
      socket.join(room.code);
      clearTimeout(room.cleanupTimer);
      callback({ ok: true, spectator: true, ...snapshotFor(room, null) });
      sendSystemMessage(room, `👀 ${cleanName} entro como espectador.`);
      return;
    }
    if (room.playerList().length >= MAX_PLAYERS) return callback({ ok: false, error: "La sala esta llena." });

    const playerId = newPlayerId();
    const player = room.addPlayer(playerId, cleanName, sanitizeAvatar(avatar), socket.id);
    const session = issueSession(room, player);
    socket.data = { code: room.code, playerId };
    socket.join(room.code);
    clearTimeout(room.cleanupTimer);
    room.compositionPool = null;
    callback({ ok: true, ...session, isHost: false, timerPreset: room.timerPreset, phase: room.phase, isPublic: room.isPublic, hasPassword: !!room.passwordHash, composition: room.compositionSummary() });
    broadcastPlayerList(room);
    broadcastRoomSettings(room);
    broadcastComposition(room);
    sendSystemMessage(room, `${cleanName} se unio a la sala.`);
  });

  socket.on("reconnect_room", ({ code, playerId, token }, callback) => {
    if (typeof callback !== "function") return;
    const room = rooms[(code || "").toUpperCase()];
    const player = room && room.players[playerId];
    if (!room || !player || player.isBot || !tokenMatches(player, token)) {
      return callback({ ok: false, error: "Sesion no valida o sala cerrada." });
    }
    if (!player.connected && player.disconnectedAt &&
        Date.now() - player.disconnectedAt > RECONNECT_GRACE_MS) {
      return callback({ ok: false, error: "La ventana de reconexion caduco." });
    }
    // Si habia otra conexion viva con esta identidad, la nueva manda.
    if (player.socketId && player.socketId !== socket.id) {
      const old = io.sockets.sockets.get(player.socketId);
      if (old) { old.data = {}; old.disconnect(true); }
    }
    player.socketId = socket.id;
    player.connected = true;
    player.disconnectedAt = null;
    socket.data = { code: room.code, playerId: player.id };
    socket.join(room.code);
    clearTimeout(room.cleanupTimer);
    if (room.hostId === player.id) clearTimeout(room.hostMigrationTimer);
    callback({ ok: true, ...snapshotFor(room, player) });
    broadcastPlayerList(room);
    broadcastRoomSettings(room);
    sendSystemMessage(room, `🔌 ${player.name} se reconecto.`);
  });

  socket.on("set_timer_preset", ({ code, preset }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "lobby") return;
    if (!TIMER_PRESETS[preset]) return;
    room.timerPreset = preset;
    broadcastRoomSettings(room);
  });

  socket.on("set_game_mode", ({ code, mode }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "lobby") return;
    if (mode !== null && !["clasica", "pueblo", "caos", "personalizada"].includes(mode)) return;
    room.gameMode = mode;
    room.compositionPool = null;
    broadcastRoomSettings(room);
    broadcastComposition(room);
  });

  socket.on("set_custom_role", ({ code, roleId, enabled }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "lobby") return;
    const { ROLES } = require("./roles");
    if (!ROLES[roleId]) return;
    if (!room.customRoles) room.customRoles = Object.keys(ROLES);
    const set = new Set(room.customRoles);
    if (enabled) set.add(roleId); else set.delete(roleId);
    room.customRoles = [...set];
    room.compositionPool = null;
    broadcastRoomSettings(room);
    broadcastComposition(room);
  });

  socket.on("set_room_visibility", ({ code, isPublic }, callback) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "lobby") {
      if (typeof callback === "function") callback({ ok: false, error: "Solo el anfitrion puede cambiar la visibilidad en el lobby." });
      return;
    }
    room.isPublic = !!isPublic;
    broadcastRoomSettings(room);
    sendSystemMessage(room, room.isPublic
      ? "🌐 La sala ahora es publica: aparece en la lista de salas."
      : "🔒 La sala ahora es privada: solo se entra con el codigo.");
    if (typeof callback === "function") callback({ ok: true, isPublic: room.isPublic });
  });

  socket.on("set_room_password", ({ code, password }, callback) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "lobby") {
      if (typeof callback === "function") callback({ ok: false, error: "Solo el anfitrion puede cambiar la contrasena en el lobby." });
      return;
    }
    if (!password) {
      room.passwordHash = null;
    } else if (validPassword(password)) {
      room.passwordHash = hashPassword(password);
    } else {
      if (typeof callback === "function") callback({ ok: false, error: "La contrasena debe tener entre 4 y 64 caracteres." });
      return;
    }
    broadcastRoomSettings(room);
    sendSystemMessage(room, room.passwordHash
      ? "🔑 La sala ahora pide contrasena para entrar."
      : "🔓 La sala ya no pide contrasena.");
    if (typeof callback === "function") callback({ ok: true, hasPassword: !!room.passwordHash });
  });

  // Moderacion del anfitrion. En lobby/ended expulsa de la sala. A mitad de
  // partida el expulsado muere (rol anunciado, cadenas incluidas), pierde su
  // sesion y no puede reconectar; si era el Bufon, no cuenta como su victoria.
  socket.on("kick_player", ({ code, targetId }, callback) => {
    const { room, player } = getPlayer(socket, code);
    const fail = (error) => { if (typeof callback === "function") callback({ ok: false, error }); };
    if (!room || !isHost(room, player)) return fail("Solo el anfitrion puede expulsar.");
    const target = room.players[targetId];
    if (!target) return fail("Ese jugador ya no esta en la sala.");
    if (target.id === player.id) return fail("No puedes expulsarte a ti mismo.");
    const targetSocket = target.socketId ? io.sockets.sockets.get(target.socketId) : null;
    const ejectSocket = () => {
      if (!targetSocket) return;
      targetSocket.emit("kicked", { message: "El anfitrion te ha expulsado de la sala." });
      targetSocket.leave(room.code);
      targetSocket.data = {};
    };
    delete room.mutedPlayers[target.id];
    if (room.phase === "lobby" || room.phase === "ended") {
      ejectSocket();
      room.removePlayer(target.id);
      room.compositionPool = null;
      broadcastPlayerList(room);
      broadcastComposition(room);
      sendSystemMessage(room, `🚪 ${target.name} fue expulsado de la sala.`);
      if (room.humanPlayers().length === 0) closeRoom(room);
      if (typeof callback === "function") callback({ ok: true });
      return;
    }
    // Mitad de partida: muerte segura sin romper victoria ni cadenas.
    target.expelled = true;
    target.tokenHash = null;
    delete room.votes[target.id];
    if (room.nightState) {
      if (room.nightState.wolfVotes) delete room.nightState.wolfVotes[target.id];
      if (room.nightState.intents) delete room.nightState.intents[target.id];
      if (room.nightState.partialActions) delete room.nightState.partialActions[target.id];
      if (room.nightState.actedPlayerIds) room.nightState.actedPlayerIds.delete(target.id);
    }
    if (room.ravenMarkId === target.id) room.ravenMarkId = null;
    ejectSocket();
    if (target.alive) {
      const deaths = [];
      const wasJester = target.role && target.role.id === "jester";
      applyDeath(room, target.id, deaths, "expulsion del anfitrion");
      if (wasJester) room.jesterEliminated = false;
      sendSystemMessage(room, `🚪 ${target.name} fue expulsado por el anfitrion y muere. Su rol era: ${target.role.name}.`);
      room._chainNotes = [];
      processDeathChains(room, deaths, "kick");
      const kickNotes = room._chainNotes || [];
      room._chainNotes = [];
      emitEventAnnouncement(room, {
        kind: "expelled_death", icon: "🚪", kicker: "Expulsión del anfitrión",
        title: `${target.name} ha sido expulsado y muere`,
        subtitle: deaths.map((p) => `${p.name} era ${p.role.name}.`).join(" "),
        details: kickNotes,
        cards: deaths.map((p) => announcementCard(p, p.id === target.id ? "Expulsado por el anfitrión" : "Muere en la cadena")),
        durationMs: 4200, minMs: 1000, sound: "death", vibrate: true,
      });
      if (wasJester) room.jesterEliminated = false;
    } else {
      sendSystemMessage(room, `🚪 ${target.name} fue expulsado de la sala.`);
    }
    broadcastPlayerList(room);
    if (room.phase === "voting") broadcastVoteTally(room);
    if (room.phase === "night") broadcastWolfVoteTally(room);
    const winner = room.checkWinCondition();
    if (winner) {
      room.winner = winner;
      endGame(room, winner);
    } else {
      checkEarlyAdvanceNight(room);
      checkEarlyAdvanceVoting(room);
      persistSoon(room);
    }
    if (typeof callback === "function") callback({ ok: true });
  });

  socket.on("set_mute", ({ code, targetId, muted, durationMinutes }, callback) => {
    const { room, player } = getPlayer(socket, code);
    const fail = (error) => { if (typeof callback === "function") callback({ ok: false, error }); };
    if (!room || !isHost(room, player)) return fail("Solo el anfitrion puede silenciar.");
    const target = room.players[targetId];
    if (!target) return fail("Ese jugador ya no esta en la sala.");
    if (target.id === player.id) return fail("No puedes silenciarte a ti mismo.");
    if (target.isBot) return fail("Los bots no escriben en el chat.");
    if (!muted) {
      delete room.mutedPlayers[target.id];
      sendSystemMessage(room, `🔊 ${target.name} ya puede hablar.`);
    } else {
      const minutes = [0, 1, 5, 15, 60].includes(durationMinutes) ? durationMinutes : 5;
      room.mutedPlayers[target.id] = { until: minutes ? Date.now() + minutes * 60000 : null };
      sendSystemMessage(room, minutes
        ? `🔇 ${target.name} esta silenciado ${minutes} minuto(s).`
        : `🔇 ${target.name} esta silenciado hasta que el anfitrion lo quite.`);
      if (target.socketId) io.to(target.socketId).emit("muted", { mutedUntil: room.mutedPlayers[target.id].until });
    }
    broadcastPlayerList(room);
    persistSoon(room);
    if (typeof callback === "function") callback({ ok: true, muted: !!mutedInfo(room, target.id) });
  });

  socket.on("judge_annul", ({ code }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !player) return;
    annulVoting(room, player);
  });

  socket.on("add_bot", ({ code }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "lobby") return;
    if (room.playerList().length >= MAX_PLAYERS) return;
    const bot = room.addBot();
    room.compositionPool = null;
    broadcastPlayerList(room);
    broadcastComposition(room);
    sendSystemMessage(room, `${bot.name} se unio a la sala.`);
  });

  socket.on("remove_bot", ({ code, botId }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "lobby") return;
    const bot = room.players[botId];
    if (!bot || !bot.isBot) return;
    room.removePlayer(botId);
    room.compositionPool = null;
    broadcastPlayerList(room);
    broadcastComposition(room);
    sendSystemMessage(room, `${bot.name} (bot) fue eliminado de la sala.`);
  });

  socket.on("rematch", ({ code }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "ended") return;
    room.winner = null;
    // Los espectadores pasan a jugadores para la revancha si hay sitio.
    Object.values(room.spectators).forEach((spec) => {
      if (room.playerList().length >= MAX_PLAYERS) return;
      const specSocket = io.sockets.sockets.get(spec.id);
      if (!specSocket) return;
      const newId = newPlayerId();
      const newPlayer = room.addPlayer(newId, spec.name, spec.avatar, spec.id);
      const session = issueSession(room, newPlayer);
      specSocket.data = { code: room.code, playerId: newId };
      specSocket.emit("session_issued", session);
      delete room.spectators[spec.id];
    });
    room.resetForRematch();
    room.lastEventAnnouncement = null;
    room.eventSeq = 0;
    io.to(room.code).emit("rematch_reset", {});
    broadcastPlayerList(room);
    broadcastRoomSettings(room);
    broadcastComposition(room);
    sendSystemMessage(room, "🔁 Revancha: la sala vuelve al lobby con los mismos jugadores.");
    broadcastPublicRooms();
    persistSoon(room);
  });

  socket.on("start_game", ({ code }, callback) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "lobby") return;
    const error = room.compositionError();
    if (error) {
      io.to(socket.id).emit("start_rejected", { message: error });
      if (typeof callback === "function") callback({ ok: false, error });
      return;
    }
    if (typeof callback === "function") callback({ ok: true });

    room.winner = null;
    room.assignRoles();
    room.eventSeq = 0;
    room.lastEventAnnouncement = null;
    room.playerList().filter((p) => !p.isBot && p.socketId).forEach((p) => {
      io.to(p.socketId).emit("role_assigned", rolePayload(room, p));
      emitEventAnnouncement(room, {
        kind: "game_start", icon: "🎮", kicker: "La partida ha comenzado",
        title: "Tu carta te espera",
        subtitle: "Tócala en privado para revelar tu rol. Que nadie mire.",
        cards: [{ playerId: p.id, name: p.name, roleId: null, roleName: "Tu rol, en secreto", team: "good", cause: "Toca tu carta para revelarla", covered: true }],
        durationMs: 2600, minMs: 800, sound: "day", vibrate: true,
      }, { onlyPlayerIds: [p.id] });
    });
    broadcastPlayerList(room); // paquete 7: cartas segun quien mira (manada incluida)

    if (room.lovePairs.length > 0) {
      sendSystemMessage(room, "💕 Dos corazones han sido unidos esta noche. Ninguno sabe quien mas lo sabe...");
    }
    sendSystemMessage(room, "🎮 La partida ha comenzado. Revisa tu rol en privado.");
    broadcastPublicRooms();
    persistSoon(room);
    startInitialCountdown(room);
  });

  socket.on("leave_room", ({ code }) => {
    const room = rooms[(code || socket.data.code || "").toUpperCase()];
    if (!room) return;
    if (socket.data.spectator) {
      const spec = room.spectators[socket.id];
      delete room.spectators[socket.id];
      socket.leave(room.code);
      socket.data = {};
      if (spec) sendSystemMessage(room, `${spec.name} dejo de mirar la partida.`);
      scheduleCleanup(room);
      return;
    }
    const { player } = getPlayer(socket, code);
    if (!player) return;
    const wasHost = room.hostId === player.id;
    delete room.mutedPlayers[player.id];
    room.removePlayer(player.id);
    room.compositionPool = null;
    socket.leave(room.code);
    socket.data = {};
    broadcastPlayerList(room);
    sendSystemMessage(room, `${player.name} abandono la sala.`);
    if (room.humanPlayers().length === 0) return closeRoom(room);
    broadcastComposition(room);
    if (wasHost) migrateHost(room);
    scheduleCleanup(room);
  });

  socket.on("night_action", ({ code, targetId }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || room.phase !== "night" || !player || !player.alive) return;
    if (!canActAtNight(room, player)) return;
    const partial = room.nightState.partialActions && room.nightState.partialActions[player.id];
    if (!partial && !validateNightTarget(room, player, targetId)) return;
    const res = registerNightIntent(room, player, targetId);
    if (!res.ok) return;
    if (res.needsSecond) {
      io.to(socket.id).emit("night_action_request", nightActionRequestFor(room, player, 2));
      return;
    }
    io.to(socket.id).emit("night_action_result", { type: "action_confirm", roleName: player.role.name });
    persistSoon(room);
    checkEarlyAdvanceNight(room);
  });

  socket.on("day_action", ({ code, targetId }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || room.phase !== "day" || !player || !player.alive) return;
    const role = player.role;
    if (!role.hasDayActionOnce || room.usedOnceAbilities.has(player.id)) return;
    if (!validateDayTarget(room, player, targetId)) {
      io.to(socket.id).emit("day_action_rejected", { message: "Ese jugador no es un objetivo valido para tu habilidad." });
      return;
    }
    const result = role.resolveDayAction ? role.resolveDayAction(room, player.id, targetId) : null;
    if (!result) {
      io.to(socket.id).emit("day_action_rejected", { message: "Ese jugador no es un objetivo valido para tu habilidad." });
      return;
    }
    room.usedOnceAbilities.add(player.id);
    if (result.type === "witch_reveal") {
      room.knownGoodIds.add(targetId);
      room.knownGoodRoles[targetId] = room.players[targetId].role.id;
      addScore(room, player.id, 1);
      sendSystemMessage(room, `🧙 La Bruja revela que ${result.targetName} es ${result.roleName}.`);
    emitEventAnnouncement(room, {
      kind: "reveal", icon: "🧙", kicker: "Revelación pública",
      title: `${result.targetName} es ${result.roleName}`,
      subtitle: "La Bruja ha revelado su carta frente a todo el pueblo.",
      cards: [announcementCard(room.players[targetId], "Carta revelada por la Bruja")],
      durationMs: 3400, minMs: 900, sound: "turn", vibrate: true,
    });
      emitEventAnnouncement(room, {
        kind: "reveal", icon: "🧙", kicker: "Revelación pública",
        title: `${result.targetName} es ${result.roleName}`,
        subtitle: "La Bruja ha revelado su carta frente a todo el pueblo.",
        cards: [announcementCard(room.players[targetId], "Carta revelada por la Bruja")],
        durationMs: 3400, minMs: 900, sound: "turn", vibrate: true,
      });
    }
    if (result.type === "wolf_shaman_protect") {
      room.dayState.protectedBy = player.id;
      sendSystemMessage(room, "El Chamán Lobo ha protegido a alguien del linchamiento de hoy.");
    emitEventAnnouncement(room, {
      kind: "protection", icon: "🪶", kicker: "Protección oculta",
      title: "Alguien está protegido",
      subtitle: "El Chamán Lobo ha protegido a un jugador del linchamiento de hoy. No se sabe a quién.",
      durationMs: 2800, minMs: 800, sound: "turn",
    });
      emitEventAnnouncement(room, {
        kind: "protection", icon: "🪶", kicker: "Protección oculta",
        title: "Alguien está protegido",
        subtitle: "El Chamán Lobo ha protegido a un jugador del linchamiento de hoy. No se sabe a quién.",
        durationMs: 2800, minMs: 800, sound: "turn",
      });
    }
  });

  socket.on("day_vote", ({ code, targetId }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || room.phase !== "voting" || !player || !player.alive) return;
    if (targetId === player.id) return;
    registerVote(room, player.id, targetId);
  });

  socket.on("chat_message", ({ code, text }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !player) return; // espectadores no hablan con los vivos
    if (!player.alive && room.phase !== "lobby" && room.phase !== "ended") return;
    if (chatBlockedByMute(socket, room, player)) return;
    const clean = sanitizeChatText(text);
    if (!clean || !chatRateOk(socket)) return;
    recordPublicAccusation(room, player, clean);
    const msg = { author: player.name, text: clean, ts: Date.now() };
    room.chatLog.push(msg);
    if (room.chatLog.length > 200) room.chatLog.splice(0, room.chatLog.length - 200);
    io.to(room.code).emit("chat_message", msg);
    persistSoon(room);
  });

  socket.on("wolf_chat_message", ({ code, text }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !player || !player.alive || player.role.team !== "evil") return;
    if (chatBlockedByMute(socket, room, player)) return;
    const clean = sanitizeChatText(text);
    if (!clean || !chatRateOk(socket)) return;
    sendWolfChatMessage(room, player.name, clean, player.id);
    persistSoon(room);
  });

  socket.on("lover_chat_message", ({ code, text }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !player || !player.alive || !room.isLover(player.id)) return;
    if (chatBlockedByMute(socket, room, player)) return;
    const clean = sanitizeChatText(text);
    if (!clean || !chatRateOk(socket)) return;
    sendLoverChatMessage(room, player.id, player.name, clean);
    persistSoon(room);
  });

  socket.on("disconnect", () => {
    const room = rooms[socket.data.code || ""];
    if (!room) return;
    if (socket.data.spectator) {
      delete room.spectators[socket.id];
      scheduleCleanup(room);
      return;
    }
    const player = room.players[socket.data.playerId];
    if (!player || player.socketId !== socket.id) return;
    // No se borra: queda desconectado y puede volver con su token (gracia).
    player.connected = false;
    player.socketId = null;
    player.disconnectedAt = Date.now();
    broadcastPlayerList(room);
    sendSystemMessage(room, `🔌 ${player.name} se desconecto. Puede reconectarse a la partida.`);
    if (room.hostId === player.id) scheduleHostMigration(room);
    scheduleCleanup(room);
    persistSoon(room);
  });
});

// --- Paquete 6: reanudar salas restauradas tras un reinicio del proceso ---
function resumeRestoredRoom(room) {
  broadcastPublicRooms();
  const host = room.players[room.hostId];
  if (room.phase === "lobby" || room.phase === "ended") {
    if (host && !host.isBot && !host.connected) scheduleHostMigration(room);
    scheduleCleanup(room);
    return;
  }
  const remaining = room.phaseEndsAt ? room.phaseEndsAt - Date.now() : 0;
  // Si el servidor estuvo caido mas que la fase, se dan unos segundos para
  // reconectar antes de resolver; si no, se respeta el tiempo que quedaba.
  const ms = Math.max(remaining, 5000);
  const action = room.pendingTransition;
  const finish = () => {
    if (action === "starting_done") { room.dayNumber = 1; startVotingPhase(room); }
    else if (action === "resolve_night") resolveNight(room);
    else if (action === "after_night") {
      if (room.winner) endGame(room, room.winner);
      else startDayPhaseAfterAnnouncement(room);
    } else if (action === "start_voting") startVotingPhase(room);
    else if (action === "resolve_voting") resolveVoting(room);
    else if (action === "after_voting" || action === "after_annul") {
      if (room.winner) endGame(room, room.winner);
      else {
        room.dayState = {};
        room.ravenMarkId = null;
        room.voteRound = 1;
        room.runoffCandidateIds = null;
        startNightPhase(room);
      }
    } else if (room.phase === "night") resolveNight(room);
    else if (room.phase === "voting") resolveVoting(room);
    else if (room.phase === "day") startVotingPhase(room);
    else if (room.phase === "starting") { room.dayNumber = 1; startVotingPhase(room); }
  };
  room.phaseEndsAt = Date.now() + ms;
  room.phaseTimer = setTimeout(finish, ms);
  scheduleCleanup(room);
  checkEarlyAdvanceNight(room);
  checkEarlyAdvanceVoting(room);
}
Object.values(rooms).forEach(resumeRestoredRoom);
if (Object.keys(rooms).length) {
  console.log(`Salas restauradas tras reinicio: ${Object.keys(rooms).length}`);
}

server.listen(PORT, () => {
  console.log(`Servidor de Hombre Lobo escuchando en puerto ${PORT}`);
});
