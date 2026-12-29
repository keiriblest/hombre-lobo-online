// server/roles/raven.js
module.exports = {
  id: "raven",
  name: "Cuervo",
  team: "good",
  description: "Cada noche marca a un jugador: en la votación del día siguiente ese jugador recibe +2 votos extra. La marca se anuncia al amanecer, pero no quién es el Cuervo.",
  hasNightAction: true,
  nightOrder: 16,
  resolveNightAction(game, actingPlayerId, targetPlayerId) {
    return { type: "raven_mark", targetId: targetPlayerId };
  },
};
