// server/roles/werewolf.js
module.exports = {
  id: "werewolf",
  name: "Hombre Lobo",
  team: "evil",
  description: "Cada noche, junto a los demás lobos, vota para elegir una víctima. Debe pasar desapercibido de día.",
  hasNightAction: true,
  nightOrder: 40,

  resolveNightAction(game, actingPlayerId, targetPlayerId) {
    game.nightState.wolfVotes[actingPlayerId] = targetPlayerId;
    return { type: "wolf_vote_registered", targetId: targetPlayerId };
  },
};
