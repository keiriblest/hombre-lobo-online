// server/roles/alpha_wolf.js
module.exports = {
  id: "alpha_wolf",
  name: "Lobo Alfa",
  team: "evil",
  description: "Lidera a la manada. Vota junto a los demás lobos para elegir víctima, pero la Vidente lo ve como bueno.",
  hasNightAction: true,
  nightOrder: 40,

  resolveNightAction(game, actingPlayerId, targetPlayerId) {
    game.nightState.wolfVotes[actingPlayerId] = targetPlayerId;
    return { type: "wolf_vote_registered", targetId: targetPlayerId };
  },
};
