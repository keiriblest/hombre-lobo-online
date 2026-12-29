// server/roles/little_girl.js
module.exports = {
  id: "little_girl",
  name: "Niña pequeña",
  team: "good",
  description: "Cada noche espía a un jugador y descubre su bando. Pero si espía a un malo, hay un 25 % de probabilidad de que la descubran y muera esa noche (la protección del Doctor la salva).",
  hasNightAction: true,
  nightOrder: 22,
  resolveNightAction(game, actingPlayerId, targetPlayerId) {
    const target = game.players[targetPlayerId];
    if (!target) return null;
    let alignment = target.role.team === "evil" ? "malo" : "bueno";
    if (target.role.id === "alpha_wolf" || target.role.id === "shapeshifter") alignment = "bueno";
    if (target.role.id === "lycan") alignment = "malo";
    return { type: "little_girl_result", targetId: targetPlayerId, targetName: target.name, alignment };
  },
};
