// server/roles/thief.js
module.exports = {
  id: "thief",
  name: "Ladrón",
  team: "good",
  description: "Cada noche puede robar el voto de otro jugador: ese jugador no podrá votar en la siguiente votación diurna.",
  hasNightAction: true,
  nightOrder: 12,

  resolveNightAction(game, actingPlayerId, targetPlayerId) {
    game.nightState.stolenVoteIds.add(targetPlayerId);
    return { type: "thief_steal", targetId: targetPlayerId };
  },
};
