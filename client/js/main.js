// client/js/main.js
const socket = io();

const STORAGE_KEY = "hombreLoboProfile";
const SESSION_KEY = "hombreLoboSession"; // {code, playerId, token} para reconectar
const SOUND_KEY = "hombreLoboSound";
const STATS_PREFIX = "hombreLoboStats:";
const PROFILE_STATS_KEY = "hombreLoboProfileStats";
const LAST_HISTORY_KEY = "hombreLoboLastHistory";

let state = {
  code: null,
  myId: null,
  isSpectator: false,
  timerPreset: "normal",
  gameMode: null,
  effectiveMode: null,
  customRoles: null,
  playerName: null,
  avatar: null,
  isHost: false,
  myRole: null,
  currentPlayers: [],
  voteTally: {},
  wolfVoteTally: {},
  isLover: false,
  pendingAction: null,
  selectedTargetId: null,
  announcementHistory: [],
  composition: null,
  voteRound: 1,
  runoffCandidateIds: null,
  soundOn: localStorage.getItem(SOUND_KEY) !== "off",
  isPublic: false,
  hasPassword: false,
  muted: false,
  lastVibratedFor: null,
  phaseCount: 0,
  knownRoleById: {}, // roles que YO descubri en privado (Mistico/Bardo)
  knownAlignmentById: {}, // bandos que YO descubri (Vidente/Nina)
  votePendingIds: [],
  myCardCovered: false,
  eventQueue: [], // paquete 8: anuncios grandes en cola, uno tras otro
  activeEvent: null,
  seenEventIds: new Set(),
};

function showScreen(id) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  document.getElementById(id).classList.add("active");
}

// Roles en espanol (los IDs internos no cambian) y reglas completas.
const ROLE_INFO = [
  // Buenos
  { id: "villager", name: "Aldeano", team: "good", desc: "Sin habilidad especial: lógica, debate y voto para encontrar a los malos." },
  { id: "seer", name: "Vidente", team: "good", desc: "Cada noche investiga a un jugador y sabe si es bueno o malo. Ojo: el Lobo Alfa y el Cambiapieles se ven buenos, el Licántropo se ve malo, y el Vampiro y el Bufón se ven al azar." },
  { id: "doctor", name: "Doctor", team: "good", desc: "Cada noche protege a un jugador (puede ser él mismo) de un ataque nocturno." },
  { id: "knight", name: "Caballero", team: "good", desc: "Sobrevive automáticamente al primer ataque nocturno que reciba, una vez por partida." },
  { id: "princess", name: "Princesa", team: "good", desc: "Sobrevive a un linchamiento una vez por partida y al hacerlo revela su identidad." },
  { id: "hunter", name: "Cazador", team: "good", desc: "Si muere de noche, tiene un 75 % de probabilidad de disparar y eliminar a un malo al azar antes de morir." },
  { id: "necromancer", name: "Nigromante", team: "good", desc: "Una vez por partida puede revivir a un jugador bueno que ya haya muerto." },
  { id: "king", name: "Rey", team: "good", desc: "Inmune de noche mientras vivan el Caballero, la Princesa o el Bufón. Si es linchado, las habilidades buenas se anulan la noche siguiente. Solo entra con 10+ jugadores." },
  { id: "jester", name: "Bufón", team: "good", desc: "Gana la partida si es eliminado. La Vidente lo ve al azar. Solo entra con 10+ jugadores." },
  { id: "lycan", name: "Licántropo", team: "good", desc: "Es del pueblo pero la Vidente lo ve malo. Si los lobos lo atacan de noche, en vez de morir se convierte en Hombre Lobo y pasa a la manada. Solo entra con 10+ jugadores." },
  { id: "mayor", name: "Alcalde", team: "good", desc: "Su voto en la votación diurna cuenta doble." },
  { id: "assassin", name: "Asesino", team: "good", desc: "Una vez por partida, de noche, puede eliminar a un jugador; es una muerte extra además de la de los lobos (respetando protección e inmunidades)." },
  { id: "town_crier", name: "Pregonero", team: "good", desc: "Cada noche elige a un jugador: si ese jugador muere esa noche, su rol se revela públicamente de inmediato." },
  { id: "druid", name: "Druida", team: "good", desc: "Cada noche vincula su vida a la de otro jugador: si el Druida muere esa noche, su vinculado también muere." },
  { id: "mystic", name: "Místico", team: "good", desc: "Cada noche descubre el rol exacto de un jugador." },
  { id: "thief", name: "Ladrón", team: "good", desc: "Cada noche roba el voto de un jugador: su voto no contará en la siguiente votación." },
  { id: "courtesan", name: "Cortesana", team: "good", desc: "Cada noche tienta a un jugador: si era el objetivo de los lobos, la Cortesana muere en su lugar." },
  { id: "bard", name: "Bardo", team: "good", desc: "Cada noche elige a un jugador y descubre su rol exacto." },
  { id: "cupid", name: "Cupido", team: "good", desc: "La primera noche elige a dos jugadores para enamorarlos (puede incluirse). Solo entra con 8+ jugadores." },
  { id: "little_girl", name: "Niña pequeña", team: "good", desc: "Cada noche espía a un jugador y descubre su bando. Si espía a un malo, hay un 25 % de que la descubran y muera esa noche (el Doctor la puede salvar). Solo entra con 6+." },
  { id: "raven", name: "Cuervo", team: "good", desc: "Cada noche marca a un jugador: recibe +2 votos en la votación del día siguiente. La marca se anuncia, no quién es el Cuervo. Solo entra con 6+." },
  { id: "piper", name: "Flautista", team: "good", desc: "Cada noche encanta a hasta dos jugadores. Gana en solitario si todos los demás vivos están encantados. Solo entra en Caos o Personalizada con 10+." },
  { id: "elder", name: "Anciano", team: "good", desc: "Sobrevive al primer ataque nocturno. Si el pueblo lo lincha, las habilidades buenas se anulan la noche siguiente. Solo entra con 5+." },
  { id: "judge", name: "Juez", team: "good", desc: "Una vez por partida, durante una votación, puede anularla: nadie es linchado ese día. Solo entra con 8+." },
  // Malos
  { id: "werewolf", name: "Hombre Lobo", team: "evil", desc: "Cada noche vota con la manada para elegir una víctima. De día debe pasar desapercibido." },
  { id: "alpha_wolf", name: "Lobo Alfa", team: "evil", desc: "Vota con la manada como un lobo más, pero la Vidente lo ve bueno." },
  { id: "vampire", name: "Vampiro", team: "evil", desc: "De noche puede bloquear al Doctor si lo señala. Su voto de día no cuenta. La Vidente lo ve al azar." },
  { id: "witch", name: "Bruja", team: "evil", desc: "Una vez por partida, durante el debate, puede revelar la carta de un jugador bueno frente a todos." },
  { id: "siren", name: "Sirena", team: "evil", desc: "Si es linchada, las habilidades de los buenos se anulan la noche siguiente." },
  { id: "shapeshifter", name: "Cambiapieles", team: "evil", desc: "La Vidente lo ve como bueno. No tiene acción nocturna." },
  { id: "nightmare", name: "Pesadilla", team: "evil", desc: "Cada noche puede dormir a un jugador y anular su habilidad esa noche." },
  { id: "wolf_shaman", name: "Chamán Lobo", team: "evil", desc: "Una vez por partida puede proteger a un jugador malo de ser linchado en la votación de ese día." },
  { id: "white_wolf", name: "Lobo blanco", team: "evil", desc: "Vota con la manada, pero en noches alternas (desde la segunda) puede además eliminar a otro malo. Gana en solitario si es el último lobo vivo y solo quedan dos jugadores. Solo entra en Caos o Personalizada con 10+." },
  // Vinculo
  { id: "lovers", name: "Amantes", team: "lovers", desc: "Dos jugadores de cualquier bando quedan enamorados, con chat privado. Si uno muere, el otro muere de pena. Si son los dos últimos en pie, ganan juntos. Los elige Cupido la primera noche; si Cupido no entra, el vínculo aparece al azar con 8+ jugadores (50 %)." },
];
const ROLE_NAME_ES = {};
ROLE_INFO.forEach((r) => { ROLE_NAME_ES[r.id] = r.name; });

function renderRules() {
  const container = document.getElementById("rules-roles");
  if (!container || container.childElementCount > 0) return;
  [["good", "Roles buenos"], ["evil", "Roles malos"], ["lovers", "Vínculo"]].forEach(([team, title]) => {
    const h = document.createElement("h4");
    h.textContent = title;
    container.appendChild(h);
    ROLE_INFO.filter((r) => r.team === team).forEach((r) => {
      const p = document.createElement("p");
      const strong = document.createElement("strong");
      strong.textContent = r.name + ": ";
      p.appendChild(strong);
      p.appendChild(document.createTextNode(r.desc));
      container.appendChild(p);
    });
  });
}
function openRules() {
  renderRules();
  document.getElementById("rules-drawer").classList.remove("hidden");
}

// --- Sonidos del narrador (WebAudio, sin archivos externos) ---
let audioCtx = null;
function ensureAudio() {
  if (!state.soundOn) return null;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    return audioCtx;
  } catch (e) { return null; }
}
function tone(freqFrom, freqTo, startAt, dur, type, gainValue) {
  const ctx = ensureAudio();
  if (!ctx) return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const t0 = ctx.currentTime + startAt;
  osc.type = type || "sine";
  osc.frequency.setValueAtTime(freqFrom, t0);
  osc.frequency.exponentialRampToValueAtTime(Math.max(30, freqTo), t0 + dur);
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(gainValue || 0.08, t0 + 0.05);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}
function playSound(kind) {
  if (!state.soundOn) return;
  if (kind === "night") { // aullido suave
    tone(392, 587, 0, 0.9, "sine", 0.06);
    tone(587, 440, 0.75, 0.8, "sine", 0.05);
  } else if (kind === "dawn") { // amanecer: arpegio claro
    [523, 659, 784].forEach((f, i) => tone(f, f, i * 0.16, 0.45, "triangle", 0.07));
  } else if (kind === "voting") { // campana
    tone(880, 880, 0, 0.7, "triangle", 0.09);
    tone(1320, 1320, 0, 0.4, "sine", 0.04);
  } else if (kind === "day") {
    tone(659, 659, 0, 0.3, "triangle", 0.05);
    tone(784, 784, 0.18, 0.35, "triangle", 0.05);
  } else if (kind === "death") {
    tone(196, 98, 0, 0.8, "sine", 0.1);
  } else if (kind === "win") {
    [523, 659, 784, 1047].forEach((f, i) => tone(f, f, i * 0.18, 0.5, "triangle", 0.08));
  } else if (kind === "turn") {
    tone(740, 740, 0, 0.18, "sine", 0.05);
    tone(988, 988, 0.16, 0.22, "sine", 0.05);
  }
}
function refreshSoundUi() {
  const btn = document.getElementById("btn-sound-toggle");
  if (btn) btn.textContent = state.soundOn ? "🔊" : "🔇";
  const item = document.getElementById("menu-item-sound");
  if (item) item.textContent = state.soundOn ? "🔊 Sonido: activado" : "🔇 Sonido: silenciado";
}
function toggleSound() {
  state.soundOn = !state.soundOn;
  try { localStorage.setItem(SOUND_KEY, state.soundOn ? "on" : "off"); } catch (e) {}
  refreshSoundUi();
// Desbloquear el audio con el primer toque (requisito de los navegadores).
document.addEventListener("click", () => ensureAudio());
  if (state.soundOn) playSound("turn");
}
function vibrateTurn(key) {
  if (state.lastVibratedFor === key) return;
  state.lastVibratedFor = key;
  if (navigator.vibrate) navigator.vibrate([80, 40, 80]);
  playSound("turn");
}

// --- Composicion visible antes de empezar ---
const MODE_LABELS = { clasica: "Clásica", pueblo: "Pueblo completo", caos: "Caos", personalizada: "Personalizada" };
function renderComposition(comp) {
  state.composition = comp || null;
  const summary = document.getElementById("composition-summary");
  const rolesBox = document.getElementById("composition-roles");
  const lovers = document.getElementById("composition-lovers");
  if (!summary || !rolesBox) return;
  rolesBox.textContent = "";
  if (comp) {
    state.gameMode = comp.selectedMode || null;
    state.effectiveMode = comp.mode;
    state.customRoles = comp.customRoles || null;
    refreshModeControls();
  }
  if (!comp || !comp.roles || comp.roles.length === 0) {
    summary.textContent = comp && comp.error
      ? "⚠️ " + comp.error
      : "Añade jugadores (mínimo 4) para ver qué roles entran.";
    lovers.textContent = "";
    renderCustomRoles(comp);
    return;
  }
  summary.textContent = `Modo ${comp.modeLabel} · con ${comp.playerCount} jugadores entran ${comp.evilCount} malos (${comp.evilPoints} pts) y ${comp.goodCount} buenos (${comp.goodPoints} pts), malos al ${comp.evilShare} % de puntos (sin decir quién tiene cada rol):`;
  comp.roles.forEach((r) => {
    const chip = document.createElement("span");
    chip.className = "composition-chip " + (r.team === "evil" ? "evil" : "good");
    chip.textContent = `${r.name}${r.count > 1 ? " ×" + r.count : ""} · ${r.power}pt`;
    rolesBox.appendChild(chip);
  });
  lovers.textContent = comp.cupidInGame
    ? "💘 Cupido entra en esta partida: elegirá a los Amantes la primera noche."
    : comp.loversPossible
      ? "💕 Con 8+ jugadores puede aparecer el vínculo de Amantes (50 %)."
      : "El vínculo de Amantes solo puede aparecer con 8+ jugadores.";
  renderCustomRoles(comp);
}
function refreshModeControls() {
  const row = document.getElementById("game-mode-row");
  if (row) row.classList.toggle("hidden", !state.isHost);
  const select = document.getElementById("select-game-mode");
  if (select && select.value !== (state.gameMode || "")) select.value = state.gameMode || "";
  const label = document.getElementById("game-mode-label");
  if (label) {
    label.textContent = state.gameMode
      ? (MODE_LABELS[state.gameMode] || state.gameMode)
      : `Automático (${MODE_LABELS[state.effectiveMode] || "según jugadores"})`;
  }
  const box = document.getElementById("custom-roles-box");
  if (box) box.classList.toggle("hidden", !(state.isHost && state.gameMode === "personalizada"));
}
function renderCustomRoles(comp) {
  const box = document.getElementById("custom-roles");
  if (!box || !comp || !comp.catalog) return;
  const enabled = comp.customRoles ? new Set(comp.customRoles) : null;
  box.textContent = "";
  comp.catalog.forEach((r) => {
    const label = document.createElement("label");
    label.className = "custom-role " + (r.team === "evil" ? "evil" : "good");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = !enabled || enabled.has(r.roleId);
    input.disabled = !state.isHost;
    input.addEventListener("change", () => {
      socket.emit("set_custom_role", { code: state.code, roleId: r.roleId, enabled: input.checked });
    });
    label.appendChild(input);
    label.appendChild(document.createTextNode(
      ` ${r.name} · ${r.power}pt${r.minPlayers > 4 ? " · " + r.minPlayers + "+" : ""}`));
    box.appendChild(label);
  });
}
socket.on("composition_update", ({ composition }) => renderComposition(composition));

// --- Estadisticas de la sala en este navegador ---
function loadStats() {
  try {
    return JSON.parse(localStorage.getItem(STATS_PREFIX + state.code)) ||
      { games: 0, wins: { good: 0, evil: 0, jester: 0, lovers: 0, piper: 0, white_wolf: 0 }, mvp: {}, lastGameId: null };
  } catch (e) {
    return { games: 0, wins: { good: 0, evil: 0, jester: 0, lovers: 0, piper: 0, white_wolf: 0 }, mvp: {}, lastGameId: null };
  }
}
function recordGameStats(winner, gameId, mvp) {
  if (!state.code) return loadStats();
  const stats = loadStats();
  if (gameId && stats.lastGameId === gameId) return stats;
  stats.games += 1;
  if (stats.wins[winner] !== undefined) stats.wins[winner] += 1;
  if (mvp && mvp.name) stats.mvp[mvp.name] = (stats.mvp[mvp.name] || 0) + 1;
  stats.lastGameId = gameId || null;
  try { localStorage.setItem(STATS_PREFIX + state.code, JSON.stringify(stats)); } catch (e) {}
  return stats;
}
function renderStats(stats) {
  const box = document.getElementById("end-stats");
  if (!box) return;
  const topMvp = Object.entries(stats.mvp).sort((a, b) => b[1] - a[1])[0];
  box.textContent =
    `Estadísticas de esta sala en tu navegador: ${stats.games} partida(s) · ` +
    `Pueblo ${stats.wins.good} · Malos ${stats.wins.evil} · Bufón ${stats.wins.jester} · Amantes ${stats.wins.lovers} · Flautista ${stats.wins.piper || 0} · Lobo blanco ${stats.wins.white_wolf || 0}` +
    (topMvp ? ` · MVP más repetido: ${topMvp[0]} (${topMvp[1]})` : "");
}

// --- Paquete 6: perfil entre salas y logros (solo en este navegador) ---
const ACHIEVEMENTS = {
  first_win: "🏆 Primera victoria",
  win_good: "🌅 Defensor del pueblo",
  win_evil: "🐺 Noche de lobos",
  win_jester: "🃏 El Bufón se sale con la suya",
  win_lovers: "💕 Amor hasta el final",
  win_piper: "🪈 Solo queda la melodía",
  win_white_wolf: "🤍 El último lobo",
  mvp_1: "⭐ MVP",
  mvp_3: "🌟 MVP por triplicado",
  games_10: "🎲 Veterano del pueblo (10 partidas)",
};
function loadProfileStats() {
  const fallback = { games: 0, wins: 0, winsByTeam: { good: 0, evil: 0, solo: 0, lovers: 0 },
    winsByRole: {}, mvpCount: 0, achievements: {}, lastGameId: null };
  try { return { ...fallback, ...(JSON.parse(localStorage.getItem(PROFILE_STATS_KEY)) || {}) }; }
  catch (e) { return fallback; }
}
function didIWin(winner, me) {
  if (!me) return false;
  if (winner === "lovers") return !!me.isLover;
  if (winner === "jester") return me.roleId === "jester";
  if (winner === "piper") return me.roleId === "piper";
  if (winner === "white_wolf") return me.roleId === "white_wolf";
  if (winner === "good") return me.team === "good" && !["jester", "piper"].includes(me.roleId);
  if (winner === "evil") return me.team === "evil";
  return false;
}
function recordProfileStats(winner, gameId, mvp, roles) {
  const stats = loadProfileStats();
  const me = (roles || []).find((r) => r.playerId && r.playerId === state.myId);
  if (!me || state.isSpectator) return { stats, newAchievements: [] };
  if (gameId && stats.lastGameId === gameId) return { stats, newAchievements: [] };
  stats.games += 1;
  const won = didIWin(winner, me);
  if (won) {
    stats.wins += 1;
    const bucket = winner === "lovers" ? "lovers"
      : ["jester", "piper", "white_wolf"].includes(winner) ? "solo" : winner;
    if (stats.winsByTeam[bucket] !== undefined) stats.winsByTeam[bucket] += 1;
    if (me.roleId) stats.winsByRole[me.roleId] = (stats.winsByRole[me.roleId] || 0) + 1;
  }
  const iAmMvp = !!(mvp && mvp.playerId && mvp.playerId === state.myId);
  if (iAmMvp) stats.mvpCount += 1;
  const unlock = [];
  const grant = (id, condition) => {
    if (condition && !stats.achievements[id]) { stats.achievements[id] = Date.now(); unlock.push(id); }
  };
  grant("first_win", won);
  grant("win_good", winner === "good" && won);
  grant("win_evil", winner === "evil" && won);
  grant("win_jester", winner === "jester" && won);
  grant("win_lovers", winner === "lovers" && won);
  grant("win_piper", winner === "piper" && won);
  grant("win_white_wolf", winner === "white_wolf" && won);
  grant("mvp_1", iAmMvp);
  grant("mvp_3", stats.mvpCount >= 3);
  grant("games_10", stats.games >= 10);
  stats.lastGameId = gameId || null;
  try { localStorage.setItem(PROFILE_STATS_KEY, JSON.stringify(stats)); } catch (e) {}
  return { stats, newAchievements: unlock };
}
function renderProfileStats(stats) {
  const achieved = Object.keys(stats.achievements || {});
  const topRole = Object.entries(stats.winsByRole || {}).sort((a, b) => b[1] - a[1])[0];
  const text = stats.games
    ? `Tu perfil en este navegador: ${stats.games} partida(s) · ${stats.wins} victoria(s) ` +
      `(pueblo ${stats.winsByTeam.good} · malos ${stats.winsByTeam.evil} · en solitario ${stats.winsByTeam.solo} · amantes ${stats.winsByTeam.lovers}) · ` +
      `MVP ${stats.mvpCount} vez/veces` +
      (topRole ? ` · rol con más victorias: ${ROLE_NAME_ES[topRole[0]] || topRole[0]} (${topRole[1]})` : "") +
      (achieved.length ? ` · Logros: ${achieved.map((id) => ACHIEVEMENTS[id] || id).join(" · ")}` : "")
    : "Tu perfil: aún no has terminado ninguna partida en este navegador.";
  ["profile-stats", "end-profile"].forEach((id) => {
    const box = document.getElementById(id);
    if (box) box.textContent = text;
  });
}
// --- Paquete 6: historial de la ultima partida en este navegador ---
function loadLastHistory() {
  try { return JSON.parse(localStorage.getItem(LAST_HISTORY_KEY)); } catch (e) { return null; }
}
function saveLastHistory(history) {
  if (!history || !history.gameId) return;
  try { localStorage.setItem(LAST_HISTORY_KEY, JSON.stringify(history)); } catch (e) {}
  refreshLastHistoryButtons();
}
function refreshLastHistoryButtons() {
  const has = !!loadLastHistory();
  ["btn-last-history-lobby", "btn-last-history-room"].forEach((id) => {
    const btn = document.getElementById(id);
    if (btn) btn.classList.toggle("hidden", !has);
  });
}
const HISTORY_ICONS = { game_started: "🎮", night: "🌙", night_summary: "🌅", day: "☀️",
  voting: "🗳️", runoff: "⚖️", vote_result: "⚖️", vote_annulled: "⚖️", death: "💀",
  revive: "✨", game_over: "🏁" };
function renderHistoryInto(box, history) {
  if (!box) return;
  box.textContent = "";
  if (!history) {
    const p = document.createElement("p");
    p.className = "hint"; p.textContent = "Todavía no hay historial guardado.";
    box.appendChild(p);
    return;
  }
  (history.events || []).forEach((event) => {
    const row = document.createElement("div");
    row.className = "history-item";
    row.textContent = `${HISTORY_ICONS[event.type] || "•"} ${event.text}`;
    box.appendChild(row);
  });
  (history.votes || []).forEach((round) => {
    const row = document.createElement("div");
    row.className = "history-item history-votes";
    const detail = round.votes.map((v) => `${v.voter} → ${v.target}`).join(", ");
    const counts = round.counts.map((c) => `${c.target}: ${c.count}`).join(", ");
    row.textContent = `🗳️ Día ${round.day} ronda ${round.round}${round.annulled ? " (anulada por el Juez)" : ""}: ${detail || "sin votos"}${counts ? " · Recuento: " + counts : ""}`;
    box.appendChild(row);
  });
  if (history.roles && history.roles.length) {
    const row = document.createElement("div");
    row.className = "history-item";
    row.textContent = "🃏 Roles: " + history.roles.map((r) =>
      `${r.name}: ${ROLE_NAME_ES[r.roleId] || r.role}${r.isLover ? " 💕" : ""}`).join(" · ");
    box.appendChild(row);
  }
}
function openLastHistory() {
  renderHistoryInto(document.getElementById("history-content"), loadLastHistory());
  document.getElementById("history-drawer").classList.remove("hidden");
}

function loadProfile() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const profile = JSON.parse(raw);
    if (profile.name) document.getElementById("input-name").value = profile.name;
    if (profile.avatar) {
      state.avatar = profile.avatar;
      document.getElementById("avatar-preview").src = profile.avatar;
      document.getElementById("avatar-preview").classList.add("visible");
    }
  } catch (e) {
    console.warn("No se pudo cargar el perfil guardado", e);
  }
}

function saveProfile(name, avatar) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ name, avatar: avatar || null }));
  } catch (e) {
    console.warn("No se pudo guardar el perfil (localStorage lleno o bloqueado)", e);
  }
}

document.getElementById("avatar-input").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;

  if (file.size > 1.5 * 1024 * 1024) {
    showLobbyError("La imagen es muy grande. Usa una foto de menos de 1.5 MB.");
    return;
  }

  const reader = new FileReader();
  reader.onload = () => {
    resizeImage(reader.result, 128, (resizedDataUrl) => {
      state.avatar = resizedDataUrl;
      document.getElementById("avatar-preview").src = resizedDataUrl;
      document.getElementById("avatar-preview").classList.add("visible");
      showLobbyError("");
    });
  };
  reader.readAsDataURL(file);
});

function resizeImage(dataUrl, maxSize, callback) {
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement("canvas");
    let { width, height } = img;
    if (width > height) {
      if (width > maxSize) { height *= maxSize / width; width = maxSize; }
    } else {
      if (height > maxSize) { width *= maxSize / height; height = maxSize; }
    }
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").drawImage(img, 0, 0, width, height);
    callback(canvas.toDataURL("image/jpeg", 0.8));
  };
  img.src = dataUrl;
}

loadProfile();
renderProfileStats(loadProfileStats());
refreshLastHistoryButtons();
try {
  const kickedMessage = sessionStorage.getItem("hombreLoboKicked");
  if (kickedMessage) {
    sessionStorage.removeItem("hombreLoboKicked");
    showLobbyError(kickedMessage);
  }
} catch (e) {}

// Enlace compartido: ?sala=XXXXX precarga el codigo.
(function prefillRoomCode() {
  const params = new URLSearchParams(window.location.search);
  const sala = (params.get("sala") || "").trim().toUpperCase().slice(0, 5);
  if (sala) document.getElementById("input-code").value = sala;
})();

function saveSession(session) {
  try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch (e) {}
}
function loadSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY)); } catch (e) { return null; }
}
function clearSession() {
  try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
}
function roomLink() {
  return `${window.location.origin}${window.location.pathname}?sala=${state.code}`;
}

// --- Paquete 6: salas publicas ---
function requestPublicRooms() {
  socket.emit("list_public_rooms", {}, (res) => {
    if (res && res.ok) renderPublicRooms(res.rooms || []);
  });
}
function renderPublicRooms(list) {
  const box = document.getElementById("public-rooms-list");
  if (!box) return;
  box.textContent = "";
  if (!list.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "No hay salas públicas esperando. Crea una y marca «Sala pública».";
    box.appendChild(p);
    return;
  }
  list.forEach((room) => {
    const row = document.createElement("div");
    row.className = "public-room-row";
    const info = document.createElement("span");
    info.textContent = `${room.code} · ${room.players}/${room.maxPlayers} jugadores · ` +
      `${MODE_LABELS[room.mode] || room.mode} · ritmo ${{ rapida: "rápida", normal: "normal", lenta: "lenta" }[room.timerPreset] || room.timerPreset}` +
      (room.hasPassword ? " · 🔑 con contraseña" : "");
    const btn = document.createElement("button");
    btn.className = "secondary small-btn";
    btn.textContent = "Entrar";
    btn.addEventListener("click", () => {
      document.getElementById("input-code").value = room.code;
      if (room.hasPassword && !document.getElementById("input-room-password").value) {
        showLobbyError("Esa sala pide contraseña: escríbela y toca Entrar otra vez.");
        document.getElementById("input-room-password").focus();
        return;
      }
      document.getElementById("btn-join").click();
    });
    row.appendChild(info);
    row.appendChild(btn);
    box.appendChild(row);
  });
}
socket.on("public_rooms", ({ rooms }) => renderPublicRooms(rooms || []));

let reconnecting = false;
function tryReconnect() {
  const session = loadSession();
  if (!session || !session.code || !session.token || reconnecting) return;
  reconnecting = true;
  socket.emit("reconnect_room", session, (res) => {
    reconnecting = false;
    if (!res || !res.ok) {
      clearSession();
      state.code = null; state.myId = null;
      showScreen("screen-lobby");
      showLobbyError("Tu partida anterior ya no esta disponible. Crea o unete a una sala.");
      return;
    }
    state.code = res.code;
    state.myId = res.playerId;
    state.isSpectator = false;
    applySnapshot(res);
  });
}
socket.on("connect", () => { tryReconnect(); requestPublicRooms(); });

socket.on("session_issued", (session) => {
  saveSession(session);
  state.code = session.code;
  state.myId = session.playerId;
  state.isSpectator = false;
});

socket.on("room_closed", () => {
  clearEventAnnouncements();
  clearSession();
  state.code = null; state.myId = null;
  showScreen("screen-lobby");
  showLobbyError("La sala se cerro porque ya no quedaba nadie conectado.");
});

socket.on("room_settings", ({ timerPreset, hostId, gameMode, effectiveMode, customRoles, isPublic, hasPassword }) => {
  state.timerPreset = timerPreset;
  state.gameMode = gameMode || null;
  state.effectiveMode = effectiveMode || null;
  state.customRoles = customRoles || null;
  state.isPublic = !!isPublic;
  state.hasPassword = !!hasPassword;
  state.isHost = !!state.myId && hostId === state.myId;
  refreshRoomControls();
  refreshModeControls();
  if (state.code) renderShareBox();
});

function refreshRoomControls() {
  document.getElementById("btn-start").classList.toggle("hidden", !state.isHost);
  document.getElementById("bot-controls").classList.toggle("hidden", !state.isHost);
  document.getElementById("timer-preset-row").classList.toggle("hidden", !state.isHost);
  document.getElementById("timer-preset-label").textContent =
    { rapida: "Rapida", normal: "Normal", lenta: "Lenta" }[state.timerPreset] || state.timerPreset;
  const select = document.getElementById("select-timer-preset");
  if (select.value !== state.timerPreset) select.value = state.timerPreset;
  document.getElementById("btn-rematch").classList.toggle("hidden", !state.isHost);
  const accessControls = document.getElementById("room-access-controls");
  if (accessControls) accessControls.classList.toggle("hidden", !state.isHost);
  const publicCheck = document.getElementById("input-room-public");
  if (publicCheck) publicCheck.checked = !!state.isPublic;
  const accessLabel = document.getElementById("room-access-label");
  if (accessLabel) {
    accessLabel.textContent = `${state.isPublic ? "Pública" : "Privada"} · ${state.hasPassword ? "con contraseña 🔑" : "sin contraseña"}`;
  }
  const moderationItem = document.getElementById("menu-item-moderation");
  if (moderationItem) moderationItem.classList.toggle("hidden", !state.isHost);
  refreshModeControls();
}

function renderShareBox() {
  const link = roomLink();
  document.getElementById("share-link").value = link;
  drawQr(link);
}
function drawQr(text) {
  const canvas = document.getElementById("share-qr");
  if (!canvas || typeof qrcode !== "function") return;
  try {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    const cell = Math.max(2, Math.floor(180 / count));
    const size = cell * count;
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = "#000000";
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) ctx.fillRect(c * cell, r * cell, cell, cell);
      }
    }
  } catch (e) { /* sin QR, el enlace sigue funcionando */ }
}

function applySnapshot(snap) {
  state.timerPreset = snap.timerPreset || "normal";
  state.gameMode = snap.gameMode || null;
  state.effectiveMode = snap.effectiveMode || null;
  state.customRoles = snap.customRoles || null;
  state.isPublic = !!snap.isPublic;
  state.hasPassword = !!snap.hasPassword;
  state.muted = !!snap.muted;
  state.isHost = !!snap.isHost;
  state.currentPlayers = snap.players || [];
  renderPlayerList(document.getElementById("player-list"), state.currentPlayers, true);
  renderPlayersRing(state.currentPlayers);
  const log = document.getElementById("chat-log");
  log.textContent = "";
  (snap.chatLog || []).forEach((msg) => {
    const kind = msg.wolfOnly ? "wolf" : (msg.loverOnly ? "lover" : (msg.author === "Sistema" ? "system" : "public"));
    addChatLine(msg.author, msg.text, kind);
  });
  if (snap.role) {
    state.myRole = snap.role;
    state.isLover = !!snap.role.isLover;
    updateRoleChip(snap.role);
    updateChatChannelOptions();
  }
  updateSpectatorUi();
  renderComposition(snap.composition || null);
  state.voteRound = snap.voteRound || 1;
  state.runoffCandidateIds = snap.runoffCandidateIds || null;
  if (snap.phase === "lobby") { document.body.dataset.phase = "lobby"; enterRoomScreen(); return; }
  if (snap.phase === "ended" && snap.gameOver) { handleGameOver(snap.gameOver); return; }
  applyPhaseChange({ phase: snap.phase, dayNumber: snap.dayNumber, durationMs: snap.durationMs, round: snap.voteRound, candidateIds: snap.runoffCandidateIds }, { fromSnapshot: true });
  if (snap.latestEventAnnouncement) enqueueEventAnnouncement(snap.latestEventAnnouncement);
  if (snap.voteTally) { state.voteTally = snap.voteTally; updateVoteBadges(); }
  if (snap.votePending) renderVotePending(snap.votePending, snap.voteRound);
  if (snap.wolfVoteTally) state.wolfVoteTally = snap.wolfVoteTally;
  if (snap.pendingAction) {
    if (snap.pendingAction.event === "night_action_request") handleNightActionRequest(snap.pendingAction.data);
    if (snap.pendingAction.event === "day_action_request") handleDayActionRequest(snap.pendingAction.data);
  }
}

function updateSpectatorUi() {
  const input = document.getElementById("chat-input");
  const btn = document.getElementById("btn-send-chat");
  input.disabled = state.isSpectator || state.muted;
  btn.disabled = state.isSpectator || state.muted;
  input.placeholder = state.isSpectator ? "Espectador: solo puedes mirar"
    : state.muted ? "Estás silenciado por el anfitrión" : "Escribe un mensaje...";
}

document.getElementById("btn-create").addEventListener("click", () => {
  const name = document.getElementById("input-name").value.trim();
  if (!name) return showLobbyError("Escribe tu nombre.");
  state.playerName = name;
  saveProfile(name, state.avatar);

  socket.emit("create_room", {
    playerName: name, avatar: state.avatar,
    isPublic: document.getElementById("input-create-public").checked,
    password: document.getElementById("input-room-password").value || null,
  }, (res) => {
    if (!res.ok) return showLobbyError(res.error || "Error al crear la sala.");
    state.code = res.code;
    state.myId = res.playerId;
    state.isHost = true;
    state.isSpectator = false;
    state.timerPreset = res.timerPreset || "normal";
    state.isPublic = !!res.isPublic;
    state.hasPassword = !!res.hasPassword;
    saveSession({ code: res.code, playerId: res.playerId, token: res.token });
    renderComposition(res.composition || null);
    enterRoomScreen();
  });
});

document.getElementById("btn-join").addEventListener("click", () => {
  const name = document.getElementById("input-name").value.trim();
  const code = document.getElementById("input-code").value.trim().toUpperCase();
  if (!name) return showLobbyError("Escribe tu nombre.");
  if (!code) return showLobbyError("Escribe el codigo de sala.");
  state.playerName = name;
  saveProfile(name, state.avatar);

  socket.emit("join_room", {
    code, playerName: name, avatar: state.avatar,
    password: document.getElementById("input-room-password").value || null,
  }, (res) => {
    if (!res.ok) {
      showLobbyError(res.error || "Error al unirse.");
      if (res.needsPassword) document.getElementById("input-room-password").focus();
      return;
    }
    state.code = res.code;
    state.isHost = false;
    if (res.spectator) {
      state.isSpectator = true;
      state.myId = null;
      applySnapshot(res);
      pushAnnouncement("Entraste como espectador: puedes mirar la partida, sin hablar ni ver roles.", "👀");
      return;
    }
    state.isSpectator = false;
    state.myId = res.playerId;
    state.timerPreset = res.timerPreset || "normal";
    state.isPublic = !!res.isPublic;
    state.hasPassword = !!res.hasPassword;
    saveSession({ code: res.code, playerId: res.playerId, token: res.token });
    renderComposition(res.composition || null);
    enterRoomScreen();
  });
});

function showLobbyError(msg) {
  document.getElementById("lobby-error").textContent = msg;
}

function enterRoomScreen() {
  document.getElementById("room-code-label").textContent = state.code;
  refreshRoomControls();
  renderShareBox();
  updateSpectatorUi();
  showScreen("screen-room");
}

document.getElementById("select-timer-preset").addEventListener("change", (e) => {
  socket.emit("set_timer_preset", { code: state.code, preset: e.target.value });
});
document.getElementById("select-game-mode").addEventListener("change", (e) => {
  socket.emit("set_game_mode", { code: state.code, mode: e.target.value || null });
});
document.getElementById("btn-refresh-public").addEventListener("click", requestPublicRooms);
document.getElementById("input-room-public").addEventListener("change", (e) => {
  socket.emit("set_room_visibility", { code: state.code, isPublic: e.target.checked });
});
document.getElementById("btn-set-password").addEventListener("click", () => {
  const input = document.getElementById("input-set-password");
  socket.emit("set_room_password", { code: state.code, password: input.value }, (res) => {
    if (res && !res.ok) document.getElementById("room-hint").textContent = "⚠️ " + res.error;
    else input.value = "";
  });
});
document.getElementById("btn-remove-password").addEventListener("click", () => {
  socket.emit("set_room_password", { code: state.code, password: null });
});
["btn-last-history-lobby", "btn-last-history-room"].forEach((id) => {
  document.getElementById(id).addEventListener("click", openLastHistory);
});
document.getElementById("btn-close-history").addEventListener("click", () => {
  document.getElementById("history-drawer").classList.add("hidden");
});
socket.on("kicked", ({ message }) => {
  clearEventAnnouncements();
  clearSession();
  try { sessionStorage.setItem("hombreLoboKicked", message || "Te han expulsado de la sala."); } catch (e) {}
  window.location.reload();
});
socket.on("muted", () => {
  state.muted = true;
  updateSpectatorUi();
  pushAnnouncement("🔇 El anfitrión te ha silenciado.", "🔇");
});
socket.on("chat_rejected", ({ message }) => {
  state.muted = true;
  updateSpectatorUi();
  pushAnnouncement(message, "🔇");
});
socket.on("start_rejected", ({ message }) => {
  document.getElementById("room-hint").textContent = "⚠️ " + message;
});
document.getElementById("btn-judge-annul").addEventListener("click", () => {
  socket.emit("judge_annul", { code: state.code });
  document.getElementById("btn-judge-annul").classList.add("hidden");
});
socket.on("judge_annul_available", () => {
  document.getElementById("btn-judge-annul").classList.remove("hidden");
  vibrateTurn("judge:" + state.phaseCount);
});
socket.on("lover_assigned", ({ loverPartnerName }) => {
  state.isLover = true;
  if (state.myRole) { state.myRole.isLover = true; state.myRole.loverPartnerName = loverPartnerName; }
  updateChatChannelOptions();
  pushAnnouncement(`💕 Cupido te ha enamorado de ${loverPartnerName}. Si uno muere, el otro muere de pena.`, "💕");
  renderPlayersRing(state.currentPlayers);
});
socket.on("enchanted", () => {
  pushAnnouncement("(privado) Una melodía te ha encantado esta noche. No sabes quién es el Flautista.", "🪈");
});
document.getElementById("btn-copy-link").addEventListener("click", async () => {
  const link = roomLink();
  try {
    await navigator.clipboard.writeText(link);
    document.getElementById("share-feedback").textContent = "Enlace copiado.";
  } catch (e) {
    const input = document.getElementById("share-link");
    input.select();
    document.execCommand("copy");
    document.getElementById("share-feedback").textContent = "Enlace copiado.";
  }
});
document.getElementById("btn-share-link").addEventListener("click", async () => {
  const link = roomLink();
  if (navigator.share) {
    try { await navigator.share({ title: "Hombre Lobo Online", text: `Unete a mi sala ${state.code}`, url: link }); } catch (e) {}
  } else {
    document.getElementById("btn-copy-link").click();
  }
});

document.getElementById("btn-start").addEventListener("click", () => {
  socket.emit("start_game", { code: state.code });
});

document.getElementById("btn-add-bot").addEventListener("click", () => {
  socket.emit("add_bot", { code: state.code });
});

function leaveRoom() {
  socket.emit("leave_room", { code: state.code });
  clearSession();
  window.location.reload();
}

document.getElementById("btn-leave-room").addEventListener("click", leaveRoom);

function renderModerationList(players) {
  const ul = document.getElementById("moderation-list");
  if (!ul) return;
  renderPlayerList(ul, players, false);
}
socket.on("player_list", (players) => {
  renderPlayerList(document.getElementById("player-list"), players, true);
  renderModerationList(players);
  const me = players.find((p) => p.id === state.myId);
  if (me) { state.muted = !!me.muted; updateSpectatorUi(); }
  renderPlayersRing(players);
  state.currentPlayers = players;

  const startBtn = document.getElementById("btn-start");
  if (state.isHost) {
    startBtn.disabled = players.length < 4;
    startBtn.textContent = players.length < 4
      ? `Esperando jugadores (${players.length}/4 min.)`
      : "Iniciar partida";
  }
});

function renderPlayerList(ul, players, showRemoveBot) {
  ul.innerHTML = "";
  players.forEach((p) => {
    const li = document.createElement("li");
    if (!p.alive) li.classList.add("dead");

    const left = document.createElement("span");
    left.className = "player-row";
    if (p.avatar) {
      const img = document.createElement("img");
      img.src = p.avatar;
      img.className = "player-avatar";
      left.appendChild(img);
    } else {
      const ph = document.createElement("span");
      ph.className = "player-avatar player-avatar-placeholder";
      ph.textContent = p.isBot ? "🤖" : "👤";
      left.appendChild(ph);
    }
    const nameSpan = document.createElement("span");
    nameSpan.textContent = p.name + (p.id === state.myId ? " (tu)" : "") + (p.isBot ? " (bot)" : "") + (p.isHost ? " 👑" : "") + (p.muted ? " 🔇" : "") + (p.connected === false ? " (desconectado)" : "");
    left.appendChild(nameSpan);

    const right = document.createElement("span");
    right.textContent = !p.alive ? "💀" : (p.connected === false ? "📴" : "🟢");

    li.appendChild(left);

    const actions = document.createElement("span");
    actions.className = "player-actions";
    if (showRemoveBot && p.isBot && state.isHost) {
      const removeBtn = document.createElement("button");
      removeBtn.textContent = "Quitar";
      removeBtn.className = "remove-bot-btn";
      removeBtn.addEventListener("click", () => {
        socket.emit("remove_bot", { code: state.code, botId: p.id });
      });
      actions.appendChild(removeBtn);
    }
    if (state.isHost && p.id !== state.myId) {
      if (!p.isBot) {
        const muteBtn = document.createElement("button");
        muteBtn.textContent = p.muted ? "🔊" : "🔇";
        muteBtn.className = "remove-bot-btn";
        muteBtn.title = p.muted ? "Quitar silencio" : "Silenciar 5 minutos";
        muteBtn.addEventListener("click", () => {
          socket.emit("set_mute", { code: state.code, targetId: p.id, muted: !p.muted, durationMinutes: 5 });
        });
        actions.appendChild(muteBtn);
      }
      if (!p.isBot || !showRemoveBot) {
        const kickBtn = document.createElement("button");
        kickBtn.textContent = "Expulsar";
        kickBtn.className = "remove-bot-btn kick-btn";
        kickBtn.addEventListener("click", () => {
          if (window.confirm(`¿Expulsar a ${p.name} de la sala?`)) {
            socket.emit("kick_player", { code: state.code, targetId: p.id });
          }
        });
        actions.appendChild(kickBtn);
      }
    }
    li.appendChild(actions.childElementCount ? actions : right);

    ul.appendChild(li);
  });
}

// Paquete 7: mesa de cartas. Los demas en columnas izquierda/derecha de
// arriba abajo; cada uno es una carta con el dorso hasta que su rol se
// revela (muerto anunciado, revelacion publica, manada o descubrimiento
// privado propio). Tu carta vive abajo en el centro (my-card-dock).
function seatCardEl(p) {
  const known = state.knownRoleById[p.id];
  const revealed = p.revealedRole || known || null;
  const seat = document.createElement("div");
  seat.className = "player-token seat" + (!p.alive ? " dead" : "") +
    (p.connected === false ? " disconnected" : "") + (revealed ? " revealed" : "");
  seat.dataset.playerId = p.id;

  const card = document.createElement("div");
  card.className = "seat-card" + (revealed ? (revealed.team === "evil" ? " card-evil" : " card-good") : "");
  const inner = document.createElement("div");
  inner.className = "seat-card-inner";

  const back = document.createElement("div");
  back.className = "seat-card-back";
  const moon = document.createElement("span"); moon.className = "seat-back-moon";
  const btitle = document.createElement("span"); btitle.className = "seat-back-title"; btitle.textContent = "Hombre Lobo";
  back.appendChild(moon); back.appendChild(btitle);

  const face = document.createElement("div");
  face.className = "seat-card-face";
  if (revealed) {
    const img = document.createElement("img"); img.className = "seat-card-img"; img.alt = "";
    const fb = document.createElement("div"); fb.className = "seat-card-fallback hidden";
    const em = document.createElement("span"); fb.appendChild(em);
    face.appendChild(img); face.appendChild(fb);
    applyRoleCardVisual(img, fb, em, revealed.id);
    const rn = document.createElement("div"); rn.className = "seat-card-role"; rn.textContent = revealed.name;
    face.appendChild(rn);
  }
  inner.appendChild(back); inner.appendChild(face);
  card.appendChild(inner);

  const avatar = document.createElement("span");
  avatar.className = "seat-avatar";
  if (p.avatar) { const ai = document.createElement("img"); ai.src = p.avatar; ai.alt = ""; avatar.appendChild(ai); }
  else avatar.textContent = p.isBot ? "🤖" : "👤";
  card.appendChild(avatar);

  const voteBadge = document.createElement("span");
  voteBadge.className = "player-token-vote-badge hidden";
  voteBadge.dataset.role = "voteBadge";
  card.appendChild(voteBadge);

  seat.appendChild(card);

  const name = document.createElement("div");
  name.className = "player-token-name";
  name.textContent = p.name + (p.isHost ? " 👑" : "");
  seat.appendChild(name);

  const badges = document.createElement("div");
  badges.className = "seat-badges";
  const marks = [];
  if (!p.alive) marks.push("💀");
  else if (p.connected === false) marks.push("📴");
  if (p.muted) marks.push("🔇");
  if (p.isLoverPartner) marks.push("💕");
  const align = state.knownAlignmentById[p.id];
  if (align && !revealed) marks.push(align === "malo" ? "🔮🐺" : "🔮🕊️");
  badges.textContent = marks.join(" ");
  seat.appendChild(badges);

  const pending = document.createElement("span");
  pending.className = "seat-pending hidden";
  pending.dataset.role = "pendingBadge";
  pending.textContent = "⏳ falta por votar";
  seat.appendChild(pending);

  const isValidTarget = state.pendingAction && p.alive && isValidActionTarget(p.id);
  seat.classList.toggle("actionable", !!isValidTarget);
  if (isValidTarget) {
    seat.setAttribute("role", "button");
    seat.setAttribute("tabindex", "0");
    seat.setAttribute("aria-label", `${state.pendingAction.label} a ${p.name}`);
    seat.addEventListener("click", () => openActionModal(p));
    seat.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openActionModal(p); }
    });
  }
  return seat;
}

function renderPlayersRing(players) {
  const left = document.getElementById("players-col-left");
  const right = document.getElementById("players-col-right");
  if (!left || !right) return;
  left.innerHTML = ""; right.innerHTML = "";
  const others = players.filter((p) => p.id !== state.myId);
  const half = Math.ceil(others.length / 2);
  others.slice(0, half).forEach((p) => left.appendChild(seatCardEl(p)));
  others.slice(half).forEach((p) => right.appendChild(seatCardEl(p)));
  const notice = document.getElementById("spectator-notice");
  if (notice) notice.classList.toggle("hidden", !state.isSpectator);
  updateMyCard();
  updateVoteBadges();
}

function updateMyCard() {
  const dock = document.getElementById("my-card-dock");
  if (!dock) return;
  const me = (state.currentPlayers || []).find((p) => p.id === state.myId);
  if (state.isSpectator || !state.myRole || !me) { dock.classList.add("hidden"); return; }
  dock.classList.remove("hidden");
  const card = document.getElementById("my-card");
  card.classList.toggle("covered", state.myCardCovered);
  card.classList.toggle("dead", !me.alive);
  card.classList.toggle("card-evil", state.myRole.team === "evil");
  card.classList.toggle("card-good", state.myRole.team !== "evil");
  applyRoleCardVisual(document.getElementById("my-card-img"),
    document.getElementById("my-card-fallback"),
    document.getElementById("my-card-emoji"), state.myRole.role);
  document.getElementById("my-card-role").textContent = state.myRole.roleName;
  document.getElementById("my-card-name").textContent =
    me.name + " (tú)" + (me.isHost ? " 👑" : "") + (state.isLover ? " 💕" : "");
  document.getElementById("my-card-state").textContent = !me.alive
    ? "💀 Muerto · tu rol ya se anunció"
    : (state.myRole.team === "evil" ? "Bando: Malo" : "Bando: Bueno") +
      (state.myCardCovered ? " · carta tapada" : " · toca tu carta para taparla");
  const selfBtn = document.getElementById("btn-my-card-self");
  const selfTarget = state.pendingAction && me.alive && isValidActionTarget(me.id);
  selfBtn.classList.toggle("hidden", !selfTarget);
  if (selfTarget) selfBtn.textContent = `${state.pendingAction.label} a mí`;
}
(function initMyCard() {
  const card = document.getElementById("my-card");
  if (!card) return;
  const toggle = () => { state.myCardCovered = !state.myCardCovered; updateMyCard(); };
  card.addEventListener("click", toggle);
  card.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
  });
  document.getElementById("btn-my-card-self").addEventListener("click", () => {
    const me = (state.currentPlayers || []).find((p) => p.id === state.myId);
    if (me) openActionModal(me);
  });
})();

function isValidActionTarget(playerId) {
  if (!state.pendingAction) return false;
  if (playerId === state.myId && state.pendingAction.excludeSelf) return false;
  return state.pendingAction.validTargetIds.includes(playerId);
}

function openActionModal(targetPlayer) {
  if (!state.pendingAction) return;
  state.selectedTargetId = targetPlayer.id;

  const avatarEl = document.getElementById("action-modal-avatar");
  avatarEl.textContent = "";
  if (targetPlayer.avatar) {
    const img = document.createElement("img");
    img.src = targetPlayer.avatar;
    avatarEl.appendChild(img);
  } else {
    const span = document.createElement("span");
    span.textContent = targetPlayer.isBot ? "🤖" : "👤";
    avatarEl.appendChild(span);
  }

  document.getElementById("action-modal-text").textContent =
    `${state.pendingAction.label} a ${targetPlayer.name}?`;

  document.getElementById("action-confirm-modal").classList.remove("hidden");
}

document.getElementById("btn-action-cancel").addEventListener("click", closeActionModal);

function closeActionModal() {
  document.getElementById("action-confirm-modal").classList.add("hidden");
  state.selectedTargetId = null;
}

document.getElementById("btn-action-confirm").addEventListener("click", () => {
  if (!state.pendingAction || !state.selectedTargetId) return;

  const { type } = state.pendingAction;
  const targetId = state.selectedTargetId;

  if (type === "vote") {
    socket.emit("day_vote", { code: state.code, targetId });
  } else if (type === "night") {
    socket.emit("night_action", { code: state.code, targetId });
    if (state.pendingAction.isWolfVote) {
      showWolfVoteView();
    }
  } else if (type === "day") {
    socket.emit("day_action", { code: state.code, targetId });
  }

  closeActionModal();
});

function setPendingAction(actionConfig) {
  state.pendingAction = actionConfig;
  vibrateTurn(state.phaseCount + ":" + actionConfig.type + ":" + actionConfig.label);
  renderPlayersRing(state.currentPlayers);
  updateActionBanner();
}

function clearPendingAction() {
  state.pendingAction = null;
  renderPlayersRing(state.currentPlayers);
  updateActionBanner();
}

function updateActionBanner() {
  const banner = document.getElementById("action-banner");
  const textEl = document.getElementById("action-banner-text");
  if (state.pendingAction) {
    textEl.textContent = "👉 " + state.pendingAction.label + ". Toca a un jugador en el tablero.";
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }
}

socket.on("role_assigned", (role) => {
  state.myRole = role;
  state.isLover = !!role.isLover;
  updateRoleChip(role);
  fillRoleCard(role);
  updateMyCard();
  updateChatChannelOptions();

  document.getElementById("btn-close-role-detail").classList.add("hidden");
  setRoleCardCovered(true);
  showScreen("screen-role");
});

function updateChatChannelOptions() {
  const select = document.getElementById("chat-channel-select");
  const wolfOption = select.querySelector('option[value="wolf"]');
  const loverOption = select.querySelector('option[value="lover"]');

  const isWolf = state.myRole && state.myRole.team === "evil";
  wolfOption.classList.toggle("hidden", !isWolf);
  wolfOption.disabled = !isWolf;
  loverOption.classList.toggle("hidden", !state.isLover);
  loverOption.disabled = !state.isLover;

  select.classList.toggle("hidden", !isWolf && !state.isLover);
}

function updateRoleChip(role) {
  const imgEl = document.getElementById("my-role-chip-img");
  const fallbackEl = document.getElementById("my-role-chip-fallback");
  const emojiEl = document.getElementById("my-role-chip-emoji");
  applyRoleCardVisual(imgEl, fallbackEl, emojiEl, role.role);
}

function fillRoleCard(role) {
  document.getElementById("role-card-name").textContent = role.roleName;
  document.getElementById("role-card-team").textContent = role.team === "evil" ? "Bando: Malo" : "Bando: Bueno";
  document.getElementById("role-description").textContent = role.description;

  const loverNote = document.getElementById("role-lover-note");
  if (role.isLover && role.loverPartnerName) {
    loverNote.textContent = `💕 Estas enamorado/a de ${role.loverPartnerName}. Si uno de los dos muere, el otro morira de pena. Si son los ultimos 2 supervivientes, ganan juntos.`;
    loverNote.classList.remove("hidden");
  } else {
    loverNote.classList.add("hidden");
  }

  const imgEl = document.getElementById("role-card-img");
  const fallbackEl = document.getElementById("role-card-fallback");
  const emojiEl = document.getElementById("role-card-emoji");
  applyRoleCardVisual(imgEl, fallbackEl, emojiEl, role.role);

  const cardEl = document.getElementById("role-card");
  cardEl.classList.toggle("card-evil", role.team === "evil");
  cardEl.classList.toggle("card-good", role.team !== "evil");
}

function openMyRole() {
  if (!state.myRole) return;
  fillRoleCard(state.myRole);
  document.getElementById("btn-close-role-detail").classList.remove("hidden");
  setRoleCardCovered(false);
  showScreen("screen-role");
}
document.getElementById("my-role-chip").addEventListener("click", openMyRole);
document.getElementById("my-role-chip").addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openMyRole(); }
});

document.getElementById("btn-close-role-detail").addEventListener("click", () => {
  showScreen("screen-game");
});

socket.on("role_changed", (role) => {
  state.myRole = { ...state.myRole, ...role };
  updateRoleChip(role);
  updateMyCard();
  updateChatChannelOptions();
  pushAnnouncement(`Tu rol ha cambiado. Ahora eres: ${role.roleName}.`, "🐺");
});

document.getElementById("btn-menu-toggle").addEventListener("click", () => {
  document.getElementById("menu-dropdown").classList.toggle("hidden");
});

document.addEventListener("click", (e) => {
  const wrapper = document.querySelector(".menu-wrapper");
  if (wrapper && !wrapper.contains(e.target)) {
    document.getElementById("menu-dropdown").classList.add("hidden");
  }
});

document.getElementById("menu-item-rules").addEventListener("click", () => {
  document.getElementById("menu-dropdown").classList.add("hidden");
  openRules();
});
document.getElementById("menu-item-moderation").addEventListener("click", () => {
  document.getElementById("menu-dropdown").classList.add("hidden");
  renderModerationList(state.currentPlayers || []);
  document.getElementById("moderation-drawer").classList.remove("hidden");
});
document.getElementById("btn-close-moderation").addEventListener("click", () => {
  document.getElementById("moderation-drawer").classList.add("hidden");
});
document.getElementById("btn-rules-lobby").addEventListener("click", openRules);
document.getElementById("btn-rules-room").addEventListener("click", openRules);
document.getElementById("btn-sound-toggle").addEventListener("click", toggleSound);
document.getElementById("menu-item-sound").addEventListener("click", toggleSound);
refreshSoundUi();

document.getElementById("menu-item-leave").addEventListener("click", () => {
  leaveRoom();
});

document.getElementById("btn-close-rules-drawer").addEventListener("click", () => {
  document.getElementById("rules-drawer").classList.add("hidden");
});

function pushAnnouncement(text, icon) {
  const currentText = document.getElementById("announcement-text").textContent;
  const currentIcon = document.getElementById("announcement-icon").textContent;

  if (currentText && currentText !== "Bienvenido a la partida.") {
    state.announcementHistory.unshift({ text: currentText, icon: currentIcon });
    state.announcementHistory = state.announcementHistory.slice(0, 4);
  }

  document.getElementById("announcement-text").textContent = text;
  document.getElementById("announcement-icon").textContent = icon || "📢";

  const currentBox = document.getElementById("announcement-current");
  currentBox.classList.remove("pulse");
  requestAnimationFrame(() => currentBox.classList.add("pulse"));

  renderAnnouncementHistory();
}

function renderAnnouncementHistory() {
  const container = document.getElementById("announcement-history");
  container.innerHTML = "";
  state.announcementHistory.forEach((item) => {
    const row = document.createElement("div");
    row.className = "announcement-history-item";
    const iconSpan = document.createElement("span");
    iconSpan.textContent = item.icon;
    const textSpan = document.createElement("span");
    textSpan.textContent = item.text;
    row.appendChild(iconSpan);
    row.appendChild(textSpan);
    container.appendChild(row);
  });
}


// --- Paquete 8: anuncios de evento a pantalla completa ---
// Cola bloqueante: un anuncio cada vez, sin pisarse ni perderse. El
// temporizador de fase sigue corriendo en el servidor, asi que los de fase
// son breves y se pueden avanzar con un toque tras un minimo corto.
let eventOverlayTimer = null;
let eventOverlayTick = null;
let eventOverlayStartedAt = 0;
let eventOverlayLeaving = false;

function eventDurationMs(event) {
  if (event.durationMs) return Math.max(1400, Math.min(7000, event.durationMs));
  const textLen = `${event.title || ""} ${event.subtitle || ""}`.length;
  return Math.max(2000, Math.min(5000, 1800 + textLen * 18));
}
function enqueueEventAnnouncement(event) {
  if (!event || !event.title) return;
  if (event.id) {
    if (state.seenEventIds.has(event.id)) return;
    state.seenEventIds.add(event.id);
    if (state.seenEventIds.size > 300) {
      state.seenEventIds = new Set([...state.seenEventIds].slice(-150));
    }
  }
  // Si por una reconexion rara se acumulan muchos, se descartan solo avisos
  // de fase viejos; muertes/resultados nunca se pierden.
  if (state.eventQueue.length >= 10) {
    const idx = state.eventQueue.findIndex((e) =>
      ["night", "debate", "voting", "game_start"].includes(e.kind));
    if (idx >= 0) state.eventQueue.splice(idx, 1);
  }
  state.eventQueue.push(event);
  showNextEventAnnouncement();
}
socket.on("event_announcement", enqueueEventAnnouncement);

function buildEventCard(card) {
  const wrap = document.createElement("div");
  wrap.className = "event-card" + (card.team === "evil" ? " card-evil" : " card-good") + (card.covered ? " covered" : "");
  const flip = document.createElement("div"); flip.className = "event-card-flip";
  const inner = document.createElement("div"); inner.className = "event-card-inner";
  const back = document.createElement("div"); back.className = "event-card-back";
  const moon = document.createElement("span"); moon.className = "seat-back-moon";
  const backTitle = document.createElement("span"); backTitle.className = "seat-back-title";
  backTitle.textContent = "Hombre Lobo";
  back.appendChild(moon); back.appendChild(backTitle);
  const face = document.createElement("div"); face.className = "event-card-face";
  const img = document.createElement("img"); img.className = "event-card-img"; img.alt = "";
  const fallback = document.createElement("div"); fallback.className = "event-card-fallback hidden";
  const emoji = document.createElement("span"); fallback.appendChild(emoji);
  const role = document.createElement("div"); role.className = "event-card-role";
  role.textContent = card.roleName || "Sin rol";
  face.appendChild(img); face.appendChild(fallback); face.appendChild(role);
  inner.appendChild(back); inner.appendChild(face); flip.appendChild(inner);
  wrap.appendChild(flip);
  const name = document.createElement("div"); name.className = "event-card-name";
  name.textContent = card.name || "";
  wrap.appendChild(name);
  if (card.cause) {
    const cause = document.createElement("div"); cause.className = "event-card-cause";
    cause.textContent = card.cause;
    wrap.appendChild(cause);
  }
  if (card.covered || !card.roleId) {
    img.classList.add("hidden");
    fallback.classList.remove("hidden");
    emoji.textContent = "🌕";
  } else {
    applyRoleCardVisual(img, fallback, emoji, card.roleId);
  }
  return wrap;
}

function showNextEventAnnouncement() {
  if (state.activeEvent || eventOverlayLeaving) return;
  const event = state.eventQueue.shift();
  if (!event) return;
  state.activeEvent = event;
  const overlay = document.getElementById("event-overlay");
  if (!overlay) { state.activeEvent = null; return; }

  const mineDead = (event.cards || []).some((c) => c.playerId && c.playerId === state.myId);
  const title = mineDead && ["dawn_deaths", "lynch", "expelled_death"].includes(event.kind)
    ? "Has muerto" : event.title;
  document.getElementById("event-overlay-icon").textContent = event.icon || "📢";
  document.getElementById("event-overlay-kicker").textContent = event.kicker || "Ha pasado algo";
  document.getElementById("event-overlay-title").textContent = title;
  document.getElementById("event-overlay-subtitle").textContent = event.subtitle || "";

  const cardsBox = document.getElementById("event-overlay-cards");
  cardsBox.textContent = "";
  (event.cards || []).forEach((card) => cardsBox.appendChild(buildEventCard(card)));
  const detailsBox = document.getElementById("event-overlay-details");
  detailsBox.textContent = "";
  (event.details || []).forEach((line) => {
    const row = document.createElement("div");
    row.textContent = line;
    detailsBox.appendChild(row);
  });

  const duration = eventDurationMs(event);
  const minMs = Math.max(450, Math.min(event.minMs || 800, duration - 250));
  event.minMsResolved = minMs;
  const hint = document.getElementById("event-overlay-hint");
  const bar = document.getElementById("event-overlay-progress-bar");
  overlay.classList.remove("hidden", "leaving", "ready");
  document.body.classList.add("event-overlay-open");
  eventOverlayStartedAt = Date.now();
  requestAnimationFrame(() => {
    overlay.classList.add("visible");
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setTimeout(() => {
      cardsBox.querySelectorAll(".event-card").forEach((el) => el.classList.add("revealed"));
    }, reduced ? 0 : 420);
    try { overlay.focus({ preventScroll: true }); } catch (e) {}
  });
  if (event.sound) playSound(event.sound);
  if (event.vibrate && navigator.vibrate) navigator.vibrate([90, 45, 90]);

  const paint = () => {
    const elapsed = Date.now() - eventOverlayStartedAt;
    const left = Math.max(0, duration - elapsed);
    if (bar) bar.style.transform = `scaleX(${duration ? left / duration : 0})`;
    const ready = elapsed >= minMs;
    overlay.classList.toggle("ready", ready);
    hint.textContent = ready
      ? `Toca para continuar${state.eventQueue.length ? ` · quedan ${state.eventQueue.length} aviso${state.eventQueue.length === 1 ? "" : "s"}` : ""}`
      : "Espera un momento…";
  };
  paint();
  clearInterval(eventOverlayTick);
  eventOverlayTick = setInterval(paint, 100);
  clearTimeout(eventOverlayTimer);
  eventOverlayTimer = setTimeout(() => dismissEventAnnouncement(true), duration);
}

function dismissEventAnnouncement(force) {
  const event = state.activeEvent;
  if (!event || eventOverlayLeaving) return;
  if (!force && Date.now() - eventOverlayStartedAt < (event.minMsResolved || 800)) return;
  eventOverlayLeaving = true;
  clearTimeout(eventOverlayTimer);
  clearInterval(eventOverlayTick);
  const overlay = document.getElementById("event-overlay");
  overlay.classList.add("leaving");
  overlay.classList.remove("visible");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  setTimeout(() => {
    overlay.classList.add("hidden");
    overlay.classList.remove("leaving", "ready");
    document.body.classList.remove("event-overlay-open");
    state.activeEvent = null;
    eventOverlayLeaving = false;
    showNextEventAnnouncement();
  }, reduced ? 0 : 220);
}
function clearEventAnnouncements() {
  state.eventQueue = [];
  clearTimeout(eventOverlayTimer);
  clearInterval(eventOverlayTick);
  state.activeEvent = null;
  eventOverlayLeaving = false;
  const overlay = document.getElementById("event-overlay");
  if (overlay) overlay.classList.add("hidden");
  document.body.classList.remove("event-overlay-open");
}
(function initEventOverlay() {
  const overlay = document.getElementById("event-overlay");
  if (!overlay) return;
  overlay.addEventListener("click", () => dismissEventAnnouncement(false));
  overlay.addEventListener("keydown", (e) => {
    if (["Enter", " ", "Escape"].includes(e.key)) {
      e.preventDefault();
      dismissEventAnnouncement(false);
    }
  });
})();

let phaseInterval = null;

socket.on("phase_change", (payload) => applyPhaseChange(payload));
function applyPhaseChange({ phase, dayNumber, durationMs, round, candidateIds }, options) {
  const fromSnapshot = !!(options && options.fromSnapshot);
  state.phaseCount += 1;
  showScreen("screen-game");
  document.body.dataset.phase = phase;
  state.voteRound = round || 1;
  state.runoffCandidateIds = candidateIds || null;
  document.getElementById("day-number").textContent = phase === "starting" ? "Preparando..." : `Día ${dayNumber}`;

  const labels = { starting: "⏳ Preparando", night: "🌙 Noche", day: "☀️ Debate", voting: round === 2 ? "⚖️ Desempate" : "🗳️ Votación" };
  document.getElementById("phase-label").textContent = labels[phase] || phase;

  // Narrador: anuncio y sonido por fase.
  const narrator = {
    starting: ["⏳", "La partida va a comenzar. Mira tu rol en privado."],
    night: ["🌙", `Cae la noche ${dayNumber}. El pueblo duerme… y los malos despiertan.`],
    day: ["☀️", `Amanece el día ${dayNumber}. A debatir: ¿quién es el lobo?`],
    voting: round === 2
      ? ["⚖️", "Empate. Segunda ronda corta: solo se puede votar a los empatados."]
      : ["🗳️", "Hora de votar. Elige a quien crees que es un lobo."],
  }[phase];
  if (narrator) pushAnnouncement(narrator[1], narrator[0]);
  // El sonido va sincronizado con el anuncio grande (event_announcement).
  // Al reconectar no se reproduce la fase como si acabara de pasar.
  if (fromSnapshot) {
    // sin sonido ni overlay de fase: solo el ultimo evento reciente, si lo hay
  }
  if (phase !== "voting") {
    renderVotePending(null);
    document.getElementById("btn-judge-annul").classList.add("hidden");
  }

  document.getElementById("action-confirm-modal").classList.add("hidden");

  const me = (state.currentPlayers || []).find((p) => p.id === state.myId);
  if (phase === "voting" && !state.isSpectator && me && me.alive) {
    let validIds = (state.currentPlayers || [])
      .filter((p) => p.alive && p.id !== state.myId)
      .map((p) => p.id);
    if (round === 2 && candidateIds) validIds = validIds.filter((id) => candidateIds.includes(id));
    setPendingAction({
      type: "vote",
      label: round === 2 ? "Desempate: votar por" : "Votar por",
      validTargetIds: validIds, excludeSelf: true,
    });
  } else if (phase !== "night" && phase !== "day") {
    clearPendingAction();
  }

  if (phase === "night" && state.myRole && state.myRole.team === "evil") {
    state.wolfVoteTally = {};
  }

  startPhaseTimer(durationMs);
}

function startPhaseTimer(durationMs) {
  clearInterval(phaseInterval);
  const total = Math.max(1, Math.floor(durationMs / 1000));
  let remaining = total;
  const label = document.getElementById("phase-timer");
  const ringFg = document.getElementById("timer-ring-fg");
  const CIRC = 2 * Math.PI * 15.5;
  function paint() {
    label.textContent = remaining > 0 ? `${remaining}` : "…";
    if (ringFg) {
      ringFg.style.strokeDasharray = String(CIRC);
      ringFg.style.strokeDashoffset = String(CIRC * (1 - Math.max(0, remaining) / total));
    }
  }
  paint();
  phaseInterval = setInterval(() => {
    remaining -= 1;
    paint();
    if (remaining <= 0) clearInterval(phaseInterval);
  }, 1000);
}

socket.on("night_action_request", handleNightActionRequest);
function handleNightActionRequest({ role, roleName, targets, isOnce, isWolfVote, label }) {
  if (!targets || targets.length === 0) {
    clearPendingAction();
    pushAnnouncement(
      role === "necromancer"
        ? "No hay ningun jugador bueno muerto todavia para que el Nigromante lo reviva."
        : `${roleName}: no hay objetivos validos para tu habilidad esta noche.`,
      "🌙"
    );
    return;
  }

  const validIds = targets.map((t) => t.id);
  setPendingAction({
    type: "night",
    label: label || (isOnce ? `${roleName} (habilidad unica): usar en` : `${roleName}: usar habilidad en`),
    validTargetIds: validIds,
    excludeSelf: false,
    isWolfVote: !!isWolfVote,
  });

  if (isWolfVote) {
    showWolfVoteView();
  }
}

function showWolfVoteView() {
  renderWolfVoteTally();
}

socket.on("wolf_vote_tally", ({ tally }) => {
  state.wolfVoteTally = tally || {};
  renderWolfVoteTally();
  updateVoteBadges();
});

function renderWolfVoteTally() {
  if (!state.wolfVoteTally) return;
  const entries = Object.entries(state.wolfVoteTally);
  if (entries.length === 0) return;
  const summary = entries.map(([targetId, count]) => {
    const target = (state.currentPlayers || []).find((p) => p.id === targetId);
    return `${target ? target.name : "?"}: ${count}`;
  }).join(", ");
  pushAnnouncement(`🐺 Voto de los lobos: ${summary}`, "🐺");
}

socket.on("night_action_result", (result) => {
  if (result.type === "seer_result") {
    if (result.targetId) state.knownAlignmentById[result.targetId] = result.alignment;
    pushAnnouncement(`(privado) Investigaste a ${result.targetName}: es del bando ${result.alignment}.`, "🔮");
    renderPlayersRing(state.currentPlayers);
  }
  if (result.type === "mystic_reveal") {
    if (result.targetId && result.roleId) {
      state.knownRoleById[result.targetId] = { id: result.roleId, name: result.roleName, team: result.team };
    }
    pushAnnouncement(`(privado) El Místico descubre que ese jugador es: ${result.roleName}.`, "🧿");
    renderPlayersRing(state.currentPlayers);
  }
  if (result.type === "little_girl_result") {
    if (result.targetId) state.knownAlignmentById[result.targetId] = result.alignment;
    pushAnnouncement(`(privado) Espiaste a ${result.targetName}: es del bando ${result.alignment}.`, "👧");
    renderPlayersRing(state.currentPlayers);
  }
  if (result.type === "action_confirm") {
    pushAnnouncement(`🌙 ${result.roleName}: acción registrada. Se resuelve al amanecer.`, "🌙");
    clearPendingAction();
  }
  if (result.type === "bard_exchange") {
    if (result.targetId && result.targetRoleId) {
      state.knownRoleById[result.targetId] = { id: result.targetRoleId, name: result.targetRoleName, team: result.targetTeam };
    }
    pushAnnouncement(`(privado) Intercambio de informacion: ${result.targetName} es ${result.targetRoleName}.`, "🎵");
    renderPlayersRing(state.currentPlayers);
  }
});

socket.on("day_action_request", handleDayActionRequest);
function handleDayActionRequest({ role, roleName, targets }) {
  if (!targets || targets.length === 0) {
    clearPendingAction();
    pushAnnouncement(`${roleName}: no hay objetivos validos para tu habilidad en este momento.`, "☀️");
    return;
  }

  const validIds = targets.map((t) => t.id);
  setPendingAction({
    type: "day",
    label: `${roleName} (habilidad unica): usar en`,
    validTargetIds: validIds,
    excludeSelf: false,
  });
}

socket.on("day_action_rejected", ({ message }) => {
  pushAnnouncement(message, "⚠️");
});

socket.on("vote_tally", ({ tally, pending, round, candidateIds }) => {
  state.voteTally = tally || {};
  state.voteRound = round || state.voteRound || 1;
  state.runoffCandidateIds = candidateIds || null;
  updateVoteBadges();
  renderVotePending(pending, round);
});

function renderVotePending(pending, round) {
  const box = document.getElementById("vote-pending");
  if (!box) return;
  state.votePendingIds = (pending || []).map((p) => p.id);
  updateVoteBadges();
  if (!pending) { box.classList.add("hidden"); box.textContent = ""; return; }
  box.classList.remove("hidden");
  box.textContent = pending.length === 0
    ? "✅ Todos han votado."
    : `🗳️ ${round === 2 ? "Desempate · " : ""}Faltan por votar: ${pending.map((p) => p.name).join(", ")}`;
}

function updateVoteBadges() {
  document.querySelectorAll(".player-token").forEach((token) => {
    const pid = token.dataset.playerId;
    const badge = token.querySelector('[data-role="voteBadge"]');
    if (badge) {
      const count = state.voteTally && state.voteTally[pid];
      if (count) { badge.textContent = "🗳️ " + count; badge.classList.remove("hidden"); }
      else badge.classList.add("hidden");
    }
    const pending = token.querySelector('[data-role="pendingBadge"]');
    if (pending) pending.classList.toggle("hidden", !(state.votePendingIds || []).includes(pid));
  });
}

document.getElementById("btn-send-chat").addEventListener("click", sendChat);
document.getElementById("chat-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendChat();
});

function sendChat() {
  const input = document.getElementById("chat-input");
  const text = input.value.trim();
  if (!text) return;

  const channel = document.getElementById("chat-channel-select").value;

  if (channel === "wolf") {
    socket.emit("wolf_chat_message", { code: state.code, text });
  } else if (channel === "lover") {
    socket.emit("lover_chat_message", { code: state.code, text });
  } else {
    socket.emit("chat_message", { code: state.code, text });
  }

  input.value = "";
}

socket.on("chat_message", (msg) => {
  const kind = msg.wolfOnly ? "wolf" : (msg.loverOnly ? "lover" : (msg.author === "Sistema" ? "system" : "public"));
  addChatLine(msg.author, msg.text, kind);

  if (kind === "system") {
    // Historial/feed como siempre; el anuncio grande y su sonido llegan
    // estructurados por event_announcement, sin duplicar.
    pushAnnouncement(msg.text, pickAnnouncementIcon(msg.text));
    return;
  }

  const bubble = document.getElementById("chat-bubble");
  bubble.className = "chat-bubble " + (kind === "wolf" ? "wolf-bubble" : kind === "lover" ? "lover-bubble" : "");
  const prefix = kind === "wolf" ? "🐺 " : kind === "lover" ? "💕 " : "";
  document.getElementById("chat-bubble-author").textContent = prefix + msg.author + ":";
  document.getElementById("chat-bubble-text").textContent = msg.text;
  bubble.classList.remove("hidden");
});

function pickAnnouncementIcon(text) {
  if (text.includes("linchado")) return "⚖️";
  if (text.includes("murio") || text.includes("muerto")) return "💀";
  if (text.includes("noche")) return "🌙";
  if (text.includes("Amanece")) return "☀️";
  if (text.includes("votacion") || text.includes("vota")) return "🗳️";
  if (text.includes("gana")) return "🏁";
  if (text.includes("Amantes") || text.includes("Cupido")) return "💕";
  return "📢";
}

document.getElementById("chat-bubble").addEventListener("click", () => {
  document.getElementById("chat-history-drawer").classList.remove("hidden");
});

document.getElementById("btn-close-chat-history").addEventListener("click", () => {
  document.getElementById("chat-history-drawer").classList.add("hidden");
});

function addChatLine(author, text, kind) {
  const log = document.getElementById("chat-log");
  const div = document.createElement("div");
  div.className = "msg" + (kind === "system" ? " system" : kind === "wolf" ? " wolf-msg" : kind === "lover" ? " lover-msg" : "");
  const prefix = kind === "wolf" ? "🐺 " : kind === "lover" ? "💕 " : "";
  if (kind === "system") {
    div.textContent = text;
  } else {
    const authorSpan = document.createElement("span");
    authorSpan.className = "author";
    authorSpan.textContent = `${prefix}${author}:`;
    div.appendChild(authorSpan);
    div.appendChild(document.createTextNode(" " + text));
  }
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

socket.on("game_over", handleGameOver);
function handleGameOver({ winner, roles, gameId, mvp, history }) {
  clearInterval(phaseInterval);
  document.body.dataset.phase = "ended";
  renderVotePending(null);
  // El sonido de victoria suena con el anuncio grande de fin de partida.
  // Si se entra ya terminada (reconexion), no hay anuncio: suena aqui.
  if (!state.activeEvent && state.eventQueue.length === 0) playSound("win");
  const stats = recordGameStats(winner, gameId, mvp);
  renderStats(stats);
  const profile = recordProfileStats(winner, gameId, mvp, roles);
  renderProfileStats(profile.stats);
  document.getElementById("end-achievements").textContent = profile.newAchievements.length
    ? "🎉 Logro nuevo: " + profile.newAchievements.map((id) => ACHIEVEMENTS[id] || id).join(" · ")
    : "";
  if (history) {
    saveLastHistory(history);
    renderHistoryInto(document.getElementById("end-history"), history);
  }
  document.getElementById("end-mvp").textContent = mvp
    ? `⭐ MVP de la partida: ${mvp.name} (${mvp.score} puntos)`
    : "";
  const titles = {
    good: "🎉 El pueblo ha ganado",
    evil: "🐺 Los malos han ganado",
    jester: "🃏 El Bufón ha ganado",
    lovers: "💕 Los Amantes han ganado",
    piper: "🪈 El Flautista ha ganado en solitario",
    white_wolf: "🤍 El Lobo blanco ha ganado en solitario",
  };
  document.getElementById("end-title").textContent = titles[winner] || "Partida terminada";

  const container = document.getElementById("end-roles-cards");
  container.innerHTML = "";

  roles.forEach((r) => {
    const roleId = r.roleId || null;
    const card = document.createElement("div");
    card.className = "mini-role-card" + (r.team === "evil" ? " card-evil" : " card-good") + (r.isLover ? " card-lover" : "");

    const img = document.createElement("img");
    img.className = "mini-role-card-img";
    const fallback = document.createElement("div");
    fallback.className = "mini-role-card-fallback hidden";
    const emojiSpan = document.createElement("span");
    fallback.appendChild(emojiSpan);

    if (roleId) {
      applyRoleCardVisual(img, fallback, emojiSpan, roleId);
    } else {
      img.classList.add("hidden");
      fallback.classList.remove("hidden");
      emojiSpan.textContent = "❓";
    }

    const label = document.createElement("div");
    label.className = "mini-role-card-label";
    const strong = document.createElement("strong");
    strong.textContent = r.name + (r.isLover ? " 💕" : "");
    label.appendChild(strong);
    label.appendChild(document.createElement("br"));
    label.appendChild(document.createTextNode(ROLE_NAME_ES[r.roleId] || r.role));

    card.appendChild(img);
    card.appendChild(fallback);
    card.appendChild(label);
    container.appendChild(card);
  });

  document.getElementById("btn-rematch").classList.toggle("hidden", !state.isHost);
  showScreen("screen-end");
}

document.getElementById("btn-back-lobby").addEventListener("click", () => {
  socket.emit("leave_room", { code: state.code });
  clearSession();
  window.location.reload();
});

document.getElementById("btn-rematch").addEventListener("click", () => {
  socket.emit("rematch", { code: state.code });
});

socket.on("rematch_reset", () => {
  clearEventAnnouncements();
  state.seenEventIds.clear();
  state.knownRoleById = {}; state.knownAlignmentById = {}; state.votePendingIds = []; state.myCardCovered = false;
  document.body.dataset.phase = "lobby";
  renderVotePending(null);
  state.myRole = null;
  state.isLover = false;
  state.pendingAction = null;
  state.voteTally = {};
  state.wolfVoteTally = {};
  state.announcementHistory = [];
  document.getElementById("chat-log").textContent = "";
  document.getElementById("announcement-history").textContent = "";
  refreshLastHistoryButtons();
  enterRoomScreen();
});


// --- Paquete 4: carta de rol tapada/revelada ---
function setRoleCardCovered(covered) {
  const flip = document.getElementById("role-flip");
  const hint = document.getElementById("role-reveal-hint");
  const desc = document.getElementById("role-description");
  const lover = document.getElementById("role-lover-note");
  if (!flip) return;
  flip.classList.toggle("covered", covered);
  flip.setAttribute("aria-label", covered
    ? "Carta de rol tapada. Toca para revelar tu rol."
    : "Tu carta de rol revelada.");
  if (hint) hint.classList.toggle("hidden", !covered);
  if (desc) desc.classList.toggle("role-secret-hidden", covered);
  if (lover && covered) lover.classList.add("role-secret-hidden");
  else if (lover) lover.classList.remove("role-secret-hidden");
}
(function initRoleFlip() {
  const flip = document.getElementById("role-flip");
  if (!flip) return;
  const reveal = () => { if (flip.classList.contains("covered")) setRoleCardCovered(false); };
  flip.addEventListener("click", reveal);
  flip.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); reveal(); }
  });
})();

// --- Paquete 4: barra inferior Sala / Chat / Mi rol / Reglas ---
(function initBottomNav() {
  const byId = (id) => document.getElementById(id);
  if (byId("nav-sala")) byId("nav-sala").addEventListener("click", () => {
    document.querySelector(".table-board")?.scrollIntoView({ behavior: "smooth", block: "center" });
  });
  if (byId("nav-chat")) byId("nav-chat").addEventListener("click", () => {
    byId("chat-history-drawer").classList.remove("hidden");
    const input = byId("chat-input");
    if (input && !input.disabled) setTimeout(() => input.focus({ preventScroll: true }), 60);
  });
  if (byId("nav-rol")) byId("nav-rol").addEventListener("click", () => { if (state.myRole) openMyRole(); });
  if (byId("nav-reglas")) byId("nav-reglas").addEventListener("click", openRules);
})();

// --- Paquete 4: PWA instalable ---
(function initPwa() {
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    });
  }
  const btn = document.getElementById("btn-install-app");
  const guide = document.getElementById("ios-install-guide");
  if (!btn) return;
  const isStandalone = window.matchMedia("(display-mode: standalone)").matches
    || window.navigator.standalone === true;
  if (isStandalone) return; // ya instalada: sin boton
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  let deferredPrompt = null;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    btn.classList.remove("hidden");
  });
  window.addEventListener("appinstalled", () => {
    btn.classList.add("hidden");
    if (guide) guide.classList.add("hidden");
  });
  if (isIos) btn.classList.remove("hidden"); // iPhone: guia Compartir -> pantalla de inicio
  btn.addEventListener("click", async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      try { await deferredPrompt.userChoice; } catch (e) { /* cancelado */ }
      deferredPrompt = null;
      btn.classList.add("hidden");
    } else if (guide) {
      guide.classList.toggle("hidden");
    }
  });
  const closeGuide = document.getElementById("btn-close-ios-guide");
  if (closeGuide && guide) closeGuide.addEventListener("click", () => guide.classList.add("hidden"));
})();
