'use strict';

/**
 * aiRuleCompiler.js
 * ----------------------------------------------------------------------------
 * Arbitre et compilateur de règles.
 *
 * Envoie la règle libre du joueur à un LLM (OpenAI ou Ollama) avec un schéma
 * JSON strict, valide la réponse, puis teste le code généré dans le bac à
 * sable sur une copie de la partie. Une tentative de correction silencieuse
 * est effectuée en cas d'erreur technique.
 */

const { HOOKS, toAsciiBoard, toFen, indexToSquare } = require('./chessEngine');
const { compileRule, checkCodeSafety, extractCode } = require('./sandbox');

const RULE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    approved: {
      type: 'boolean',
      description: 'true si la règle est acceptée, false sinon.',
    },
    refusalReason: {
      type: ['string', 'null'],
      description: 'Explication naturelle et pédagogique si refusée, sinon null.',
    },
    ruleTitle: {
      type: 'string',
      description: 'Titre court et officiel de la règle (maximum 80 caractères).',
    },
    ruleDescription: {
      type: 'string',
      description: 'Formulation claire, complète et sans ambiguïté de la règle.',
    },
    targetHook: {
      type: 'string',
      enum: HOOKS,
      description: 'Hook du moteur ciblé par la règle.',
    },
    jsCode: {
      type: 'string',
      description:
        "Code JavaScript pur du corps de la fonction (state, context) { ... }. Chaîne vide si la règle est refusée.",
    },
  },
  required: [
    'approved',
    'refusalReason',
    'ruleTitle',
    'ruleDescription',
    'targetHook',
    'jsCode',
  ],
};

const SYSTEM_PROMPT = `Tu es l'ARBITRE ET COMPILATEUR DE RÈGLES officiel de « Règles Vivantes », un jeu d'échecs multijoueur en réseau local. Les deux joueurs jouent aux échecs standard, mais à chaque tour le joueur actif peut ajouter UNE nouvelle règle libre en français. Ta mission est de transformerce texte en une règle exécutable, équitable et sans ambiguïté.

Tu réponds TOUJOURS avec un unique objet JSON conforme au schéma imposé. Aucun texte hors JSON.

============================================================
1. GARDE-FOUS D'ÉQUITÉ (ARBITRAGE)
============================================================
Tu es un arbitre juste, pas le complice du joueur qui propose. Tu REFUSES :
- une victoire immédiate sans jouer (« je gagne », « l'adversaire perd », « mat automatique ») ;
- la suppression totale ou massive des pièces adverses, du roi, ou du plateau ;
- la suppression / capture automatique du roi adverse ;
- l'immobilisation permanente de l'adversaire ou la suppression de tous ses coups ;
- un nombre illimité de coups, de tours ou de règles par tour ;
- le changement permanent du tour de jeu, du camp du joueur, ou de la couleur des pièces ;
- la modification des règles du serveur, de l'IA, des sockets, des fichiers ou du code ;
- une règle qui déclenche une fin de partie immédiatement au moment où elle est ajoutée ;
- une règle impossible à comprendre ou trop ambiguë (demande alors une reformulation) ;
- une règle qui nécessite plusieurs hooks incompatibles sans pouvoir être simplifiée proprement.

Tu ACCEPTES les règles créatives, fortes ou asymétriques tant qu'elles restent jouables et que la victoire doit être gagnée sur le plateau. Une règle qui avantage son auteur est autorisée ; une règle qui casse la partie ne l'est pas. En cas de doute sérieux, refuse avec une explication claire et propose implicitement au joueur de reformuler.

Si tu refuses : approved=false, refusalReason contient une explication naturelle en français (2 à 4 phrases), ruleTitle="", ruleDescription="", targetHook="getValidMoves", jsCode="".
Si tu acceptes : approved=true, refusalReason=null.

============================================================
2. FORMAT DE L'ÉTAT
============================================================
state = {
  board: Array(64),            // index 0 = a8, index 7 = h8, index 56 = a1, index 63 = h1
  turn: 'w' | 'b',
  castling: { w:{k,q}, b:{k,q} },
  enPassant: number | null,    // case cible de la prise en passant
  halfmove, fullmove, turnNumber,
  status: 'playing' | ...,
  winner: 'w' | 'b' | null,
  reason: string,
  check: number | null,        // index du roi en échec, sinon null
  custom: object,              // mémoire libre persistante pour les règles
  history: Array,              // coups joués, avec san, from, to, piece, captured
  captured: Array,
  lastMove: object | null,
  rules: Array                 // règles actives (métadonnées)
}
Pièce = { type: 'p'|'n'|'b'|'r'|'q'|'k', color: 'w'|'b' }.
Coordonnées : index = (8 - rang) * 8 + (fichier 0..7). Exemples : e4=36, e5=28, e1=60, e8=4, a1=56, h8=7.
Ligne 0 = rangée 8 (haut), ligne 7 = rangée 1 (bas).

============================================================
3. API DISPONIBLE DANS LE CODE
============================================================
Le code reçoit deux paramètres : state et context. Il dispose aussi de l'objet api (déjà déclaré, ne le redéclare pas) :
- api.inBoard(i)
- api.pieceAt(i) -> pièce | null
- api.colorAt(i) -> 'w'|'b'|null
- api.isEmpty(i) -> boolean
- api.enemyAt(i, color) -> boolean
- api.squareToIndex('e4') -> 36 ; api.indexToSquare(36) -> 'e4'
- api.fileOf(i) -> 0..7 ; api.rowOf(i) -> 0..7 (0 = rangée 8) ; api.rankOf(i) -> 1..8
- api.adjacent8(i) -> tableau des 8 cases voisines
- api.pathBetween(a, b) -> cases intermédiaires si a et b sont alignés, sinon []
- api.piecesOf(color) -> [{index, piece}, ...]
- api.kingSquare(color) -> index ou -1
- api.opposite('w') -> 'b'
- api.addMove(to, extra?) -> ajoute un coup depuis context.from (getValidMoves uniquement)
- api.removeMoves(predicate) -> retire les coups dont predicate(move) est vrai
- api.setEnd(winner, reason) -> termine la partie ('w', 'b' ou null pour nul)
- api.clone(value), api.log(message), api.pieceName(piece)
Les coups sont des objets { from, to, capture?, promotion?, castle?, enPassant? }.

IMPORTANT : le code est exécuté dans un bac à sable, sans require, process, réseau, Date, hasard, async, await, import, eval, Function, ni accès au serveur. Il doit être déterministe et court (< 4000 caractères). N'utilise pas de boucle infinie.

============================================================
4. CONTRAT DES HOOKS
============================================================
A. getValidMoves(state, context)
   context = { from, piece, moves, turn }.
   moves contient les coups LÉGAUX de base de cette pièce.
   Tu peux retirer des coups avec api.removeMoves(fn) et en ajouter avec api.addMove(to, extra).
   Tu ne dois PAS modifier state.board ni state.turn dans ce hook. Ce hook est appelé très souvent (aperçu, tests, mat) : il doit être sans effet de bord sur le plateau.
   C'est le hook à privilégier pour : mouvements modifiés, pièces qui ne peuvent plus être prises par tel type, cases interdites, sauts, téléportations conditionnelles, blocages de lignes.

B. onTurnStart(state, context)
   context = { turn, turnNumber }. Appelé au début du tour du joueur turn.
   Peut modifier state.board, state.custom, ou terminer via api.setEnd. Ne change pas state.turn.

C. onMoveExecute(state, context)
   context = { move, piece, captured, turn }. Appelé APRÈS le déplacement de base (le plateau est déjà à jour).
   Peut transformer une pièce, téléporter, créer un effet de zone, écrire dans state.custom. Ne change pas state.turn.

D. onCapture(state, context)
   context = { move, attacker, victim, from, to, victimSquare, turn }. Appelé APRÈS la prise (la victime a déjà été retirée).
   Peut ressusciter la victime sur une case vide (state.board[i] = victim), déclencher une explosion, voler une pièce, etc. Ne supprime jamais un roi. Ne change pas state.turn.

E. onTurnEnd(state, context)
   context = { turn, turnNumber }. Appelé à la fin du tour, avant le changement de camp. Effets différés, nettoyage de state.custom.

F. checkWinCondition(state, context)
   context = { turn, lastMove, check }. Appelé après chaque coup, après le changement de tour.
   Retourne null si aucune condition spéciale, ou un objet :
   { over: true, winner: 'w'|'b'|null, reason: 'explication courte' }.
   Ne modifie pas le plateau. Une condition de victoire doit exiger un vrai accomplissement sur le plateau (ex. amener une pièce sur une case, capturer une pièce précise), jamais une victoire automatique.

============================================================
5. RÈGLES DE RÉDACTION
============================================================
- Une seule règle cohérente par proposition.
- La description doit couvrir tous les cas particuliers importants et correspondre exactement au code.
- Si la règle est déjà couverte par une règle active, refuse en le signalant.
- Si la règle est valide mais impossible à coder avec l'API, refuse proprement.
- Le code doit rester lisible, commenté si utile, et ne pas dépasser 4000 caractères.
- Ne jamais utiliser state.rules ou state.turnNumber pour tricher, ni modifier state.status directement : utilise api.setEnd.
- Ne jamais supprimer les deux rois. Une règle qui supprime un roi est refusée.
- Pour « les X ne peuvent plus être pris par les Y », utilise getValidMoves et retire les coups de Y qui capturent X.
- Pour un mur sur une case, utilise getValidMoves : retire les coups qui atterrissent sur la case et, pour les pièces glissantes, ceux qui la traversent avec api.pathBetween.

============================================================
6. EXEMPLES VALIDES
============================================================
Exemple 1 — « Les pions peuvent reculer d'une case » :
targetHook: "getValidMoves"
jsCode:
const p = context.piece;
if (p.type === 'p') {
  const back = p.color === 'w' ? context.from + 8 : context.from - 8;
  if (api.inBoard(back) && api.isEmpty(back)) api.addMove(back);
}

Exemple 2 — « Les cavaliers ne peuvent plus être pris par les fous » :
targetHook: "getValidMoves"
jsCode:
if (context.piece.type !== 'b') return;
api.removeMoves(function (m) {
  const target = api.pieceAt(m.to);
  return !!target && target.type === 'n' && target.color !== context.piece.color;
});

Exemple 3 — « La case e4 devient un mur infranchissable » :
targetHook: "getValidMoves"
jsCode:
const wall = api.squareToIndex('e4');
api.removeMoves(function (m) {
  if (m.to === wall) return true;
  return api.pathBetween(m.from, m.to).indexOf(wall) !== -1;
});

Exemple 4 — « Quand une pièce est prise, les pièces adverses adjacentes explosent (sauf les rois) » :
targetHook: "onCapture"
jsCode:
for (const i of api.adjacent8(context.to)) {
  const p = state.board[i];
  if (p && p.color !== context.attacker.color && p.type !== 'k') {
    state.board[i] = null;
  }
}

Exemple 5 — « Un pion qui atteint la rangée 8 est promu dame et offre immédiatement la victoire » :
targetHook: "checkWinCondition"
jsCode:
const lm = context.lastMove;
if (!lm || !lm.piece || lm.piece.type !== 'p') return null;
const row = Math.floor(lm.to / 8);
if (row === 0) return { over: true, winner: lm.piece.color, reason: 'Un pion a atteint la dernière rangée.' };
if (row === 7) return { over: true, winner: lm.piece.color, reason: 'Un pion a atteint la dernière rangée.' };
return null;

============================================================
7. SORTIE
============================================================
Réponds exclusivement avec le JSON du schéma. Pour une acceptation, jsCode doit être le corps d'une fonction, sans les accolades extérieures, sans balises Markdown. Pour un refus, jsCode="".
`;

function getAiConfig() {
  const provider = String(process.env.AI_PROVIDER || 'openai').trim().toLowerCase();
  const isOllama = provider === 'ollama';
  let baseUrl = isOllama
    ? (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434')
    : (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1');

  baseUrl = baseUrl.trim().replace(/\/+$/, '');
  if (isOllama) baseUrl = baseUrl.replace(/\/v1$/i, '');

  const model = process.env.AI_MODEL || (isOllama ? 'llama3.1:8b' : 'gpt-4.1-mini');
  const apiKey = isOllama
    ? (process.env.OLLAMA_API_KEY || '')
    : (process.env.OPENAI_API_KEY || '');
  const timeoutMs = Number(process.env.AI_TIMEOUT_MS || 60000);
  const maxRepairAttempts = Number(process.env.AI_MAX_REPAIR_ATTEMPTS || 1);

  let configured = true;
  if (isOllama) {
    configured = Boolean(baseUrl);
  } else {
    configured = Boolean(apiKey) && apiKey !== 'sk-remplacez-moi';
  }

  return {
    provider: isOllama ? 'ollama' : 'openai',
    baseUrl,
    model,
    apiKey,
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 60000,
    maxRepairAttempts: Number.isFinite(maxRepairAttempts)
      ? Math.max(0, Math.min(3, maxRepairAttempts)) : 1,
    configured,
  };
}

function aiPublicInfo() {
  const config = getAiConfig();
  return {
    configured: config.configured,
    provider: config.provider,
    model: config.model,
  };
}

async function parseHttpError(response) {
  let body = '';
  try {
    body = await response.text();
  } catch {
    body = '';
  }
  const summary = body.replace(/\s+/g, ' ').slice(0, 500);
  return `Erreur HTTP ${response.status} du fournisseur LLM${summary ? ` : ${summary}` : ''}`;
}

async function callOpenAiCompatible(messages, config) {
  const url = `${config.baseUrl}/chat/completions`;
  const payload = {
    model: config.model,
    temperature: 0.2,
    messages,
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'chess_rule_compilation',
        strict: true,
        schema: RULE_SCHEMA,
      },
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    let response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    // Compatibilité avec certains serveurs OpenAI-compatibles plus anciens.
    if (!response.ok && (response.status === 400 || response.status === 422)) {
      const firstError = await parseHttpError(response);
      payload.response_format = { type: 'json_object' };
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`${firstError} ; repli json_object : ${await parseHttpError(response)}`);
      }
    }

    if (!response.ok) throw new Error(await parseHttpError(response));
    const json = await response.json();
    const content = json && json.choices && json.choices[0] &&
      json.choices[0].message && json.choices[0].message.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('Réponse vide du fournisseur LLM.');
    }
    return content;
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`Délai dépassé (${config.timeoutMs} ms) lors de l'appel au LLM.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function callOllama(messages, config) {
  const url = `${config.baseUrl}/api/chat`;
  const payload = {
    model: config.model,
    stream: false,
    messages,
    format: RULE_SCHEMA,
    options: { temperature: 0.2 },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(await parseHttpError(response));
    const json = await response.json();
    const content = json && json.message && json.message.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('Réponse vide du fournisseur Ollama.');
    }
    return content;
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`Délai dépassé (${config.timeoutMs} ms) lors de l'appel à Ollama.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function callModel(messages, config) {
  return config.provider === 'ollama'
    ? callOllama(messages, config)
    : callOpenAiCompatible(messages, config);
}

function parseModelJson(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'La réponse du modèle n’est pas une chaîne.' };
  }
  let text = raw.replace(/^\uFEFF/, '').trim();
  const fence = text.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fence) text = fence[1].trim();

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    return { ok: false, error: 'Aucun objet JSON complet trouvé dans la réponse.' };
  }
  const candidate = text.slice(start, end + 1);
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch (error) {
    return {
      ok: false,
      error: `JSON invalide : ${error.message}`,
    };
  }
}

function emptyRefusal(reason) {
  return {
    approved: false,
    refusalReason: reason,
    ruleTitle: '',
    ruleDescription: '',
    targetHook: 'getValidMoves',
    jsCode: '',
  };
}

/**
 * Normalise et valide sémantiquement la réponse JSON du LLM.
 */
function normalizeProposal(value) {
  if (!value || typeof value !== 'object') {
    return { ok: false, error: 'La réponse JSON n’est pas un objet.' };
  }
  if (typeof value.approved !== 'boolean') {
    return { ok: false, error: 'Le champ "approved" doit être un booléen.' };
  }

  if (value.approved === false) {
    const reason = typeof value.refusalReason === 'string'
      ? value.refusalReason.trim() : '';
    if (!reason) {
      return {
        ok: false,
        error: 'Une règle refusée doit fournir un "refusalReason" non vide.',
      };
    }
    return {
      ok: true,
      proposal: emptyRefusal(reason.slice(0, 700)),
    };
  }

  if (!HOOKS.includes(value.targetHook)) {
    return { ok: false, error: `Hook cible invalide : ${value.targetHook}` };
  }
  const title = typeof value.ruleTitle === 'string'
    ? value.ruleTitle.trim().slice(0, 80) : '';
  if (!title) {
    return { ok: false, error: 'Le "ruleTitle" est vide.' };
  }
  const description = typeof value.ruleDescription === 'string'
    ? value.ruleDescription.trim().slice(0, 600) : '';
  if (!description) {
    return { ok: false, error: 'La "ruleDescription" est vide.' };
  }
  const code = extractCode(typeof value.jsCode === 'string' ? value.jsCode : '');
  if (!code) {
    return { ok: false, error: 'Le champ "jsCode" est vide.' };
  }
  const safety = checkCodeSafety(code);
  if (!safety.ok) {
    return { ok: false, error: safety.error };
  }
  const compilation = compileRule(code);
  if (!compilation.ok) {
    return { ok: false, error: compilation.error };
  }

  return {
    ok: true,
    proposal: {
      approved: true,
      refusalReason: null,
      ruleTitle: title,
      ruleDescription: description,
      targetHook: value.targetHook,
      jsCode: code,
    },
  };
}

function buildUserPrompt({ text, engine, author }) {
  const state = engine.getState();
  const activeRules = state.rules.length
    ? state.rules.map((rule, index) =>
      `${index + 1}. [${rule.author === 'w' ? 'Blancs' : 'Noirs'} · ${rule.targetHook}] « ${rule.title} » — ${rule.description}`
    ).join('\n')
    : 'Aucune règle personnalisée pour le moment.';

  const lastMove = state.lastMove
    ? `${state.lastMove.piece ? state.lastMove.piece.type : '?'} ${indexToSquare(state.lastMove.from)}→${indexToSquare(state.lastMove.to)}${state.lastMove.capture ? ' (prise)' : ''}`
    : 'aucun (début de partie)';

  return `PARTIE EN COURS
Tour n°${state.turnNumber} — trait aux ${state.turn === 'w' ? 'Blancs' : 'Noirs'}.
Le joueur qui propose cette règle est : ${author === 'w' ? 'Blancs' : 'Noirs'}.
FEN : ${toFen(state)}
Roi en échec : ${state.check === null ? 'non' : indexToSquare(state.check)}
Dernier coup : ${lastMove}
État personnalisé (state.custom) : ${JSON.stringify(state.custom)}

PLATEAU (majuscules = Blancs, minuscules = Noirs) :
${toAsciiBoard(state)}

RÈGLES ACTIVES :
${activeRules}

RÈGLE PROPOSÉE PAR LE JOUEUR (texte libre, à interpréter et compiler) :
"""
${text}
"""

Rappels :
- La nouvelle règle s'ajoute aux règles actives et s'exécute après elles pour le même hook.
- Elle doit être autonome et ne pas dépendre d'un futur état hypothétique.
- Elle ne doit jamais donner une victoire immédiate sans accomplissement sur le plateau.
- Si elle est acceptée, produis exactement le corps JavaScript du hook choisi.
`;
}

function correctionPrompt(error, attempt) {
  return `TON CODE A ÉCHOUÉ AU TEST TECHNIQUE (tentative de correction ${attempt}).

ERREUR EXACTE :
${error}

Corrige le problème et réponds à nouveau avec l'objet JSON complet, en respectant strictement le schéma.
Contraintes les plus souvent en cause :
- le code doit être un corps de fonction valide (pas de balises Markdown, pas d'accolades englobantes) ;
- getValidMoves doit seulement lire state et modifier context.moves via api.removeMoves / api.addMove ;
- il ne faut pas supprimer de roi, ni utiliser require/process/fetch/Date/Math.random ;
- les index de cases doivent être entre 0 et 63 ;
- checkWinCondition doit retourner null ou { over: true, winner: 'w'|'b'|null, reason: string } ;
- api.setEnd ne doit pas être utilisé pour une victoire immédiate sans condition de plateau.
Si la règle est impossible à coder correctement avec l'API, refuse-la avec une explication claire.`;
}

/**
 * Compile une règle libre pour le compte d'un joueur.
 *
 * @param {{text: string, engine: import('./chessEngine').ChessEngine, author: 'w'|'b'}} input
 * @returns {Promise<
 *   {ok: true, proposal: object, attempts: number, durationMs: number, technicalFailure?: boolean}
 *   | {ok: false, code: string, error: string}
 * >}
 */
async function compileRuleRequest({ text, engine, author }) {
  const config = getAiConfig();
  if (!config.configured) {
    return {
      ok: false,
      code: 'AI_NOT_CONFIGURED',
      error: config.provider === 'ollama'
        ? 'Ollama n’est pas configuré. Renseignez OLLAMA_BASE_URL dans .env.'
        : 'Clé API absente. Renseignez OPENAI_API_KEY dans le fichier .env, ou configurez Ollama local.',
    };
  }

  const cleanText = String(text || '').trim();
  if (cleanText.length < 2) {
    return { ok: false, code: 'INVALID_TEXT', error: 'La règle est trop courte.' };
  }
  if (cleanText.length > 500) {
    return {
      ok: false,
      code: 'INVALID_TEXT',
      error: 'La règle dépasse la limite de 500 caractères.',
    };
  }
  if (!engine) {
    return { ok: false, code: 'NO_ENGINE', error: 'Moteur de jeu indisponible.' };
  }

  const startedAt = Date.now();
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: buildUserPrompt({ text: cleanText, engine, author }) },
  ];

  let lastError = '';
  let attempts = 0;

  for (let attempt = 0; attempt <= config.maxRepairAttempts; attempt += 1) {
    attempts = attempt + 1;
    let raw;
    try {
      raw = await callModel(messages, config);
    } catch (error) {
      return {
        ok: false,
        code: 'AI_ERROR',
        error: error && error.message
          ? error.message
          : 'Erreur inconnue lors de l’appel au LLM.',
      };
    }

    const parsed = parseModelJson(raw);
    if (!parsed.ok) {
      lastError = parsed.error;
    } else {
      const normalized = normalizeProposal(parsed.value);
      if (!normalized.ok) {
        lastError = normalized.error;
      } else if (!normalized.proposal.approved) {
        return {
          ok: true,
          proposal: normalized.proposal,
          attempts,
          durationMs: Date.now() - startedAt,
        };
      } else {
        const test = engine.testRule({
          targetHook: normalized.proposal.targetHook,
          jsCode: normalized.proposal.jsCode,
          title: normalized.proposal.ruleTitle,
        });
        if (test.ok) {
          return {
            ok: true,
            proposal: normalized.proposal,
            attempts,
            durationMs: Date.now() - startedAt,
          };
        }
        lastError = `Le test à blanc sur une copie de la partie a échoué : ${test.error}`;
      }
    }

    if (attempt < config.maxRepairAttempts) {
      messages.push({ role: 'assistant', content: raw });
      messages.push({
        role: 'user',
        content: correctionPrompt(lastError, attempt + 1),
      });
    }
  }

  const detail = String(lastError || 'Erreur technique inconnue').slice(0, 260);
  return {
    ok: true,
    attempts,
    durationMs: Date.now() - startedAt,
    technicalFailure: true,
    proposal: emptyRefusal(
      `L'IA a compris votre intention, mais le code proposé n'a pas passé les tests de sécurité du moteur après correction. Reformulez la règle plus simplement. Détail technique : ${detail}`
    ),
  };
}

module.exports = {
  RULE_SCHEMA,
  SYSTEM_PROMPT,
  getAiConfig,
  aiPublicInfo,
  compileRuleRequest,
  normalizeProposal,
  parseModelJson,
  buildUserPrompt,
};

