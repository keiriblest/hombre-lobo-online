// server/roles/judge.js
module.exports = {
  id: "judge",
  name: "Juez",
  team: "good",
  description: "Una vez por partida, durante una votación, puede anularla: nadie es linchado ese día y se pasa directamente a la noche.",
  hasNightAction: false,
  hasJudgeActionOnce: true,
};
