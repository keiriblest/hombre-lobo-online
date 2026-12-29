// server/roles/bard.js
module.exports = {
  id: "bard",
  name: "Bardo",
  team: "good",
  description: "Cada noche elige a un jugador y descubre su rol exacto.",
  hasNightAction: true,
  nightOrder: 8,

  resolveNightAction(game, actingPlayerId, targetPlayerId) {
    const target = game.players[targetPlayerId];
    if (!target) return null;
    return {
      type: "bard_exchange",
      targetId: targetPlayerId,
      targetName: target.name,
      targetRoleName: target.role.name, targetRoleId: target.role.id, targetTeam: target.role.team,
    };
  },
};
