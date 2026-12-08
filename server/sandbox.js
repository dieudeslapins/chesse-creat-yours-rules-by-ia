'use strict';

/**
 * sandbox.js
 * ----------------------------------------------------------------------------
 * Exécution isolée du code JavaScript généré par le LLM.
 *
 * Le module natif `vm` de Node.js est utilisé avec :
 *  - un contexte neuf et sans objet hôte injecté (uniquement des données JSON) ;
 *  - la génération de code dynamique désactivée (`codeGeneration.strings = false`) ;
 *  - un timeout strict de 100 ms ;
 *  - une liste noire statique de motifs dangereux ;
 *  - une validation de la forme de l'état après exécution.
 *
 * `vm` n'est pas un bac à sable de sécurité absolu (prototype LAN), mais cette
 * configuration bloque les évasions classiques et empêche un code fautif de
 * bloquer la boucle événementielle du serveur.
 */

const vm = require('node:vm');

const TIMEOUT_MS = 100;
const MAX_CODE_LENGTH = 6000;
const MAX_CACHE_SIZE = 300;

const scriptCache = new Map();

const FORBIDDEN_PATTERNS = [
  /\brequire\s*\(/,
  /\bprocess\b/,
  /\bglobalThis\b/,
  /\bglobal\b/,
  /\bimport\s*\(/,
  /\bimport\s+/,
  /\beval\s*\(/,
  /\bFunction\s*\(/,
  /\bWebSocket\b/,
  /\bfetch\s*\(/,
  /\bXMLHttpRequest\b/,
  /\bsetTimeout\b/,
  /\bsetInterval\b/,
  /\b__proto__\b/,
  /\bprototype\b/,
  /\bconstructor\b/,
  /\bMath\s*\.\s*random\b/,
  /\bwhile\s*\(\s*true\s*\)/,
  /\bfor\s*\(\s*;\s*;\s*\)/,
  // Les règles doivent modifier le plateau ou state.custom, jamais les
  // métadonnées de la partie (tour, statut, historique, règles, etc.).
  /\bstate\s*\.\s*(?:turn|status|winner|reason|castling|enPassant|halfmove|fullmove|turnNumber|history|captured|lastMove|rules|check|rulePhase)\s*=/,
  /\bstate\s*\[\s*['"](?:turn|status|winner|reason|castling|enPassant|halfmove|fullmove|turnNumber|history|captured|lastMove|rules|check|rulePhase)['"]\s*\]\s*=/,
];

const VALID_STATUSES = new Set([
  'playing',
  'checkmate',
  'stalemate',
  'resigned',
  'draw',
  'rule-end',
]);

const IMMUTABLE_STATE_FIELDS = [
  'turn',
  'castling',
  'enPassant',
  'halfmove',
  'fullmove',
  'turnNumber',
  'history',
  'captured',
  'rules',
  'lastMove',
  'check',
  'rulePhase',
];

/**
 * Supprime d'éventuelles clôtures Markdown autour du code.
 * @param {string} raw
 * @returns {string}
 */
function extractCode(raw) {
  if (typeof raw !== 'string') return '';
  let code = raw.trim();
  const fence = code.match(/^```(?:js|javascript)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fence) code = fence[1].trim();
  return code;
}

/**
 * Vérifications statiques minimales avant compilation.
 * @param {string} code
 * @returns {{ok: true} | {ok: false, error: string}}
 */
function checkCodeSafety(code) {
  if (typeof code !== 'string' || code.trim().length === 0) {
    return { ok: false, error: 'Le code généré est vide.' };
  }
  if (code.length > MAX_CODE_LENGTH) {
    return {
      ok: false,
      error: `Le code dépasse la limite de ${MAX_CODE_LENGTH} caractères.`,
    };
  }
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(code)) {
      return {
        ok: false,
        error: `Construction interdite détectée dans le code (${pattern}).`,
      };
    }
  }
  return { ok: true };
}

/**
 * API pure disponible dans le code des règles.
 * Ce source est injecté dans le contexte vm : aucune fonction hôte n'est
 * exposée, uniquement des closures sur les données JSON `state` et `context`.
 */
const API_SOURCE = String.raw`
  var __inBoard = function (i) {
    return typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < 64;
  };
  var __pieceAt = function (i) {
    return __inBoard(i) ? state.board[i] : null;
  };
  var __squareToIndex = function (square) {
    if (typeof square !== 'string') return -1;
    var s = square.trim().toLowerCase();
    if (!/^[a-h][1-8]$/.test(s)) return -1;
    var file = s.charCodeAt(0) - 97;
    var rank = Number(s[1]);
    var row = 8 - rank;
    return row * 8 + file;
  };
  var __indexToSquare = function (i) {
    if (!__inBoard(i)) return null;
    var file = i % 8;
    var rank = 8 - Math.floor(i / 8);
    return String.fromCharCode(97 + file) + rank;
  };
  var __pathBetween = function (a, b) {
    if (!__inBoard(a) || !__inBoard(b) || a === b) return [];
    var ra = Math.floor(a / 8), ca = a % 8;
    var rb = Math.floor(b / 8), cb = b % 8;
    var dr = Math.sign(rb - ra), dc = Math.sign(cb - ca);
    var aligned = (ra === rb) || (ca === cb) ||
      (Math.abs(rb - ra) === Math.abs(cb - ca));
    if (!aligned) return [];
    var out = [];
    var r = ra + dr, c = ca + dc;
    while (r !== rb || c !== cb) {
      out.push(r * 8 + c);
      r += dr;
      c += dc;
    }
    return out;
  };
  var __adjacent = function (i) {
    if (!__inBoard(i)) return [];
    var r = Math.floor(i / 8), c = i % 8, out = [];
    for (var dr = -1; dr <= 1; dr++) {
      for (var dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        var nr = r + dr, nc = c + dc;
        if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) out.push(nr * 8 + nc);
      }
    }
    return out;
  };
  var __piecesOf = function (color) {
    var out = [];
    for (var i = 0; i < 64; i++) {
      var p = state.board[i];
      if (p && (!color || p.color === color)) out.push({ index: i, piece: p });
    }
    return out;
  };
  var api = Object.freeze({
    inBoard: __inBoard,
    pieceAt: __pieceAt,
    colorAt: function (i) {
      var p = __pieceAt(i);
      return p ? p.color : null;
    },
    isEmpty: function (i) { return !__pieceAt(i); },
    enemyAt: function (i, color) {
      var p = __pieceAt(i);
      return !!p && p.color !== color;
    },
    squareToIndex: __squareToIndex,
    indexToSquare: __indexToSquare,
    fileOf: function (i) { return __inBoard(i) ? i % 8 : -1; },
    rowOf: function (i) { return __inBoard(i) ? Math.floor(i / 8) : -1; },
    rankOf: function (i) { return __inBoard(i) ? 8 - Math.floor(i / 8) : -1; },
    adjacent8: __adjacent,
    pathBetween: __pathBetween,
    piecesOf: __piecesOf,
    kingSquare: function (color) {
      for (var i = 0; i < 64; i++) {
        var p = state.board[i];
        if (p && p.type === 'k' && p.color === color) return i;
      }
      return -1;
    },
    opposite: function (c) {
      return c === 'w' ? 'b' : (c === 'b' ? 'w' : null);
    },
    addMove: function (to, extra) {
      if (!__inBoard(to)) return;
      var p = __pieceAt(context.from);
      var target = __pieceAt(to);
      if (target && p && target.color === p.color) return;
      var move = Object.assign({ from: context.from, to: to }, extra || {});
      if (target && target.color !== (p && p.color)) move.capture = true;
      if (!Array.isArray(context.moves)) context.moves = [];
      var duplicate = context.moves.some(function (m) {
        return m.to === to &&
          (m.promotion || null) === (move.promotion || null);
      });
      if (!duplicate) context.moves.push(move);
    },
    removeMoves: function (predicate) {
      if (!Array.isArray(context.moves)) context.moves = [];
      context.moves = context.moves.filter(function (m) {
        return !predicate(m);
      });
    },
    setEnd: function (winner, reason) {
      if (winner !== 'w' && winner !== 'b' && winner !== null) return;
      state.status = winner ? 'rule-end' : 'draw';
      state.winner = winner;
      state.reason = reason
        ? String(reason).slice(0, 240)
        : 'Fin de partie déclenchée par une règle.';
    },
    clone: function (value) {
      return JSON.parse(JSON.stringify(value));
    },
    log: function (message) {
      if (!Array.isArray(context.logs)) context.logs = [];
      if (context.logs.length < 50) {
        context.logs.push(String(message).slice(0, 300));
      }
    },
    pieceName: function (p) {
      if (!p) return 'vide';
      return {
        p: 'pion',
        n: 'cavalier',
        b: 'fou',
        r: 'tour',
        q: 'dame',
        k: 'roi'
      }[p.type] || 'inconnue';
    }
  });
`;

function buildSource(code) {
  return `(function () {\n"use strict";\n${API_SOURCE}\nvar __fn = function (state, context) {\n"use strict";\n${code}\n};\n__ruleResult = __fn(state, context);\n})();`;
}

/**
 * Compile (et met en cache) le code d'une règle.
 * @param {string} rawCode
 * @returns {{ok: true, script: vm.Script, code: string} | {ok: false, error: string}}
 */
function compileRule(rawCode) {
  const code = extractCode(rawCode);
  const safety = checkCodeSafety(code);
  if (!safety.ok) return safety;

  const cached = scriptCache.get(code);
  if (cached) return { ok: true, script: cached, code };

  try {
    const script = new vm.Script(buildSource(code), {
      filename: 'regle-generee.js',
    });
    if (scriptCache.size >= MAX_CACHE_SIZE) {
      const oldest = scriptCache.keys().next().value;
      scriptCache.delete(oldest);
    }
    scriptCache.set(code, script);
    return { ok: true, script, code };
  } catch (error) {
    return {
      ok: false,
      error: `Erreur de syntaxe JavaScript : ${error.message}`,
    };
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBoardIndex(value) {
  return Number.isInteger(value) && value >= 0 && value < 64;
}

/**
 * Valide la structure complète de l'état après une règle.
 * Les règles peuvent modifier le plateau et state.custom, mais pas le reste
 * de l'état, sinon le moteur ou la diffusion aux clients pourrait casser.
 * @param {any} state
 * @returns {boolean}
 */
function isValidStateShape(state) {
  if (!isPlainObject(state)) return false;
  if (!Array.isArray(state.board) || state.board.length !== 64) return false;
  if (state.turn !== 'w' && state.turn !== 'b') return false;
  if (!VALID_STATUSES.has(state.status)) return false;
  if (state.winner !== null && state.winner !== 'w' && state.winner !== 'b') {
    return false;
  }
  if (typeof state.reason !== 'string') return false;
  if (!isPlainObject(state.custom)) return false;
  if (!Array.isArray(state.history) || !Array.isArray(state.captured)) {
    return false;
  }
  if (!Array.isArray(state.rules)) return false;
  if (state.lastMove !== null && !isPlainObject(state.lastMove)) return false;
  if (state.check !== null && !isBoardIndex(state.check)) return false;
  if (state.enPassant !== null && !isBoardIndex(state.enPassant)) {
    return false;
  }
  if (!Number.isInteger(state.halfmove) || state.halfmove < 0) return false;
  if (!Number.isInteger(state.fullmove) || state.fullmove < 0) return false;
  if (!Number.isInteger(state.turnNumber) || state.turnNumber < 0) return false;
  if (typeof state.rulePhase !== 'boolean') return false;
  if (!isPlainObject(state.castling)) return false;
  for (const color of ['w', 'b']) {
    const rights = state.castling[color];
    if (!isPlainObject(rights)) return false;
    if (typeof rights.k !== 'boolean' || typeof rights.q !== 'boolean') {
      return false;
    }
  }

  const types = new Set(['p', 'n', 'b', 'r', 'q', 'k']);
  let whiteKings = 0;
  let blackKings = 0;
  for (const cell of state.board) {
    if (cell === null) continue;
    if (!isPlainObject(cell)) return false;
    if (!types.has(cell.type)) return false;
    if (cell.color !== 'w' && cell.color !== 'b') return false;
    if (cell.type === 'k') {
      if (cell.color === 'w') whiteKings += 1;
      else blackKings += 1;
    }
  }
  return whiteKings === 1 && blackKings === 1;
}

/**
 * Vérifie les champs que les règles n'ont pas le droit de modifier et les
 * seules transitions d'état autorisées (fin de partie via api.setEnd).
 * @param {object} initial
 * @param {object} next
 * @returns {null | string}
 */
function validateStateTransition(initial, next) {
  for (const field of IMMUTABLE_STATE_FIELDS) {
    if (JSON.stringify(initial[field]) !== JSON.stringify(next[field])) {
      return `Le code a modifié un champ protégé de l'état (${field}).`;
    }
  }

  if (next.status === initial.status) {
    if (JSON.stringify(initial.winner) !== JSON.stringify(next.winner)) {
      return 'Le code a modifié le vainqueur sans terminer la partie.';
    }
    if (initial.reason !== next.reason) {
      return 'Le code a modifié la raison de fin sans terminer la partie.';
    }
    return null;
  }

  if (initial.status !== 'playing') {
    return "Le code a tenté de modifier l'état d'une partie déjà terminée.";
  }
  if (next.status === 'rule-end' && (next.winner === 'w' || next.winner === 'b')) {
    // Fin déclarée par une règle, avec un vainqueur.
  } else if (next.status === 'draw' && next.winner === null) {
    // Nul déclaré par une règle.
  } else {
    return "Le code a tenté de changer le statut de la partie sans utiliser api.setEnd.";
  }
  if (!next.reason.trim()) {
    return 'api.setEnd doit fournir une raison de fin non vide.';
  }
  return null;
}

/**
 * Exécute le code d'une règle dans un contexte vm neuf.
 *
 * @param {string} rawCode
 * @param {object} state État sérialisable (cloné avant injection)
 * @param {object} context Contexte du hook (cloné avant injection)
 * @returns {{ok: true, state: object, context: object, result: any, logs: string[]}
 *          | {ok: false, error: string}}
 */
function executeRule(rawCode, state, context) {
  const compiled = compileRule(rawCode);
  if (!compiled.ok) return compiled;

  const sandbox = {
    state: JSON.parse(JSON.stringify(state)),
    context: JSON.parse(JSON.stringify(context || {})),
    __ruleResult: null,
  };
  const initialState = JSON.parse(JSON.stringify(sandbox.state));

  try {
    const vmContext = vm.createContext(sandbox, {
      name: 'regle-echecs',
      codeGeneration: { strings: false, wasm: false },
    });

    // Retire les globaux permettant des effets de bord ou du non-déterminisme.
    vm.runInContext(
      `delete globalThis.Promise;
       delete globalThis.Date;
       delete globalThis.WeakRef;
       delete globalThis.FinalizationRegistry;
       delete globalThis.SharedArrayBuffer;
       delete globalThis.Atomics;
       delete globalThis.WebAssembly;`,
      vmContext,
      { timeout: TIMEOUT_MS }
    );

    compiled.script.runInContext(vmContext, { timeout: TIMEOUT_MS });

    // Sérialisation défensive : garantit que rien d'exotique ne sort du vm.
    const cleanState = JSON.parse(JSON.stringify(sandbox.state));
    const cleanContext = JSON.parse(JSON.stringify(sandbox.context));
    let cleanResult = null;
    if (sandbox.__ruleResult !== undefined) {
      cleanResult = JSON.parse(JSON.stringify(sandbox.__ruleResult));
    }

    if (!isValidStateShape(cleanState)) {
      return {
        ok: false,
        error:
          "Le code a corrompu l'état du plateau (board, turn, pièces ou métadonnées invalides).",
      };
    }

    const transitionError = validateStateTransition(initialState, cleanState);
    if (transitionError) {
      return { ok: false, error: transitionError };
    }

    return {
      ok: true,
      state: cleanState,
      context: cleanContext,
      result: cleanResult,
      logs: Array.isArray(cleanContext.logs) ? cleanContext.logs : [],
    };
  } catch (error) {
    const isTimeout =
      error && (error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ||
        /timed out/i.test(error.message || ''));
    return {
      ok: false,
      error: isTimeout
        ? `Délai d'exécution dépassé (${TIMEOUT_MS} ms).`
        : `Exception JavaScript : ${error.message || String(error)}`,
    };
  }
}

module.exports = {
  TIMEOUT_MS,
  MAX_CODE_LENGTH,
  extractCode,
  checkCodeSafety,
  compileRule,
  executeRule,
  isValidStateShape,
  validateStateTransition,
  API_SOURCE,
};
