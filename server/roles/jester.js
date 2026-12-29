// server/roles/jester.js
module.exports = {
  id: "jester",
  name: "Bufón",
  team: "good",
  description: "Gana la partida si es eliminado. La Vidente lo ve al azar.",
  hasNightAction: false,
  winCondition: "must_be_eliminated",
};
