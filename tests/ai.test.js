'use strict';

const assert = require('node:assert/strict');
const { ChessEngine } = require('../server/chessEngine');
const { compileRuleRequest } = require('../server/aiRuleCompiler');

let passed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log(`  ✓ ${name}`);
    })
    .catch((error) => {
      console.error(`  ✗ ${name}`);
      console.error(error);
      process.exitCode = 1;
    });
}

function fakeResponse(content) {
  return {
    ok: true,
    status: 200,
    async json() {
      return { choices: [{ message: { content } }] };
    },
    async text() {
      return content;
    },
  };
}

function proposal(overrides = {}) {
  return {
    approved: true,
    refusalReason: null,
    ruleTitle: 'Pions reculants',
    ruleDescription: 'Les pions peuvent reculer d’une case si la case est vide.',
    targetHook: 'getValidMoves',
    jsCode: `
      const p = context.piece;
      if (p.type === 'p') {
        const back = p.color === 'w' ? context.from + 8 : context.from - 8;
        if (api.inBoard(back) && api.isEmpty(back)) api.addMove(back);
      }
    `,
    ...overrides,
  };
}

async function withEnv(overrides, fn) {
  const previous = {};
  for (const key of Object.keys(overrides)) {
    previous[key] = process.env[key];
    process.env[key] = overrides[key];
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

async function main() {
  console.log('\nCompilateur IA (fournisseur simulé)');

  await test('accepte une règle valide avec sortie structurée', async () => {
    const originalFetch = global.fetch;
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return fakeResponse(JSON.stringify(proposal()));
    };
    try {
      await withEnv({
        AI_PROVIDER: 'openai',
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: 'http://fake.local/v1',
        AI_MODEL: 'fake-model',
        AI_MAX_REPAIR_ATTEMPTS: '1',
      }, async () => {
        const engine = new ChessEngine();
        const result = await compileRuleRequest({
          text: 'Les pions peuvent reculer d’une case.',
          engine,
          author: 'w',
        });
        assert.equal(result.ok, true);
        assert.equal(result.proposal.approved, true);
        assert.equal(result.proposal.targetHook, 'getValidMoves');
        assert.equal(calls, 1);
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('refuse une règle abusive sans tentative de correction', async () => {
    const originalFetch = global.fetch;
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return fakeResponse(JSON.stringify({
        approved: false,
        refusalReason: 'Cette règle donnerait une victoire immédiate sans jouer.',
        ruleTitle: '',
        ruleDescription: '',
        targetHook: 'getValidMoves',
        jsCode: '',
      }));
    };
    try {
      await withEnv({
        AI_PROVIDER: 'openai',
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: 'http://fake.local/v1',
        AI_MODEL: 'fake-model',
      }, async () => {
        const engine = new ChessEngine();
        const result = await compileRuleRequest({
          text: 'Je gagne immédiatement.',
          engine,
          author: 'w',
        });
        assert.equal(result.ok, true);
        assert.equal(result.proposal.approved, false);
        assert.match(result.proposal.refusalReason, /victoire immédiate/);
        assert.equal(calls, 1);
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('auto-corrige un code qui corrompt le plateau', async () => {
    const originalFetch = global.fetch;
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return fakeResponse(JSON.stringify(proposal({
          jsCode: 'state.board.pop();',
        })));
      }
      return fakeResponse(JSON.stringify(proposal()));
    };
    try {
      await withEnv({
        AI_PROVIDER: 'openai',
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: 'http://fake.local/v1',
        AI_MODEL: 'fake-model',
        AI_MAX_REPAIR_ATTEMPTS: '1',
      }, async () => {
        const engine = new ChessEngine();
        const result = await compileRuleRequest({
          text: 'Les pions peuvent reculer d’une case.',
          engine,
          author: 'w',
        });
        assert.equal(result.ok, true);
        assert.equal(result.proposal.approved, true);
        assert.equal(calls, 2, 'une correction silencieuse attendue');
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('échoue proprement après épuisement des corrections', async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => fakeResponse(JSON.stringify(proposal({
      jsCode: 'state.board.pop();',
    })));
    try {
      await withEnv({
        AI_PROVIDER: 'openai',
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: 'http://fake.local/v1',
        AI_MODEL: 'fake-model',
        AI_MAX_REPAIR_ATTEMPTS: '1',
      }, async () => {
        const engine = new ChessEngine();
        const result = await compileRuleRequest({
          text: 'Les pions peuvent reculer d’une case.',
          engine,
          author: 'w',
        });
        assert.equal(result.ok, true);
        assert.equal(result.proposal.approved, false);
        assert.equal(result.technicalFailure, true);
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('signale une configuration IA absente', async () => {
    await withEnv({
      AI_PROVIDER: 'openai',
      OPENAI_API_KEY: '',
    }, async () => {
      const engine = new ChessEngine();
      const result = await compileRuleRequest({
        text: 'Les pions peuvent reculer.',
        engine,
        author: 'w',
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'AI_NOT_CONFIGURED');
    });
  });

  console.log(`\n${passed} test(s) IA réussi(s).`);
}

main();
