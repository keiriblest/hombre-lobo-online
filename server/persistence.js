// server/persistence.js
// Paquete 6: persistencia de salas en un JSON local con escritura atomica.
// Sobrevive a un reinicio del proceso en la misma maquina/disco. En Render
// free el disco es efimero entre despliegues: un redespliegue puede perder
// este archivo (ver README). Nunca se guardan tokens ni contrasenas en claro:
// solo sus hashes, igual que en memoria.
const fs = require("fs");
const path = require("path");
const { Room } = require("./gameState");
const { ROLES } = require("./roles");

const DATA_FILE = process.env.HL_DATA_FILE ||
  path.join(__dirname, "..", "data", "rooms.json");
const MAX_ROOM_AGE_MS = parseInt(process.env.HL_ROOM_MAX_AGE_MS, 10) || 24 * 60 * 60 * 1000;

// Convierte Sets a una forma JSON y vuelta, recursivamente.
function encode(value) {
  if (value instanceof Set) return { __hlSet: [...value] };
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = encode(v);
    return out;
  }
  return value;
}
function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === "object") {
    if (Array.isArray(value.__hlSet) && Object.keys(value).length === 1) {
      return new Set(value.__hlSet.map(decode));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = decode(v);
    return out;
  }
  return value;
}

// Campos que no se persisten: temporizadores (closures), sockets vivos y
// espectadores (su socket muere con el proceso; pueden volver a entrar).
const SKIP_FIELDS = new Set([
  "phaseTimer", "cleanupTimer", "hostMigrationTimer", "earlyAdvanceTimer",
  "spectators", "_resolving",
]);

function serializeRoom(room) {
  const data = {};
  for (const [key, value] of Object.entries(room)) {
    if (SKIP_FIELDS.has(key)) continue;
    if (key === "players") {
      data.players = {};
      for (const [id, p] of Object.entries(value)) {
        data.players[id] = {
          ...p,
          role: undefined,
          roleId: p.role ? p.role.id : null,
          socketId: null,
          connected: p.isBot ? true : false,
        };
      }
      continue;
    }
    if (key === "deadPlayers") {
      data.deadPlayerIds = Object.keys(value || {});
      continue;
    }
    data[key] = encode(value);
  }
  return data;
}

function deserializeRoom(data) {
  const room = new Room(data.code, data.hostId);
  for (const [key, value] of Object.entries(data)) {
    if (key === "players" || key === "deadPlayerIds") continue;
    room[key] = decode(value);
  }
  room.players = {};
  for (const [id, p] of Object.entries(data.players || {})) {
    const player = { ...p };
    player.role = p.roleId && ROLES[p.roleId] ? ROLES[p.roleId] : null;
    delete player.roleId;
    player.socketId = null;
    if (player.isBot) {
      player.connected = true;
      player.disconnectedAt = null;
    } else {
      // Al rearrancar nadie esta conectado: la gracia de reconexion empieza
      // de nuevo para que la partida no caduque mientras el servidor dormia.
      player.connected = false;
      player.disconnectedAt = Date.now();
    }
    room.players[id] = player;
  }
  room.deadPlayers = {};
  (data.deadPlayerIds || []).forEach((id) => {
    if (room.players[id]) room.deadPlayers[id] = room.players[id];
  });
  room.spectators = {};
  room.phaseTimer = null;
  room.cleanupTimer = null;
  room.hostMigrationTimer = null;
  room.earlyAdvanceTimer = null;
  room._resolving = false;
  if (!room.nightState || typeof room.nightState !== "object") room.nightState = {};
  if (!room.history) room.history = [];
  if (!room.mutedPlayers) room.mutedPlayers = {};
  return room;
}

function saveRooms(rooms) {
  const payload = {
    version: 1,
    savedAt: Date.now(),
    rooms: Object.values(rooms).map(serializeRoom),
  };
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(payload));
  const fd = fs.openSync(tmp, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, DATA_FILE); // atomico en el mismo sistema de archivos
}

function loadRooms() {
  let raw;
  try {
    raw = fs.readFileSync(DATA_FILE, "utf8");
  } catch (e) {
    return {}; // primera vez: sin archivo todavia
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (e) {
    console.warn("Archivo de salas ilegible; se empieza sin salas guardadas.");
    return {};
  }
  const rooms = {};
  const now = Date.now();
  (payload.rooms || []).forEach((data) => {
    try {
      // Limpieza: salas viejas sin actividad no resucitan.
      if (data.updatedAt && now - data.updatedAt > MAX_ROOM_AGE_MS) return;
      if (!data.code || !data.players || Object.keys(data.players).length === 0) return;
      const room = deserializeRoom(data);
      rooms[room.code] = room;
    } catch (e) {
      console.warn("Sala guardada no restaurable:", data && data.code);
    }
  });
  return rooms;
}

module.exports = { DATA_FILE, serializeRoom, deserializeRoom, saveRooms, loadRooms };
