// server/roles/piper.js
module.exports = {
  id: "piper",
  name: "Flautista",
  team: "good",
  soloWin: true,
  description: "Cada noche encanta a hasta dos jugadores. Gana en solitario si al amanecer todos los demás jugadores vivos están encantados. Los encantados saben que lo están, pero no quién es el Flautista.",
  hasNightAction: true,
  nightOrder: 17,
  resolveNightAction(game, actingPlayerId, targetPlayerId) {
    return { type: "piper_charm", targetId: targetPlayerId };
  },
};
