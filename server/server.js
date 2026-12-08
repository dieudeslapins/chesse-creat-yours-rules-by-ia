'use strict';

require('dotenv').config();

const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { Server } = require('socket.io');

const { ChessEngine, PROMOTIONS } = require('./chessEngine');
const { compileRuleRequest, aiPublicInfo, getAiConfig } = require('./aiRuleCompiler');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const ROOM_TTL_EMPTY_MS = 30 * 60 * 1000;
const ROOM_TTL_MAX_MS = 6 * 60 * 60 * 1000;
const RULE_COOLDOWN_MS = 1500;
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; font-src 'self'; base-uri 'none'; form-action 'self'"
  );
  next();
});
app.use(express.json({ limit: '32kb' }));
app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: 0 }));

function scoreAddress(name, address) {
  let score = 0;
  if (/^192\.168\./.test(address)) score += 40;
  else if (/^10\./.test(address)) score += 35;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score += 30;
  else if (/^169\.254\./.test(address)) score -= 50;
  else score += 10;

  if (/vEthernet|VMware|VirtualBox|Hyper-V|Loopback|WSL|Tailscale|ZeroTier/i.test(name)) {
    score -= 25;
  }
  if (/Wi-?Fi|WLAN|Ethernet|LAN/i.test(name)) score += 15;
  return score;
}

function getLanAddresses() {
  const result = [];
  const interfaces = os.networkInterfaces();
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      result.push({
        name,
        address: address.address,
        url: `http://${address.address}:${PORT}`,
        score: scoreAddress(name, address.address),
      });
    }
  }
  result.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return result;
}

const LAN_ADDRESSES = getLanAddresses();
const PRIMARY_URL = LAN_ADDRESSES.length
  ? LAN_ADDRESSES[0].url
  : `http://localhost:${PORT}`;

function roomUrl(code) {
  return `${PRIMARY_URL}/?room=${encodeURIComponent(code)}`;
}

app.get('/api/info', (req, res) => {
  res.json({
    ok: true,
    port: PORT,
    primaryUrl: PRIMARY_URL,
    addresses: LAN_ADDRESSES.map(({ name, address, url }) => ({ name, address, url })),
    ai: aiPublicInfo(),
    limits: {
      maxRuleLength: 500,
      sandboxTimeoutMs: 100,
    },
  });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, rooms: rooms.size, uptimeSeconds: Math.round(process.uptime()) });
});

const server = http.createServer(app);
const io = new Server(server, {
  serveClient: true,
  maxHttpBufferSize: 1e6,
  pingInterval: 20000,
  pingTimeout: 25000,
});

const rooms = new Map();
const tokenIndex = new Map();

function generateRoomCode() {
  let code = '';
  do {
    code = '';
    for (let i = 0; i < 5; i += 1) {
      code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
    }
  } while (rooms.has(code));
  return code;
}

function cleanName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);
}

function reply(ack, payload) {
  if (typeof ack === 'function') ack(payload);
}

function emitNotice(room, type, message, extra = {}) {
  io.to(room.code).emit('notice', {
    type,
    message,
    at: Date.now(),
    ...extra,
  });
}

function createRoom() {
  const code = generateRoomCode();
  const room = {
    code,
    engine: null,
    players: {
      w: { token: null, socketId: null, name: 'Blancs', connected: false },
      b: { token: null, socketId: null, name: 'Noirs', connected: false },
    },
    createdAt: Date.now(),
    rulePending: false,
    ruleRequestId: 0,
    lastRuleAt: 0,
    emptySince: null,
  };
  room.engine = new ChessEngine(null, {
    onNotice: (notice) => {
      emitNotice(room, notice.type, notice.message, {
        ruleId: notice.ruleId || null,
      });
    },
  });
  rooms.set(code, room);
  return room;
}

function publicRoomState(room) {
  return {
    ...room.engine.getPublicState(),
    roomCode: room.code,
    players: {
      w: {
        name: room.players.w.name,
        connected: room.players.w.connected,
        joined: Boolean(room.players.w.token),
      },
      b: {
        name: room.players.b.name,
        connected: room.players.b.connected,
        joined: Boolean(room.players.b.token),
      },
    },
    aiPending: room.rulePending,
    aiConfigured: aiPublicInfo().configured,
  };
}

function broadcastState(room) {
  io.to(room.code).emit('state', publicRoomState(room));
}

function getSession(socket) {
  const data = socket.data || {};
  if (!data.roomCode || !data.color || !data.token) {
    return { error: 'Vous n’êtes pas dans une partie.' };
  }
  const room = rooms.get(data.roomCode);
  if (!room) return { error: 'La salle n’existe plus.' };
  const player = room.players[data.color];
  if (!player || player.token !== data.token) {
    return { error: 'Session invalide. Rejoignez la partie avec votre code.' };
  }
  if (player.socketId !== socket.id) {
    return { error: 'Session remplacée par une autre connexion.' };
  }
  return { room, color: data.color, player };
}

function attachPlayer(socket, room, color, token, name) {
  const previous = rooms.get(socket.data.roomCode);
  if (previous && previous !== room) {
    const prevColor = socket.data.color;
    const prevPlayer = previous.players[prevColor];
    if (prevPlayer && prevPlayer.socketId === socket.id) {
      if (prevPlayer.token) tokenIndex.delete(prevPlayer.token);
      if (previous.engine.state.status === 'playing') {
        previous.engine.resign(prevColor);
        emitNotice(previous, 'game-over', previous.engine.state.reason);
      }
      prevPlayer.connected = false;
      prevPlayer.socketId = null;
      prevPlayer.token = null;
      prevPlayer.name = prevColor === 'w' ? 'Blancs' : 'Noirs';
      socket.leave(previous.code);
      const empty = !previous.players.w.token && !previous.players.b.token;
      if (empty) rooms.delete(previous.code);
      else broadcastState(previous);
    }
  }

  const player = room.players[color];
  if (player.socketId && player.socketId !== socket.id) {
    const oldSocket = io.sockets.sockets.get(player.socketId);
    if (oldSocket) {
      oldSocket.emit('sessionReplaced', {
        message: 'Cette session a été reprise sur un autre appareil.',
      });
      oldSocket.leave(room.code);
      oldSocket.data = {};
    }
  }

  player.token = token;
  player.name = name || player.name;
  player.connected = true;
  player.socketId = socket.id;
  room.emptySince = null;

  socket.join(room.code);
  socket.data = { roomCode: room.code, color, token };
  tokenIndex.set(token, { roomCode: room.code, color });
  return player;
}

io.on('connection', (socket) => {
  socket.emit('serverHello', {
    id: socket.id,
    primaryUrl: PRIMARY_URL,
    ai: aiPublicInfo(),
  });

  socket.on('createRoom', (payload = {}, ack) => {
    const requestedName = cleanName(payload && payload.name);
    const room = createRoom();
    const token = crypto.randomUUID();
    attachPlayer(socket, room, 'w', token, requestedName || 'Blancs');
    room.engine.beginTurn();

    const state = publicRoomState(room);
    reply(ack, {
      ok: true,
      roomCode: room.code,
      color: 'w',
      token,
      url: roomUrl(room.code),
      state,
    });
    broadcastState(room);
  });

  socket.on('joinRoom', (payload = {}, ack) => {
    const code = String(payload && payload.code || '').trim().toUpperCase();
    const name = cleanName(payload && payload.name);
    if (!code) {
      reply(ack, { ok: false, error: 'Indiquez un code de salle.' });
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      reply(ack, { ok: false, error: 'Aucune salle ne correspond à ce code.' });
      return;
    }

    let color = null;
    if (!room.players.w.token) color = 'w';
    else if (!room.players.b.token) color = 'b';
    if (!color) {
      reply(ack, { ok: false, error: 'Cette salle est complète (2 joueurs maximum).' });
      return;
    }

    const token = crypto.randomUUID();
    attachPlayer(socket, room, color, token, name || (color === 'w' ? 'Blancs' : 'Noirs'));
    const state = publicRoomState(room);
    reply(ack, {
      ok: true,
      roomCode: room.code,
      color,
      token,
      url: roomUrl(room.code),
      state,
    });
    broadcastState(room);
    emitNotice(
      room,
      'player-joined',
      `${state.players[color].name} a rejoint la partie.`,
      { color }
    );
  });

  socket.on('rejoinRoom', (payload = {}, ack) => {
    const code = String(payload && payload.code || '').trim().toUpperCase();
    const token = String(payload && payload.token || '');
    if (!code || !token) {
      reply(ack, { ok: false, error: 'Code de salle ou jeton manquant.' });
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      reply(ack, { ok: false, error: 'La salle n’existe plus.' });
      return;
    }
    const mapping = tokenIndex.get(token);
    if (!mapping || mapping.roomCode !== code) {
      reply(ack, { ok: false, error: 'Jeton de reconnexion invalide.' });
      return;
    }
    const color = mapping.color;
    const player = room.players[color];
    if (!player || player.token !== token) {
      reply(ack, { ok: false, error: 'Joueur introuvable dans cette salle.' });
      return;
    }

    attachPlayer(socket, room, color, token, player.name);
    const state = publicRoomState(room);
    reply(ack, {
      ok: true,
      roomCode: room.code,
      color,
      token,
      url: roomUrl(room.code),
      state,
    });
    broadcastState(room);
    emitNotice(room, 'player-rejoined', `${player.name} est de retour.`, { color });
  });

  socket.on('getMoves', (payload = {}, ack) => {
    const session = getSession(socket);
    if (session.error) {
      reply(ack, { ok: false, error: session.error });
      return;
    }
    const { room, color } = session;
    const state = room.engine.state;
    if (state.status !== 'playing') {
      reply(ack, { ok: false, code: 'GAME_OVER', error: 'La partie est terminée.' });
      return;
    }
    if (state.turn !== color) {
      reply(ack, { ok: false, code: 'NOT_YOUR_TURN', error: "Ce n'est pas votre tour." });
      return;
    }
    if (state.rulePhase) {
      reply(ack, {
        ok: false,
        code: 'RULE_PHASE',
        error: 'Ajoutez une règle ou passez cette étape avant de jouer.',
      });
      return;
    }
    const from = Number(payload && payload.from);
    if (!Number.isInteger(from) || from < 0 || from > 63) {
      reply(ack, { ok: false, error: 'Case de départ invalide.' });
      return;
    }
    const moves = room.engine.getLegalMoves(from);
    reply(ack, { ok: true, moves, check: room.engine.state.check });
  });

  socket.on('makeMove', (payload = {}, ack) => {
    const session = getSession(socket);
    if (session.error) {
      reply(ack, { ok: false, error: session.error });
      return;
    }
    const { room, color } = session;
    if (room.engine.state.turn !== color) {
      reply(ack, { ok: false, code: 'NOT_YOUR_TURN', error: "Ce n'est pas votre tour." });
      return;
    }
    const from = Number(payload && payload.from);
    const to = Number(payload && payload.to);
    let promotion = payload && payload.promotion;
    if (promotion !== undefined && promotion !== null && !PROMOTIONS.includes(promotion)) {
      reply(ack, { ok: false, error: 'Pièce de promotion invalide.' });
      return;
    }
    if (!Number.isInteger(from) || !Number.isInteger(to)) {
      reply(ack, { ok: false, error: 'Coordonnées de coup invalides.' });
      return;
    }

    const result = room.engine.makeMove(from, to, promotion || null);
    if (!result.ok) {
      reply(ack, result);
      return;
    }

    broadcastState(room);
    reply(ack, {
      ok: true,
      san: result.san,
      gameOver: result.gameOver,
      state: publicRoomState(room),
    });
    if (result.gameOver) {
      emitNotice(room, 'game-over', room.engine.state.reason || 'Partie terminée.');
    }
  });

  socket.on('skipRule', (payload = {}, ack) => {
    const session = getSession(socket);
    if (session.error) {
      reply(ack, { ok: false, error: session.error });
      return;
    }
    const { room, color } = session;
    const state = room.engine.state;
    if (state.status !== 'playing') {
      reply(ack, { ok: false, error: 'La partie est terminée.' });
      return;
    }
    if (state.turn !== color) {
      reply(ack, { ok: false, code: 'NOT_YOUR_TURN', error: "Ce n'est pas votre tour." });
      return;
    }
    if (!state.rulePhase) {
      reply(ack, { ok: false, error: 'La phase de règle est déjà terminée pour ce tour.' });
      return;
    }
    if (room.rulePending) {
      reply(ack, { ok: false, error: 'Une règle est en cours d’évaluation.' });
      return;
    }
    room.engine.resolveRulePhase();
    broadcastState(room);
    reply(ack, { ok: true, state: publicRoomState(room) });
  });

  socket.on('submitRule', async (payload = {}, ack) => {
    const session = getSession(socket);
    if (session.error) {
      reply(ack, { ok: false, error: session.error });
      return;
    }
    const { room, color, player } = session;
    const sessionToken = player.token;
    const state = room.engine.state;

    if (state.status !== 'playing') {
      reply(ack, { ok: false, error: 'La partie est terminée.' });
      return;
    }
    if (state.turn !== color) {
      reply(ack, { ok: false, code: 'NOT_YOUR_TURN', error: "Ce n'est pas votre tour." });
      return;
    }
    if (!state.rulePhase) {
      reply(ack, {
        ok: false,
        error: 'Vous avez déjà ajouté une règle (ou passé) pour ce tour.',
      });
      return;
    }
    if (room.rulePending) {
      reply(ack, { ok: false, error: 'Une règle est déjà en cours d’évaluation.' });
      return;
    }
    const now = Date.now();
    if (now - room.lastRuleAt < RULE_COOLDOWN_MS) {
      reply(ack, { ok: false, error: 'Patientez un instant avant de soumettre une nouvelle règle.' });
      return;
    }
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (text.length < 2) {
      reply(ack, { ok: false, error: 'Écrivez une règle avant de la soumettre.' });
      return;
    }
    if (text.length > 500) {
      reply(ack, { ok: false, error: 'La règle dépasse 500 caractères.' });
      return;
    }

    room.rulePending = true;
    room.lastRuleAt = now;
    const requestId = room.ruleRequestId + 1;
    room.ruleRequestId = requestId;
    io.to(room.code).emit('rulePending', {
      pending: true,
      color,
      playerName: player.name,
    });

    let outcome;
    try {
      outcome = await compileRuleRequest({
        text,
        engine: room.engine,
        author: color,
      });
    } catch (error) {
      outcome = {
        ok: false,
        code: 'AI_ERROR',
        error: error && error.message ? error.message : 'Erreur du compilateur de règles.',
      };
    }

    if (rooms.get(room.code) !== room) {
      reply(ack, { ok: false, error: 'La salle a été fermée pendant l’évaluation.' });
      return;
    }
    if (room.ruleRequestId !== requestId) {
      reply(ack, {
        ok: false,
        error: 'L’évaluation a été annulée par une nouvelle partie ou une nouvelle règle.',
      });
      return;
    }
    room.rulePending = false;
    io.to(room.code).emit('rulePending', { pending: false, color });

    const currentPlayer = room.players[color];
    const currentState = room.engine.state;
    if (
      !currentPlayer ||
      currentPlayer.token !== sessionToken ||
      currentPlayer.socketId !== socket.id
    ) {
      reply(ack, { ok: false, error: 'Session interrompue pendant l’évaluation.' });
      return;
    }
    if (
      currentState.status !== 'playing' ||
      currentState.turn !== color ||
      !currentState.rulePhase
    ) {
      reply(ack, {
        ok: false,
        error: 'La partie a changé pendant l’évaluation ; la règle n’a pas été ajoutée.',
      });
      return;
    }
    if (!outcome.ok) {
      reply(ack, {
        ok: false,
        code: outcome.code,
        error: outcome.error,
      });
      return;
    }

    const proposal = outcome.proposal;
    if (!proposal.approved) {
      emitNotice(room, 'rule-refused', 'Une règle a été refusée par l’arbitre.', { color });
      reply(ack, {
        ok: true,
        approved: false,
        refusalReason: proposal.refusalReason,
        technicalFailure: Boolean(outcome.technicalFailure),
        attempts: outcome.attempts,
        durationMs: outcome.durationMs,
        state: publicRoomState(room),
      });
      return;
    }

    let added;
    try {
      added = room.engine.addRule({
        title: proposal.ruleTitle,
        description: proposal.ruleDescription,
        targetHook: proposal.targetHook,
        jsCode: proposal.jsCode,
        author: color,
        turnNumber: room.engine.state.turnNumber,
      });
    } catch (error) {
      reply(ack, {
        ok: false,
        error: error && error.message
          ? error.message
          : 'Impossible d’ajouter la règle à la partie.',
      });
      return;
    }
    room.engine.state.rulePhase = false;
    broadcastState(room);
    emitNotice(
      room,
      'rule-accepted',
      `Nouvelle règle ${color === 'w' ? 'blanche' : 'noire'} : « ${added.title} »`,
      { color, ruleId: added.id, targetHook: added.targetHook }
    );
    reply(ack, {
      ok: true,
      approved: true,
      rule: {
        id: added.id,
        title: added.title,
        description: added.description,
        targetHook: added.targetHook,
        author: added.author,
      },
      attempts: outcome.attempts,
      durationMs: outcome.durationMs,
      state: publicRoomState(room),
    });
  });

  socket.on('resign', (payload = {}, ack) => {
    const session = getSession(socket);
    if (session.error) {
      reply(ack, { ok: false, error: session.error });
      return;
    }
    const { room, color } = session;
    if (!room.engine.resign(color)) {
      reply(ack, { ok: false, error: 'La partie n’est pas en cours.' });
      return;
    }
    broadcastState(room);
    emitNotice(room, 'game-over', room.engine.state.reason);
    reply(ack, { ok: true, state: publicRoomState(room) });
  });

  socket.on('rematch', (payload = {}, ack) => {
    const session = getSession(socket);
    if (session.error) {
      reply(ack, { ok: false, error: session.error });
      return;
    }
    const { room } = session;
    if (room.engine.state.status === 'playing') {
      reply(ack, { ok: false, error: 'La partie est encore en cours.' });
      return;
    }
    room.rulePending = false;
    room.ruleRequestId += 1;
    room.lastRuleAt = 0;
    room.engine.reset();
    room.engine.beginTurn();
    broadcastState(room);
    emitNotice(room, 'rematch', 'Nouvelle partie : les règles personnalisées ont été réinitialisées.');
    reply(ack, { ok: true, state: publicRoomState(room) });
  });

  socket.on('leaveRoom', (payload = {}, ack) => {
    const session = getSession(socket);
    if (session.error) {
      reply(ack, { ok: false, error: session.error });
      return;
    }
    const { room, color } = session;
    if (room.engine.state.status === 'playing') {
      room.engine.resign(color);
      broadcastState(room);
      emitNotice(room, 'game-over', room.engine.state.reason);
    }
    const player = room.players[color];
    if (player) {
      tokenIndex.delete(player.token);
      player.token = null;
      player.connected = false;
      player.socketId = null;
      player.name = color === 'w' ? 'Blancs' : 'Noirs';
    }
    socket.leave(room.code);
    socket.data = {};
    const empty = !room.players.w.token && !room.players.b.token;
    if (empty) rooms.delete(room.code);
    else broadcastState(room);
    reply(ack, { ok: true });
  });

  socket.on('disconnect', () => {
    const data = socket.data || {};
    if (!data.roomCode) return;
    const room = rooms.get(data.roomCode);
    if (!room) return;
    const player = room.players[data.color];
    if (player && player.socketId === socket.id) {
      player.connected = false;
      player.socketId = null;
      broadcastState(room);
      emitNotice(room, 'player-left', `${player.name} s’est déconnecté.`);
      if (!room.players.w.connected && !room.players.b.connected) {
        room.emptySince = Date.now();
      }
    }
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const bothDisconnected = !room.players.w.connected && !room.players.b.connected;
    if (bothDisconnected) {
      if (!room.emptySince) room.emptySince = now;
      if (now - room.emptySince > ROOM_TTL_EMPTY_MS) {
        for (const color of ['w', 'b']) {
          const token = room.players[color].token;
          if (token) tokenIndex.delete(token);
        }
        rooms.delete(code);
        continue;
      }
    } else {
      room.emptySince = null;
    }
    if (now - room.createdAt > ROOM_TTL_MAX_MS && room.engine.state.status !== 'playing') {
      for (const color of ['w', 'b']) {
        const token = room.players[color].token;
        if (token) tokenIndex.delete(token);
      }
      rooms.delete(code);
    }
  }
}, 60 * 1000).unref();

server.listen(PORT, HOST, () => {
  const ai = getAiConfig();
  const lines = [
    '',
    '  ┌─────────────────────────────────────────────────────────────┐',
    '  │            RÈGLES VIVANTES — ÉCHECS EN LAN                  │',
    '  └─────────────────────────────────────────────────────────────┘',
    `  Local        : http://localhost:${PORT}`,
    ...LAN_ADDRESSES.map((item, index) =>
      `  ${index === 0 ? 'Réseau local' : 'Autre adresse'} : ${item.url}  (${item.name})`
    ),
    `  IA           : ${ai.provider} / ${ai.model} — ${ai.configured ? 'configurée' : 'NON configurée'}`,
    '',
    '  Ouvrez l’adresse réseau sur le second appareil, créez une partie,',
    '  puis transmettez le code de salle affiché à l’écran.',
    '',
  ];
  console.log(lines.join('\n'));
  if (!ai.configured) {
    console.warn(
      '  ⚠  Aucune clé API détectée. Les règles seront refusées.\n' +
      '     Copiez .env.example vers .env et renseignez OPENAI_API_KEY,\n' +
      '     ou configurez AI_PROVIDER=ollama pour une IA locale.\n'
    );
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('[promesse non gérée]', reason);
});
process.on('uncaughtException', (error) => {
  console.error('[exception non interceptée]', error);
});
