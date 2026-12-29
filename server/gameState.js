// server/gameState.js
const { ROLES, EVIL_ROLE_IDS, GOOD_ROLE_IDS } = require("./roles");

// Roles "locos" que desbalancean partidas pequenas: solo entran con 10+ jugadores.
const CRAZY_GOOD_ROLE_IDS = ["jester", "king", "lycan"];
const EVIL_KILLER_IDS = ["werewolf", "alpha_wolf"];

function buildRolePool(nPlayers, evilRatio = 0.3) {
  const nEvil = Math.max(1, Math.round(nPlayers * evilRatio));
  const nGood = nPlayers - nEvil;

  // Malos: siempre al menos un lobo que mate de noche; en partidas grandes,
  // al menos la mitad de los malos son lobos (werewolf/alpha) y el resto especiales.
  const nKillers = Math.max(1, Math.ceil(nEvil / 2));
  const chosenEvil = ["werewolf"];
  const killerPool = shuffle(["alpha_wolf", "werewolf", "werewolf", "werewolf"]);
  while (chosenEvil.length < nKillers) chosenEvil.push(killerPool.pop());
  const evilSpecials = shuffle(EVIL_ROLE_IDS.filter((id) => !EVIL_KILLER_IDS.includes(id)));
  while (chosenEvil.length < nEvil) {
    chosenEvil.push(evilSpecials.length ? evilSpecials.pop() : "werewolf");
  }

  // Buenos: Seer y Doctor garantizados, Aldeanos de relleno siempre, y el
  // resto especiales (sin repetir). Los roles locos solo con 10+ jugadores.
  const chosenGood = ["seer", "doctor"].slice(0, nGood);
  const nVillagers = Math.min(Math.max(1, Math.floor(nGood / 3)), Math.max(0, nGood - chosenGood.length));
  for (let i = 0; i < nVillagers; i++) chosenGood.push("villager");
  const goodSpecials = shuffle(GOOD_ROLE_IDS.filter((id) =>
    !["seer", "doctor"].includes(id) &&
    (nPlayers >= 10 || !CRAZY_GOOD_ROLE_IDS.includes(id))));
  while (chosenGood.length < nGood) {
    chosenGood.push(goodSpecials.length ? goodSpecials.pop() : "villager");
  }

  return shuffle(chosenEvil.concat(chosenGood.slice(0, nGood)));
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const BOT_NAMES = [
  "Bot Ana", "Bot Luis", "Bot Marta", "Bot Diego", "Bot Sara",
  "Bot Pablo", "Bot Elena", "Bot Hugo", "Bot Nora", "Bot Iker",
];

class Room {
  constructor(code, hostId) {
    this.code = code;
    this.hostId = hostId;
    this.players = {};
    this.spectators = {};
    this.timerPreset = "normal";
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
    const name = BOT_NAMES[(this.botCounter - 1) % BOT_NAMES.length] + (this.botCounter > BOT_NAMES.length ? ` ${this.botCounter}` : "");
    this.players[botId] = {
      id: botId,
      name,
      avatar: null,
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

  resetForRematch() {
    clearTimeout(this.phaseTimer);
    this.phase = "lobby";
    this.dayNumber = 0;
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

  assignRoles() {
    this.resetForRematch();
    const ids = Object.keys(this.players);
    const pool = buildRolePool(ids.length);
    ids.forEach((id, idx) => {
      const roleId = pool[idx];
      this.players[id].role = ROLES[roleId];
    });

    if (this.loversEnabled && ids.length >= 8 && Math.random() < 0.5) {
      const shuffledIds = shuffle([...ids]);
      const pairA = shuffledIds[0];
      const pairB = shuffledIds[1];
      this.lovePairs.push([pairA, pairB]);
    }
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
    if (this.lovePairs.length > 0) {
      const alive = this.alivePlayers();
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

module.exports = { Room, buildRolePool };
