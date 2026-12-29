// server/gameState.js
const crypto = require("crypto");
const { ROLES, EVIL_ROLE_IDS, GOOD_ROLE_IDS } = require("./roles");

// --- Paquete 5: modos de partida, puntos de poder y composiciones ---
// Puntos de poder por rol: el servidor arma equipos parejos en puntos ademas
// de contar cabezas (~30 % de malos). Objetivo: que los malos sumen en torno
// al 36-42 % de los puntos totales segun el modo (son menos, pero coordinados).
const ROLE_POWER = {
  villager: 1, seer: 4, doctor: 4, knight: 3, princess: 3, hunter: 3,
  necromancer: 4, king: 3, jester: 2, lycan: 2, mayor: 2, assassin: 4,
  town_crier: 2, druid: 2, mystic: 5, thief: 3, courtesan: 2, bard: 5,
  cupid: 2, little_girl: 3, raven: 3, piper: 5, elder: 3, judge: 4,
  werewolf: 5, alpha_wolf: 6, vampire: 4, witch: 3, siren: 3,
  shapeshifter: 3, nightmare: 4, wolf_shaman: 3, white_wolf: 7,
};
const EVIL_KILLER_IDS = ["werewolf", "alpha_wolf", "white_wolf"];
// Minimo de jugadores para que un rol pueda entrar (equilibrio).
const ROLE_MIN_PLAYERS = {
  cupid: 8, piper: 10, white_wolf: 10, jester: 10, king: 10, lycan: 10,
  judge: 8, little_girl: 6, elder: 5, raven: 6, necromancer: 8, assassin: 8,
};
const GAME_MODES = {
  clasica: {
    label: "Clásica", minPlayers: 4, maxPlayers: 7, evilRatio: 0.25, targetEvilShare: 0.36,
    goodPool: ["seer", "doctor", "hunter", "mayor", "elder", "raven", "little_girl", "knight", "princess", "town_crier", "druid", "thief", "courtesan"],
    evilPool: ["werewolf", "alpha_wolf", "nightmare", "vampire", "shapeshifter"],
  },
  pueblo: {
    label: "Pueblo completo", minPlayers: 8, maxPlayers: 12, evilRatio: 0.3, targetEvilShare: 0.40,
    goodPool: GOOD_ROLE_IDS.filter((id) => !["piper"].includes(id)),
    evilPool: EVIL_ROLE_IDS.filter((id) => id !== "white_wolf"),
  },
  caos: {
    label: "Caos", minPlayers: 13, maxPlayers: 20, evilRatio: 0.32, targetEvilShare: 0.42,
    goodPool: [...GOOD_ROLE_IDS],
    evilPool: [...EVIL_ROLE_IDS],
  },
  personalizada: {
    label: "Personalizada", minPlayers: 4, maxPlayers: 20, evilRatio: 0.3, targetEvilShare: 0.40,
    goodPool: [...GOOD_ROLE_IDS],
    evilPool: [...EVIL_ROLE_IDS],
  },
};
function recommendedMode(nPlayers) {
  if (nPlayers <= 7) return "clasica";
  if (nPlayers <= 12) return "pueblo";
  return "caos";
}
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function poolPower(pool) {
  return pool.reduce((sum, id) => sum + (ROLE_POWER[id] || 1), 0);
}
function evilShare(pool) {
  const total = poolPower(pool);
  if (!total) return 0;
  const evil = pool.filter((id) => ROLES[id].team === "evil")
    .reduce((sum, id) => sum + (ROLE_POWER[id] || 1), 0);
  return evil / total;
}

// Una composicion candidata para un modo. Devuelve null si el pool permitido
// no da para armarla (p. ej. personalizada sin lobos que maten).
function buildCandidate(nPlayers, mode, enabledRoles) {
  const cfg = GAME_MODES[mode];
  const allowed = (id) => (nPlayers >= (ROLE_MIN_PLAYERS[id] || 4)) &&
    (!enabledRoles || enabledRoles.has(id));
  const nEvil = Math.max(1, Math.round(nPlayers * cfg.evilRatio));
  const nGood = nPlayers - nEvil;
  if (nGood < 1) return null;

  const evilPool = cfg.evilPool.filter(allowed);
  const killers = evilPool.filter((id) => EVIL_KILLER_IDS.includes(id));
  if (killers.length === 0) return null;
  const nKillers = Math.max(1, Math.ceil(nEvil / 2));
  const chosenEvil = [];
  // Siempre al menos un Hombre Lobo clasico si esta permitido; si no, otro asesino.
  chosenEvil.push(killers.includes("werewolf") ? "werewolf" : shuffle([...killers])[0]);
  const killerBag = shuffle(["alpha_wolf", "white_wolf", "werewolf", "werewolf", "werewolf"]
    .filter((id) => killers.includes(id)));
  while (chosenEvil.length < nKillers) {
    chosenEvil.push(killerBag.length ? killerBag.pop() : "werewolf");
    if (!killers.includes(chosenEvil[chosenEvil.length - 1])) return null;
  }
  const evilSpecials = shuffle(evilPool.filter((id) => !EVIL_KILLER_IDS.includes(id)));
  while (chosenEvil.length < nEvil) {
    if (evilSpecials.length) chosenEvil.push(evilSpecials.pop());
    else if (killers.includes("werewolf")) chosenEvil.push("werewolf");
    else return null;
  }

  const goodPool = cfg.goodPool.filter(allowed);
  const chosenGood = [];
  ["seer", "doctor"].forEach((id) => {
    if (goodPool.includes(id) && chosenGood.length < nGood) chosenGood.push(id);
  });
  const villagersAllowed = !enabledRoles || enabledRoles.has("villager");
  const nVillagers = villagersAllowed
    ? Math.min(Math.max(1, Math.floor(nGood / 3)), Math.max(0, nGood - chosenGood.length))
    : 0;
  for (let i = 0; i < nVillagers; i++) chosenGood.push("villager");
  const goodSpecials = shuffle(goodPool.filter((id) => !["seer", "doctor"].includes(id)));
  while (chosenGood.length < nGood) {
    if (goodSpecials.length) chosenGood.push(goodSpecials.pop());
    else if (villagersAllowed) chosenGood.push("villager");
    else return null;
  }
  return chosenEvil.concat(chosenGood.slice(0, nGood));
}

// Genera muchas candidatas y elige al azar entre las parejas en puntos
// (dentro de una tolerancia), para no repetir siempre la misma composicion.
function buildRolePool(nPlayers, mode = "pueblo", enabledRoles = null) {
  const cfg = GAME_MODES[mode] || GAME_MODES.pueblo;
  const balanced = [];
  let best = null;
  let bestScore = Infinity;
  for (let i = 0; i < 400; i++) {
    const candidate = buildCandidate(nPlayers, mode, enabledRoles);
    if (!candidate) return null;
    const score = Math.abs(evilShare(candidate) - cfg.targetEvilShare);
    if (score < bestScore) { bestScore = score; best = candidate; }
    if (score <= 0.025 && balanced.length < 60) balanced.push(candidate);
  }
  const chosen = balanced.length
    ? balanced[Math.floor(Math.random() * balanced.length)]
    : best;
  return chosen ? shuffle(chosen) : null;
}

// Validacion de la Personalizada: minimos claros o mensaje de error.
function validateCustomSelection(nPlayers, enabledRoles) {
  const enabled = enabledRoles || new Set(Object.keys(ROLES)); // null = todos
  const killers = EVIL_KILLER_IDS.filter((id) => enabled.has(id) && nPlayers >= (ROLE_MIN_PLAYERS[id] || 4));
  if (killers.length === 0) {
    return "La Personalizada necesita al menos un lobo que mate de noche (Hombre Lobo, Lobo Alfa o Lobo blanco con 10+ jugadores).";
  }
  const evilEnabled = EVIL_ROLE_IDS.filter((id) => enabled.has(id)).length;
  const goodEnabled = GOOD_ROLE_IDS.filter((id) => enabled.has(id)).length + (enabled.has("villager") ? 1 : 0);
  if (evilEnabled === 0) return "Activa al menos un rol malo.";
  if (goodEnabled === 0) return "Activa al menos un rol bueno o el Aldeano.";
  const pool = buildRolePool(nPlayers, "personalizada", enabled);
  if (!pool) return "Con esos roles no se puede armar una partida para " + nPlayers + " jugadores. Activa mas roles (el Aldeano ayuda a rellenar).";
  const share = evilShare(pool);
  if (share < 0.22 || share > 0.55) {
    return "Esos roles quedan muy desequilibrados en puntos (malos al " + Math.round(share * 100) + " %). Ajusta la seleccion.";
  }
  return null;
}

// Paquete 6: vecinos del pueblo con nombre, oficio y avatar generado en el
// servidor (SVG local en data URL, sin servicios externos ni imagenes).
const BOT_PROFILES = [
  ["Carmen la panadera", "🥖", "#7c2d12", "#fed7aa"], ["Tomás el herrero", "🔨", "#334155", "#e2e8f0"],
  ["Lucía la maestra", "📚", "#581c87", "#e9d5ff"], ["Bruno el leñador", "🪓", "#14532d", "#bbf7d0"],
  ["Alba la pescadera", "🐟", "#164e63", "#a5f3fc"], ["Mateo el cartero", "✉️", "#713f12", "#fde68a"],
  ["Nora la herbolaria", "🌿", "#365314", "#d9f99d"], ["Iker el farero", "🗼", "#1e3a8a", "#bfdbfe"],
  ["Sara la relojera", "⏰", "#701a3a", "#fbcfe8"], ["Hugo el pastor", "🐑", "#3f3f46", "#f4f4f5"],
  ["Elena la costurera", "🧵", "#831843", "#f9a8d4"], ["Pablo el tabernero", "🍺", "#78350f", "#fcd34d"],
  ["Marta la bibliotecaria", "🦉", "#312e81", "#c7d2fe"], ["Diego el molinero", "🌾", "#854d0e", "#fef08a"],
  ["Irene la apicultora", "🐝", "#713f12", "#fde047"], ["Raúl el carpintero", "🪵", "#451a03", "#fdba74"],
  ["Clara la florista", "🌻", "#713f12", "#fef9c3"], ["Óscar el músico", "🎻", "#4a044e", "#f0abfc"],
  ["Lidia la alfarera", "🏺", "#7c2d12", "#ffedd5"], ["Simón el guardabosques", "🦌", "#052e16", "#86efac"],
  ["Vera la astrónoma", "🔭", "#111827", "#fde68a"], ["Andrés el quesero", "🧀", "#713f12", "#fef3c7"],
  ["Julia la cartógrafa", "🗺️", "#134e4a", "#99f6e4"], ["Marcos el zapatero", "👞", "#292524", "#d6d3d1"],
  ["Rosa la jardinera", "🌹", "#881337", "#fecdd3"], ["Félix el relojero mayor", "🕰️", "#27272a", "#e4e4e7"],
  ["Nadia la tejedora", "🧶", "#500724", "#fbcfe8"], ["Gonzalo el herrador", "🐴", "#44403c", "#e7e5e4"],
  ["Pilar la confitera", "🍬", "#831843", "#fbcfe8"], ["Emilio el vinatero", "🍇", "#3b0764", "#d8b4fe"],
  ["Aitana la ceramista", "🎨", "#7f1d1d", "#fecaca"], ["León el cazador retirado", "🦊", "#431407", "#fed7aa"],
  ["Mina la minera", "⛏️", "#1c1917", "#fde68a"], ["Tobías el campanero", "🔔", "#713f12", "#fef08a"],
  ["Olga la curandera", "🕯️", "#292524", "#fde68a"], ["César el escribano", "🖋️", "#172554", "#bfdbfe"],
  ["Luna la noctámbula", "🌙", "#020617", "#fef3c7"], ["Brais el marinero", "⚓", "#082f49", "#bae6fd"],
  ["Ane la txistulari", "🎶", "#14532d", "#bbf7d0"], ["Roque el cantero", "🪨", "#3f3f46", "#e4e4e7"],
];
function botAvatarSvg(name, emoji, bg, fg) {
  const initials = name.split(" ").filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">` +
    `<rect width="128" height="128" rx="28" fill="${bg}"/>` +
    `<circle cx="96" cy="28" r="16" fill="${fg}" opacity=".9"/><circle cx="104" cy="24" r="14" fill="${bg}"/>` +
    `<text x="64" y="68" text-anchor="middle" font-size="42" font-family="Georgia,serif" font-weight="bold" fill="${fg}">${initials}</text>` +
    `<text x="64" y="108" text-anchor="middle" font-size="30">${emoji}</text></svg>`;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

class Room {
  constructor(code, hostId) {
    this.code = code;
    this.hostId = hostId;
    this.players = {};
    this.spectators = {};
    this.timerPreset = "normal";
    // Paquete 5: modo de partida (null = automatico segun tamano) y roles
    // activados en la Personalizada (null = todos).
    this.gameMode = null;
    this.customRoles = null;
    // Paquete 6: sala publica/privada, contrasena (solo hash), moderacion,
    // historial de la partida y marcas para persistencia.
    this.isPublic = false;
    this.passwordHash = null;
    this.mutedPlayers = {}; // playerId -> { until: timestamp|null }
    this.history = [];
    this.winner = null;
    this.pendingTransition = null;
    this.createdAt = Date.now();
    this.updatedAt = Date.now();
    this.nightCount = 0;
    this.enchantedIds = new Set();
    this.ravenMarkId = null;
    this.elderShieldUsed = false;
    this.phaseEndsAt = null;
    this.cleanupTimer = null;
    this.hostMigrationTimer = null;
    this.earlyAdvanceTimer = null;
    this.wolfChatLog = [];
    this.loverChatLog = [];
    this.deadPlayers = {};
    this.phase = "lobby";
    this.dayNumber = 0;
    this.nightState = {};
    this.dayState = {};
    this.votes = {};
    this.chatLog = [];
    this.phaseTimer = null;
    this.lovePairs = [];
    this.loversEnabled = true;
    this.usedOnceAbilities = new Set();
    this.usedShields = new Set();
    this.jesterEliminated = false;
    this.botCounter = 0;
    // Paquete 3
    this.compositionPool = null;
    this.gameId = null;
    this.voteRound = 1;
    this.runoffCandidateIds = null;
    this.publicVoteHistory = [];
    this.publicAccusations = [];
    this.knownGoodIds = new Set();
    this.knownEvilIds = new Set();
    this.knownGoodRoles = {};
    this.botMemory = {};
    this.botDayAttemptDay = {};
    this.scoreboard = {};
    this.mvp = null;
  }

  addPlayer(playerId, name, avatar, socketId, tokenHash) {
    this.players[playerId] = {
      id: playerId,
      name,
      avatar: avatar || null,
      role: null,
      alive: true,
      socketId: socketId || null,
      isBot: false,
      connected: !!socketId,
      disconnectedAt: null,
      tokenHash: tokenHash || null,
    };
    return this.players[playerId];
  }

  addBot() {
    this.botCounter += 1;
    const botId = `bot_${this.code}_${this.botCounter}_${Date.now()}`;
    const usedNames = new Set(this.playerList().map((p) => p.name));
    const available = BOT_PROFILES.filter(([name]) => !usedNames.has(name));
    const profile = available.length
      ? available[Math.floor(Math.random() * available.length)]
      : BOT_PROFILES[(this.botCounter - 1) % BOT_PROFILES.length];
    const [baseName, emoji, bg, fg] = profile;
    let name = baseName;
    let suffix = 2;
    while (usedNames.has(name)) name = `${baseName} ${suffix++}`;
    this.players[botId] = {
      id: botId,
      name,
      avatar: botAvatarSvg(name, emoji, bg, fg),
      botEmoji: emoji,
      role: null,
      alive: true,
      socketId: null,
      isBot: true,
      connected: true,
      disconnectedAt: null,
      tokenHash: null,
    };
    return this.players[botId];
  }

  removePlayer(playerId) {
    delete this.players[playerId];
    delete this.deadPlayers[playerId];
  }

  humanPlayers() {
    return this.playerList().filter((p) => !p.isBot);
  }

  connectedHumans() {
    return this.humanPlayers().filter((p) => p.connected);
  }

  playerList() {
    return Object.values(this.players);
  }

  alivePlayers() {
    return this.playerList().filter((p) => p.alive);
  }

  botsAlive() {
    return this.alivePlayers().filter((p) => p.isBot);
  }

  resetForRematch(keepComposition = false) {
    clearTimeout(this.phaseTimer);
    if (!keepComposition) this.compositionPool = null;
    this.gameId = null;
    this.voteRound = 1;
    this.runoffCandidateIds = null;
    this.publicVoteHistory = [];
    this.publicAccusations = [];
    this.knownGoodIds = new Set();
    this.knownEvilIds = new Set();
    this.knownGoodRoles = {};
    this.botMemory = {};
    this.botDayAttemptDay = {};
    this.scoreboard = {};
    this.mvp = null;
    this.history = [];
    this.pendingTransition = null;
    this.winner = null;
    this.phase = "lobby";
    this.dayNumber = 0;
    this.nightCount = 0;
    this.enchantedIds = new Set();
    this.ravenMarkId = null;
    this.elderShieldUsed = false;
    this.deadPlayers = {};
    this.nightState = {};
    this.dayState = {};
    this.votes = {};
    this.chatLog = [];
    this.wolfChatLog = [];
    this.loverChatLog = [];
    this.phaseEndsAt = null;
    this.lovePairs = [];
    this.usedOnceAbilities = new Set();
    this.usedShields = new Set();
    this.jesterEliminated = false;
    Object.values(this.players).forEach((p) => { p.alive = true; p.role = null; });
  }

  effectiveMode() {
    const n = this.playerList().length;
    return this.gameMode || recommendedMode(n);
  }

  // Error de configuracion que impide empezar (o null si todo esta bien).
  compositionError() {
    const n = this.playerList().length;
    if (n < 4) return "Hacen falta al menos 4 jugadores.";
    const mode = this.effectiveMode();
    const cfg = GAME_MODES[mode];
    if (this.gameMode && (n < cfg.minPlayers || n > cfg.maxPlayers)) {
      return `El modo ${cfg.label} es para ${cfg.minPlayers}-${cfg.maxPlayers} jugadores y sois ${n}. Cambia de modo o ajusta la sala.`;
    }
    if (mode === "personalizada") {
      return validateCustomSelection(n, this.customRoles ? new Set(this.customRoles) : null);
    }
    return null;
  }

  ensureComposition() {
    const n = this.playerList().length;
    if (n < 4) { this.compositionPool = null; return null; }
    if (this.compositionError()) { this.compositionPool = null; return null; }
    const mode = this.effectiveMode();
    const key = mode + ":" + n + ":" + (mode === "personalizada" ? [...(this.customRoles || [])].sort().join(",") : "");
    if (!this.compositionPool || this.compositionPool.length !== n || this._compositionKey !== key) {
      this.compositionPool = buildRolePool(n, mode,
        mode === "personalizada" && this.customRoles ? new Set(this.customRoles) : null);
      this._compositionKey = key;
    }
    return this.compositionPool;
  }

  // Solo conteos por rol: nunca el orden del pool ni quien tiene cada rol.
  compositionSummary() {
    const n = this.playerList().length;
    const mode = this.effectiveMode();
    const error = n >= 4 ? this.compositionError() : null;
    const pool = error ? null : this.ensureComposition();
    const base = {
      mode, modeLabel: GAME_MODES[mode].label,
      selectedMode: this.gameMode, // null = automatico
      recommendedMode: recommendedMode(n),
      customRoles: this.customRoles,
      error,
      catalog: Object.values(ROLES).map((r) => ({
        roleId: r.id, name: r.name, team: r.team,
        power: ROLE_POWER[r.id] || 1, minPlayers: ROLE_MIN_PLAYERS[r.id] || 4,
      })).sort((a, b) => (a.team === b.team ? a.name.localeCompare(b.name) : a.team === "evil" ? -1 : 1)),
    };
    if (!pool) return { ...base, playerCount: n, evilCount: 0, goodCount: 0, roles: [], loversPossible: false };
    const counts = {};
    pool.forEach((id) => { counts[id] = (counts[id] || 0) + 1; });
    const roles = Object.entries(counts).map(([roleId, count]) => ({
      roleId, name: ROLES[roleId].name, team: ROLES[roleId].team, count,
      power: ROLE_POWER[roleId] || 1,
    })).sort((a, b) => (a.team === b.team ? a.name.localeCompare(b.name) : a.team === "evil" ? -1 : 1));
    const evilPoints = roles.filter((r) => r.team === "evil").reduce((sum, r) => sum + r.power * r.count, 0);
    const goodPoints = roles.filter((r) => r.team !== "evil").reduce((sum, r) => sum + r.power * r.count, 0);
    return {
      ...base,
      playerCount: pool.length,
      evilCount: roles.filter((r) => r.team === "evil").reduce((sum, r) => sum + r.count, 0),
      goodCount: roles.filter((r) => r.team !== "evil").reduce((sum, r) => sum + r.count, 0),
      evilPoints, goodPoints,
      evilShare: Math.round((evilPoints / Math.max(1, evilPoints + goodPoints)) * 100),
      roles,
      // Con Cupido en la composicion, los Amantes los elige el la primera
      // noche; sin Cupido, vinculo al azar con 8+ (50 %), como antes.
      loversPossible: pool.includes("cupid") || pool.length >= 8,
      cupidInGame: pool.includes("cupid"),
    };
  }

  assignRoles() {
    this.ensureComposition();
    const pool = this.compositionPool;
    this.resetForRematch(true);
    this.compositionPool = pool;
    this.gameId = crypto.randomUUID();
    const ids = Object.keys(this.players);
    ids.forEach((id) => { this.scoreboard[id] = 0; });
    ids.forEach((id, idx) => {
      const roleId = pool[idx];
      this.players[id].role = ROLES[roleId];
    });

    // Sin Cupido en la partida: vinculo de Amantes al azar (8+, 50 %), como
    // antes. Con Cupido, los elige el la primera noche y no hay sorteo.
    const cupidInGame = pool.includes("cupid");
    if (!cupidInGame && this.loversEnabled && ids.length >= 8 && Math.random() < 0.5) {
      const shuffledIds = shuffle([...ids]);
      const pairA = shuffledIds[0];
      const pairB = shuffledIds[1];
      this.lovePairs.push([pairA, pairB]);
    }
    this.history = [{
      ts: Date.now(), type: "game_started", day: 1, night: 0,
      text: `Comienza la partida con ${ids.length} jugadores (${GAME_MODES[this.effectiveMode()].label}).`,
    }];
  }

  resetNightState() {
    this.nightState = {
      wolfVotes: {},
      protectedPlayerIds: new Set(),
      disabledPlayerIds: new Set(),
      stolenVoteIds: new Set(),
      druidLinks: {},
      doctorBlocked: false,
      sirenCurseActive: this.nightState ? this.nightState.sirenCurseActive : false,
      kingCurseActive: this.nightState ? this.nightState.kingCurseActive : false,
      seerResults: {},
      mysticResults: {},
      bardResults: {},
      townCrierWatchId: null,
      assassinTargetId: null,
      courtesanTarget: null,
      revivedPlayerId: null,
      deaths: [],
      // Paquete 5: intenciones nocturnas (se resuelven por fases, no por
      // orden de llegada) y efectos nuevos.
      intents: {},
      partialActions: {},
      actedPlayerIds: new Set(),
      ravenMarkId: null,
      cupidPair: null,
      piperCharmedIds: [],
      littleGirlCaughtId: null,
      elderCurseActive: this.nightState ? this.nightState.elderCurseActive : false,
    };
  }

  resetVotes() {
    this.votes = {};
  }

  wolvesAlive() {
    return this.alivePlayers().filter((p) => p.role.team === "evil");
  }

  goodAlive() {
    return this.alivePlayers().filter((p) => p.role.team === "good");
  }

  isKingImmuneAtNight() {
    const king = this.alivePlayers().find((p) => p.role.id === "king");
    if (!king) return false;
    return king.role.isImmuneAtNight ? king.role.isImmuneAtNight(this) : false;
  }

  isLover(playerId) {
    return this.lovePairs.some((pair) => pair.includes(playerId));
  }

  checkWinCondition() {
    const alive = this.alivePlayers();
    // Flautista: gana en solitario si todos los demas vivos estan encantados.
    const piper = alive.find((p) => p.role.id === "piper");
    if (piper && alive.length > 1 && alive.every((p) => p.id === piper.id || this.enchantedIds.has(p.id))) {
      return "piper";
    }
    // Lobo blanco: gana en solitario si es el ultimo lobo y quedan dos.
    const white = alive.find((p) => p.role.id === "white_wolf");
    if (white && alive.length === 2 && this.wolvesAlive().length === 1) {
      return "white_wolf";
    }
    if (this.lovePairs.length > 0) {
      if (alive.length === 2) {
        const pair = this.lovePairs[0];
        const aliveIds = alive.map((p) => p.id);
        if (pair.every((id) => aliveIds.includes(id))) {
          return "lovers";
        }
      }
    }

    if (this.jesterEliminated) return "jester";

    const wolves = this.wolvesAlive().length;
    const goodExcludingJester = this.goodAlive().filter((p) => p.role.id !== "jester").length;
    if (wolves === 0) return "good";
    if (wolves >= goodExcludingJester) return "evil";
    return null;
  }

  getLoverPartner(playerId) {
    for (const pair of this.lovePairs) {
      if (pair.includes(playerId)) {
        return pair.find((id) => id !== playerId);
      }
    }
    return null;
  }

  killPlayer(playerId) {
    const player = this.players[playerId];
    if (!player || !player.alive) return;
    player.alive = false;
    this.deadPlayers[playerId] = player;
    if (player.role.id === "jester") this.jesterEliminated = true;
  }

  revivePlayer(playerId) {
    const player = this.deadPlayers[playerId];
    if (!player) return null;
    player.alive = true;
    delete this.deadPlayers[playerId];
    if (player.role.id === "jester") this.jesterEliminated = false;
    return player;
  }
}

module.exports = { Room, buildRolePool, GAME_MODES, ROLE_POWER, ROLE_MIN_PLAYERS, recommendedMode, validateCustomSelection, evilShare, BOT_PROFILES, botAvatarSvg };
