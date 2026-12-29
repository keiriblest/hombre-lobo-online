// server/roles/cupid.js
module.exports = {
  id: "cupid",
  name: "Cupido",
  team: "good",
  description: "La primera noche elige a dos jugadores para enamorarlos (puede incluirse a sí mismo). Si uno muere, el otro muere de pena; si son los dos últimos en pie, ganan juntos.",
  hasNightAction: true,
  firstNightOnly: true,
  nightOrder: 2,
  resolveNightAction(game, actingPlayerId, targetPlayerId) {
    return { type: "cupid_link", targetId: targetPlayerId };
  },
};
