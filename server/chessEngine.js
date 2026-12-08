'use strict';

/**
 * chessEngine.js
 * ----------------------------------------------------------------------------
 * Moteur d'échecs autoritaire, modulaire et extensible.
 *
 * Aucune bibliothèque d'échecs externe : les déplacements, les prises, le
 * roque, la promotion, l'échec et le mat sont implémentés ici. Six hooks
 * permettent aux règles générées par le LLM de modifier la partie en cours.
 */

const { compileRule, executeRule } = require('./sandbox');

const HOOKS = Object.freeze([
  'onTurnStart',
  'getValidMoves',
  'onMoveExecute',
  'onCapture',
  'onTurnEnd',
  'checkWinCondition',
]);

const PIECE_TYPES = Object.freeze(['p', 'n', 'b', 'r', 'q', 'k']);
const PROMOTIONS = Object.freeze(['q', 'r', 'b', 'n']);
const FILES = 'abcdefgh';

const KNIGHT_OFFSETS = Object.freeze([
  [-2, -1], [-2, 1], [-1, -2], [-1, 2],
  [1, -2], [1, 2], [2, -1], [2, 1],
]);

const KING_OFFSETS = Object.freeze([
  [-1, -1], [-1, 0], [-1, 1],
  [0, -1], [0, 1],
  [1, -1], [1, 0], [1, 1],
]);

const BISHOP_DIRS = Object.freeze([[-1, -1], [-1, 1], [1, -1], [1, 1]]);
const ROOK_DIRS = Object.freeze([[-1, 0], [1, 0], [0, -1], [0, 1]]);
const QUEEN_DIRS = Object.freeze([...BISHOP_DIRS, ...ROOK_DIRS]);

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function inBoard(index) {
  return Number.isInteger(index) && index >= 0 && index < 64;
}

function rowOf(index) {
  return Math.floor(index / 8);
}

function colOf(index) {
  return index % 8;
}

function indexToSquare(index) {
  if (!inBoard(index)) return null;
  return FILES[colOf(index)] + (8 - rowOf(index));
}

function squareToIndex(square) {
  if (typeof square !== 'string') return -1;
  const value = square.trim().toLowerCase();
  if (!/^[a-h][1-8]$/.test(value)) return -1;
  return (8 - Number(value[1])) * 8 + (value.charCodeAt(0) - 97);
}

function createEmptyBoard() {
  return new Array(64).fill(null);
}

function makePiece(type, color) {
  return { type, color };
}

function createInitialState() {
  const board = createEmptyBoard();
  const backRank = ['r', 'n', 'b', 'q', 'k', 'b', 'n', 'r'];

  for (let col = 0; col < 8; col += 1) {
    board[col] = makePiece(backRank[col], 'b');
    board[8 + col] = makePiece('p', 'b');
    board[48 + col] = makePiece('p', 'w');
    board[56 + col] = makePiece(backRank[col], 'w');
  }

  return {
    board,
    turn: 'w',
    castling: {
      w: { k: true, q: true },
      b: { k: true, q: true },
    },
    enPassant: null,
    halfmove: 0,
    fullmove: 1,
    turnNumber: 1,
    status: 'playing',
    winner: null,
    reason: '',
    check: null,
    rulePhase: true,
    rules: [],
    custom: {},
    history: [],
    captured: [],
    lastMove: null,
  };
}

function findKing(board, color) {
  for (let index = 0; index < 64; index += 1) {
    const piece = board[index];
    if (piece && piece.type === 'k' && piece.color === color) return index;
  }
  return -1;
}

function hasBothKings(board) {
  return findKing(board, 'w') !== -1 && findKing(board, 'b') !== -1;
}

function opponentOf(color) {
  return color === 'w' ? 'b' : 'w';
}

function isSquareAttacked(state, target, byColor) {
  if (!inBoard(target)) return false;
  const board = state.board;
  const targetRow = rowOf(target);
  const targetCol = colOf(target);

  // Pions : un pion blanc attaque vers le haut (ligne - 1), donc il se trouve
  // sur la ligne + 1 par rapport à la cible. Inverse pour les noirs.
  const pawnRow = byColor === 'w' ? targetRow + 1 : targetRow - 1;
  if (pawnRow >= 0 && pawnRow < 8) {
    for (const dc of [-1, 1]) {
      const pc = targetCol + dc;
      if (pc < 0 || pc > 7) continue;
      const piece = board[pawnRow * 8 + pc];
      if (piece && piece.type === 'p' && piece.color === byColor) return true;
    }
  }

  for (const [dr, dc] of KNIGHT_OFFSETS) {
    const r = targetRow + dr;
    const c = targetCol + dc;
    if (r < 0 || r > 7 || c < 0 || c > 7) continue;
    const piece = board[r * 8 + c];
    if (piece && piece.type === 'n' && piece.color === byColor) return true;
  }

  for (let dr = -1; dr <= 1; dr += 1) {
    for (let dc = -1; dc <= 1; dc += 1) {
      if (dr === 0 && dc === 0) continue;
      const r = targetRow + dr;
      const c = targetCol + dc;
      if (r < 0 || r > 7 || c < 0 || c > 7) continue;
      const piece = board[r * 8 + c];
      if (piece && piece.type === 'k' && piece.color === byColor) return true;
    }
  }

  const rays = [
    { dirs: BISHOP_DIRS, types: ['b', 'q'] },
    { dirs: ROOK_DIRS, types: ['r', 'q'] },
  ];

  for (const { dirs, types } of rays) {
    for (const [dr, dc] of dirs) {
      let r = targetRow + dr;
      let c = targetCol + dc;
      while (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const piece = board[r * 8 + c];
        if (piece) {
          if (piece.color === byColor && types.includes(piece.type)) {
            return true;
          }
          break;
        }
        r += dr;
        c += dc;
      }
    }
  }

  return false;
}

function isKingInCheck(state, color) {
  const kingSquare = findKing(state.board, color);
  if (kingSquare === -1) return false;
  return isSquareAttacked(state, kingSquare, opponentOf(color));
}

/**
 * Génère les coups pseudo-légaux (sans filtrer l'auto-échec).
 * @param {object} state
 * @param {number} from
 * @returns {Array<object>}
 */
function generatePseudoMoves(state, from) {
  const board = state.board;
  const piece = board[from];
  if (!piece) return [];

  const color = piece.color;
  const enemy = opponentOf(color);
  const r = rowOf(from);
  const c = colOf(from);
  const moves = [];

  const push = (to, extra = {}) => {
    if (!inBoard(to)) return;
    const target = board[to];
    if (target && target.color === color) return;
    const move = { from, to, ...extra };
    if (target && target.color === enemy) move.capture = true;
    moves.push(move);
  };

  const pushPromotions = (to, extra = {}) => {
    if (!inBoard(to)) return;
    const target = board[to];
    if (target && target.color === color) return;
    for (const promotion of PROMOTIONS) {
      const move = { from, to, promotion, ...extra };
      if (target && target.color === enemy) move.capture = true;
      moves.push(move);
    }
  };

  if (piece.type === 'p') {
    const direction = color === 'w' ? -1 : 1;
    const startRow = color === 'w' ? 6 : 1;
    const promotionRow = color === 'w' ? 0 : 7;
    const oneRow = r + direction;

    if (oneRow >= 0 && oneRow < 8) {
      const one = oneRow * 8 + c;
      if (!board[one]) {
        if (oneRow === promotionRow) pushPromotions(one);
        else push(one);

        const twoRow = r + direction * 2;
        if (r === startRow) {
          const two = twoRow * 8 + c;
          if (!board[two]) push(two);
        }
      }

      for (const dc of [-1, 1]) {
        const nc = c + dc;
        if (nc < 0 || nc > 7) continue;
        const to = oneRow * 8 + nc;
        const target = board[to];
        if (target && target.color === enemy) {
          if (oneRow === promotionRow) pushPromotions(to);
          else push(to, { capture: true });
        } else if (state.enPassant === to && color === state.turn) {
          const victimSquare = to - direction * 8;
          push(to, { capture: true, enPassant: victimSquare });
        }
      }
    }
  } else if (piece.type === 'n') {
    for (const [dr, dc] of KNIGHT_OFFSETS) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr > 7 || nc < 0 || nc > 7) continue;
      push(nr * 8 + nc);
    }
  } else if (piece.type === 'b' || piece.type === 'r' || piece.type === 'q') {
    const dirs = piece.type === 'b' ? BISHOP_DIRS
      : piece.type === 'r' ? ROOK_DIRS : QUEEN_DIRS;
    for (const [dr, dc] of dirs) {
      let nr = r + dr;
      let nc = c + dc;
      while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
        const to = nr * 8 + nc;
        const target = board[to];
        if (!target) {
          push(to);
        } else {
          if (target.color === enemy) push(to, { capture: true });
          break;
        }
        nr += dr;
        nc += dc;
      }
    }
  } else if (piece.type === 'k') {
    for (const [dr, dc] of KING_OFFSETS) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr > 7 || nc < 0 || nc > 7) continue;
      push(nr * 8 + nc);
    }

    // Roque : uniquement pour le camp au trait.
    if (color === state.turn && !isSquareAttacked(state, from, enemy)) {
      const rights = state.castling[color];
      const homeRow = color === 'w' ? 7 : 0;
      const kingHome = homeRow * 8 + 4;
      if (from === kingHome) {
        const rookK = board[homeRow * 8 + 7];
        if (
          rights.k &&
          rookK && rookK.type === 'r' && rookK.color === color &&
          !board[homeRow * 8 + 5] &&
          !board[homeRow * 8 + 6] &&
          !isSquareAttacked(state, homeRow * 8 + 5, enemy) &&
          !isSquareAttacked(state, homeRow * 8 + 6, enemy)
        ) {
          moves.push({
            from,
            to: homeRow * 8 + 6,
            castle: 'k',
            capture: false,
          });
        }

        const rookQ = board[homeRow * 8 + 0];
        if (
          rights.q &&
          rookQ && rookQ.type === 'r' && rookQ.color === color &&
          !board[homeRow * 8 + 1] &&
          !board[homeRow * 8 + 2] &&
          !board[homeRow * 8 + 3] &&
          !isSquareAttacked(state, homeRow * 8 + 3, enemy) &&
          !isSquareAttacked(state, homeRow * 8 + 2, enemy)
        ) {
          moves.push({
            from,
            to: homeRow * 8 + 2,
            castle: 'q',
            capture: false,
          });
        }
      }
    }
  }

  return moves;
}

function revokeRookRight(state, square) {
  if (square === 63) state.castling.w.k = false;
  if (square === 56) state.castling.w.q = false;
  if (square === 7) state.castling.b.k = false;
  if (square === 0) state.castling.b.q = false;
}

/**
 * Applique un coup brut sur l'état, sans hooks ni historique.
 * @returns {null | {piece: object, square: number}}
 */
function applyMoveRaw(state, move) {
  const board = state.board;
  const piece = board[move.from];
  if (!piece) return null;

  let captured = null;

  if (move.castle === 'k' || move.castle === 'q') {
    const homeRow = piece.color === 'w' ? 7 : 0;
    const rookFrom = homeRow * 8 + (move.castle === 'k' ? 7 : 0);
    const rookTo = homeRow * 8 + (move.castle === 'k' ? 5 : 3);
    const rook = board[rookFrom];
    board[move.from] = null;
    board[move.to] = piece;
    board[rookFrom] = null;
    if (rook) board[rookTo] = rook;
    state.castling[piece.color].k = false;
    state.castling[piece.color].q = false;
    return null;
  }

  if (move.enPassant !== undefined && move.enPassant !== null) {
    const victim = board[move.enPassant];
    if (victim) {
      captured = { piece: victim, square: move.enPassant };
      board[move.enPassant] = null;
    }
  } else if (board[move.to]) {
    captured = { piece: board[move.to], square: move.to };
    board[move.to] = null;
  }

  board[move.from] = null;
  if (move.promotion && PROMOTIONS.includes(move.promotion)) {
    board[move.to] = { type: move.promotion, color: piece.color };
  } else {
    board[move.to] = piece;
  }

  if (piece.type === 'k') {
    state.castling[piece.color].k = false;
    state.castling[piece.color].q = false;
  }
  if (piece.type === 'r') revokeRookRight(state, move.from);
  if (captured && captured.piece.type === 'r') {
    revokeRookRight(state, captured.square);
  }

  return captured;
}

function toFen(state) {
  const rows = [];
  for (let row = 0; row < 8; row += 1) {
    let line = '';
    let empty = 0;
    for (let col = 0; col < 8; col += 1) {
      const piece = state.board[row * 8 + col];
      if (!piece) {
        empty += 1;
        continue;
      }
      if (empty > 0) {
        line += empty;
        empty = 0;
      }
      const letter = piece.type === 'p' ? 'p'
        : piece.type === 'n' ? 'n'
          : piece.type === 'b' ? 'b'
            : piece.type === 'r' ? 'r'
              : piece.type === 'q' ? 'q' : 'k';
      line += piece.color === 'w' ? letter.toUpperCase() : letter;
    }
    if (empty > 0) line += empty;
    rows.push(line);
  }

  let castle = '';
  if (state.castling.w.k) castle += 'K';
  if (state.castling.w.q) castle += 'Q';
  if (state.castling.b.k) castle += 'k';
  if (state.castling.b.q) castle += 'q';
  if (!castle) castle = '-';

  const ep = state.enPassant === null || state.enPassant === undefined
    ? '-' : indexToSquare(state.enPassant);

  return [
    rows.join('/'),
    state.turn,
    castle,
    ep,
    state.halfmove,
    state.fullmove,
  ].join(' ');
}

function toAsciiBoard(state) {
  const lines = [];
  for (let row = 0; row < 8; row += 1) {
    const cells = [];
    for (let col = 0; col < 8; col += 1) {
      const piece = state.board[row * 8 + col];
      if (!piece) {
        cells.push('.');
      } else {
        const letter = piece.type.toUpperCase();
        cells.push(piece.color === 'w' ? letter : letter.toLowerCase());
      }
    }
    lines.push(`${8 - row}  ${cells.join(' ')}`);
  }
  lines.push('   a b c d e f g h');
  return lines.join('\n');
}

function normalizeMoveList(moves, from, color, state) {
  if (!Array.isArray(moves)) return [];
  const seen = new Set();
  const normalized = [];
  const movingPiece = state.board[from];

  for (const raw of moves) {
    if (!raw || typeof raw !== 'object') continue;
    const to = raw.to;
    if (!inBoard(to)) continue;
    const target = state.board[to];
    if (target && target.color === color) continue;
    // On ne capture jamais un roi : la partie doit se terminer par mat,
    // abandon ou condition de victoire explicite.
    if (target && target.type === 'k') continue;

    let promotion;
    if (raw.promotion !== undefined && raw.promotion !== null) {
      if (!PROMOTIONS.includes(raw.promotion)) continue;
      if (!movingPiece || movingPiece.type !== 'p') continue;
      promotion = raw.promotion;
    }

    let castle;
    if (raw.castle === 'k' || raw.castle === 'q') castle = raw.castle;

    let enPassant;
    if (Number.isInteger(raw.enPassant) && inBoard(raw.enPassant)) {
      const victim = state.board[raw.enPassant];
      const expectedVictim = movingPiece && movingPiece.type === 'p'
        ? (color === 'w' ? to + 8 : to - 8)
        : -1;
      if (
        movingPiece &&
        movingPiece.type === 'p' &&
        !target &&
        victim &&
        victim.type === 'p' &&
        victim.color !== color &&
        raw.enPassant === expectedVictim
      ) {
        enPassant = raw.enPassant;
      }
    }

    const move = { from, to };
    if (target) move.capture = true;
    if (raw.capture === true) move.capture = true;
    if (promotion) move.promotion = promotion;
    if (castle) move.castle = castle;
    if (enPassant !== undefined) move.enPassant = enPassant;

    const key = moveKey(move);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(move);
  }

  return normalized;
}

function moveKey(move) {
  const promotion = move.promotion || '';
  const castle = move.castle || '';
  const enPassant = move.enPassant === undefined || move.enPassant === null
    ? '' : move.enPassant;
  return `${move.to}:${promotion}:${castle}:${enPassant}`;
}

class ChessEngine {
  constructor(state = null, options = {}) {
    this.state = state || createInitialState();
    this.strict = Boolean(options.strict);
    this.silent = Boolean(options.silent);
    this.onNotice = typeof options.onNotice === 'function'
      ? options.onNotice : null;
    this.notices = [];
    this.ruleFailures = new Map();
    this.disabledRules = new Set();

    if (!Array.isArray(this.state.rules)) this.state.rules = [];
    if (!this.state.custom || typeof this.state.custom !== 'object') {
      this.state.custom = {};
    }
    this.refreshCheck();
  }

  refreshCheck() {
    if (this.state.status !== 'playing') {
      this.state.check = null;
      return;
    }
    const kingSquare = findKing(this.state.board, this.state.turn);
    this.state.check =
      kingSquare !== -1 &&
      isSquareAttacked(this.state, kingSquare, opponentOf(this.state.turn))
        ? kingSquare
        : null;
  }

  getState() {
    return deepClone(this.state);
  }

  getPublicState() {
    const s = this.state;
    return {
      board: deepClone(s.board),
      turn: s.turn,
      turnNumber: s.turnNumber,
      status: s.status,
      winner: s.winner,
      reason: s.reason,
      check: s.check,
      rulePhase: s.rulePhase,
      halfmove: s.halfmove,
      fullmove: s.fullmove,
      enPassant: s.enPassant,
      fen: toFen(s),
      history: deepClone(s.history),
      captured: deepClone(s.captured),
      lastMove: deepClone(s.lastMove),
      rules: s.rules.map((rule) => ({
        id: rule.id,
        title: rule.title,
        description: rule.description,
        targetHook: rule.targetHook,
        author: rule.author,
        turnNumber: rule.turnNumber,
        active: !this.disabledRules.has(rule.id) && rule.active !== false,
        failures: this.ruleFailures.get(rule.id) || 0,
        disabledReason: rule.disabledReason || null,
      })),
    };
  }

  addRule(rule) {
    if (!rule || !HOOKS.includes(rule.targetHook)) {
      throw new Error('Hook de règle invalide.');
    }
    if (this.state.rules.length >= 80) {
      throw new Error('Limite de 80 règles actives atteinte pour cette partie.');
    }
    const clean = {
      id: rule.id || `rule_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      title: String(rule.title || 'Règle sans titre').slice(0, 80),
      description: String(rule.description || '').slice(0, 400),
      targetHook: rule.targetHook,
      jsCode: String(rule.jsCode || ''),
      author: rule.author === 'b' ? 'b' : 'w',
      turnNumber: Number(rule.turnNumber) || this.state.turnNumber,
      createdAt: Date.now(),
      active: true,
    };
    this.state.rules.push(clean);
    return clean;
  }

  disableRule(ruleId, reason) {
    this.disabledRules.add(ruleId);
    const rule = this.state.rules.find((item) => item.id === ruleId);
    if (rule) rule.disabledReason = reason || 'Désactivée après une erreur.';
  }

  drainNotices() {
    const notices = this.notices.slice();
    this.notices.length = 0;
    return notices;
  }

  _notice(type, message, extra = {}) {
    const notice = {
      type,
      message,
      at: Date.now(),
      ...extra,
    };
    this.notices.push(notice);
    if (this.notices.length > 30) this.notices.shift();
    if (this.onNotice) {
      try {
        this.onNotice(notice);
      } catch {
        // Une erreur de notification ne doit jamais interrompre la partie.
      }
    }
  }

  _activeRules(hook) {
    return this.state.rules.filter((rule) =>
      rule.targetHook === hook &&
      rule.active !== false &&
      !this.disabledRules.has(rule.id)
    );
  }

  _ruleFailed(rule, error) {
    const failures = (this.ruleFailures.get(rule.id) || 0) + 1;
    this.ruleFailures.set(rule.id, failures);
    if (failures >= 3) {
      this.disableRule(rule.id, error);
      this._notice(
        'rule-disabled',
        `La règle « ${rule.title} » a été désactivée après plusieurs erreurs.`,
        { ruleId: rule.id, error }
      );
    } else {
      this._notice(
        'rule-error',
        `La règle « ${rule.title} » a été ignorée sur cette action : ${error}`,
        { ruleId: rule.id, error }
      );
    }
  }

  _runHook(hook, state, context) {
    let workingState = state;
    let workingContext = deepClone(context || {});
    const results = [];

    for (const rule of this._activeRules(hook)) {
      const outcome = executeRule(rule.jsCode, workingState, workingContext);

      if (!outcome.ok) {
        if (this.strict) {
          throw new Error(`[${rule.title}] ${outcome.error}`);
        }
        this._ruleFailed(rule, outcome.error);
        continue;
      }

      if (!hasBothKings(outcome.state.board)) {
        const error = 'Le code a supprimé un roi, ce qui est interdit.';
        if (this.strict) throw new Error(`[${rule.title}] ${error}`);
        this._ruleFailed(rule, error);
        continue;
      }

      if (hook === 'getValidMoves') {
        if (!Array.isArray(outcome.context.moves)) {
          const error = 'context.moves doit rester un tableau.';
          if (this.strict) throw new Error(`[${rule.title}] ${error}`);
          this._ruleFailed(rule, error);
          continue;
        }
        if (
          !sameJson(outcome.state.board, workingState.board) ||
          !sameJson(outcome.state.custom, workingState.custom) ||
          outcome.state.status !== workingState.status
        ) {
          const error =
            'getValidMoves ne doit pas modifier le plateau, state.custom ou le statut.';
          if (this.strict) throw new Error(`[${rule.title}] ${error}`);
          this._ruleFailed(rule, error);
          continue;
        }
        workingContext = outcome.context;
      } else {
        workingState = outcome.state;
        workingContext = outcome.context;
      }

      results.push({
        ruleId: rule.id,
        result: outcome.result,
        logs: outcome.logs,
      });
    }

    return { state: workingState, context: workingContext, results };
  }

  _isMoveSafe(move, color) {
    const simulation = deepClone(this.state);
    applyMoveRaw(simulation, move);
    const kingSquare = findKing(simulation.board, color);
    if (kingSquare === -1) return false;
    return !isSquareAttacked(
      simulation,
      kingSquare,
      opponentOf(color)
    );
  }

  baseLegalMovesFrom(from) {
    const piece = this.state.board[from];
    if (!piece || piece.color !== this.state.turn) return [];
    return generatePseudoMoves(this.state, from)
      .filter((move) => this._isMoveSafe(move, piece.color));
  }

  getLegalMoves(from) {
    const state = this.state;
    if (state.status !== 'playing') return [];
    const piece = state.board[from];
    if (!piece || piece.color !== state.turn) return [];

    const base = this.baseLegalMovesFrom(from);
    const context = {
      from,
      piece: deepClone(piece),
      moves: deepClone(base),
      turn: state.turn,
    };

    const outcome = this._runHook('getValidMoves', state, context);
    let moves = normalizeMoveList(
      outcome.context.moves,
      from,
      piece.color,
      state
    );

    // Les coups ajoutés par une règle restent soumis aux règles de sécurité
    // fondamentales : on ne peut ni capturer un roi (filtré plus haut) ni
    // laisser son propre roi en échec.
    const baseKeys = new Set(base.map(moveKey));
    moves = moves.filter((move) => {
      if (baseKeys.has(moveKey(move))) return true;
      if (!this._isMoveSafe(move, piece.color)) return false;
      // Un roque ajouté par une règle ne doit pas contourner les conditions de
      // base (roi/tour en place, cases libres, roi non attaqué).
      if (move.castle) {
        return base.some((baseMove) =>
          baseMove.castle === move.castle && baseMove.to === move.to
        );
      }
      return true;
    });

    return moves.slice(0, 256);
  }

  allLegalMoves() {
    const color = this.state.turn;
    const moves = [];
    for (let index = 0; index < 64; index += 1) {
      const piece = this.state.board[index];
      if (!piece || piece.color !== color) continue;
      moves.push(...this.getLegalMoves(index));
    }
    return moves;
  }

  isInCheck(color = this.state.turn) {
    return isKingInCheck(this.state, color);
  }

  _computeSan(move, pieceBefore, capturedInfo) {
    if (move.castle === 'k') return 'O-O';
    if (move.castle === 'q') return 'O-O-O';

    const destination = indexToSquare(move.to);
    const capture = Boolean(move.capture || capturedInfo);
    const letters = { p: '', n: 'N', b: 'B', r: 'R', q: 'Q', k: 'K' };
    let san = '';

    if (pieceBefore.type === 'p') {
      if (capture) san += FILES[colOf(move.from)] + 'x';
      san += destination;
      if (move.promotion) san += `=${move.promotion.toUpperCase()}`;
      return san;
    }

    san += letters[pieceBefore.type] || '';

    const others = this.allLegalMoves().filter((candidate) =>
      candidate.from !== move.from &&
      candidate.to === move.to &&
      this.state.board[candidate.from] &&
      this.state.board[candidate.from].type === pieceBefore.type
    );

    if (others.length > 0) {
      const sameFile = others.some((candidate) =>
        colOf(candidate.from) === colOf(move.from));
      const sameRank = others.some((candidate) =>
        rowOf(candidate.from) === rowOf(move.from));
      if (!sameFile) {
        san += FILES[colOf(move.from)];
      } else if (!sameRank) {
        san += String(8 - rowOf(move.from));
      } else {
        san += indexToSquare(move.from);
      }
    }

    if (capture) san += 'x';
    san += destination;
    return san;
  }

  _insufficientMaterial() {
    const minorSquares = { w: [], b: [] };
    for (let index = 0; index < 64; index += 1) {
      const piece = this.state.board[index];
      if (!piece || piece.type === 'k') continue;
      if (piece.type === 'p' || piece.type === 'r' || piece.type === 'q') {
        return false;
      }
      minorSquares[piece.color].push({ type: piece.type, index });
    }
    const white = minorSquares.w.length;
    const black = minorSquares.b.length;
    if (white === 0 && black === 0) return true;
    if (white + black > 2) return false;
    if (white === 1 && black === 0) return true;
    if (black === 1 && white === 0) return true;
    if (white === 1 && black === 1) {
      const a = minorSquares.w[0];
      const b = minorSquares.b[0];
      if (a.type === 'b' && b.type === 'b') {
        const colorA = (rowOf(a.index) + colOf(a.index)) % 2;
        const colorB = (rowOf(b.index) + colOf(b.index)) % 2;
        return colorA === colorB;
      }
    }
    return false;
  }

  beginTurn() {
    if (this.state.status !== 'playing') return false;
    const expectedTurn = this.state.turn;
    const outcome = this._runHook('onTurnStart', this.state, {
      turn: expectedTurn,
      turnNumber: this.state.turnNumber,
    });
    this.state = outcome.state;
    if (this.state.turn !== expectedTurn) {
      this.state.turn = expectedTurn;
      this._notice('rule-warning', "Une règle a tenté de changer le tour ; l'action a été annulée.");
    }
    this.refreshCheck();
    if (this.state.status !== 'playing') this.state.rulePhase = false;
    return true;
  }

  makeMove(from, to, promotion = null) {
    const state = this.state;
    if (state.status !== 'playing') {
      return {
        ok: false,
        code: 'GAME_OVER',
        error: 'La partie est terminée.',
      };
    }
    if (state.rulePhase) {
      return {
        ok: false,
        code: 'RULE_PHASE',
        error: 'Ajoutez une règle ou passez cette étape avant de jouer.',
      };
    }
    const piece = state.board[from];
    if (!piece) {
      return { ok: false, code: 'NO_PIECE', error: 'Aucune pièce sur cette case.' };
    }
    if (piece.color !== state.turn) {
      return { ok: false, code: 'NOT_YOUR_TURN', error: "Ce n'est pas votre tour." };
    }

    const legal = this.getLegalMoves(from);
    const candidates = legal.filter((move) => move.to === to);
    if (candidates.length === 0) {
      return { ok: false, code: 'ILLEGAL_MOVE', error: 'Ce coup est illégal.' };
    }

    let move = null;
    if (candidates.length === 1) {
      move = candidates[0];
      if (move.promotion && !promotion) {
        return {
          ok: false,
          code: 'PROMOTION_REQUIRED',
          error: 'Choisissez une pièce de promotion.',
        };
      }
    } else {
      if (!promotion) {
        return {
          ok: false,
          code: 'PROMOTION_REQUIRED',
          error: 'Choisissez une pièce de promotion.',
        };
      }
      move = candidates.find((candidate) => candidate.promotion === promotion);
      if (!move) {
        return {
          ok: false,
          code: 'ILLEGAL_MOVE',
          error: 'Promotion invalide pour ce coup.',
        };
      }
    }

    const mover = state.turn;
    const pieceBefore = deepClone(piece);
    const capturedInfo = applyMoveRaw(state, move);
    if (capturedInfo) state.captured.push(deepClone(capturedInfo.piece));

    const lastMove = {
      from,
      to,
      color: mover,
      piece: deepClone(pieceBefore),
      captured: capturedInfo ? deepClone(capturedInfo.piece) : null,
      capture: Boolean(capturedInfo),
      castle: move.castle || null,
      promotion: move.promotion || null,
      san: '',
    };
    state.lastMove = lastMove;
    state.history.push({
      ...deepClone(lastMove),
      turnNumber: state.turnNumber,
      fullmove: state.fullmove,
    });

    if (capturedInfo) {
      const context = {
        move: deepClone(move),
        attacker: deepClone(state.board[to] || pieceBefore),
        victim: deepClone(capturedInfo.piece),
        from,
        to,
        victimSquare: capturedInfo.square,
        turn: mover,
      };
      this.state = this._runHook('onCapture', this.state, context).state;
      if (this.state.turn !== mover) {
        this.state.turn = mover;
        this._notice('rule-warning', "Une règle a tenté de changer le tour ; l'action a été annulée.");
      }
    }

    {
      const context = {
        move: deepClone(move),
        piece: deepClone(pieceBefore),
        captured: capturedInfo ? deepClone(capturedInfo.piece) : null,
        turn: mover,
      };
      this.state = this._runHook('onMoveExecute', this.state, context).state;
      if (this.state.turn !== mover) {
        this.state.turn = mover;
        this._notice('rule-warning', "Une règle a tenté de changer le tour ; l'action a été annulée.");
      }
    }

    {
      const context = { turn: mover, turnNumber: this.state.turnNumber };
      this.state = this._runHook('onTurnEnd', this.state, context).state;
      if (this.state.turn !== mover) {
        this.state.turn = mover;
        this._notice('rule-warning', "Une règle a tenté de changer le tour ; l'action a été annulée.");
      }
    }

    const baseSan = this._computeSan(move, pieceBefore, capturedInfo);

    // Fin déclenchée par une règle pendant onCapture/onMoveExecute/onTurnEnd.
    if (this.state.status !== 'playing') {
      this.state.rulePhase = false;
      const entry = this.state.history[this.state.history.length - 1];
      if (entry) entry.san = baseSan;
      if (this.state.lastMove) this.state.lastMove.san = baseSan;
      return {
        ok: true,
        san: baseSan,
        gameOver: true,
        state: this.getPublicState(),
      };
    }

    // Mise à jour de la position.
    this.state.enPassant = null;
    if (pieceBefore.type === 'p' && Math.abs(to - from) === 16) {
      this.state.enPassant = (from + to) / 2;
    }

    if (pieceBefore.type === 'p' || capturedInfo) this.state.halfmove = 0;
    else this.state.halfmove += 1;

    if (mover === 'b') this.state.fullmove += 1;
    this.state.turn = opponentOf(mover);
    this.state.turnNumber += 1;
    this.state.rulePhase = true;
    this.refreshCheck();

    const newTurn = this.state.turn;

    // Début du tour : les règles peuvent préparer le plateau.
    {
      const outcome = this._runHook('onTurnStart', this.state, {
        turn: newTurn,
        turnNumber: this.state.turnNumber,
      });
      this.state = outcome.state;
      if (this.state.turn !== newTurn) {
        this.state.turn = newTurn;
        this._notice('rule-warning', "Une règle a tenté de changer le tour ; l'action a été annulée.");
      }
      this.refreshCheck();
    }

    // Conditions de victoire personnalisées (prioritaires sur les règles
    // standard, mais exécutées après le changement de tour).
    {
      const context = {
        turn: newTurn,
        lastMove: deepClone(this.state.lastMove),
        check: this.state.check,
      };
      const outcome = this._runHook('checkWinCondition', this.state, context);
      this.state = outcome.state;
      if (this.state.turn !== newTurn) {
        this.state.turn = newTurn;
        this._notice('rule-warning', "Une règle a tenté de changer le tour ; l'action a été annulée.");
      }
      for (const item of outcome.results) {
        const result = item.result;
        if (!result || result.over !== true || this.state.status !== 'playing') {
          continue;
        }
        const winner = result.winner === 'w' || result.winner === 'b'
          ? result.winner : null;
        this.state.status = winner ? 'rule-end' : 'draw';
        this.state.winner = winner;
        this.state.reason = String(
          result.reason || 'Condition de victoire personnalisée.'
        ).slice(0, 240);
        break;
      }
    }

    if (this.state.status === 'playing') {
      const allMoves = this.allLegalMoves();
      if (allMoves.length === 0) {
        if (this.state.check !== null) {
          this.state.status = 'checkmate';
          this.state.winner = mover;
          this.state.reason = 'Échec et mat.';
        } else {
          this.state.status = 'stalemate';
          this.state.winner = null;
          this.state.reason = 'Pat : aucun coup légal.';
        }
      } else if (this.state.halfmove >= 100) {
        this.state.status = 'draw';
        this.state.winner = null;
        this.state.reason = 'Règle des 50 coups.';
      } else if (this._insufficientMaterial()) {
        this.state.status = 'draw';
        this.state.winner = null;
        this.state.reason = 'Matériel insuffisant.';
      }
    }

    let san = baseSan;
    if (this.state.status === 'checkmate') san += '#';
    else if (this.state.check !== null) san += '+';

    const finalEntry = this.state.history[this.state.history.length - 1];
    if (finalEntry) finalEntry.san = san;
    if (this.state.lastMove) this.state.lastMove.san = san;

    if (this.state.status !== 'playing') this.state.rulePhase = false;

    return {
      ok: true,
      san,
      gameOver: this.state.status !== 'playing',
      state: this.getPublicState(),
    };
  }

  resolveRulePhase() {
    if (this.state.status !== 'playing') return false;
    this.state.rulePhase = false;
    return true;
  }

  resign(color) {
    if (this.state.status !== 'playing') return false;
    this.state.status = 'resigned';
    this.state.winner = opponentOf(color);
    this.state.reason = `${color === 'w' ? 'Les Blancs' : 'Les Noirs'} ont abandonné.`;
    this.state.rulePhase = false;
    this.state.check = null;
    return true;
  }

  reset() {
    this.state = createInitialState();
    this.ruleFailures.clear();
    this.disabledRules.clear();
    this.notices.length = 0;
    return this.getPublicState();
  }

  /**
   * Test à blanc d'une règle candidate sur une copie de l'état courant.
   * @param {{targetHook: string, jsCode: string, title?: string}} rule
   * @returns {{ok: true} | {ok: false, error: string}}
   */
  testRule(rule) {
    if (!rule || !HOOKS.includes(rule.targetHook)) {
      return { ok: false, error: 'Hook cible inconnu.' };
    }
    if (typeof rule.jsCode !== 'string' || !rule.jsCode.trim()) {
      return { ok: false, error: 'Le code JavaScript est vide.' };
    }

    const probe = compileRule(rule.jsCode);
    if (!probe.ok) return { ok: false, error: probe.error };

    const testRule = {
      id: '__candidate__',
      title: rule.title || 'Règle candidate',
      description: '',
      targetHook: rule.targetHook,
      jsCode: rule.jsCode,
      author: this.state.turn,
      turnNumber: this.state.turnNumber,
      active: true,
    };

    const testState = deepClone(this.state);
    testState.rules = [...testState.rules, testRule];
    const engine = new ChessEngine(testState, { strict: true, silent: true });

    try {
      // Exécution intégrée : calcul de tous les coups pour les deux camps.
      const originalTurn = engine.state.turn;
      for (const color of ['w', 'b']) {
        engine.state.turn = color;
        engine.refreshCheck();
        for (let index = 0; index < 64; index += 1) {
          const piece = engine.state.board[index];
          if (!piece || piece.color !== color) continue;
          engine.getLegalMoves(index);
        }
      }
      engine.state.turn = originalTurn;
      engine.refreshCheck();

      const candidate = rule.jsCode;

      const run = (hook, stateForRun, context, label) => {
        const beforeState = JSON.stringify(stateForRun);
        const outcome = executeRule(candidate, stateForRun, context);
        if (!outcome.ok) {
          throw new Error(`${label} : ${outcome.error}`);
        }
        if (!hasBothKings(outcome.state.board)) {
          throw new Error(`${label} : un roi a été supprimé.`);
        }
        if (hook === 'getValidMoves') {
          if (!Array.isArray(outcome.context.moves)) {
            throw new Error(`${label} : context.moves n'est pas un tableau.`);
          }
          if (JSON.stringify(outcome.state) !== beforeState) {
            throw new Error(
              `${label} : getValidMoves ne doit pas modifier le plateau ou l'état.`
            );
          }
          for (const move of outcome.context.moves) {
            if (!move || !Number.isInteger(move.to) ||
                move.to < 0 || move.to > 63) {
              throw new Error(`${label} : coup généré invalide.`);
            }
          }
        }
        if (hook === 'checkWinCondition' && outcome.result !== null) {
          if (typeof outcome.result !== 'object' ||
              !('over' in outcome.result)) {
            throw new Error(
              `${label} : checkWinCondition doit retourner null ou { over, winner, reason }.`
            );
          }
        }
      };

      for (const color of ['w', 'b']) {
        engine.state.turn = color;
        engine.refreshCheck();
        if (rule.targetHook !== 'getValidMoves') continue;
        for (let index = 0; index < 64; index += 1) {
          const piece = engine.state.board[index];
          if (!piece || piece.color !== color) continue;
          const baseMoves = engine.baseLegalMovesFrom(index);
          run(
            'getValidMoves',
            engine.state,
            {
              from: index,
              piece: deepClone(piece),
              moves: deepClone(baseMoves),
              turn: color,
            },
            `getValidMoves ${indexToSquare(index)}`
          );
        }
      }

      engine.state.turn = originalTurn;
      engine.refreshCheck();

      for (const color of ['w', 'b']) {
        if (rule.targetHook === 'onTurnStart') {
          run('onTurnStart', engine.state, {
            turn: color,
            turnNumber: engine.state.turnNumber,
          }, `onTurnStart ${color}`);
        }
        if (rule.targetHook === 'onTurnEnd') {
          run('onTurnEnd', engine.state, {
            turn: color,
            turnNumber: engine.state.turnNumber,
          }, `onTurnEnd ${color}`);
        }
      }

      // Contexte onMoveExecute / onCapture : trouve un vrai coup si possible,
      // sinon fabrique un contexte réaliste.
      for (const color of ['w', 'b']) {
        engine.state.turn = color;
        engine.refreshCheck();
        let sample = null;
        let sampleCapture = null;
        for (let index = 0; index < 64 && (!sample || !sampleCapture); index += 1) {
          const piece = engine.state.board[index];
          if (!piece || piece.color !== color) continue;
          const moves = engine.baseLegalMovesFrom(index);
          for (const move of moves) {
            if (!sample) sample = { move, from: index };
            if (move.capture || move.enPassant !== undefined) {
              sampleCapture = { move, from: index };
              break;
            }
          }
        }

        const buildContext = (sampleMove) => {
          const simulation = deepClone(engine.state);
          const pieceBefore = deepClone(simulation.board[sampleMove.from]);
          const captured = applyMoveRaw(simulation, sampleMove.move);
          return {
            state: simulation,
            moveContext: {
              move: deepClone(sampleMove.move),
              piece: pieceBefore,
              captured: captured ? deepClone(captured.piece) : null,
              turn: color,
            },
            captureContext: captured ? {
              move: deepClone(sampleMove.move),
              attacker: deepClone(simulation.board[sampleMove.move.to] || pieceBefore),
              victim: deepClone(captured.piece),
              from: sampleMove.from,
              to: sampleMove.move.to,
              victimSquare: captured.square,
              turn: color,
            } : null,
          };
        };

        if (sample && rule.targetHook === 'onMoveExecute') {
          const built = buildContext(sample);
          run('onMoveExecute', built.state, built.moveContext,
            `onMoveExecute ${color}`);
        }
        if (sampleCapture && rule.targetHook === 'onCapture') {
          const built = buildContext(sampleCapture);
          if (built.captureContext) {
            run('onCapture', built.state, built.captureContext,
              `onCapture ${color}`);
          }
        } else if (sample && rule.targetHook === 'onCapture') {
          // Contexte de prise synthétique, sans modifier le plateau.
          const fakeVictim = { type: 'p', color: opponentOf(color) };
          run('onCapture', engine.state, {
            move: { from: 52, to: 36 },
            attacker: { type: 'p', color },
            victim: fakeVictim,
            from: 52,
            to: 36,
            victimSquare: 36,
            turn: color,
          }, `onCapture synthétique ${color}`);
        }

        if (rule.targetHook === 'checkWinCondition') {
          run('checkWinCondition', engine.state, {
            turn: color,
            lastMove: deepClone(engine.state.lastMove),
            check: engine.state.check,
          }, `checkWinCondition ${color}`);
        }
      }

      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: String(error && error.message ? error.message : error),
      };
    }
  }
}

module.exports = {
  HOOKS,
  PIECE_TYPES,
  PROMOTIONS,
  ChessEngine,
  createInitialState,
  generatePseudoMoves,
  applyMoveRaw,
  isSquareAttacked,
  isKingInCheck,
  findKing,
  hasBothKings,
  indexToSquare,
  squareToIndex,
  toFen,
  toAsciiBoard,
  deepClone,
};

