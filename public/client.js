'use strict';

(() => {
  const socket = io();

  const $ = (id) => document.getElementById(id);
  const FILES = 'abcdefgh';
  const GLYPHS = {
    k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟',
  };
  const PIECE_NAMES = {
    k: 'roi', q: 'dame', r: 'tour', b: 'fou', n: 'cavalier', p: 'pion',
  };
  const HOOK_LABELS = {
    onTurnStart: 'début de tour',
    getValidMoves: 'mouvements',
    onMoveExecute: 'après coup',
    onCapture: 'prise',
    onTurnEnd: 'fin de tour',
    checkWinCondition: 'victoire',
  };
  const SESSION_KEY = 'reglesVivantes.session.v1';
  const NAME_KEY = 'reglesVivantes.name.v1';

  const app = {
    serverInfo: null,
    name: localStorage.getItem(NAME_KEY) || '',
    roomCode: null,
    roomUrl: null,
    token: null,
    color: null,
    state: null,
    selected: null,
    legalMoves: [],
    pending: false,
    moveInFlight: false,
    connected: false,
    aiMessage: null,
    lastTurnNumber: null,
    rejoinTried: false,
    promotion: null,
    toastTimer: null,
  };

  const el = {
    landing: $('landingScreen'),
    lobby: $('lobbyScreen'),
    game: $('gameScreen'),
    landingStatus: $('landingStatus'),
    nameInput: $('nameInput'),
    roomCodeInput: $('roomCodeInput'),
    createBtn: $('createRoomBtn'),
    joinBtn: $('joinRoomBtn'),
    lanPill: $('lanPill'),
    addressList: $('addressList'),
    copyPrimaryUrlBtn: $('copyPrimaryUrlBtn'),
    aiBadge: $('aiBadge'),
    aiHint: $('aiHint'),
    lobbyCode: $('lobbyRoomCode'),
    lobbyLink: $('lobbyLinkInput'),
    copyLobbyLinkBtn: $('copyLobbyLinkBtn'),
    lobbyPlayers: $('lobbyPlayers'),
    lobbyWaiting: $('lobbyWaiting'),
    leaveLobbyBtn: $('leaveLobbyBtn'),
    topRoomCode: $('topRoomCode'),
    connectionPill: $('connectionPill'),
    board: $('board'),
    boardOverlay: $('boardOverlay'),
    overlayEyebrow: $('overlayEyebrow'),
    overlayTitle: $('overlayTitle'),
    overlayText: $('overlayText'),
    overlayRematchBtn: $('overlayRematchBtn'),
    topName: $('topPlayerName'),
    topState: $('topPlayerState'),
    topStrip: $('topPlayerStrip'),
    bottomName: $('bottomPlayerName'),
    bottomState: $('bottomPlayerState'),
    bottomStrip: $('bottomPlayerStrip'),
    turnBadge: $('turnBadge'),
    gameStatusText: $('gameStatusText'),
    resignBtn: $('resignBtn'),
    rematchBtn: $('rematchBtn'),
    ruleInput: $('ruleInput'),
    ruleCounter: $('ruleCounter'),
    ruleCooldown: $('ruleCooldown'),
    submitRuleBtn: $('submitRuleBtn'),
    skipRuleBtn: $('skipRuleBtn'),
    rulePhaseBadge: $('rulePhaseBadge'),
    ruleCard: document.querySelector('.rule-card'),
    aiStatusBox: $('aiStatusBox'),
    rulesList: $('rulesList'),
    rulesCount: $('rulesCount'),
    moveHistory: $('moveHistory'),
    historyCount: $('historyCount'),
    promotionModal: $('promotionModal'),
    promotionChoices: $('promotionChoices'),
    cancelPromotionBtn: $('cancelPromotionBtn'),
    toast: $('toast'),
  };

  function showScreen(name) {
    el.landing.classList.toggle('hidden', name !== 'landing');
    el.lobby.classList.toggle('hidden', name !== 'lobby');
    el.game.classList.toggle('hidden', name !== 'game');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function toast(message, kind = '') {
    clearTimeout(app.toastTimer);
    el.toast.textContent = message;
    el.toast.className = `toast show ${kind}`.trim();
    app.toastTimer = setTimeout(() => {
      el.toast.className = 'toast';
    }, 4600);
  }

  function setStatus(element, message, kind = '') {
    element.textContent = message;
    element.className = `form-status ${kind}`.trim();
  }

  function storeSession() {
    if (!app.roomCode || !app.token) return;
    const payload = JSON.stringify({
      code: app.roomCode,
      token: app.token,
      color: app.color,
      url: app.roomUrl,
      savedAt: Date.now(),
    });
    try {
      sessionStorage.setItem(SESSION_KEY, payload);
    } catch {
      // Stockage indisponible (navigation privée) : la session reste en mémoire.
    }
  }

  function readSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const value = JSON.parse(raw);
      if (!value || !value.code || !value.token) return null;
      if (Date.now() - Number(value.savedAt || 0) > 12 * 60 * 60 * 1000) return null;
      return value;
    } catch {
      return null;
    }
  }

  function clearSession() {
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // Ignore.
    }
    app.roomCode = null;
    app.roomUrl = null;
    app.token = null;
    app.color = null;
    app.state = null;
    app.selected = null;
    app.legalMoves = [];
    app.pending = false;
    app.moveInFlight = false;
    app.aiMessage = null;
    app.lastTurnNumber = null;
    app.promotion = null;
    app.rejoinTried = false;
    if (window.location.search) {
      window.history.replaceState(null, '', window.location.pathname);
    }
  }

  function getPlayerName() {
    const value = el.nameInput.value.trim().slice(0, 20);
    if (value) {
      app.name = value;
      try {
        localStorage.setItem(NAME_KEY, value);
      } catch {
        // Ignore.
      }
    }
    return value;
  }

  function updateUrl(code) {
    const url = new URL(window.location.href);
    if (code) url.searchParams.set('room', code);
    else url.searchParams.delete('room');
    window.history.replaceState(null, '', url.pathname + url.search);
  }

  function applySessionPayload(payload) {
    app.roomCode = payload.roomCode;
    app.token = payload.token;
    app.color = payload.color;
    app.roomUrl = payload.url || `${window.location.origin}/?room=${payload.roomCode}`;
    app.rejoinTried = true;
    storeSession();
    updateUrl(payload.roomCode);
    el.lobbyCode.textContent = payload.roomCode;
    el.topRoomCode.textContent = payload.roomCode;
    el.lobbyLink.value = app.roomUrl;
    if (payload.state) applyState(payload.state);
  }

  function hasBothJoined(state) {
    if (!state || !state.players) return false;
    const w = state.players.w || {};
    const b = state.players.b || {};
    return Boolean(w.joined || w.connected) && Boolean(b.joined || b.connected);
  }

  function chooseScreen(state) {
    if (!state) {
      showScreen('landing');
      return;
    }
    if (hasBothJoined(state) || (state.history && state.history.length > 0) ||
        (state.status && state.status !== 'playing')) {
      showScreen('game');
    } else {
      showScreen('lobby');
    }
  }

  function applyState(state) {
    if (!state) return;
    if (app.roomCode && state.roomCode && state.roomCode !== app.roomCode) return;

    if (app.lastTurnNumber !== state.turnNumber) {
      app.aiMessage = null;
      app.lastTurnNumber = state.turnNumber;
    }
    if (state.aiPending !== undefined) {
      app.pending = Boolean(state.aiPending);
    }

    app.state = state;
    app.selected = null;
    app.legalMoves = [];
    chooseScreen(state);

    if (state.roomCode) {
      app.roomCode = state.roomCode;
      el.lobbyCode.textContent = state.roomCode;
      el.topRoomCode.textContent = state.roomCode;
      el.lobbyLink.value = app.roomUrl || `${window.location.origin}/?room=${state.roomCode}`;
    }
    renderAll();
  }

  function copyText(text, successMessage = 'Copié dans le presse-papiers.') {
    if (!text) {
      toast('Rien à copier.', 'error');
      return;
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text)
        .then(() => toast(successMessage, 'success'))
        .catch(() => fallbackCopy(text, successMessage));
    } else {
      fallbackCopy(text, successMessage);
    }
  }

  function fallbackCopy(text, successMessage) {
    const input = document.createElement('textarea');
    input.value = text;
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.appendChild(input);
    input.select();
    try {
      document.execCommand('copy');
      toast(successMessage, 'success');
    } catch {
      toast(`Copiez manuellement : ${text}`, 'error');
    } finally {
      input.remove();
    }
  }

  async function fetchServerInfo() {
    try {
      const response = await fetch('/api/info', { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const info = await response.json();
      app.serverInfo = info;
      renderServerInfo(info);
    } catch (error) {
      el.lanPill.textContent = 'Serveur injoignable';
      el.addressList.replaceChildren();
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = 'Impossible de lire /api/info.';
      el.addressList.appendChild(li);
      toast(`Serveur local indisponible : ${error.message}`, 'error');
    }
  }

  function renderServerInfo(info) {
    const primary = info.primaryUrl || `${window.location.origin}`;
    el.lanPill.textContent = `LAN : ${primary.replace(/^https?:\/\//, '')}`;
    el.addressList.replaceChildren();
    const addresses = Array.isArray(info.addresses) ? info.addresses : [];
    if (!addresses.length) {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.className = 'addr';
      span.textContent = `http://localhost:${info.port || 3000}`;
      li.appendChild(span);
      el.addressList.appendChild(li);
    } else {
      for (const item of addresses) {
        const li = document.createElement('li');
        const addr = document.createElement('span');
        addr.className = 'addr';
        addr.textContent = item.url;
        const iface = document.createElement('span');
        iface.className = 'iface';
        iface.textContent = item.name || '';
        iface.title = item.name || '';
        li.append(addr, iface);
        el.addressList.appendChild(li);
      }
    }

    const ai = info.ai || {};
    if (ai.configured) {
      el.aiBadge.classList.remove('offline');
      el.aiBadge.classList.add('ready');
      el.aiBadge.textContent = `● Arbitre prêt — ${ai.provider} / ${ai.model}`;
      el.aiHint.textContent = 'Les règles sont compilées avec des sorties structurées et testées dans un bac à sable.';
    } else {
      el.aiBadge.classList.remove('ready');
      el.aiBadge.classList.add('offline');
      el.aiBadge.textContent = '● IA non configurée';
      el.aiHint.textContent = 'Ajoutez OPENAI_API_KEY dans .env, ou configurez Ollama local. Les coups restent jouables, mais les règles seront refusées.';
    }
  }

  // ------------------------------------------------------------------
  // Connexion Socket.io
  // ------------------------------------------------------------------
  socket.on('connect', () => {
    app.connected = true;
    updateConnectionPill();
    if (!app.rejoinTried) {
      const params = new URLSearchParams(window.location.search);
      const urlCode = (params.get('room') || '').toUpperCase();
      const saved = readSession() ||
        (app.roomCode && app.token
          ? { code: app.roomCode, token: app.token }
          : null);
      if (saved && (!urlCode || urlCode === saved.code)) {
        app.rejoinTried = true;
        socket.emit('rejoinRoom', { code: saved.code, token: saved.token }, (response) => {
          if (response && response.ok) {
            app.name = app.name || '';
            applySessionPayload(response);
            toast('Partie reconnectée.', 'success');
          } else {
            app.rejoinTried = false;
            if (response && response.error) {
              setStatus(el.landingStatus, response.error, 'error');
              if (/n’existe plus|invalide|introuvable|remplacée/i.test(response.error)) {
                clearSession();
                showScreen('landing');
              }
            }
          }
        });
      }
    }
  });

  socket.on('disconnect', () => {
    app.connected = false;
    app.pending = false;
    app.moveInFlight = false;
    app.rejoinTried = false;
    updateConnectionPill();
    renderRulePanel();
  });

  socket.on('connect_error', (error) => {
    app.connected = false;
    updateConnectionPill();
    if (app.state) toast(`Connexion au serveur perdue : ${error.message}`, 'error');
  });

  socket.on('serverHello', (hello) => {
    if (hello && hello.ai && app.serverInfo) {
      app.serverInfo.ai = hello.ai;
    }
  });

  socket.on('sessionReplaced', (payload) => {
    clearSession();
    showScreen('landing');
    setStatus(el.landingStatus, payload.message || 'Session reprise ailleurs.', 'error');
    toast(payload.message || 'Session reprise sur un autre appareil.', 'error');
  });

  socket.on('state', (state) => {
    applyState(state);
  });

  socket.on('rulePending', (payload) => {
    app.pending = Boolean(payload && payload.pending);
    if (app.state) renderStatus();
    renderRulePanel();
    if (app.pending) {
      app.aiMessage = null;
      renderAiStatus();
    }
    if (!app.pending && app.state) renderRulePanel();
  });

  socket.on('notice', (notice) => {
    if (!notice || !notice.message) return;
    const type = notice.type || '';
    if (type === 'rule-accepted' || type === 'rule-refused') {
      if (notice.color !== app.color) toast(notice.message, type === 'rule-accepted' ? 'success' : '');
      return;
    }
    if (type === 'rule-disabled' || type === 'rule-error') {
      toast(notice.message, 'error');
      return;
    }
    if (type === 'game-over') {
      toast(notice.message, notice.type === 'game-over' ? 'success' : '');
      return;
    }
    if (type === 'player-left') {
      toast(notice.message, 'error');
      return;
    }
    if (type === 'player-joined' || type === 'player-rejoined' || type === 'rematch') {
      toast(notice.message, 'success');
      return;
    }
    if (type === 'rule-warning') {
      toast(notice.message, 'error');
    }
  });

  function updateConnectionPill() {
    if (!el.connectionPill) return;
    el.connectionPill.classList.toggle('offline', !app.connected);
    const dot = document.createElement('span');
    dot.className = 'dot';
    el.connectionPill.replaceChildren(dot, document.createTextNode(app.connected ? ' En ligne' : ' Hors ligne'));
  }

  // ------------------------------------------------------------------
  // Accueil / salon
  // ------------------------------------------------------------------
  function setLandingBusy(busy) {
    el.createBtn.disabled = busy;
    el.joinBtn.disabled = busy;
    el.createBtn.textContent = busy ? 'Création…' : '＋ Créer une partie LAN';
    el.joinBtn.textContent = busy ? 'Connexion…' : 'Rejoindre';
  }

  function createRoom() {
    if (!app.connected) {
      setStatus(el.landingStatus, 'Connexion au serveur en cours…', 'error');
      return;
    }
    setLandingBusy(true);
    setStatus(el.landingStatus, 'Création de la salle…');
    socket.emit('createRoom', { name: getPlayerName() }, (response) => {
      setLandingBusy(false);
      if (!response || !response.ok) {
        setStatus(el.landingStatus, response && response.error ? response.error : 'Impossible de créer la salle.', 'error');
        return;
      }
      setStatus(el.landingStatus, '');
      applySessionPayload(response);
      toast(`Salle ${response.roomCode} créée. Partagez le lien.`, 'success');
    });
  }

  function joinRoom() {
    if (!app.connected) {
      setStatus(el.landingStatus, 'Connexion au serveur en cours…', 'error');
      return;
    }
    const code = el.roomCodeInput.value.trim().toUpperCase();
    if (code.length < 4) {
      setStatus(el.landingStatus, 'Saisissez le code de salle (5 caractères).', 'error');
      return;
    }
    setLandingBusy(true);
    setStatus(el.landingStatus, 'Connexion à la salle…');
    socket.emit('joinRoom', { code, name: getPlayerName() }, (response) => {
      setLandingBusy(false);
      if (!response || !response.ok) {
        setStatus(el.landingStatus, response && response.error ? response.error : 'Impossible de rejoindre cette salle.', 'error');
        return;
      }
      setStatus(el.landingStatus, '');
      applySessionPayload(response);
      toast(`Salle ${response.roomCode} rejointe.`, 'success');
    });
  }

  function renderLobby() {
    if (!app.state) return;
    const players = app.state.players || {};
    el.lobbyCode.textContent = app.roomCode || '-----';
    el.lobbyLink.value = app.roomUrl || `${window.location.origin}/?room=${app.roomCode || ''}`;
    el.lobbyPlayers.replaceChildren();

    for (const color of ['w', 'b']) {
      const data = players[color] || {};
      const box = document.createElement('div');
      box.className = 'lobby-player';
      const role = document.createElement('span');
      role.className = 'role';
      role.textContent = color === 'w' ? 'Blancs' : 'Noirs';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = (data.name || (color === 'w' ? 'Blancs' : 'Noirs')) +
        (color === app.color ? ' · vous' : '');
      const presence = document.createElement('span');
      presence.className = 'presence';
      const dot = document.createElement('span');
      dot.className = `dot ${data.connected ? 'dot-live' : ''}`;
      presence.append(dot, document.createTextNode(data.connected ? ' Connecté' : ' En attente'));
      box.append(role, name, presence);
      el.lobbyPlayers.appendChild(box);
    }

    const both = hasBothJoined(app.state);
    el.lobbyWaiting.classList.toggle('hidden', both);
    if (both) {
      chooseScreen(app.state);
    }
  }

  // ------------------------------------------------------------------
  // Rendu de la partie
  // ------------------------------------------------------------------
  function renderAll() {
    updateConnectionPill();
    renderLobby();
    renderPlayers();
    renderBoard();
    renderStatus();
    renderRulePanel();
    renderRules();
    renderHistory();
    renderGameOver();
  }

  function renderPlayers() {
    const state = app.state;
    if (!state || !state.players) return;
    const flipped = app.color === 'b';
    const topColor = flipped ? 'w' : 'b';
    const bottomColor = flipped ? 'b' : 'w';

    const setStrip = (strip, nameEl, stateEl, color) => {
      const data = state.players[color] || {};
      const dot = strip.querySelector('.player-dot');
      if (dot) dot.dataset.color = color;
      nameEl.textContent = (data.name || (color === 'w' ? 'Blancs' : 'Noirs')) +
        (color === app.color ? ' · vous' : '');
      const active = state.status === 'playing' && state.turn === color;
      strip.classList.toggle('active-turn', active);
      if (!data.joined && !data.connected) {
        stateEl.textContent = 'En attente';
      } else if (!data.connected) {
        stateEl.textContent = 'Déconnecté';
      } else if (active) {
        stateEl.textContent = state.rulePhase ? 'Doit ajouter une règle' : 'À son tour';
      } else {
        stateEl.textContent = 'En attente';
      }
    };

    setStrip(el.topStrip, el.topName, el.topState, topColor);
    setStrip(el.bottomStrip, el.bottomName, el.bottomState, bottomColor);
  }

  function renderBoard() {
    const state = app.state;
    el.board.replaceChildren();
    if (!state || !Array.isArray(state.board)) return;

    const flipped = app.color === 'b';
    const lastMove = state.lastMove;
    const legalTargets = new Map();
    for (const move of app.legalMoves) {
      const existing = legalTargets.get(move.to);
      legalTargets.set(move.to, {
        capture: Boolean(existing && existing.capture) || Boolean(move.capture) || move.enPassant !== undefined,
        promotion: Boolean(existing && existing.promotion) || Boolean(move.promotion),
      });
    }

    for (let displayRow = 0; displayRow < 8; displayRow += 1) {
      for (let displayCol = 0; displayCol < 8; displayCol += 1) {
        const row = flipped ? 7 - displayRow : displayRow;
        const col = flipped ? 7 - displayCol : displayCol;
        const index = row * 8 + col;
        const piece = state.board[index];
        const square = FILES[col] + (8 - row);

        const button = document.createElement('button');
        button.type = 'button';
        button.className = `sq ${(row + col) % 2 === 0 ? 'light' : 'dark'}`;
        button.dataset.index = String(index);
        button.setAttribute('role', 'gridcell');

        if (index === app.selected) button.classList.add('selected');
        if (lastMove && (lastMove.from === index || lastMove.to === index)) {
          button.classList.add('last-move');
        }
        if (state.check === index) button.classList.add('check');

        const target = legalTargets.get(index);
        if (target) {
          button.classList.add('legal');
          if (target.capture) button.classList.add('capture');
        }

        if (displayRow === 7) {
          const coord = document.createElement('span');
          coord.className = 'coord file';
          coord.textContent = FILES[col];
          button.appendChild(coord);
        }
        if (displayCol === 0) {
          const coord = document.createElement('span');
          coord.className = 'coord rank';
          coord.textContent = String(8 - row);
          button.appendChild(coord);
        }

        if (piece) {
          const glyph = document.createElement('span');
          glyph.className = `piece ${piece.color}`;
          glyph.textContent = GLYPHS[piece.type] || '?';
          button.appendChild(glyph);
          button.setAttribute(
            'aria-label',
            `${square}, ${piece.color === 'w' ? 'blanc' : 'noir'} ${PIECE_NAMES[piece.type] || piece.type}`
          );
        } else {
          button.setAttribute('aria-label', `${square}, case vide`);
        }

        el.board.appendChild(button);
      }
    }
  }

  function clearSelection() {
    app.selected = null;
    app.legalMoves = [];
    renderBoard();
  }

  function selectSquare(index) {
    if (app.selected === index) {
      clearSelection();
      return;
    }
    app.selected = index;
    app.legalMoves = [];
    renderBoard();
    socket.emit('getMoves', { from: index }, (response) => {
      if (app.selected !== index) return;
      if (!response || !response.ok) {
        app.selected = null;
        app.legalMoves = [];
        renderBoard();
        toast(response && response.error ? response.error : 'Impossible de calculer les coups.', 'error');
        return;
      }
      app.legalMoves = Array.isArray(response.moves) ? response.moves : [];
      renderBoard();
      renderStatus();
    });
  }

  function onBoardClick(event) {
    const square = event.target.closest('.sq');
    if (!square) return;
    const index = Number(square.dataset.index);
    const state = app.state;
    if (!state || !app.connected) return;
    if (state.status !== 'playing') return;

    if (state.turn !== app.color) {
      toast("Ce n'est pas votre tour.", 'error');
      return;
    }
    if (state.rulePhase) {
      toast('Ajoutez une règle ou passez cette étape avant de jouer.', 'error');
      el.ruleInput.focus();
      return;
    }
    if (app.pending) {
      toast("L'arbitre IA termine l'évaluation d'une règle.", 'error');
      return;
    }

    const piece = state.board[index];
    if (piece && piece.color === app.color) {
      selectSquare(index);
      return;
    }

    if (app.selected !== null) {
      const candidates = app.legalMoves.filter((move) => move.to === index);
      if (candidates.length > 0) {
        const promotionMoves = candidates.filter((move) => move.promotion);
        if (promotionMoves.length > 0) {
          openPromotionPrompt(app.selected, index);
          return;
        }
        sendMove(app.selected, index, null);
        return;
      }
    }
    clearSelection();
  }

  function sendMove(from, to, promotion) {
    if (app.moveInFlight) return;
    app.moveInFlight = true;
    app.selected = null;
    app.legalMoves = [];
    renderBoard();
    renderRulePanel();

    socket.emit('makeMove', { from, to, promotion }, (response) => {
      app.moveInFlight = false;
      if (!response || !response.ok) {
        toast(response && response.error ? response.error : 'Coup refusé par le serveur.', 'error');
        renderRulePanel();
        if (response && response.state) applyState(response.state);
        return;
      }
      if (response.state) applyState(response.state);
      renderAll();
    });
  }

  function openPromotionPrompt(from, to) {
    app.promotion = { from, to };
    const color = app.color === 'b' ? 'b' : 'w';
    el.promotionChoices.replaceChildren();
    for (const [type, label] of [['q', 'Dame'], ['r', 'Tour'], ['b', 'Fou'], ['n', 'Cavalier']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'promo-btn';
      button.dataset.promotion = type;
      const glyph = document.createElement('span');
      glyph.className = `promo-glyph ${color}`;
      glyph.setAttribute('aria-hidden', 'true');
      glyph.textContent = GLYPHS[type];
      const text = document.createElement('span');
      text.className = 'promo-label';
      text.textContent = label;
      button.append(glyph, text);
      el.promotionChoices.appendChild(button);
    }
    el.promotionModal.classList.remove('hidden');
  }

  function closePromotionPrompt() {
    app.promotion = null;
    el.promotionModal.classList.add('hidden');
  }

  function renderStatus() {
    const state = app.state;
    if (!state) return;
    if (state.status !== 'playing') {
      el.turnBadge.textContent = statusLabel(state.status);
      el.gameStatusText.textContent = state.reason || 'Partie terminée.';
      return;
    }

    const turnName = state.turn === 'w' ? 'Blancs' : 'Noirs';
    el.turnBadge.textContent = `Trait aux ${turnName}`;

    let text = '';
    const myTurn = state.turn === app.color;

    if (app.pending) {
      text = "L'arbitre IA analyse une règle…";
    } else if (state.players && state.players[app.color] && !state.players[app.color].connected) {
      text = 'Vous êtes déconnecté. Reconnexion en cours…';
    } else if (opponentDisconnected(state)) {
      text = "L'adversaire est déconnecté. La partie est en pause.";
    } else if (state.rulePhase) {
      text = myTurn
        ? 'À vous d’écrire une règle pour ce tour, ou de passer.'
        : `${turnName} doivent écrire une règle avant de jouer.`;
    } else if (state.check !== null) {
      text = myTurn ? 'Votre roi est en échec !' : "Le roi adverse est en échec.";
    } else if (myTurn) {
      text = 'À vous de jouer.';
    } else {
      text = 'En attente du coup adverse.';
    }
    el.gameStatusText.textContent = text;
  }

  function opponentDisconnected(state) {
    const other = state.turn === 'w' ? 'b' : 'w';
    const player = state.players && state.players[other];
    return Boolean(player && player.joined && !player.connected);
  }

  function statusLabel(status) {
    return {
      checkmate: 'Échec et mat',
      stalemate: 'Pat',
      resigned: 'Abandon',
      draw: 'Partie nulle',
      'rule-end': 'Fin spéciale',
      playing: 'En cours',
    }[status] || 'Terminée';
  }

  function renderRulePanel() {
    const state = app.state;
    if (!state) {
      el.ruleInput.disabled = true;
      el.submitRuleBtn.disabled = true;
      el.skipRuleBtn.disabled = true;
      el.rulePhaseBadge.textContent = '—';
      renderAiStatus();
      return;
    }

    const myTurn = state.turn === app.color;
    const canRule = app.connected && state.status === 'playing' &&
      myTurn && state.rulePhase && !app.pending && !app.moveInFlight;
    const textReady = el.ruleInput.value.trim().length >= 2;

    el.ruleInput.disabled = !canRule;
    el.submitRuleBtn.disabled = !canRule || !textReady;
    el.skipRuleBtn.disabled = !canRule;
    el.ruleCard.classList.toggle('locked', !canRule);

    if (state.status !== 'playing') {
      el.rulePhaseBadge.textContent = 'Terminé';
    } else if (!myTurn) {
      el.rulePhaseBadge.textContent = 'Tour adverse';
    } else if (state.rulePhase) {
      el.rulePhaseBadge.textContent = 'À vous';
    } else {
      el.rulePhaseBadge.textContent = 'Règle ajoutée';
    }

    if (!myTurn) {
      el.ruleInput.placeholder = "En attente de la règle adverse…";
    } else if (!state.rulePhase) {
      el.ruleInput.placeholder = 'Règle résolue pour ce tour. Jouez votre coup.';
    } else {
      el.ruleInput.placeholder = "Ex. Les pions peuvent reculer d'une case.";
    }

    updateRuleCounter();
    renderAiStatus();
  }

  function updateRuleCounter() {
    const length = el.ruleInput.value.length;
    el.ruleCounter.textContent = `${length} / 500`;
    el.ruleCooldown.textContent = '1 règle par tour';
    if (app.state) {
      el.submitRuleBtn.disabled = !(
        app.connected &&
        app.state.status === 'playing' &&
        app.state.turn === app.color &&
        app.state.rulePhase &&
        !app.pending &&
        !app.moveInFlight &&
        el.ruleInput.value.trim().length >= 2
      );
    }
  }

  function renderAiStatus() {
    const box = el.aiStatusBox;
    box.replaceChildren();
    if (app.pending) {
      box.className = 'ai-status-box pending';
      const line = document.createElement('div');
      line.className = 'pending-line';
      const spinner = document.createElement('span');
      spinner.className = 'spinner';
      const text = document.createElement('span');
      text.textContent = "L'arbitre IA lit la règle, vérifie l'équité et compile le code…";
      line.append(spinner, text);
      box.appendChild(line);
      box.classList.remove('hidden');
      return;
    }

    if (app.aiMessage) {
      box.className = `ai-status-box ${app.aiMessage.kind}`;
      if (app.aiMessage.title) {
        const title = document.createElement('span');
        title.className = 'status-title';
        title.textContent = app.aiMessage.title;
        box.appendChild(title);
      }
      const text = document.createElement('span');
      text.textContent = app.aiMessage.text;
      box.appendChild(text);
      box.classList.remove('hidden');
      return;
    }

    if (app.state && app.state.aiConfigured === false) {
      box.className = 'ai-status-box error';
      const title = document.createElement('span');
      title.className = 'status-title';
      title.textContent = 'IA non configurée';
      const text = document.createElement('span');
      text.textContent = 'Ajoutez OPENAI_API_KEY dans .env ou configurez Ollama, puis redémarrez le serveur. Vous pouvez toujours passer et jouer aux échecs.';
      box.append(title, text);
      box.classList.remove('hidden');
      return;
    }

    box.className = 'ai-status-box hidden';
  }

  function submitRule() {
    const state = app.state;
    if (!state || app.pending) return;
    const text = el.ruleInput.value.trim();
    if (text.length < 2) {
      toast('Écrivez une règle avant de la soumettre.', 'error');
      return;
    }
    app.pending = true;
    app.aiMessage = null;
    renderRulePanel();
    socket.emit('submitRule', { text }, (response) => {
      app.pending = false;
      if (!response || !response.ok) {
        app.aiMessage = {
          kind: 'error',
          title: 'Erreur technique',
          text: response && response.error ? response.error : 'Le serveur n’a pas pu évaluer la règle.',
        };
        renderRulePanel();
        toast(app.aiMessage.text, 'error');
        return;
      }

      if (response.approved) {
        app.aiMessage = {
          kind: 'success',
          title: `Règle acceptée : ${response.rule ? response.rule.title : ''}`,
          text: response.rule ? response.rule.description : 'La règle est active.',
        };
        el.ruleInput.value = '';
        if (response.state) applyState(response.state);
        else renderAll();
        toast('Règle acceptée par l’arbitre. À vous de jouer.', 'success');
      } else {
        app.aiMessage = {
          kind: 'error',
          title: 'Règle refusée',
          text: response.refusalReason || 'L’arbitre a refusé cette règle.',
        };
        if (response.state) applyState(response.state);
        else renderRulePanel();
        toast('Règle refusée — vous pouvez reformuler ou passer.', 'error');
      }
      renderRulePanel();
    });
  }

  function skipRule() {
    if (!app.state || !app.state.rulePhase) return;
    app.aiMessage = null;
    socket.emit('skipRule', {}, (response) => {
      if (!response || !response.ok) {
        toast(response && response.error ? response.error : 'Impossible de passer.', 'error');
        return;
      }
      if (response.state) applyState(response.state);
      toast('Règle passée pour ce tour.', 'success');
    });
  }

  function renderRules() {
    const state = app.state;
    el.rulesList.replaceChildren();
    if (!state || !Array.isArray(state.rules) || state.rules.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = "Aucune règle personnalisée pour l'instant. Le jeu commence aux échecs classiques.";
      el.rulesList.appendChild(empty);
      el.rulesCount.textContent = '0';
      return;
    }

    el.rulesCount.textContent = String(state.rules.length);
    const rules = state.rules.slice();
    for (const rule of rules) {
      const item = document.createElement('article');
      item.className = `rule-item author-${rule.author}${rule.active === false ? ' disabled' : ''}`;

      const head = document.createElement('div');
      head.className = 'rule-item-head';
      const title = document.createElement('div');
      title.className = 'rule-item-title';
      title.textContent = rule.title || 'Règle sans titre';
      const author = document.createElement('span');
      author.className = `author-tag ${rule.author}`;
      author.textContent = rule.author === 'w' ? 'Blancs' : 'Noirs';
      head.append(title, author);

      const desc = document.createElement('p');
      desc.className = 'rule-item-desc';
      desc.textContent = rule.description || '';

      const meta = document.createElement('div');
      meta.className = 'rule-item-meta';
      const hook = document.createElement('span');
      hook.className = 'hook-tag';
      hook.textContent = HOOK_LABELS[rule.targetHook] || rule.targetHook;
      const turn = document.createElement('span');
      turn.className = 'turn-tag';
      turn.textContent = `tour ${rule.turnNumber || '?'}`;
      meta.append(hook, turn);
      if (rule.active === false) {
        const disabled = document.createElement('span');
        disabled.className = 'hook-tag disabled-tag';
        disabled.textContent = 'désactivée';
        disabled.title = rule.disabledReason || '';
        meta.appendChild(disabled);
      }

      item.append(head, desc, meta);
      el.rulesList.appendChild(item);
    }
  }

  function renderHistory() {
    const state = app.state;
    el.moveHistory.replaceChildren();
    if (!state || !Array.isArray(state.history) || state.history.length === 0) {
      const li = document.createElement('li');
      li.className = 'muted small';
      li.textContent = 'Aucun coup joué.';
      el.moveHistory.appendChild(li);
      el.historyCount.textContent = '0';
      return;
    }

    el.historyCount.textContent = String(state.history.length);
    const rows = new Map();
    for (const entry of state.history) {
      const number = entry.fullmove || Math.ceil((entry.turnNumber || 1) / 2);
      if (!rows.has(number)) rows.set(number, { number, w: null, b: null });
      const row = rows.get(number);
      if (entry.color === 'w') row.w = entry;
      else if (entry.color === 'b') row.b = entry;
    }

    for (const row of rows.values()) {
      const li = document.createElement('li');
      const num = document.createElement('span');
      num.className = 'num';
      num.textContent = `${row.number}.`;
      li.appendChild(num);
      for (const key of ['w', 'b']) {
        const cell = document.createElement('span');
        const entry = row[key];
        cell.className = 'san' + (entry && entry.capture ? ' capture' : '') + (entry ? '' : ' none');
        cell.textContent = entry ? entry.san : '…';
        li.appendChild(cell);
      }
      el.moveHistory.appendChild(li);
    }
    el.moveHistory.scrollTop = el.moveHistory.scrollHeight;
  }

  function renderGameOver() {
    const state = app.state;
    if (!state) return;
    const over = state.status !== 'playing';
    el.boardOverlay.classList.toggle('hidden', !over);
    el.rematchBtn.classList.toggle('hidden', !over || !hasBothJoined(state));
    el.resignBtn.classList.toggle('hidden', over);

    if (!over) return;

    let title = 'Partie terminée';
    if (state.winner === null) title = 'Partie nulle';
    else if (state.winner === app.color) title = 'Victoire !';
    else title = 'Défaite';

    el.overlayEyebrow.textContent = statusLabel(state.status);
    el.overlayTitle.textContent = title;
    el.overlayText.textContent = state.reason || '';
    el.overlayRematchBtn.classList.toggle('hidden', !hasBothJoined(state));
  }

  // ------------------------------------------------------------------
  // Actions de partie
  // ------------------------------------------------------------------
  function resignGame() {
    if (!app.state || app.state.status !== 'playing') return;
    if (!window.confirm('Abandonner la partie ? Votre adversaire sera déclaré vainqueur.')) return;
    socket.emit('resign', {}, (response) => {
      if (!response || !response.ok) {
        toast(response && response.error ? response.error : 'Impossible d’abandonner.', 'error');
        return;
      }
      if (response.state) applyState(response.state);
    });
  }

  function requestRematch() {
    socket.emit('rematch', {}, (response) => {
      if (!response || !response.ok) {
        toast(response && response.error ? response.error : 'Impossible de relancer la partie.', 'error');
        return;
      }
      app.aiMessage = null;
      closePromotionPrompt();
      if (response.state) applyState(response.state);
      toast('Nouvelle partie lancée.', 'success');
    });
  }

  function leaveLobby() {
    socket.emit('leaveRoom', {}, () => {
      clearSession();
      showScreen('landing');
      setStatus(el.landingStatus, '', '');
      toast('Salle quittée.', 'success');
    });
  }

  // ------------------------------------------------------------------
  // Initialisation & écouteurs
  // ------------------------------------------------------------------
  function init() {
    el.nameInput.value = app.name;
    const params = new URLSearchParams(window.location.search);
    const urlCode = (params.get('room') || '').toUpperCase();
    if (urlCode) {
      el.roomCodeInput.value = urlCode;
      setTimeout(() => el.joinBtn.focus(), 200);
    } else {
      setTimeout(() => el.nameInput.focus(), 200);
    }

    el.createBtn.addEventListener('click', createRoom);
    el.joinBtn.addEventListener('click', joinRoom);
    el.leaveLobbyBtn.addEventListener('click', leaveLobby);
    el.copyLobbyLinkBtn.addEventListener('click', () => copyText(el.lobbyLink.value, 'Lien de la partie copié.'));
    el.copyPrimaryUrlBtn.addEventListener('click', () => {
      const url = app.serverInfo ? app.serverInfo.primaryUrl : window.location.origin;
      copyText(url, 'Adresse LAN copiée.');
    });

    el.nameInput.addEventListener('change', getPlayerName);
    el.roomCodeInput.addEventListener('input', () => {
      el.roomCodeInput.value = el.roomCodeInput.value
        .toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
    });
    el.roomCodeInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') joinRoom();
    });
    el.nameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') createRoom();
    });

    el.board.addEventListener('click', onBoardClick);

    el.ruleInput.addEventListener('input', updateRuleCounter);
    el.submitRuleBtn.addEventListener('click', submitRule);
    el.skipRuleBtn.addEventListener('click', skipRule);
    el.ruleInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        submitRule();
      }
    });

    el.resignBtn.addEventListener('click', resignGame);
    el.rematchBtn.addEventListener('click', requestRematch);
    el.overlayRematchBtn.addEventListener('click', requestRematch);
    el.cancelPromotionBtn.addEventListener('click', () => {
      closePromotionPrompt();
      renderBoard();
    });
    el.promotionModal.addEventListener('click', (event) => {
      if (event.target === el.promotionModal) closePromotionPrompt();
    });
    el.promotionChoices.addEventListener('click', (event) => {
      const button = event.target.closest('[data-promotion]');
      if (!button || !app.promotion) return;
      const { from, to } = app.promotion;
      const promotion = button.dataset.promotion;
      closePromotionPrompt();
      sendMove(from, to, promotion);
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (!el.promotionModal.classList.contains('hidden')) {
          closePromotionPrompt();
          renderBoard();
        }
      }
    });

    updateConnectionPill();
    renderRulePanel();
    fetchServerInfo();
  }

  init();

})();
