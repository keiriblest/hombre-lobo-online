// server/roles/index.js
// Registro central de los 33 roles jugables (26 originales + 7 del Paquete 5).
// Lover no es un rol propio: es un vinculo sobre 2 jugadores con roles normales,
// creado por Cupido si entra en la partida o al azar (8+, 50 %) si no entra.
const villager = require("./villager");
const seer = require("./seer");
const doctor = require("./doctor");
const werewolf = require("./werewolf");
const alpha_wolf = require("./alpha_wolf");
const vampire = require("./vampire");
const witch = require("./witch");
const siren = require("./siren");
const shapeshifter = require("./shapeshifter");
const nightmare = require("./nightmare");
const wolf_shaman = require("./wolf_shaman");
const knight = require("./knight");
const princess = require("./princess");
const hunter = require("./hunter");
const necromancer = require("./necromancer");
const king = require("./king");
const jester = require("./jester");
const lycan = require("./lycan");
const mayor = require("./mayor");
const assassin = require("./assassin");
const town_crier = require("./town_crier");
const druid = require("./druid");
const mystic = require("./mystic");
const thief = require("./thief");
const courtesan = require("./courtesan");
const bard = require("./bard");
// Paquete 5
const cupid = require("./cupid");
const little_girl = require("./little_girl");
const raven = require("./raven");
const piper = require("./piper");
const white_wolf = require("./white_wolf");
const elder = require("./elder");
const judge = require("./judge");

const ROLES = {
  villager, seer, doctor, werewolf,
  alpha_wolf, vampire, witch, siren, shapeshifter, nightmare, wolf_shaman,
  knight, princess, hunter, necromancer, king, jester, lycan, mayor,
  assassin, town_crier, druid, mystic, thief, courtesan, bard,
  cupid, little_girl, raven, piper, white_wolf, elder, judge,
};

// Malos que pueden entrar en una composicion (werewolf puede repetirse).
const EVIL_ROLE_IDS = [
  "werewolf", "alpha_wolf", "vampire", "witch",
  "siren", "shapeshifter", "nightmare", "wolf_shaman", "white_wolf",
];

// Buenos especiales (sin Aldeano, que es el relleno).
const GOOD_ROLE_IDS = [
  "seer", "doctor", "knight", "princess", "hunter", "necromancer",
  "king", "jester", "lycan", "mayor", "assassin", "town_crier",
  "druid", "mystic", "thief", "courtesan", "bard",
  "cupid", "little_girl", "raven", "piper", "elder", "judge",
];

module.exports = { ROLES, EVIL_ROLE_IDS, GOOD_ROLE_IDS };
