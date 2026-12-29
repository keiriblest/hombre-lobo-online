// server/roles/siren.js
module.exports = {
  id: "siren",
  name: "Sirena",
  team: "evil",
  description: "Si es linchada de día, anula las habilidades de todos los roles buenos la noche siguiente.",
  hasNightAction: false,

  onLynch(game, playerId) {
    game.nightState.sirenCurseActive = true;
  },
};
