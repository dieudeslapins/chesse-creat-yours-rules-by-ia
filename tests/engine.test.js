'use strict';

const assert = require('node:assert/strict');
const {
  ChessEngine,
  createInitialState,
  deepClone,
  applyMoveRaw,
} = require('../server/chessEngine');
const { executeRule } = require('../server/sandbox');
const {
  normalizeProposal,
  parseModelJson,
} = require('../server/aiRuleCompiler');

let passed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

function perft(engine, depth) {
  if (depth === 0) return 1;
  let nodes = 0;
  const state = engine.state;
  for (let index = 0; index < 64; index += 1) {
    const piece = state.board[index];
    if (!piece || piece.color !== state.turn) continue;
    for (const move of engine.baseLegalMovesFrom(index)) {
      const simulation = deepClone(state);
      applyMoveRaw(simulation, move);
      simulation.turn = state.turn === 'w' ? 'b' : 'w';
      nodes += perft(new ChessEngine(simulation), depth - 1);
    }
  }
  return nodes;
}

function bareState() {
  const state = createInitialState();
  state.board.fill(null);
  state.castling = { w: { k: false, q: false }, b: { k: false, q: false } };
  state.enPassant = null;
  state.status = 'playing';
  state.rulePhase = false;
  state.rules = [];
  state.history = [];
  state.captured = [];
  state.turn = 'w';
  return state;
}

console.log('\nMoteur de base');

test('position initiale : 20 coups, perft(2) = 400', () => {
  const engine = new ChessEngine();
  assert.equal(engine.allLegalMoves().length, 20);
  assert.equal(perft(engine, 2), 400);
});

test('échec et mat du berger détecté', () => {
  const fresh = new ChessEngine();
  const sequence = [
    [52, 36], [12, 28], [61, 34], [1, 18], [59, 31], [6, 21], [31, 13],
  ];
  for (const [from, to] of sequence) {
    fresh.state.rulePhase = false;
    const result = fresh.makeMove(from, to);
    assert.equal(result.ok, true, result.error);
  }
  assert.equal(fresh.state.status, 'checkmate');
  assert.equal(fresh.state.winner, 'w');
});

test('roque blanc généré puis exécuté', () => {
  const state = bareState();
  state.board[60] = { type: 'k', color: 'w' };
  state.board[63] = { type: 'r', color: 'w' };
  state.board[4] = { type: 'k', color: 'b' };
  state.castling.w.k = true;
  const engine = new ChessEngine(state);
  const moves = engine.getLegalMoves(60);
  assert.ok(moves.some((move) => move.castle === 'k'));
  const result = engine.makeMove(60, 62);
  assert.equal(result.ok, true, result.error);
  assert.equal(engine.state.board[62].type, 'k');
  assert.equal(engine.state.board[61].type, 'r');
});

console.log('\nHooks et règles');

test('getValidMoves : un pion peut reculer', () => {
  const state = bareState();
  state.board[56] = { type: 'k', color: 'w' };
  state.board[7] = { type: 'k', color: 'b' };
  state.board[35] = { type: 'p', color: 'w' }; // d4
  const engine = new ChessEngine(state);
  const jsCode = `
    if (context.piece.type === 'p') {
      const back = context.piece.color === 'w' ? context.from + 8 : context.from - 8;
      if (api.inBoard(back) && api.isEmpty(back)) api.addMove(back);
    }
  `;
  engine.addRule({
    id: 'back-pawn',
    title: 'Pions reculants',
    description: 'Les pions peuvent reculer d’une case.',
    targetHook: 'getValidMoves',
    jsCode,
    author: 'w',
    turnNumber: 1,
  });
  const moves = engine.getLegalMoves(35);
  assert.ok(moves.some((move) => move.to === 43), 'recul d4→d3 attendu');
  assert.ok(moves.some((move) => move.to === 27), 'avance d4→d5 toujours attendue');
});

test('getValidMoves : un cavalier n’est plus prenable par un fou', () => {
  const state = bareState();
  state.board[60] = { type: 'k', color: 'w' };
  state.board[58] = { type: 'b', color: 'w' }; // c1
  state.board[44] = { type: 'n', color: 'b' }; // e3
  state.board[4] = { type: 'k', color: 'b' };
  const engine = new ChessEngine(state);
  engine.addRule({
    id: 'no-bishop-knight',
    title: 'Cavaliers protégés',
    description: 'Les fous ne peuvent pas prendre les cavaliers.',
    targetHook: 'getValidMoves',
    jsCode: `
      if (context.piece.type !== 'b') return;
      api.removeMoves(function (m) {
        const target = api.pieceAt(m.to);
        return !!target && target.type === 'n' && target.color !== context.piece.color;
      });
    `,
    author: 'b',
    turnNumber: 1,
  });
  const moves = engine.getLegalMoves(58);
  assert.ok(!moves.some((move) => move.to === 44), 'prise du cavalier interdite');
  assert.ok(moves.some((move) => move.to === 49), 'les autres coups du fou restent');
});

test('onCapture : explosion des pièces adverses adjacentes', () => {
  const state = bareState();
  state.board[56] = { type: 'k', color: 'w' };
  state.board[7] = { type: 'k', color: 'b' };
  state.board[36] = { type: 'r', color: 'w' }; // e4
  state.board[28] = { type: 'p', color: 'b' }; // e5 (cible)
  state.board[27] = { type: 'p', color: 'b' }; // d5
  state.board[29] = { type: 'p', color: 'b' }; // f5
  state.board[20] = { type: 'p', color: 'b' }; // e6
  const engine = new ChessEngine(state);
  engine.addRule({
    id: 'explosion',
    title: 'Explosion',
    description: 'Toute pièce adverse adjacente à une prise explose.',
    targetHook: 'onCapture',
    jsCode: `
      for (const i of api.adjacent8(context.to)) {
        const p = state.board[i];
        if (p && p.color !== context.attacker.color && p.type !== 'k') state.board[i] = null;
      }
    `,
    author: 'w',
    turnNumber: 1,
  });
  const result = engine.makeMove(36, 28);
  assert.equal(result.ok, true, result.error);
  assert.equal(engine.state.board[28].type, 'r');
  assert.equal(engine.state.board[27], null);
  assert.equal(engine.state.board[29], null);
  assert.equal(engine.state.board[20], null);
  assert.equal(engine.state.board[7].type, 'k', 'le roi noir est épargné');
});

test('checkWinCondition : pion arrivé au bout = victoire', () => {
  const state = bareState();
  state.board[56] = { type: 'k', color: 'w' };
  state.board[23] = { type: 'k', color: 'b' }; // h6
  state.board[8] = { type: 'p', color: 'w' }; // a7
  const engine = new ChessEngine(state);
  engine.addRule({
    id: 'pawn-win',
    title: 'Pion triomphant',
    description: 'Un pion qui atteint la dernière rangée gagne la partie.',
    targetHook: 'checkWinCondition',
    jsCode: `
      const lm = context.lastMove;
      if (!lm || !lm.piece || lm.piece.type !== 'p') return null;
      const row = Math.floor(lm.to / 8);
      if (row === 0 || row === 7) {
        return { over: true, winner: lm.piece.color, reason: 'Un pion a atteint la dernière rangée.' };
      }
      return null;
    `,
    author: 'w',
    turnNumber: 1,
  });
  const result = engine.makeMove(8, 0, 'q');
  assert.equal(result.ok, true, result.error);
  assert.equal(engine.state.status, 'rule-end');
  assert.equal(engine.state.winner, 'w');
});

test('testRule accepte une règle saine et refuse une corruption d’état', () => {
  const state = bareState();
  state.board[56] = { type: 'k', color: 'w' };
  state.board[7] = { type: 'k', color: 'b' };
  state.board[35] = { type: 'p', color: 'w' };
  const engine = new ChessEngine(state);

  const good = engine.testRule({
    title: 'Bon',
    targetHook: 'getValidMoves',
    jsCode: "if (context.piece.type === 'p') api.addMove(context.from + 8);",
  });
  assert.equal(good.ok, true, good.error);

  const bad = engine.testRule({
    title: 'Mauvais',
    targetHook: 'getValidMoves',
    jsCode: 'state.board.pop();',
  });
  assert.equal(bad.ok, false);
});

test('getValidMoves : un coup ajouté ne peut pas laisser le roi en échec', () => {
  const state = bareState();
  state.board[60] = { type: 'k', color: 'w' }; // e1
  state.board[0] = { type: 'k', color: 'b' };  // a8
  state.board[52] = { type: 'p', color: 'w' }; // e2
  state.board[4] = { type: 'r', color: 'b' };  // e8
  const engine = new ChessEngine(state);
  engine.addRule({
    id: 'side-pawn',
    title: 'Pion latéral',
    description: 'Le pion peut aussi avancer en diagonale sur une case vide.',
    targetHook: 'getValidMoves',
    jsCode: "if (context.piece.type === 'p') api.addMove(context.from - 9);",
    author: 'w',
    turnNumber: 1,
  });
  const moves = engine.getLegalMoves(52);
  assert.ok(moves.some((move) => move.to === 44), 'e3 reste légal');
  assert.ok(!moves.some((move) => move.to === 43), 'd3 exposerait le roi');
});

test('getValidMoves : les effets de bord sur l’état sont refusés', () => {
  const state = bareState();
  state.board[56] = { type: 'k', color: 'w' };
  state.board[7] = { type: 'k', color: 'b' };
  state.board[35] = { type: 'p', color: 'w' };
  const engine = new ChessEngine(state);
  const bad = engine.testRule({
    title: 'Effet de bord',
    targetHook: 'getValidMoves',
    jsCode: "state.custom.foo = 'bar'; api.addMove(context.from + 8);",
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /getValidMoves|plateau|état/i);
});

test('le bac à sable protège les métadonnées et autorise api.setEnd', () => {
  const state = bareState();
  state.board[56] = { type: 'k', color: 'w' };
  state.board[7] = { type: 'k', color: 'b' };
  state.castling.w.k = true;

  const metadata = executeRule('state.castling.w.k = false;', state, {});
  assert.equal(metadata.ok, false);
  assert.match(metadata.error, /protégé|castling/i);

  const directStatus = executeRule("state.status = 'rule-end';", state, {});
  assert.equal(directStatus.ok, false);

  const ended = executeRule("api.setEnd('w', 'Victoire de test.');", state, {});
  assert.equal(ended.ok, true, ended.error);
  assert.equal(ended.state.status, 'rule-end');
  assert.equal(ended.state.winner, 'w');
  assert.equal(ended.state.reason, 'Victoire de test.');
});

console.log('\nBac à sable');

test('timeout et code interdit sont rejetés', () => {
  const state = bareState();
  state.board[56] = { type: 'k', color: 'w' };
  state.board[7] = { type: 'k', color: 'b' };
  const loop = executeRule('while (true) {}', state, {});
  assert.equal(loop.ok, false);
  assert.match(loop.error, /interdite|Délai/i);
});

test('isolation : require et process inaccessibles', () => {
  const state = bareState();
  state.board[56] = { type: 'k', color: 'w' };
  state.board[7] = { type: 'k', color: 'b' };
  const req = executeRule('return typeof require;', state, {});
  assert.equal(req.ok, true);
  assert.equal(req.result, 'undefined');
  const proc = executeRule('return typeof process;', state, {});
  assert.equal(proc.ok, false);
  assert.match(proc.error, /interdite/i);
});

console.log('\nValidation des sorties IA');

test('parseModelJson tolère les clôtures Markdown', () => {
  const parsed = parseModelJson('```json\n{"approved": false}\n```');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.approved, false);
});

test('normalizeProposal refuse un hook inconnu', () => {
  const result = normalizeProposal({
    approved: true,
    refusalReason: null,
    ruleTitle: 'X',
    ruleDescription: 'Y',
    targetHook: 'onEverything',
    jsCode: 'return 1;',
  });
  assert.equal(result.ok, false);
});

test('normalizeProposal accepte une règle complète', () => {
  const result = normalizeProposal({
    approved: true,
    refusalReason: null,
    ruleTitle: 'Pions reculants',
    ruleDescription: 'Les pions peuvent reculer d’une case.',
    targetHook: 'getValidMoves',
    jsCode: 'api.addMove(context.from + 8);',
  });
  assert.equal(result.ok, true);
  assert.equal(result.proposal.approved, true);
});

console.log(`\n${passed} test(s) réussi(s).`);
if (process.exitCode) {
  console.error('Certains tests ont échoué.');
}
