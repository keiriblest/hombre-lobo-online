// client/js/main.js
const socket = io();

const STORAGE_KEY = "hombreLoboProfile";
const SESSION_KEY = "hombreLoboSession"; // {code, playerId, token} para reconectar

let state = {
  code: null,
  myId: null,
  isSpectator: false,
  timerPreset: "normal",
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
};

function showScreen(id) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  document.getElementById(id).classList.add("active");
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
socket.on("connect", tryReconnect);

socket.on("session_issued", (session) => {
  saveSession(session);
  state.code = session.code;
  state.myId = session.playerId;
  state.isSpectator = false;
});

socket.on("room_closed", () => {
  clearSession();
  state.code = null; state.myId = null;
  showScreen("screen-lobby");
  showLobbyError("La sala se cerro porque ya no quedaba nadie conectado.");
});

socket.on("room_settings", ({ timerPreset, hostId }) => {
  state.timerPreset = timerPreset;
  state.isHost = !!state.myId && hostId === state.myId;
  refreshRoomControls();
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
  if (snap.phase === "lobby") { enterRoomScreen(); return; }
  if (snap.phase === "ended" && snap.gameOver) { handleGameOver(snap.gameOver); return; }
  applyPhaseChange({ phase: snap.phase, dayNumber: snap.dayNumber, durationMs: snap.durationMs });
  if (snap.voteTally) { state.voteTally = snap.voteTally; updateVoteBadges(); }
  if (snap.wolfVoteTally) state.wolfVoteTally = snap.wolfVoteTally;
  if (snap.pendingAction) {
    if (snap.pendingAction.event === "night_action_request") handleNightActionRequest(snap.pendingAction.data);
    if (snap.pendingAction.event === "day_action_request") handleDayActionRequest(snap.pendingAction.data);
  }
}

function updateSpectatorUi() {
  const input = document.getElementById("chat-input");
  const btn = document.getElementById("btn-send-chat");
  input.disabled = state.isSpectator;
  btn.disabled = state.isSpectator;
  input.placeholder = state.isSpectator ? "Espectador: solo puedes mirar" : "Escribe un mensaje...";
}

document.getElementById("btn-create").addEventListener("click", () => {
  const name = document.getElementById("input-name").value.trim();
  if (!name) return showLobbyError("Escribe tu nombre.");
  state.playerName = name;
  saveProfile(name, state.avatar);

  socket.emit("create_room", { playerName: name, avatar: state.avatar }, (res) => {
    if (!res.ok) return showLobbyError(res.error || "Error al crear la sala.");
    state.code = res.code;
    state.myId = res.playerId;
    state.isHost = true;
    state.isSpectator = false;
    state.timerPreset = res.timerPreset || "normal";
    saveSession({ code: res.code, playerId: res.playerId, token: res.token });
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

  socket.emit("join_room", { code, playerName: name, avatar: state.avatar }, (res) => {
    if (!res.ok) return showLobbyError(res.error || "Error al unirse.");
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
    saveSession({ code: res.code, playerId: res.playerId, token: res.token });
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

socket.on("player_list", (players) => {
  renderPlayerList(document.getElementById("player-list"), players, true);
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
    nameSpan.textContent = p.name + (p.id === state.myId ? " (tu)" : "") + (p.isBot ? " (bot)" : "") + (p.isHost ? " 👑" : "") + (p.connected === false ? " (desconectado)" : "");
    left.appendChild(nameSpan);

    const right = document.createElement("span");
    right.textContent = !p.alive ? "💀" : (p.connected === false ? "📴" : "🟢");

    li.appendChild(left);

    if (showRemoveBot && p.isBot && state.isHost) {
      const removeBtn = document.createElement("button");
      removeBtn.textContent = "Quitar";
      removeBtn.className = "remove-bot-btn";
      removeBtn.addEventListener("click", () => {
        socket.emit("remove_bot", { code: state.code, botId: p.id });
      });
      li.appendChild(removeBtn);
    } else {
      li.appendChild(right);
    }

    ul.appendChild(li);
  });
}

function renderPlayersRing(players) {
  const ring = document.getElementById("players-ring");
  if (!ring) return;
  ring.innerHTML = "";

  players.forEach((p) => {
    const token = document.createElement("div");
    token.className = "player-token" + (!p.alive ? " dead" : "") + (p.id === state.myId ? " me" : "") + (p.connected === false ? " disconnected" : "");
    token.dataset.playerId = p.id;

    const avatarWrapper = document.createElement("div");
    avatarWrapper.className = "player-token-avatar-wrapper";
    if (p.avatar) {
      const img = document.createElement("img");
      img.src = p.avatar;
      avatarWrapper.appendChild(img);
    } else {
      avatarWrapper.textContent = p.isBot ? "🤖" : "👤";
    }

    const status = document.createElement("span");
    status.className = "player-token-status";
    status.textContent = !p.alive ? "💀" : (p.connected === false ? "📴" : "🟢");
    avatarWrapper.appendChild(status);

    const voteBadge = document.createElement("span");
    voteBadge.className = "player-token-vote-badge hidden";
    voteBadge.dataset.role = "voteBadge";
    avatarWrapper.appendChild(voteBadge);

    const name = document.createElement("div");
    name.className = "player-token-name";
    name.textContent = p.name + (p.id === state.myId ? " (tu)" : "") + (p.isHost ? " 👑" : "");

    token.appendChild(avatarWrapper);
    token.appendChild(name);
    ring.appendChild(token);

    const isValidTarget = state.pendingAction && p.alive && isValidActionTarget(p.id);
    token.classList.toggle("actionable", !!isValidTarget);

    if (isValidTarget) {
      token.addEventListener("click", () => openActionModal(p));
    }
  });

  updateVoteBadges();
}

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
  updateChatChannelOptions();

  document.getElementById("btn-close-role-detail").classList.add("hidden");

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

document.getElementById("my-role-chip").addEventListener("click", () => {
  if (!state.myRole) return;
  fillRoleCard(state.myRole);
  document.getElementById("btn-close-role-detail").classList.remove("hidden");
  showScreen("screen-role");
});

document.getElementById("btn-close-role-detail").addEventListener("click", () => {
  showScreen("screen-game");
});

socket.on("role_changed", (role) => {
  state.myRole = role;
  updateRoleChip(role);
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
  document.getElementById("rules-drawer").classList.remove("hidden");
});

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

let phaseInterval = null;

socket.on("phase_change", applyPhaseChange);
function applyPhaseChange({ phase, dayNumber, durationMs }) {
  showScreen("screen-game");
  document.getElementById("day-number").textContent = phase === "starting" ? "Preparando..." : `Dia ${dayNumber}`;

  const labels = { starting: "⏳ Preparando", night: "🌙 Noche", day: "☀️ Debate", voting: "🗳️ Votacion" };
  document.getElementById("phase-label").textContent = labels[phase] || phase;

  document.getElementById("action-confirm-modal").classList.add("hidden");

  const me = (state.currentPlayers || []).find((p) => p.id === state.myId);
  if (phase === "voting" && !state.isSpectator && me && me.alive) {
    const validIds = (state.currentPlayers || [])
      .filter((p) => p.alive && p.id !== state.myId)
      .map((p) => p.id);
    setPendingAction({ type: "vote", label: "Votar por", validTargetIds: validIds, excludeSelf: true });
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
  let remaining = Math.floor(durationMs / 1000);
  const label = document.getElementById("phase-timer");
  label.textContent = `${remaining}s`;
  phaseInterval = setInterval(() => {
    remaining -= 1;
    label.textContent = remaining > 0 ? `${remaining}s` : "...";
    if (remaining <= 0) clearInterval(phaseInterval);
  }, 1000);
}

socket.on("night_action_request", handleNightActionRequest);
function handleNightActionRequest({ role, roleName, targets, isOnce, isWolfVote }) {
  if (!targets || targets.length === 0) {
    clearPendingAction();
    pushAnnouncement(
      role === "necromancer"
        ? "No hay ningun jugador bueno muerto todavia para que el Necromancer lo reviva."
        : `${roleName}: no hay objetivos validos para tu habilidad esta noche.`,
      "🌙"
    );
    return;
  }

  const validIds = targets.map((t) => t.id);
  setPendingAction({
    type: "night",
    label: isOnce ? `${roleName} (habilidad unica): usar en` : `${roleName}: usar habilidad en`,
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
    pushAnnouncement(`(privado) Investigaste a ${result.targetName}: es del bando ${result.alignment}.`, "🔮");
  }
  if (result.type === "mystic_reveal") {
    pushAnnouncement(`(privado) El Mystic descubre que ese jugador es: ${result.roleName}.`, "🧿");
  }
  if (result.type === "bard_exchange") {
    pushAnnouncement(`(privado) Intercambio de informacion: ${result.targetName} es ${result.targetRoleName}.`, "🎵");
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

socket.on("vote_tally", ({ tally }) => {
  state.voteTally = tally || {};
  updateVoteBadges();
});

function updateVoteBadges() {
  document.querySelectorAll(".player-token").forEach((token) => {
    const pid = token.dataset.playerId;
    const badge = token.querySelector('[data-role="voteBadge"]');
    if (!badge) return;
    const count = state.voteTally && state.voteTally[pid];
    if (count) {
      badge.textContent = count;
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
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
function handleGameOver({ winner, roles }) {
  clearInterval(phaseInterval);
  const titles = {
    good: "🎉 El pueblo ha ganado",
    evil: "🐺 Los lobos han ganado",
    jester: "🏏 El Jester ha ganado",
    lovers: "💕 Los Amantes han ganado",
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
    label.appendChild(document.createTextNode(r.role));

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
  state.myRole = null;
  state.isLover = false;
  state.pendingAction = null;
  state.voteTally = {};
  state.wolfVoteTally = {};
  state.announcementHistory = [];
  document.getElementById("chat-log").textContent = "";
  document.getElementById("announcement-history").textContent = "";
  enterRoomScreen();
});
