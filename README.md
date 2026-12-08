# Règles Vivantes — Échecs LAN

Un prototype complet de jeu d'échecs multijoueur en réseau local où **chaque joueur peut écrire une nouvelle règle en français à chaque tour**. Un arbitre LLM comprend la règle, vérifie son équité, la compile en JavaScript, la teste sur une copie du plateau, puis l'injecte dans la partie en cours.

- Pas de cartes.
- Pas de mana.
- Pas de bibliothèque d'échecs figée.
- Un serveur autoritaire, deux joueurs, un échiquier et six hooks extensibles.

---

## 1. Arborescence

```text
regles-vivantes-echecs-lan/
├── package.json
├── .env.example
├── .gitignore
├── README.md
├── server/
│   ├── server.js            # Express + Socket.io, salons, tours, LAN
│   ├── chessEngine.js       # moteur d'échecs + 6 hooks + test à blanc
│   ├── sandbox.js           # exécution vm, timeout 100 ms, API des règles
│   └── aiRuleCompiler.js    # prompt arbitre, JSON Schema, appels LLM
├── public/
│   ├── index.html           # écrans accueil / salon / partie
│   ├── style.css            # interface sombre responsive
│   └── client.js            # Socket.io, échiquier, panneau des règles
└── tests/
    ├── engine.test.js       # perft, coups, roque, hooks, sandbox
    └── ai.test.js           # schéma, refus, auto-correction simulée
```

---

## 2. Architecture

### Serveur autoritaire

Le navigateur n'envoie qu'une intention (`from`, `to`, `promotion`). Toute la légalité, les prises, l'échec, le mat, les règles actives et les conditions de victoire sont calculés dans `server/chessEngine.js`.

Le serveur ne fait jamais confiance au client :

- le tour est vérifié côté serveur ;
- chaque coup est recherché parmi les coups légaux calculés par le moteur ;
- la phase « ajouter une règle » est imposée avant chaque coup ;
- une seule soumission de règle à la fois par salon ;
- la longueur du texte et de chaque règle est limitée ;
- les connexions sont identifiées par un jeton de session aléatoire.

### État du jeu

```js
{
  board: Array(64),        // index 0 = a8 … index 63 = h1
  turn: 'w' | 'b',
  castling: { w: { k, q }, b: { k, q } },
  enPassant: number | null,
  halfmove, fullmove, turnNumber,
  status: 'playing' | 'checkmate' | 'stalemate' | 'resigned' | 'draw' | 'rule-end',
  winner: 'w' | 'b' | null,
  reason: string,
  check: number | null,    // index du roi en échec
  custom: object,          // mémoire persistante écrite par les règles
  rules: Array,            // métadonnées des règles actives
  history: Array,
  captured: Array,
  lastMove: object | null,
  rulePhase: boolean       // le joueur doit ajouter une règle ou passer
}
```

Une pièce est un simple objet `{ type: 'p'|'n'|'b'|'r'|'q'|'k', color: 'w'|'b' }`. Aucun objet non sérialisable n'est stocké dans l'état, ce qui permet de le cloner, de le tester et de l'envoyer aux clients.

### Les six hooks

Chaque règle compile vers **un seul hook**. Les règles sont exécutées dans l'ordre de leur ajout.

| Hook | Moment | Contexte | Usage typique |
|---|---|---|---|
| `onTurnStart` | Au début du tour | `{ turn, turnNumber }` | Effet de début de tour, transformation, gain conditionnel |
| `getValidMoves` | À chaque calcul des coups d'une pièce | `{ from, piece, moves, turn }` | Ajouter/retirer des coups, murs, protections, mouvements alternatifs |
| `onMoveExecute` | Juste après un déplacement | `{ move, piece, captured, turn }` | Téléportation, transformation, effet de zone |
| `onCapture` | Après une prise | `{ move, attacker, victim, from, to, victimSquare, turn }` | Explosion, résurrection, vol, effet adjacent |
| `onTurnEnd` | À la fin du tour, avant le changement de camp | `{ turn, turnNumber }` | Nettoyage, effets différés |
| `checkWinCondition` | Après chaque coup | `{ turn, lastMove, check }` | Nouvelle condition de victoire ou de nul |

`getValidMoves` reçoit les coups **légaux de base** de la pièce et peut les modifier via `api.addMove` / `api.removeMoves`. Pour les cinq autres hooks, le code peut modifier `state.board`, `state.custom` ou terminer via `api.setEnd`, mais ne peut jamais supprimer un roi ni changer le tour.

### Cycle d'un tour

1. Le serveur passe `rulePhase = true` au début du tour.
2. Le joueur écrit une règle et la soumet, ou clique sur « Passer ».
3. Si la règle est acceptée, elle est ajoutée immédiatement et `rulePhase` passe à `false`.
4. Le joueur clique sur une pièce : le serveur exécute tous les hooks `getValidMoves` et renvoie les coups réellement disponibles.
5. Le coup est joué sur le serveur : `onCapture`, `onMoveExecute`, `onTurnEnd`, changement de camp, `onTurnStart`, puis `checkWinCondition`.
6. L'état complet est diffusé aux deux clients.

### Compilation et validation d'une règle

1. Le texte du joueur et l'état de la partie partent vers le LLM avec un prompt d'arbitre strict.
2. Le LLM répond via **Structured Outputs / JSON Schema** :
   `approved`, `refusalReason`, `ruleTitle`, `ruleDescription`, `targetHook`, `jsCode`.
3. Le serveur vérifie le JSON, le hook, la longueur et les motifs interdits.
4. Le code est exécuté dans un `vm` neuf avec **timeout 100 ms**.
5. Le serveur teste la règle sur une copie complète de la partie : calcul des coups des deux camps, contexte synthétique pour le hook ciblé, vérification de l'intégrité du plateau.
6. Si le test échoue, l'erreur technique est renvoyée au LLM pour **une correction silencieuse**.
7. Si le code reste invalide, la règle est refusée avec une explication ; le joueur peut reformuler ou passer.
8. Si une règle devient fautive pendant la partie, elle est ignorée et désactivée après trois erreurs, sans faire tomber le serveur.

---

## 3. Prérequis

- **Node.js 18.17 ou plus récent** (Node 20/22 recommandé).
- Deux appareils sur le **même réseau local** (Wi-Fi ou Ethernet).
- Une clé API OpenAI, une API compatible OpenAI, ou **Ollama** installé localement.

Vérification :

```bash
node --version
npm --version
```

---

## 4. Installation

```bash
cd "chesse ia"
npm install
```

Copiez le fichier d'exemple :

```bash
# Windows PowerShell
Copy-Item .env.example .env

# macOS / Linux
cp .env.example .env
```

---

## 5. Configuration de l'IA

### Option A — OpenAI

Dans `.env` :

```dotenv
AI_PROVIDER=openai
OPENAI_API_KEY=sk-votre-cle
OPENAI_BASE_URL=https://api.openai.com/v1
AI_MODEL=gpt-4.1-mini
```

Le modèle doit accepter les **Structured Outputs** (`response_format: json_schema`). `gpt-4.1-mini`, `gpt-4o-mini` ou un modèle récent équivalent conviennent.

### Option B — API compatible OpenAI

```dotenv
AI_PROVIDER=openai
OPENAI_API_KEY=cle-du-fournisseur
OPENAI_BASE_URL=http://192.168.1.50:11434/v1
AI_MODEL=nom-du-modele
```

Le compilateur tente d'abord `json_schema`, puis bascule sur `json_object` si le serveur refuse les Structured Outputs.

### Option C — Ollama local

1. Installez Ollama depuis <https://ollama.com>.
2. Téléchargez un modèle capable de coder :

```bash
ollama pull llama3.1:8b
# ou un modèle plus récent / plus capable
```

3. Dans `.env` :

```dotenv
AI_PROVIDER=ollama
OLLAMA_BASE_URL=http://127.0.0.1:11434
AI_MODEL=llama3.1:8b
AI_TIMEOUT_MS=120000
```

Ollama est appelé via son API native `/api/chat` avec `format: <JSON Schema>`. L'URL peut être celle de la machine qui fait tourner Ollama ; si Ollama tourne sur un autre poste du LAN, utilisez son adresse IP et laissez le port 11434 accessible.

### Option D — Mode sans IA

Le jeu reste jouable sans clé API : les coups et l'échiquier fonctionnent, mais toute règle est refusée avec un message clair invitant à configurer l'IA. C'est utile pour tester le réseau et l'interface.

---

## 6. Lancement

```bash
npm start
```

Le terminal affiche automatiquement :

```text
Local        : http://localhost:3000
Réseau local : http://192.168.1.42:3000  (Wi-Fi)
IA           : openai / gpt-4.1-mini — configurée
```

### Jouer entre deux appareils

1. Lancez le serveur sur l'ordinateur principal.
2. Ouvrez `http://192.168.1.42:3000` sur le second appareil (téléphone, tablette, autre PC) connecté au même Wi-Fi.
3. Sur le premier appareil : **Créer une partie LAN**, saisissez un pseudo.
4. Un **code de salle** à 5 caractères s'affiche, par exemple `ZASX6`.
5. Sur le second appareil : ouvrez la même adresse, saisissez le code, ou cliquez directement sur le lien partagé.
6. Dès que les deux joueurs sont connectés, l'échiquier apparaît. Les Blancs commencent et doivent écrire une règle ou passer.

Le lien de partage a la forme :

```text
http://192.168.1.42:3000/?room=ZASX6
```

### Pare-feu

- **Windows** : autorisez Node.js sur les réseaux privés. Si le second appareil ne charge pas la page, ouvrez le port 3000 :
  ```powershell
  New-NetFirewallRule -DisplayName "Regles Vivantes 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Private
  ```
- **macOS** : autorisez Node à accepter les connexions entrantes dans Réglages → Réseau → Pare-feu.
- **Linux** (ufw) : `sudo ufw allow 3000/tcp`.
- Vérifiez que le routeur / point d'accès n'active pas l'isolation des clients Wi-Fi.

### Changer le port

```dotenv
PORT=3000
HOST=0.0.0.0
```

`HOST=0.0.0.0` est indispensable pour être joignable depuis un autre appareil.

---

## 7. Utilisation

### Accueil

- **Créer une partie LAN** : génère une salle et affiche l'adresse réseau + le code.
- **Rejoindre** : accepte un code à 5 caractères.
- Le panneau de droite indique les adresses IP détectées et l'état de l'arbitre IA.

### Partie

- L'échiquier est orienté automatiquement selon votre camp.
- Cliquez sur une de vos pièces : les cases légales apparaissent (point = déplacement, anneau = prise).
- Les règles actives sont recalculées à chaque clic ; un mur ou une protection ajoutée par une règle est donc immédiatement visible.
- Le roi en échec est surligné en rouge.
- Le panneau **Votre règle ce tour** permet de soumettre un texte, de voir le verdict de l'IA et de passer.
- Le panneau **Règles actives** liste toutes les règles avec leur auteur (Blancs / Noirs), leur hook et leur tour d'ajout.
- Le panneau **Historique** affiche les coups en notation algébrique simplifiée.
- Bouton **Abandonner** : l'adversaire gagne immédiatement.
- Après la fin de partie, **Rejouer** réinitialise le plateau et les règles.

### Exemples de règles à essayer

```text
Les pions peuvent reculer d'une case.
Les cavaliers ne peuvent plus être pris par les fous.
La case e4 devient un mur infranchissable.
Quand une pièce est prise, les pièces adverses adjacentes explosent, sauf les rois.
Un pion qui atteint la dernière rangée offre immédiatement la victoire.
Les tours peuvent se déplacer d'une case en diagonale.
Un fou qui atteint le centre h4 gagne la partie.
```

Toutes les règles ne sont pas acceptées : l'arbitre refuse les victoires immédiates, la suppression massive de pièces, l'immobilisation totale ou les règles incompréhensibles.

---

## 8. Sécurité et stabilité

- **Exécution isolée** : chaque règle tourne dans un contexte `vm` neuf. Aucun objet hôte n'est injecté, uniquement des données JSON. `codeGeneration.strings` et `wasm` sont désactivés, `Promise`, `Date`, `WebAssembly`, `SharedArrayBuffer` et `Atomics` sont supprimés.
- **Timeout strict** : 100 ms par exécution.
- **Liste noire** : `require`, `process`, `fetch`, `eval`, `Function`, `WebSocket`, `setTimeout`, `prototype`, `constructor`, boucles infinies évidentes, et affectations directes aux métadonnées protégées (`turn`, `status`, `history`, `rules`, etc.).
- **Validation d'état** : le plateau doit rester un tableau de 64 cases avec des pièces valides et exactement deux rois. Le tour, le roque, l'historique, les règles et les autres métadonnées ne peuvent pas être modifiés par une règle ; seule une fin de partie via `api.setEnd` est autorisée.
- **Sécurité des coups** : un coup ajouté par une règle ne peut jamais capturer un roi ni laisser son propre roi en échec.
- **Test à blanc** : aucune règle n'entre en jeu sans avoir été exécutée sur une copie de la partie.
- **Auto-correction** : une erreur technique est renvoyée au LLM une fois.
- **Désactivation automatique** : après trois erreurs d'exécution, une règle est ignorée et désactivée.
- **Limites** : 500 caractères par règle, 4000 caractères de code, 80 règles maximum par partie.
- **Anti-spam** : une évaluation à la fois par salon, délai de 1,5 s entre deux soumissions.

> **Important** : `vm` n'est pas un bac à sable de sécurité absolu. Ce projet est conçu pour un réseau local de confiance, pas pour être exposé directement à Internet. N'utilisez pas `HOST=0.0.0.0` sur une machine exposée sans pare-feu, et ne déployez pas ce prototype en production sans isolation par processus/worker et authentification.

---

## 9. Tests

```bash
npm test
```

Les tests couvrent :

- la position initiale et `perft(2) = 400` ;
- l'échec et mat, le roque, la promotion ;
- les hooks `getValidMoves`, `onCapture`, `checkWinCondition` ;
- le timeout, l'isolation et la corruption d'état ;
- la protection des métadonnées et la sécurité des coups ajoutés par une règle ;
- la validation du JSON Schema ;
- l'acceptation, le refus, l'auto-correction et l'échec propre du compilateur IA avec un fournisseur simulé.

Résultat attendu : **21 tests réussis**.

---

## 10. Dépannage

### « IA non configurée »

- Vérifiez que `.env` existe à la racine (pas seulement `.env.example`).
- Vérifiez `OPENAI_API_KEY` ou `AI_PROVIDER=ollama`.
- Redémarrez le serveur après modification du `.env`.

### Le second appareil ne se connecte pas

- Utilisez l'adresse IP affichée, pas `localhost`.
- Vérifiez que les deux appareils sont sur le même réseau.
- Autorisez Node.js dans le pare-feu.
- Désactivez l'isolation des clients sur le routeur.
- Testez `http://IP:3000/api/health` depuis le second appareil.

### Ollama répond lentement ou renvoie du JSON invalide

- Augmentez `AI_TIMEOUT_MS=120000`.
- Utilisez un modèle plus capable pour le code.
- Réduisez la longueur de la règle.
- Vérifiez qu'Ollama est bien à jour (support de `format` avec JSON Schema).

### Une règle est refusée alors qu'elle semble correcte

- L'arbitre peut juger la règle ambiguë ou trop puissante.
- Reformulez avec des conditions précises (« si la case est vide », « sauf le roi », « une seule fois par tour »).
- Consultez le détail technique affiché dans le panneau IA.

### Le serveur redémarre et les parties sont perdues

Les salons sont en mémoire. Un redémarrage du serveur efface les parties, les règles et les jetons. Les clients reviennent à l'accueil ; il suffit de recréer une salle. Une persistance Redis/SQLite pourra être ajoutée ultérieurement.

---

## 11. Variables d'environnement

| Variable | Défaut | Description |
|---|---|---|
| `HOST` | `0.0.0.0` | Interface d'écoute |
| `PORT` | `3000` | Port HTTP / Socket.io |
| `AI_PROVIDER` | `openai` | `openai` ou `ollama` |
| `OPENAI_API_KEY` | — | Clé OpenAI ou compatible |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Base compatible OpenAI |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Base Ollama native |
| `AI_MODEL` | `gpt-4.1-mini` / `llama3.1:8b` | Modèle utilisé |
| `AI_TIMEOUT_MS` | `60000` | Timeout d'un appel LLM |
| `AI_MAX_REPAIR_ATTEMPTS` | `1` | Corrections silencieuses (0 à 3) |

---

## 12. Idées d'extension

- Persistance des salons et reconnexion après redémarrage.
- Horloges de partie (blitz / cadence).
- Spectateurs et chat.
- Export de la partie et des règles en JSON.
- Historique détaillé des tests de règles et des refus.
- Isolation des règles dans des `worker_threads` avec limite mémoire.
- Modes d'arène : les règles s'accumulent entre les parties.

Bon jeu, et surtout : **écrivez des règles qui rendent la partie meilleure, pas juste plus facile.**
