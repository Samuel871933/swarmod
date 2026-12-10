<p align="center">
  <img src="docs/icon.svg" width="112" alt="">
</p>

<h1 align="center">swarmod</h1>

<p align="center">
  <b>Un plugin Claude Code qui garde le contexte principal petit et fait travailler des agents moins chers à sa place.</b><br>
  Comme dans une ruche, tout est rangé à sa place : une carte en alvéoles du projet, des agents haiku → sonnet → opus qui savent où aller, skills chargées par mots-clés, et un état de travail toujours écrit sur le disque.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-8a7fd0?style=flat-square&labelColor=161a21" alt="Licence MIT"></a>
  <img src="https://img.shields.io/badge/Claude%20Code-plugin-8a7fd0?style=flat-square&labelColor=161a21" alt="Plugin Claude Code">
  <img src="https://img.shields.io/badge/d%C3%A9pendances-aucune-8a7fd0?style=flat-square&labelColor=161a21" alt="Aucune dépendance">
  <img src="https://img.shields.io/badge/donn%C3%A9es-locales-7bc47f?style=flat-square&labelColor=161a21" alt="Données locales">
</p>

<p align="center">
  <a href="#la-carte-en-alvéoles">Carte</a> ·
  <a href="#la-ruche">Agents</a> ·
  <a href="#tous-tes-projets">Projets</a> ·
  <a href="#skills-par-mots-clés">Skills</a> ·
  <a href="#contexte-et-reprise">Reprise</a> ·
  <a href="#mesures">Mesures</a> ·
  <a href="#installer">Installer</a> ·
  <a href="#limites">Limites</a>
</p>

<p align="center"><img src="docs/overview.svg" width="100%" alt="La demande va à la ruche (ta session), qui délègue à queen (opus), worker (sonnet) et scout (haiku) ; la carte du projet est un rayon d'alvéoles, une par zone, où les agents vont directement ; six hooks travaillent sans tokens de modèle"></p>

swarmod tourne uniquement en local : un script Node sans dépendance (`swarmod.mjs`), appelé par les hooks de Claude Code. Il n'envoie rien ailleurs.

Ce qu'il écrit chez toi :
- `<projet>/.swarmod/` : la carte, les zones, les notes des agents, `STATE.md` et `HANDOFF.md`. Ajoute `.swarmod/` à ton `.gitignore`.
- `~/.swarmod/projects.json` : le registre des projets (nom, chemin, remote sans identifiants).

## La carte en alvéoles

Dans une ruche, chaque chose a son alvéole et chaque abeille sait où aller. swarmod range ton projet de la même façon : chaque dossier devient une **zone**, une alvéole de la carte. Les agents n'explorent pas le repo à l'aveugle : ils lisent la carte, vont droit à l'alvéole qui les concerne, et y déposent ce qu'ils ont prouvé.

- **`.swarmod/map.md`**, le rayon : la liste des alvéoles, ≤ ~1,5k tokens, injectée à chaque session. Les zones touchées récemment (historique git) passent en tête, puis les plus centrales (PageRank sur les imports).
- **`.swarmod/zones/<zone>.md`**, une alvéole : ses fichiers, leur rôle, leurs symboles, leurs imports et les notes des agents. Un dossier trop gros est redécoupé en plusieurs alvéoles.
- **`find <mots>`** : donne la bonne alvéole et le bon fichier (noms, préfixes de classe, chemins) au lieu de parcourir le repo, ~700 tokens.
- **Toujours à jour** : après chaque édition, l'alvéole du fichier est rafraîchie, sans LLM, et le fichier passe un contrôle de syntaxe (php, node, python, json), silencieux si tout va bien.
- **Mémoire partagée** : les agents terminent leurs rapports par `NOTE <zone>: <fait> — proof: path:line`. Le hook `SubagentStop` range dans l'alvéole celles dont la ligne citée existe ; les agents suivants les réutilisent sans revérifier.
- Toutes les langues courantes, sans parseur à installer.

## La ruche

Ta session est la **ruche** (hive). Elle délègue au rôle le moins cher qui suffit :

| Rôle | Modèle | Ce qu'il fait |
|---|---|---|
| `swarmod:scout` (éclaireuse) | haiku, lecture seule | lit, liste, vérifie ; chaque fait avec une preuve `path:line` |
| `swarmod:worker` (ouvrière) | sonnet | une tâche sur une liste de fichiers, lance ses tests, peut envoyer des éclaireuses |
| `swarmod:queen` (reine) | opus | cas durs, conception transverse, arbitrage d'un fait contesté |

Un agent bloqué remonte d'un rôle (`BLOCKED`). Un fait douteux part chez deux éclaireuses, l'une pour le prouver, l'autre pour le réfuter. Les outils restreints gardent un agent à ~4k tokens de démarrage contre ~33k pour un agent généraliste.

Ce qui ne se découpe pas (une page, un module, une question) reste dans la ruche : un agent seul ajouterait un aller-retour pour le même résultat. Le skill `swarmod` (plan, briefs par métier : audit, bug, build, UI, data…) n'est chargé que pour le travail qui se découpe vraiment.

## Tous tes projets

Chaque projet où une session démarre est inscrit dans `~/.swarmod/projects.json`. Dis « dans le projet boutique… » depuis n'importe où : Claude retrouve son chemin et son remote avec `swarmod projects <mots>`, puis lit la carte de ce projet. Les repos déplacés ou supprimés sortent seuls du registre.

## Skills par mots-clés

Ajoute des mots-clés dans le frontmatter d'un skill :

```yaml
---
name: changelog
description: Règles maison pour le changelog et les releases.
keywords: changelog, release
---
```

Pour un skill qui n'est pas à toi (plugin, bibliothèque), mets-les dans `~/.swarmod/keywords.json` :

```json
{ "integration-site-cms:integration-site-cms": ["maquette", "intégration"] }
```

Quand ta demande contient un mot-clé (en début de mot : « test » trouve « tests », « ui » ne trouve pas « puis »), le contenu du SKILL.md est injecté directement, sans appel au tool Skill. Au plus 2 skills par demande, une fois par session. `/nom-du-skill` reste le déclenchement explicite natif.

Ajoute `disable-model-invocation: true` à un skill routé pour le retirer de la liste que Claude reçoit à chaque appel : il ne coûte plus rien tant qu'il ne sert pas. Les skills déjà routés par [Vigie](https://github.com/Samuel871933/claude-vigie) sont ignorés, pour ne pas être injectés deux fois.

## Contexte et reprise

- **Pas de `/clear` imposé.** Au-delà de `SWARMOD_HANDOFF_TOKENS` (110 000 par défaut), Claude écrit une fois `.swarmod/HANDOFF.md`, puis continue. Le compactage automatique résume au même format.
- **`.swarmod/STATE.md`**, réécrit après chaque tour à partir du transcript, sans token de modèle : ta dernière demande mot pour mot, les fichiers modifiés, la dernière réponse. Il est réinjecté après un `/clear` ; au démarrage, une ligne le signale.
- **Handoff** : la session suivante le reçoit avec la carte, une seule fois.

## Mesures

Benchmarks en headless (`claude -p`, Opus pour la session principale, notation automatique). n = 2 à 4 par cas : des tendances, pas des moyennes solides.

| Cas | Sans swarmod | Avec swarmod |
|---|---|---|
| Audit de sécurité (Symfony, failles plantées, 8 points) | 5-6/8 · $1.5-1.8 | **7-8/8 · $0.7-1.2** |
| Audit (projet réel, 3 failles plantées) | 3/3 · $2.8-3.5 | 3/3 · **$0.7-0.9** |
| Analyse de données avec pièges | 8/8 · $0.5-0.6 | 8/8 · **$0.43-0.52** |
| Petit build (73 vérifications) | 73/73 · $0.8-1.0 | 73/73 · $0.9-1.1 (égalité) |
| Bug ciblé | réussi · $0.46-0.5 | réussi · $0.40-0.46 |
| « Dans le projet X… » (projet loin sur le disque) | introuvable | **trouvé · $0.15 · 10 s** |
| Prompts après le seuil de contexte | « lance /clear » 2 fois sur 2 | **0 fois** |

swarmod paie sur le travail large et vague (audits, orientation, analyse). Sur une édition ciblée ou un petit build, il fait jeu égal.

## Installer

```sh
/plugin marketplace add Samuel871933/swarmod
/plugin install swarmod@swarmod
```

Les projets git sont cartographiés automatiquement au démarrage d'une session. Ailleurs, demande une fois à Claude de « cartographier ce projet avec swarmod ».

En ligne de commande :

```sh
node swarmod.mjs map [dossier]          # (re)construit la carte
node swarmod.mjs find <mots>            # cherche dans l'index
node swarmod.mjs projects [mots]        # registre des projets
node swarmod.mjs split <n> [mots]       # lots équilibrés pour n agents
```

## Tests

```sh
npm test
claude plugin validate .
```

## Limites

- Le format des transcripts de Claude Code n'est pas une API publique : la lecture de la taille du contexte et de `STATE.md` peut casser à une mise à jour.
- `STATE.md` ne liste que les fichiers modifiés par Edit/Write, pas ceux changés par un script Bash.
- Un skill injecté par mot-clé ne l'est qu'une fois par session, même après un compactage.
- Un projet n'entre dans le registre qu'une fois qu'une session y a démarré.
- La carte est heuristique (regex par langue, pas d'AST) : pour une question précise, `find` puis lire le fichier.

## Licence

MIT, voir [LICENSE](LICENSE).
