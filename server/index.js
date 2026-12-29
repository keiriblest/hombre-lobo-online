// server/index.js
const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Room } = require("./gameState");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" }, maxHttpBufferSize: 512e3 });

const PORT = process.env.PORT || 3000;
app.use(express.static(path.join(__dirname, "..", "client")));

const rooms = {};

const START_COUNTDOWN_MS = 20 * 1000;
const NIGHT_DURATION_MS = 45 * 1000;
const DAY_DURATION_MS = 90 * 1000;
const VOTING_DURATION_MS = 30 * 1000;
const ANNOUNCEMENT_DELAY_MS = 4 * 1000;
const MAX_PLAYERS = 20;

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
  return room.playerList().map((p) => ({ id: p.id, name: p.name, alive: p.alive, avatar: p.avatar, isBot: p.isBot }));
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

function sendWolfChatMessage(room, author, text) {
  const msg = { author, text, ts: Date.now(), wolfOnly: true };
  room.wolvesAlive().forEach((w) => {
    if (w.socketId) io.to(w.socketId).emit("chat_message", msg);
  });
}

function sendLoverChatMessage(room, authorId, author, text) {
  const partnerId = room.getLoverPartner(authorId);
  if (!partnerId) return;
  const msg = { author, text, ts: Date.now(), loverOnly: true };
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

function botChooseNightTarget(room, bot) {
  const role = bot.role;
  let candidates = room.alivePlayers().filter((p) => p.id !== bot.id || ["doctor", "druid"].includes(role.id));

  if (role.id === "necromancer") {
    candidates = Object.values(room.deadPlayers).filter((p) => p.role.team === "good");
  } else if (role.team === "evil" && (role.id === "werewolf" || role.id === "alpha_wolf")) {
    candidates = room.alivePlayers().filter((p) => {
      if (p.role.team !== "good") return false;
      if (p.role.id === "king" && room.isKingImmuneAtNight()) return false;
      return true;
    });
  }

  if (candidates.length === 0) return null;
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
      if (role.hasNightActionOnce) room.usedOnceAbilities.add(bot.id);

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

    const targets = getDayActionTargets(room, role, bot.id)
      .filter((t) => validateDayTarget(room, bot, t.id));
    if (targets.length === 0) return;
    const targetId = targets[Math.floor(Math.random() * targets.length)].id;

    const result = role.resolveDayAction ? role.resolveDayAction(room, bot.id, targetId) : null;
    if (!result) return;
    room.usedOnceAbilities.add(bot.id);

    if (result.type === "witch_reveal") {
      sendSystemMessage(room, `🧙 La Witch revela que ${result.targetName} es ${result.roleName}.`);
    }
    if (result.type === "wolf_shaman_protect") {
      sendSystemMessage(room, "El Wolf Shaman ha protegido a alguien del linchamiento de hoy.");
    }
  });
}

function runBotVotes(room) {
  room.botsAlive().forEach((bot) => {
    const candidates = room.alivePlayers().filter((p) => p.id !== bot.id);
    if (candidates.length === 0) return;
    const targetId = candidates[Math.floor(Math.random() * candidates.length)].id;
    registerVote(room, bot.id, targetId);
  });
}

function registerVote(room, voterId, targetId) {
  const voter = room.players[voterId];
  const targetPlayer = room.players[targetId];
  if (!voter || !voter.alive) return false;
  if (!targetPlayer || !targetPlayer.alive || targetId === voterId) return false;
  room.votes[voterId] = targetId;

  const target = room.players[targetId];
  if (target) {
    sendSystemMessage(room, `🗳️ ${voter.name} vota por ${target.name}.`);
  }

  broadcastVoteTally(room);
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

  io.to(room.code).emit("vote_tally", { tally, detail });
}

function startInitialCountdown(room) {
  room.phase = "starting";
  io.to(room.code).emit("phase_change", { phase: "starting", dayNumber: 0, durationMs: START_COUNTDOWN_MS });
  sendSystemMessage(room, "⏳ La partida comienza en 20 segundos. Revisa tu rol.");

  clearTimeout(room.phaseTimer);
  room.phaseTimer = setTimeout(() => {
    room.dayNumber = 1;
    startVotingPhase(room);
  }, START_COUNTDOWN_MS);
}

function startNightPhase(room) {
  room.phase = "night";
  room.dayNumber += 1;
  room.resetNightState();

  io.to(room.code).emit("phase_change", { phase: "night", dayNumber: room.dayNumber, durationMs: NIGHT_DURATION_MS });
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

      io.to(player.socketId).emit("night_action_request", {
        role: role.id,
        roleName: role.name,
        isOnce: !!role.hasNightActionOnce,
        targets,
        isWolfVote: role.id === "werewolf" || role.id === "alpha_wolf",
      });
    }
  });

  room.nightState.goodActionsBlocked = !!(cursedBySiren || cursedByKing);
  room.nightState.actedPlayerIds = new Set();

  runBotNightActions(room);
  broadcastWolfVoteTally(room);

  room.nightState.sirenCurseActive = false;
  room.nightState.kingCurseActive = false;

  clearTimeout(room.phaseTimer);
  room.phaseTimer = setTimeout(() => resolveNight(room), NIGHT_DURATION_MS);
}

function resolveNight(room) {
  const ns = room.nightState;

  Object.entries(ns.seerResults || {}).forEach(([playerId, result]) => {
    if (room.players[playerId] && room.players[playerId].socketId) io.to(playerId).emit("night_action_result", result);
  });
  Object.entries(ns.mysticResults || {}).forEach(([playerId, result]) => {
    if (room.players[playerId] && room.players[playerId].socketId) io.to(playerId).emit("night_action_result", result);
  });
  Object.entries(ns.bardResults || {}).forEach(([playerId, result]) => {
    if (room.players[playerId] && room.players[playerId].socketId) io.to(playerId).emit("night_action_result", result);
  });

  if (ns.revivedPlayerId) {
    const revived = room.revivePlayer(ns.revivedPlayerId);
    if (revived) {
      sendSystemMessage(room, `✨ Una fuerza misteriosa trae de vuelta a ${revived.name}.`);
    }
  }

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
    } else if (victim.role.id === "king" && room.isKingImmuneAtNight()) {
      // King inmune de noche de verdad, tambien ante el Assassin
    } else if (victim.role.passiveShieldOnce && !room.usedShields.has(targetId)) {
      room.usedShields.add(targetId);
      sendSystemMessage(room, `🛡️ ${victim.name} sobrevive al ataque gracias a su armadura.`);
    } else if (source === "wolves" && victim.role.id === "lycan") {
      victim.role = require("./roles").ROLES.werewolf;
      if (victim.socketId) io.to(victim.socketId).emit("role_changed", { role: "werewolf", roleName: "Werewolf", team: "evil" });
      sendSystemMessage(room, `🐺 Los lobos atacaron a ${victim.name} en la noche, pero se ha transformado en Werewolf y ahora es parte de la manada.`);
    } else {
      applyDeath(room, targetId, deaths);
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
        sendSystemMessage(room, `${deadPlayer.name} (Hunter) disparo antes de morir y elimino a ${shot.targetName}.`);
      }
    }

    if (ns.townCrierWatchId === deadPlayer.id) {
      sendSystemMessage(room, `📢 El Town Crier revela: ${deadPlayer.name} era ${deadPlayer.role.name}.`);
    }
  });

  if (deaths.length === 0) {
    sendSystemMessage(room, "☀️ Amanece. Nadie murio esta noche. El pueblo puede debatir.");
  } else {
    deaths.forEach((p) => {
      sendSystemMessage(room, `💀 Amanece. ${p.name} fue atacado por los lobos durante la noche. Su rol era: ${p.role.name}.`);
    });
  }

  const winner = room.checkWinCondition();

  clearTimeout(room.phaseTimer);
  room.phaseTimer = setTimeout(() => {
    if (winner) return endGame(room, winner);
    startDayPhaseAfterAnnouncement(room);
  }, ANNOUNCEMENT_DELAY_MS);
}

function applyDeath(room, playerId, deathsArray) {
  const player = room.players[playerId];
  if (!player || !player.alive) return;
  room.killPlayer(playerId);
  deathsArray.push(player);
}

function startDayPhaseAfterAnnouncement(room) {
  room.phase = "day";
  io.to(room.code).emit("phase_change", { phase: "day", dayNumber: room.dayNumber, durationMs: DAY_DURATION_MS });

  broadcastPlayerList(room);

  sendDayActionRequests(room);
  runBotDayActions(room);

  clearTimeout(room.phaseTimer);
  room.phaseTimer = setTimeout(() => startVotingPhase(room), DAY_DURATION_MS);
}

function startVotingPhase(room) {
  room.phase = "voting";
  room.resetVotes();
  room.dayState = room.dayState || {};

  io.to(room.code).emit("phase_change", { phase: "voting", dayNumber: room.dayNumber, durationMs: VOTING_DURATION_MS });
  sendSystemMessage(room, "🗳️ Comienza la votacion. Elige a quien crees que es un lobo.");
  broadcastVoteTally(room);

  runBotVotes(room);

  clearTimeout(room.phaseTimer);
  room.phaseTimer = setTimeout(() => resolveVoting(room), VOTING_DURATION_MS);
}

function resolveVoting(room) {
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
  if (entries.length > 0) {
    const maxVotes = Math.max(...entries.map(([, c]) => c));
    const topTargets = entries.filter(([, c]) => c === maxVotes).map(([id]) => id);
    if (topTargets.length === 1) lynchedId = topTargets[0];
  }

  if (lynchedId && room.dayState.lynchImmuneId === lynchedId) {
    sendSystemMessage(room, "🌀 Una fuerza oscura protege al acusado. El linchamiento no tiene efecto.");
    lynchedId = null;
  }

  if (lynchedId && room.players[lynchedId]) {
    const target = room.players[lynchedId];

    if (target.role.id === "princess" && !room.usedOnceAbilities.has(target.id)) {
      room.usedOnceAbilities.add(target.id);
      sendSystemMessage(room, `👑 ${target.name} revela ser la Princess y sobrevive al linchamiento.`);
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

  clearTimeout(room.phaseTimer);
  room.phaseTimer = setTimeout(() => {
    if (winner) return endGame(room, winner);
    room.dayState = {};
    startNightPhase(room);
  }, ANNOUNCEMENT_DELAY_MS);
}

function endGame(room, winner) {
  room.phase = "ended";
  clearTimeout(room.phaseTimer);

  const winnerLabels = {
    good: "El pueblo gana la partida.",
    evil: "Los lobos ganan la partida.",
    jester: "El Jester gana la partida.",
    lovers: "Los Amantes ganan la partida: son los ultimos dos en pie.",
  };

  io.to(room.code).emit("game_over", {
    winner,
    roles: room.playerList().map((p) => ({ name: p.name, role: p.role.name, roleId: p.role.id, team: p.role.team, isLover: room.isLover(p.id) })),
  });
  sendSystemMessage(room, `🏁 ${winnerLabels[winner] || "La partida ha terminado."}`);
}

io.on("connection", (socket) => {
  socket.on("create_room", ({ playerName, avatar }, callback) => {
    const code = generateRoomCode();
    const room = new Room(code, socket.id);
    room.addPlayer(socket.id, sanitizeName(playerName), sanitizeAvatar(avatar));
    rooms[code] = room;
    socket.join(code);
    callback({ ok: true, code });
    broadcastPlayerList(room);
  });

  socket.on("join_room", ({ code, playerName, avatar }, callback) => {
    const room = rooms[(code || "").toUpperCase()];
    if (!room) return callback({ ok: false, error: "La sala no existe." });
    if (room.phase !== "lobby") return callback({ ok: false, error: "La partida ya comenzo." });
    if (room.playerList().length >= MAX_PLAYERS) return callback({ ok: false, error: "La sala esta llena." });

    const cleanName = sanitizeName(playerName);
    room.addPlayer(socket.id, cleanName, sanitizeAvatar(avatar));
    socket.join(room.code);
    callback({ ok: true, code: room.code });
    broadcastPlayerList(room);
    sendSystemMessage(room, `${cleanName} se unio a la sala.`);
  });

  socket.on("add_bot", ({ code }) => {
    const room = rooms[code];
    if (!room) return;
    if (socket.id !== room.hostSocketId) return;
    if (room.phase !== "lobby") return;
    if (room.playerList().length >= MAX_PLAYERS) return;

    const bot = room.addBot();
    broadcastPlayerList(room);
    sendSystemMessage(room, `${bot.name} (bot) se unio a la sala para pruebas.`);
  });

  socket.on("remove_bot", ({ code, botId }) => {
    const room = rooms[code];
    if (!room) return;
    if (socket.id !== room.hostSocketId) return;
    if (room.phase !== "lobby") return;
    const bot = room.players[botId];
    if (!bot || !bot.isBot) return;

    room.removePlayer(botId);
    broadcastPlayerList(room);
    sendSystemMessage(room, `${bot.name} (bot) fue eliminado de la sala.`);
  });

  socket.on("rematch", ({ code }) => {
    const room = rooms[code];
    if (!room) return;
    if (socket.id !== room.hostSocketId) return;
    if (room.phase !== "ended") return;
    room.resetForRematch();
    io.to(room.code).emit("rematch_reset", {});
    broadcastPlayerList(room);
    sendSystemMessage(room, "🔁 Revancha: la sala vuelve al lobby con los mismos jugadores.");
  });

  socket.on("start_game", ({ code }) => {
    const room = rooms[code];
    if (!room) return;
    if (socket.id !== room.hostSocketId) return;
    if (room.phase !== "lobby") return;
    if (room.playerList().length < 4) return;

    room.assignRoles();
    room.playerList().filter((p) => !p.isBot).forEach((p) => {
      const partnerId = room.getLoverPartner(p.id);
      io.to(p.socketId).emit("role_assigned", {
        role: p.role.id,
        roleName: p.role.name,
        team: p.role.team,
        description: p.role.description,
        hasDayActionOnce: !!p.role.hasDayActionOnce,
        isLover: !!partnerId,
        loverPartnerName: partnerId && room.players[partnerId] ? room.players[partnerId].name : null,
      });
    });

    if (room.lovePairs.length > 0) {
      sendSystemMessage(room, "💕 Dos corazones han sido unidos por Cupido esta noche. Ninguno sabe quien mas lo sabe...");
    }

    sendSystemMessage(room, "🎮 La partida ha comenzado. Revisa tu rol en privado.");

    startInitialCountdown(room);
  });

  socket.on("leave_room", ({ code }) => {
    const room = rooms[code];
    if (!room) return;
    const player = room.players[socket.id];
    if (!player) return;

    room.removePlayer(socket.id);
    socket.leave(code);
    broadcastPlayerList(room);
    sendSystemMessage(room, `${player.name} abandono la sala.`);

    if (room.playerList().filter((p) => !p.isBot).length === 0) {
      clearTimeout(room.phaseTimer);
      delete rooms[code];
    }
  });

  socket.on("night_action", ({ code, targetId }) => {
    const room = rooms[code];
    if (!room || room.phase !== "night") return;
    const player = room.players[socket.id];
    if (!player || !player.alive) return;
    const role = player.role;
    if (!role.hasNightAction && !role.hasNightActionOnce) return;
    if (role.hasNightActionOnce && room.usedOnceAbilities.has(player.id)) return;
    if (room.nightState.disabledPlayerIds.has(player.id)) return;
    if (room.nightState.goodActionsBlocked && role.team === "good") return;
    if (!validateNightTarget(room, player, targetId)) return;
    // Una accion por noche (los lobos si pueden cambiar su voto).
    const acted = room.nightState.actedPlayerIds || (room.nightState.actedPlayerIds = new Set());
    const isWolfVote = role.id === "werewolf" || role.id === "alpha_wolf";
    if (!isWolfVote && acted.has(player.id)) return;

    const result = role.resolveNightAction ? role.resolveNightAction(room, socket.id, targetId) : null;
    if (!result) return;
    acted.add(player.id);

    if (role.hasNightActionOnce) room.usedOnceAbilities.add(player.id);

    if (role.id === "seer") room.nightState.seerResults[socket.id] = result;
    if (role.id === "mystic") room.nightState.mysticResults[socket.id] = result;
    if (role.id === "bard") room.nightState.bardResults[socket.id] = result;
    if (role.id === "werewolf" || role.id === "alpha_wolf") broadcastWolfVoteTally(room);
  });

  socket.on("day_action", ({ code, targetId }) => {
    const room = rooms[code];
    if (!room || room.phase !== "day") return;
    const player = room.players[socket.id];
    if (!player || !player.alive) return;
    const role = player.role;
    if (!role.hasDayActionOnce) return;
    if (room.usedOnceAbilities.has(player.id)) return;
    if (!validateDayTarget(room, player, targetId)) {
      io.to(socket.id).emit("day_action_rejected", { message: "Ese jugador no es un objetivo valido para tu habilidad." });
      return;
    }

    const result = role.resolveDayAction ? role.resolveDayAction(room, socket.id, targetId) : null;
    if (!result) {
      io.to(socket.id).emit("day_action_rejected", { message: "Ese jugador no es un objetivo valido para tu habilidad." });
      return;
    }

    room.usedOnceAbilities.add(player.id);

    if (result.type === "witch_reveal") {
      sendSystemMessage(room, `🧙 La Witch revela que ${result.targetName} es ${result.roleName}.`);
    }
    if (result.type === "wolf_shaman_protect") {
      sendSystemMessage(room, "El Wolf Shaman ha protegido a alguien del linchamiento de hoy.");
    }
  });

  socket.on("day_vote", ({ code, targetId }) => {
    const room = rooms[code];
    if (!room || room.phase !== "voting") return;
    const player = room.players[socket.id];
    if (!player || !player.alive) return;
    if (targetId === socket.id) return;

    registerVote(room, socket.id, targetId);
  });

  socket.on("chat_message", ({ code, text }) => {
    const room = rooms[code];
    if (!room) return;
    const player = room.players[socket.id];
    if (!player) return;
    // Los muertos pueden leer, pero no hablar en publico durante la partida.
    if (!player.alive && room.phase !== "lobby" && room.phase !== "ended") return;
    const clean = sanitizeChatText(text);
    if (!clean || !chatRateOk(socket)) return;

    const msg = { author: player.name, text: clean, ts: Date.now() };
    room.chatLog.push(msg);
    if (room.chatLog.length > 200) room.chatLog.splice(0, room.chatLog.length - 200);
    io.to(room.code).emit("chat_message", msg);
  });

  socket.on("wolf_chat_message", ({ code, text }) => {
    const room = rooms[code];
    if (!room) return;
    const player = room.players[socket.id];
    if (!player || !player.alive || player.role.team !== "evil") return;
    const clean = sanitizeChatText(text);
    if (!clean || !chatRateOk(socket)) return;
    sendWolfChatMessage(room, player.name, clean);
  });

  socket.on("lover_chat_message", ({ code, text }) => {
    const room = rooms[code];
    if (!room) return;
    const player = room.players[socket.id];
    if (!player || !player.alive) return;
    if (!room.isLover(socket.id)) return;
    const clean = sanitizeChatText(text);
    if (!clean || !chatRateOk(socket)) return;
    sendLoverChatMessage(room, socket.id, player.name, clean);
  });

  socket.on("disconnect", () => {
    for (const code of Object.keys(rooms)) {
      const room = rooms[code];
      if (room.players[socket.id]) {
        const name = room.players[socket.id].name;
        room.removePlayer(socket.id);
        broadcastPlayerList(room);
        sendSystemMessage(room, `${name} se desconecto.`);
        if (room.playerList().length === 0) {
          clearTimeout(room.phaseTimer);
          delete rooms[code];
        }
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`Servidor de Hombre Lobo escuchando en puerto ${PORT}`);
});
