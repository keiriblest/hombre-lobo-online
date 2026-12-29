// server/roles/king.js
module.exports = {
  id: "king",
  name: "Rey",
  team: "good",
  description: "Inmune de noche mientras vivan el Caballero, la Princesa o el Bufón. Si es linchado, anula habilidades buenas la noche siguiente.",
  hasNightAction: false,

  isImmuneAtNight(game) {
    return game.alivePlayers().some((p) => ["knight", "princess", "jester"].includes(p.role.id) && p.alive);
  },

  onLynch(game, playerId) {
    game.nightState.kingCurseActive = true;
  },
};
