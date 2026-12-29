// server/roles/white_wolf.js
module.exports = {
  id: "white_wolf",
  name: "Lobo blanco",
  team: "evil",
  soloWin: true,
  description: "Vota con la manada como un lobo más, pero en noches alternas (desde la segunda) puede además eliminar a otro jugador malo. Gana en solitario si es el último lobo vivo y solo quedan dos jugadores.",
  hasNightAction: true,
  nightOrder: 41,
  resolveNightAction(game, actingPlayerId, targetPlayerId) {
    game.nightState.wolfVotes[actingPlayerId] = targetPlayerId;
    return { type: "wolf_vote_registered", targetId: targetPlayerId };
  },
};
