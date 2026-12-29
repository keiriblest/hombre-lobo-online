// server/index.js
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Room } = require("./gameState");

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

const rooms = {};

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
function getPlayer(socket, code) {
  const room = rooms[(code || socket.data.code || "").toUpperCase()];
  if (!room || !socket.data.playerId) return { room: null, player: null };
  return { room, player: room.players[socket.data.playerId] || null };
}
function isHost(room, player) { return !!player && room.hostId === player.id; }
function rolePayload(room, p) {
  const partnerId = room.getLoverPartner(p.id);
  return {
    role: p.role.id, roleName: p.role.name, team: p.role.team,
    description: p.role.description, hasDayActionOnce: !!p.role.hasDayActionOnce,
    isLover: !!partnerId,
    loverPartnerName: partnerId && room.players[partnerId] ? room.players[partnerId].name : null,
  };
}
function broadcastRoomSettings(room) {
  io.to(room.code).emit("room_settings", { timerPreset: room.timerPreset, hostId: room.hostId });
}
function broadcastComposition(room) {
  io.to(room.code).emit("composition_update", { composition: room.compositionSummary() });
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

function publicPlayerList(room) {
  return room.playerList().map((p) => ({
    id: p.id, name: p.name, alive: p.alive, avatar: p.avatar, isBot: p.isBot,
    connected: p.isBot ? true : !!p.connected, isHost: room.hostId === p.id,
    // El rol del muerto se anuncia (decision de Keiri): se muestra en su ficha gris.
    deadRoleName: !p.alive && p.role ? p.role.name : null,
  }));
}

function broadcastPlayerList(room) {
  io.to(room.code).emit("player_list", publicPlayerList(room));
}

function sendSystemMessage(room, text) {
  const msg = { author: "Sistema", text, ts: Date.now() };
  room.chatLog.push(msg);
  if (room.chatLog.length > 200) room.chatLog.splice(0, room.chatLog.length - 200);
  io.to(room.code).emit("chat_message", msg);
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
  if (targetId === player.id && !["doctor", "druid"].includes(role.id)) return false;
  if (role.id === "werewolf" || role.id === "alpha_wolf") {
    if (target.role.team !== "good") return false;
    if (target.role.id === "king" && room.isKingImmuneAtNight()) return false;
  }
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
  if (result.type === "seer_result") {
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
  if (role.team === "evil" && (role.id === "werewolf" || role.id === "alpha_wolf")) {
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
  if (["seer", "mystic", "bard", "assassin", "thief", "nightmare", "vampire"].includes(role.id)) {
    const mem = botMemory(room, bot);
    candidates.forEach((c) => {
      if (mem.knownEvil[c.id] || mem.knownGood[c.id]) scores[c.id] -= 6;
    });
    return pickByScore(candidates, scores);
  }
  return candidates[Math.floor(Math.random() * candidates.length)].id;
}

function runBotNightActions(room) {
  room.botsAlive().forEach((bot) => {
    const role = bot.role;
    const alreadyUsedOnce = role.hasNightActionOnce && room.usedOnceAbilities.has(bot.id);
    if ((role.hasNightAction || role.hasNightActionOnce) && !alreadyUsedOnce) {
      if (room.nightState.disabledPlayerIds.has(bot.id)) return;
      if (room.nightState.goodActionsBlocked && role.team === "good") return;
      const targetId = botChooseNightTarget(room, bot);
      if (!targetId || !role.resolveNightAction) return;

      const result = role.resolveNightAction(room, bot.id, targetId);
      if (!result) return;
      (room.nightState.actedPlayerIds = room.nightState.actedPlayerIds || new Set()).add(bot.id);
      if (role.hasNightActionOnce) room.usedOnceAbilities.add(bot.id);
      rememberBotResult(room, bot, result);
      if (role.id === "doctor") (room.nightState.protectedBy = room.nightState.protectedBy || {})[targetId] = bot.id;
      if (role.id === "necromancer") room.nightState.revivedBy = bot.id;

      if (role.id === "seer") room.nightState.seerResults[bot.id] = result;
      if (role.id === "mystic") room.nightState.mysticResults[bot.id] = result;
      if (role.id === "bard") room.nightState.bardResults[bot.id] = result;
      if (role.id === "werewolf" || role.id === "alpha_wolf") broadcastWolfVoteTally(room);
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
    }
    if (result.type === "wolf_shaman_protect") {
      room.dayState.protectedBy = bot.id;
      sendSystemMessage(room, "El Chamán Lobo ha protegido a alguien del linchamiento de hoy.");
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

  const pending = room.alivePlayers()
    .filter((p) => !room.votes[p.id])
    .map((p) => ({ id: p.id, name: p.name }));
  io.to(room.code).emit("vote_tally", {
    tally, detail, pending,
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
  const candidates = player.role.id === "necromancer"
    ? Object.keys(room.deadPlayers)
    : room.alivePlayers().map((p) => p.id);
  return candidates.some((id) => validateNightTarget(room, player, id));
}
function expectedNightActors(room) {
  const ns = room.nightState;
  return room.alivePlayers().filter((p) => {
    const role = p.role;
    if (!role.hasNightAction && !role.hasNightActionOnce) return false;
    if (role.hasNightActionOnce && room.usedOnceAbilities.has(p.id)) return false;
    if (ns.disabledPlayerIds && ns.disabledPlayerIds.has(p.id)) return false;
    if (ns.goodActionsBlocked && role.team === "good") return false;
    return hasValidNightTarget(room, p);
  });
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
function nightActionRequestFor(room, player) {
  const role = player.role;
  const kingImmune = room.isKingImmuneAtNight();
  let targets = room.alivePlayers()
    .filter((p) => p.id !== player.id || ["doctor", "druid"].includes(role.id))
    .map((p) => ({ id: p.id, name: p.name }));
  if (role.id === "necromancer") {
    targets = Object.values(room.deadPlayers)
      .filter((p) => p.role.team === "good")
      .map((p) => ({ id: p.id, name: p.name }));
  }
  if ((role.id === "werewolf" || role.id === "alpha_wolf") && kingImmune) {
    targets = targets.filter((t) => room.players[t.id].role.id !== "king");
  }
  return {
    role: role.id, roleName: role.name, isOnce: !!role.hasNightActionOnce,
    targets, isWolfVote: role.id === "werewolf" || role.id === "alpha_wolf",
  };
}
function pendingActionFor(room, player) {
  if (!player.alive || !player.role) return null;
  if (room.phase === "night") {
    if (!expectedNightActors(room).some((p) => p.id === player.id)) return null;
    const acted = room.nightState.actedPlayerIds || new Set();
    const isWolf = player.role.id === "werewolf" || player.role.id === "alpha_wolf";
    if (acted.has(player.id) && !isWolf) return null;
    return { event: "night_action_request", data: nightActionRequestFor(room, player) };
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
    players: publicPlayerList(room),
    chatLog: chatHistoryFor(room, player),
    composition: room.compositionSummary(),
    voteRound: room.voteRound || 1,
    runoffCandidateIds: room.voteRound === 2 ? room.runoffCandidateIds : null,
  };
  if (player) {
    snap.playerId = player.id;
    snap.isHost = isHost(room, player);
    snap.alive = player.alive;
    snap.usedOnceAbility = room.usedOnceAbilities.has(player.id);
    if (player.role) snap.role = rolePayload(room, player);
    snap.pendingAction = pendingActionFor(room, player);
    snap.myVote = room.votes[player.id] || null;
    if (player.role && player.role.team === "evil") {
      const tally = {};
      Object.values(room.nightState.wolfVotes || {}).forEach((t) => { tally[t] = (tally[t] || 0) + 1; });
      snap.wolfVoteTally = tally;
    }
  }
  if (room.phase === "voting") {
    const tally = {};
    Object.values(room.votes).forEach((t) => { tally[t] = (tally[t] || 0) + 1; });
    snap.voteTally = tally;
    snap.votePending = room.alivePlayers().filter((p) => !room.votes[p.id]).map((p) => ({ id: p.id, name: p.name }));
  }
  if (room.phase === "ended" && room.winner) {
    snap.gameOver = {
      winner: room.winner, gameId: room.gameId, mvp: room.mvp || null,
      roles: room.playerList().map((p) => ({ name: p.name, role: p.role.name, roleId: p.role.id, team: p.role.team, isLover: room.isLover(p.id) })),
    };
  }
  return snap;
}
function setPhaseTimer(room, ms, fn) {
  clearTimeout(room.phaseTimer);
  clearTimeout(room.earlyAdvanceTimer);
  room._resolving = false;
  room.phaseEndsAt = Date.now() + ms;
  room.phaseTimer = setTimeout(fn, ms);
}

function startInitialCountdown(room) {
  room.phase = "starting";
  const d = durations(room);
  io.to(room.code).emit("phase_change", { phase: "starting", dayNumber: 0, durationMs: d.start });
  sendSystemMessage(room, `⏳ La partida comienza en ${d.startSeconds} segundos. Revisa tu rol.`);

  setPhaseTimer(room, d.start, () => {
    room.dayNumber = 1;
    startVotingPhase(room);
  });
}

function startNightPhase(room) {
  room.phase = "night";
  room.dayNumber += 1;
  room.resetNightState();

  io.to(room.code).emit("phase_change", { phase: "night", dayNumber: room.dayNumber, durationMs: durations(room).night });
  sendSystemMessage(room, `🌙 Cae la noche ${room.dayNumber}. Los roles con accion nocturna deben actuar.`);

  const cursedBySiren = room.nightState.sirenCurseActive;
  const cursedByKing = room.nightState.kingCurseActive;
  const kingImmune = room.isKingImmuneAtNight();

  room.alivePlayers().filter((p) => !p.isBot).forEach((player) => {
    const role = player.role;
    const alreadyUsedOnce = role.hasNightActionOnce && room.usedOnceAbilities.has(player.id);

    if ((role.hasNightAction || role.hasNightActionOnce) && !alreadyUsedOnce) {
      if (cursedBySiren && role.team === "good") return;
      if (cursedByKing && role.team === "good") return;

      if (player.socketId) io.to(player.socketId).emit("night_action_request", nightActionRequestFor(room, player));
    }
  });

  room.nightState.goodActionsBlocked = !!(cursedBySiren || cursedByKing);
  room.nightState.actedPlayerIds = new Set();

  runBotNightActions(room);
  broadcastWolfVoteTally(room);

  room.nightState.sirenCurseActive = false;
  room.nightState.kingCurseActive = false;

  setPhaseTimer(room, durations(room).night, () => resolveNight(room));
  checkEarlyAdvanceNight(room);
}

function resolveNight(room) {
  if (room.phase !== "night" || room._resolving) return;
  room._resolving = true;
  clearTimeout(room.earlyAdvanceTimer);
  const ns = room.nightState;

  Object.entries(ns.seerResults || {}).forEach(([playerId, result]) => {
    if (room.players[playerId] && room.players[playerId].socketId) io.to(room.players[playerId].socketId).emit("night_action_result", result);
  });
  Object.entries(ns.mysticResults || {}).forEach(([playerId, result]) => {
    if (room.players[playerId] && room.players[playerId].socketId) io.to(room.players[playerId].socketId).emit("night_action_result", result);
  });
  Object.entries(ns.bardResults || {}).forEach(([playerId, result]) => {
    if (room.players[playerId] && room.players[playerId].socketId) io.to(room.players[playerId].socketId).emit("night_action_result", result);
  });

  const summaryParts = [];
  if (ns.revivedPlayerId) {
    const revived = room.revivePlayer(ns.revivedPlayerId);
    if (revived) {
      addScore(room, ns.revivedBy, 2);
      summaryParts.push(`${revived.name} volvió de entre los muertos`);
      sendSystemMessage(room, `✨ Una fuerza misteriosa trae de vuelta a ${revived.name}.`);
    }
  }
  // Puntos por investigar a un malo (solo se ven al final, en el MVP).
  Object.entries(ns.seerResults || {}).forEach(([pid, r]) => { if (r.alignment === "malo") addScore(room, pid, 1); });
  Object.entries(ns.mysticResults || {}).forEach(([pid, r]) => {
    const t = room.players[r.targetId];
    if (t && t.role.team === "evil") addScore(room, pid, 1);
  });
  Object.entries(ns.bardResults || {}).forEach(([pid, r]) => {
    const t = room.players[r.targetId];
    if (t && t.role.team === "evil") addScore(room, pid, 1);
  });

  const voteCounts = {};
  Object.values(ns.wolfVotes).forEach((targetId) => {
    voteCounts[targetId] = (voteCounts[targetId] || 0) + 1;
  });

  let victimId = null;
  const entries = Object.entries(voteCounts);
  if (entries.length > 0) {
    const maxVotes = Math.max(...entries.map(([, c]) => c));
    const topTargets = entries.filter(([, c]) => c === maxVotes).map(([id]) => id);
    victimId = topTargets[Math.floor(Math.random() * topTargets.length)];
  }

  const deaths = [];

  // Ataque de lobos y objetivo del Assassin son muertes independientes:
  // el Assassin mata aunque los lobos ya hayan matado a otro.
  const attacks = [];
  if (victimId) attacks.push({ targetId: victimId, source: "wolves" });
  if (ns.assassinTargetId && ns.assassinTargetId !== victimId) {
    attacks.push({ targetId: ns.assassinTargetId, source: "assassin" });
  }

  attacks.forEach(({ targetId, source }) => {
    const victim = room.players[targetId];
    if (!victim || !victim.alive) return;

    if (source === "wolves" && ns.courtesanTarget && ns.courtesanTarget.targetId === targetId) {
      const courtesan = room.players[ns.courtesanTarget.actorId];
      if (courtesan && courtesan.alive) applyDeath(room, courtesan.id, deaths);
    } else if (ns.protectedPlayerIds.has(targetId)) {
      // Protegido por el Doctor: no muere
      if (ns.protectedBy && ns.protectedBy[targetId]) addScore(room, ns.protectedBy[targetId], 2);
    } else if (victim.role.id === "king" && room.isKingImmuneAtNight()) {
      // King inmune de noche de verdad, tambien ante el Assassin
    } else if (victim.role.passiveShieldOnce && !room.usedShields.has(targetId)) {
      room.usedShields.add(targetId);
      room.knownGoodIds.add(targetId);
      room.knownGoodRoles[targetId] = victim.role.id;
      summaryParts.push(`${victim.name} sobrevivió a un ataque gracias a su armadura`);
      sendSystemMessage(room, `🛡️ ${victim.name} sobrevive al ataque gracias a su armadura.`);
    } else if (source === "wolves" && victim.role.id === "lycan") {
      victim.role = require("./roles").ROLES.werewolf;
      room.knownEvilIds.add(targetId);
      summaryParts.push(`${victim.name} se transformó en Hombre Lobo`);
      if (victim.socketId) io.to(victim.socketId).emit("role_changed", { role: "werewolf", roleName: "Hombre Lobo", team: "evil" });
      sendSystemMessage(room, `🐺 Los lobos atacaron a ${victim.name} en la noche, pero se ha transformado en Hombre Lobo y ahora es parte de la manada.`);
    } else {
      applyDeath(room, targetId, deaths);
    }
  });

  // Puntos de ataque: lobos que acertaron y Asesino segun a quien elimino.
  attacks.forEach(({ targetId, source }) => {
    const victim = room.players[targetId];
    if (!victim || victim.alive) return;
    if (source === "wolves") {
      Object.entries(ns.wolfVotes).forEach(([voterId, t]) => { if (t === targetId) addScore(room, voterId, 1); });
    }
    if (source === "assassin") {
      const assassin = room.alivePlayers().concat(room.playerList().filter((x) => !x.alive))
        .find((x) => x.role.id === "assassin");
      if (assassin) addScore(room, assassin.id, victim.role.team === "evil" ? 3 : -2);
    }
  });

  deaths.slice().forEach((deadPlayer) => {
    const partnerId = room.getLoverPartner(deadPlayer.id);
    if (partnerId && room.players[partnerId] && room.players[partnerId].alive) {
      applyDeath(room, partnerId, deaths);
    }

    Object.entries(ns.druidLinks).forEach(([druidId, linkedId]) => {
      if (druidId === deadPlayer.id && room.players[linkedId] && room.players[linkedId].alive) {
        applyDeath(room, linkedId, deaths);
      }
    });

    if (deadPlayer.role.id === "hunter") {
      const shot = deadPlayer.role.onDeathNight ? deadPlayer.role.onDeathNight(room, deadPlayer.id) : null;
      if (shot && room.players[shot.targetId] && room.players[shot.targetId].alive) {
        applyDeath(room, shot.targetId, deaths);
        addScore(room, deadPlayer.id, 2);
        sendSystemMessage(room, `${deadPlayer.name} (Cazador) disparó antes de morir y eliminó a ${shot.targetName}.`);
      }
    }

    if (ns.townCrierWatchId === deadPlayer.id) {
      sendSystemMessage(room, `📢 El Pregonero revela: ${deadPlayer.name} era ${deadPlayer.role.name}.`);
    }
  });

  if (deaths.length === 0) {
    sendSystemMessage(room, "☀️ Amanece. Nadie murió esta noche. El pueblo puede debatir.");
  } else {
    deaths.forEach((p) => {
      sendSystemMessage(room, `💀 Amanece. ${p.name} fue atacado por los lobos durante la noche. Su rol era: ${p.role.name}.`);
    });
  }
  // Resumen del amanecer en un solo mensaje del narrador.
  const deathSummary = deaths.length
    ? `murieron ${deaths.map((p) => `${p.name} (${p.role.name})`).join(", ")}`
    : "nadie murió";
  const extraSummary = summaryParts.length ? ` Además: ${summaryParts.join("; ")}.` : "";
  sendSystemMessage(room, `🌅 Resumen de la noche ${room.dayNumber}: ${deathSummary}.${extraSummary}`);

  const winner = room.checkWinCondition();

  room.winner = winner || null;
  setPhaseTimer(room, durations(room).announcement, () => {
    if (winner) return endGame(room, winner);
    startDayPhaseAfterAnnouncement(room);
  });
}

function applyDeath(room, playerId, deathsArray) {
  const player = room.players[playerId];
  if (!player || !player.alive) return;
  room.killPlayer(playerId);
  deathsArray.push(player);
}

function startDayPhaseAfterAnnouncement(room) {
  room.phase = "day";
  io.to(room.code).emit("phase_change", { phase: "day", dayNumber: room.dayNumber, durationMs: durations(room).day });

  broadcastPlayerList(room);

  sendDayActionRequests(room);
  runBotDayActions(room);

  setPhaseTimer(room, durations(room).day, () => startVotingPhase(room));
}

function startVotingPhase(room) {
  room.phase = "voting";
  room.voteRound = 1;
  room.runoffCandidateIds = null;
  room.resetVotes();
  room.dayState = room.dayState || {};

  io.to(room.code).emit("phase_change", { phase: "voting", dayNumber: room.dayNumber, durationMs: durations(room).voting, round: 1, candidateIds: null });
  sendSystemMessage(room, "🗳️ Comienza la votación. Elige a quien crees que es un lobo.");
  broadcastVoteTally(room);

  setPhaseTimer(room, durations(room).voting, () => resolveVoting(room));
  runBotVotes(room);
  checkEarlyAdvanceVoting(room);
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
  sendSystemMessage(room, `⚖️ Empate entre ${names}. Segunda ronda corta: solo se puede votar a los empatados. Si vuelve a haber empate, nadie muere.`);
  broadcastVoteTally(room);
  setPhaseTimer(room, durationMs, () => resolveVoting(room));
  runBotVotes(room);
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

  if (lynchedId && room.dayState.lynchImmuneId === lynchedId) {
    sendSystemMessage(room, "🌀 Una fuerza oscura protege al acusado. El linchamiento no tiene efecto.");
    addScore(room, room.dayState.protectedBy, 2);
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
    } else {
      room.killPlayer(lynchedId);
      sendSystemMessage(room, `⚖️ ${target.name} fue linchado por el pueblo. Su rol era: ${target.role.name}.`);

      if (target.role.id === "siren") {
        room.nightState.sirenCurseActive = true;
      }
      if (target.role.id === "king") {
        room.nightState.kingCurseActive = true;
      }

      const partnerId = room.getLoverPartner(lynchedId);
      if (partnerId && room.players[partnerId] && room.players[partnerId].alive) {
        room.killPlayer(partnerId);
        sendSystemMessage(room, `💔 ${room.players[partnerId] ? room.players[partnerId].name : "Su pareja"} muere de pena junto a su amante.`);
      }
    }
  } else {
    sendSystemMessage(room, "🤷 El pueblo no logra ponerse de acuerdo. Nadie es linchado.");
  }

  broadcastPlayerList(room);

  const winner = room.checkWinCondition();

  room.winner = winner || null;
  setPhaseTimer(room, durations(room).announcement, () => {
    if (winner) return endGame(room, winner);
    room.dayState = {};
    room.voteRound = 1;
    room.runoffCandidateIds = null;
    startNightPhase(room);
  });
}

function endGame(room, winner) {
  room.phase = "ended";
  room.winner = winner;
  room.phaseEndsAt = null;
  clearTimeout(room.phaseTimer);
  clearTimeout(room.earlyAdvanceTimer);

  const winnerLabels = {
    good: "El pueblo gana la partida.",
    evil: "Los lobos ganan la partida.",
    jester: "El Bufón gana la partida.",
    lovers: "Los Amantes ganan la partida: son los ultimos dos en pie.",
  };

  room.alivePlayers().forEach((p) => addScore(room, p.id, 1));
  const ranked = room.playerList()
    .map((p) => ({ playerId: p.id, name: p.name, score: room.scoreboard[p.id] || 0 }))
    .sort((a, b) => b.score - a.score);
  room.mvp = ranked.length ? ranked[0] : null;

  io.to(room.code).emit("game_over", {
    winner, gameId: room.gameId, mvp: room.mvp,
    roles: room.playerList().map((p) => ({ name: p.name, role: p.role.name, roleId: p.role.id, team: p.role.team, isLover: room.isLover(p.id) })),
  });
  sendSystemMessage(room, `🏁 ${winnerLabels[winner] || "La partida ha terminado."}`);
}

io.on("connection", (socket) => {
  socket.data = {};

  socket.on("create_room", ({ playerName, avatar }, callback) => {
    if (typeof callback !== "function") return;
    const code = generateRoomCode();
    const playerId = newPlayerId();
    const room = new Room(code, playerId);
    const player = room.addPlayer(playerId, sanitizeName(playerName), sanitizeAvatar(avatar), socket.id);
    const session = issueSession(room, player);
    rooms[code] = room;
    socket.data = { code, playerId };
    socket.join(code);
    callback({ ok: true, ...session, isHost: true, timerPreset: room.timerPreset, phase: room.phase, composition: room.compositionSummary() });
    broadcastPlayerList(room);
    broadcastRoomSettings(room);
    broadcastComposition(room);
  });

  socket.on("join_room", ({ code, playerName, avatar }, callback) => {
    if (typeof callback !== "function") return;
    const room = rooms[(code || "").toUpperCase()];
    if (!room) return callback({ ok: false, error: "La sala no existe." });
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
    callback({ ok: true, ...session, isHost: false, timerPreset: room.timerPreset, phase: room.phase, composition: room.compositionSummary() });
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

  socket.on("add_bot", ({ code }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "lobby") return;
    if (room.playerList().length >= MAX_PLAYERS) return;
    const bot = room.addBot();
    room.compositionPool = null;
    broadcastPlayerList(room);
    broadcastComposition(room);
    sendSystemMessage(room, `${bot.name} (bot) se unio a la sala para pruebas.`);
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
    io.to(room.code).emit("rematch_reset", {});
    broadcastPlayerList(room);
    broadcastRoomSettings(room);
    broadcastComposition(room);
    sendSystemMessage(room, "🔁 Revancha: la sala vuelve al lobby con los mismos jugadores.");
  });

  socket.on("start_game", ({ code }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !isHost(room, player) || room.phase !== "lobby") return;
    if (room.playerList().length < 4) return;

    room.winner = null;
    room.assignRoles();
    room.playerList().filter((p) => !p.isBot && p.socketId).forEach((p) => {
      io.to(p.socketId).emit("role_assigned", rolePayload(room, p));
    });

    if (room.lovePairs.length > 0) {
      sendSystemMessage(room, "💕 Dos corazones han sido unidos por Cupido esta noche. Ninguno sabe quien mas lo sabe...");
    }
    sendSystemMessage(room, "🎮 La partida ha comenzado. Revisa tu rol en privado.");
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
    const role = player.role;
    if (!role.hasNightAction && !role.hasNightActionOnce) return;
    if (role.hasNightActionOnce && room.usedOnceAbilities.has(player.id)) return;
    if (room.nightState.disabledPlayerIds.has(player.id)) return;
    if (room.nightState.goodActionsBlocked && role.team === "good") return;
    if (!validateNightTarget(room, player, targetId)) return;
    const acted = room.nightState.actedPlayerIds || (room.nightState.actedPlayerIds = new Set());
    const isWolfVote = role.id === "werewolf" || role.id === "alpha_wolf";
    if (!isWolfVote && acted.has(player.id)) return;

    const result = role.resolveNightAction ? role.resolveNightAction(room, player.id, targetId) : null;
    if (!result) return;
    acted.add(player.id);
    if (role.hasNightActionOnce) room.usedOnceAbilities.add(player.id);
    if (role.id === "doctor") (room.nightState.protectedBy = room.nightState.protectedBy || {})[targetId] = player.id;
    if (role.id === "necromancer") room.nightState.revivedBy = player.id;
    if (role.id === "seer") room.nightState.seerResults[player.id] = result;
    if (role.id === "mystic") room.nightState.mysticResults[player.id] = result;
    if (role.id === "bard") room.nightState.bardResults[player.id] = result;
    if (isWolfVote) broadcastWolfVoteTally(room);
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
    }
    if (result.type === "wolf_shaman_protect") {
      room.dayState.protectedBy = player.id;
      sendSystemMessage(room, "El Chamán Lobo ha protegido a alguien del linchamiento de hoy.");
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
    const clean = sanitizeChatText(text);
    if (!clean || !chatRateOk(socket)) return;
    recordPublicAccusation(room, player, clean);
    const msg = { author: player.name, text: clean, ts: Date.now() };
    room.chatLog.push(msg);
    if (room.chatLog.length > 200) room.chatLog.splice(0, room.chatLog.length - 200);
    io.to(room.code).emit("chat_message", msg);
  });

  socket.on("wolf_chat_message", ({ code, text }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !player || !player.alive || player.role.team !== "evil") return;
    const clean = sanitizeChatText(text);
    if (!clean || !chatRateOk(socket)) return;
    sendWolfChatMessage(room, player.name, clean, player.id);
  });

  socket.on("lover_chat_message", ({ code, text }) => {
    const { room, player } = getPlayer(socket, code);
    if (!room || !player || !player.alive || !room.isLover(player.id)) return;
    const clean = sanitizeChatText(text);
    if (!clean || !chatRateOk(socket)) return;
    sendLoverChatMessage(room, player.id, player.name, clean);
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
  });
});

server.listen(PORT, () => {
  console.log(`Servidor de Hombre Lobo escuchando en puerto ${PORT}`);
});
