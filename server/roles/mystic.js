// server/roles/mystic.js
module.exports = {
  id: "mystic",
  name: "Místico",
  team: "good",
  description: "Cada noche descubre el rol exacto de un jugador.",
  hasNightAction: true,
  nightOrder: 10,

  resolveNightAction(game, actingPlayerId, targetPlayerId) {
    const target = game.players[targetPlayerId];
    if (!target) return null;
    return { type: "mystic_reveal", targetId: targetPlayerId, roleName: target.role.name };
  },
};
