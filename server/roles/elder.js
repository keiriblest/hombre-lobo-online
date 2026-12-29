// server/roles/elder.js
module.exports = {
  id: "elder",
  name: "Anciano",
  team: "good",
  description: "Sobrevive al primer ataque nocturno que reciba. Pero si el pueblo lo lincha, las habilidades buenas se anulan la noche siguiente.",
  hasNightAction: false,
  passiveShieldOnce: true,
  onLynch(game) {
    game.nightState.elderCurseActive = true;
  },
};
