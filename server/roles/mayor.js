// server/roles/mayor.js
module.exports = {
  id: "mayor",
  name: "Alcalde",
  team: "good",
  description: "Su voto durante la votación diurna cuenta doble.",
  hasNightAction: false,
  dayVoteWeight: 2,
};
