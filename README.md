# toksobre

Moins de tokens inutiles dans **Claude Code** et **Codex**.

Ton agent lit tout en entier : logs répétitifs, stack traces Spring, téléchargements Maven, licences, longs commentaires, PDF en images. toksobre réduit ces contenus juste avant que le modèle les lise.

- 100 % local : aucune donnée envoyée, aucun compte, aucune dépendance.
- Des règles fixes, pas d'IA : le même texte donne toujours le même résultat.
- L'agent peut toujours relire le texte exact.
- Si l'API est injoignable, aucun outil n'est appelé : toksobre ne fait rien.

> **English:** toksobre is a small local tool that trims noisy tool output (logs, builds, tests, MCP JSON, search results) before Claude Code or Codex reads it. No dependencies, no network calls, MIT license. Docs are in French; issues in English are welcome.

## Installer

Il faut [Node.js](https://nodejs.org) 18 ou plus récent, et Claude Code ou Codex.

```bash
git clone https://github.com/mouadelkbabty/toksobre.git
cd toksobre
node toksobre.js install
```

Ferme et rouvre ensuite ton agent. **Avec Codex**, tape aussi `/hooks` et approuve toksobre, sinon il reste inactif.

**Vérifier que ça marche :** demande à ton agent de lancer cette commande et de recopier ce qu'il voit.

```bash
node -e "for(let i=0;i<300;i++)console.log('test identique')"
```

S'il voit `[… même ligne 300 fois]`, toksobre est actif.

## Utiliser

Une fois installé, il n'y a rien à lancer : toksobre agit pendant que ton agent travaille.

| Commande | Ce qu'elle fait |
|---|---|
| `node toksobre.js audit` | estime ce que tu aurais économisé, sans rien modifier |
| `node toksobre.js audit mon_projet` | la même chose pour un projet, session par session |
| `node toksobre.js stats [mon_projet]` | montre les tokens évités depuis l'installation |
| `node toksobre.js conseils [mon_projet]` | montre ce que coûtent tes serveurs MCP, et quoi régler |
| `node toksobre.js lire rapport.docx` | affiche le texte d'un docx, xlsx, pptx, odt ou pdf |
| `node toksobre.js install --max` | réduit plus, mais moins sûr |
| `node toksobre.js install --court` | demande aussi des réponses plus concises |
| `node toksobre.js uninstall` | retire toksobre des configurations |

`--max` et `--court` se combinent. Pour revenir au mode normal, relance `install` sans option.

**Mettre à jour :** `git pull`, puis `node toksobre.js install`.

**Désactiver pour une seule session :** définis `TOKSOBRE_OFF=1` avant de lancer l'agent.

```bash
TOKSOBRE_OFF=1 claude             # macOS, Linux
set TOKSOBRE_OFF=1                # Windows, cmd (puis : claude)
$env:TOKSOBRE_OFF=1               # Windows, PowerShell (puis : claude)
```

## Règle de base

Un outil qui retire trop d'information oblige l'agent à relire, donc à faire plus d'étapes, et la facture peut monter.
En mode normal, toksobre ne touche pas au texte exact du code que l'agent peut modifier, sauf les licences, les imports et les getters/setters simples. Le reste est regroupé, pas résumé.

## Ce qui est réduit en mode normal

| Contenu | Résultat |
|---|---|
| Résultats MCP en JSON | sans perte, voir [Les MCP en détail](#les-mcp-en-détail) |
| Pages web vues par un navigateur MCP (Playwright, Chrome DevTools) | arbre allégé ; actions, textes et adresses gardés |
| Même appel MCP répété, ou page revue après un clic | seulement ce qui a changé (Claude Code) |
| Résultats MCP de plus de 50 000 caractères | donnés directement, au lieu d'un fichier à relire par morceaux |
| Logs (Java, syslog, Apache, nginx, JSON) | une ligne par type de message avec le nombre, trois exemples pour chaque type d'alerte |
| Stack traces (Java, Kotlin, .NET, Node, Python) | ton code et les causes restent ; piles répétées retirées |
| Builds et tests (Maven, Gradle, npm, pip, Cargo, Docker, mocha, jest, pytest) | téléchargements et tests réussis regroupés, échecs intacts |
| Java, Kotlin, C# | imports regroupés dans l'ordre ; getters et setters Java simples listés |
| Tous les langages | en-têtes de licence |
| Recherches et listes de fichiers | chemins répétés regroupés, sans perte |
| `git log`, `git status` | empreintes courtes, aide de Git retirée |
| Fichiers générés (package-lock, .min.js, .map) | début seulement |
| PDF | texte à la place des images de pages |
| docx, xlsx, pptx, odt | texte, avec la commande `lire` |

`--max` ajoute : longs commentaires réduits à la première phrase, corps des longues fonctions masqué, fichiers JSON et txt réduits, tableaux JSON sans noms de champs quand c'est plus court. Pour les MCP, dans les grosses listes : début des longs textes, et champs techniques (`node_id`, avatars…) retirés mais nommés.

Les numéros de ligne du code restent justes. Une lecture ciblée (`offset`, `limit` ou `pages`) n'est jamais modifiée. Un fichier lu par un serveur MCP non plus.

## Les MCP en détail

**JSON, sans perte.** toksobre essaie plusieurs écritures et garde la plus courte :

- les valeurs communes à tous les éléments sont écrites une seule fois ;
- une adresse qui contient un autre champ devient `https://…/issues/{number}` ;
- les phrases de modèle répétées dans les issues, PR ou tickets, et les débuts d'adresses répétés, sont écrits une fois puis remplacés par un code court ;
- un objet déjà écrit est remplacé par son chemin ;
- les listes deviennent un tableau, avec les noms de champs dans l'en-tête et les valeurs répétées écrites une seule fois.

**Adapté au modèle.** Le tableau n'est utilisé qu'avec Opus, Sonnet, Fable et Mythos. Avec Haiku, Codex ou un modèle inconnu, les noms de champs restent dans chaque élément : un [test publié par terse-mcp](https://pypi.org/project/terse-mcp/) montre que les petits modèles lisent moins bien les tableaux.

**Pages web.** Les conteneurs sans nom, les noms répétés et les références des simples textes sont retirés. Chaque élément cliquable garde sa référence.

**Appels répétés.** Quand l'agent revoit une page après un clic, ou refait la même requête, il ne reçoit que les lignes changées. Le résultat complet est redonné si le précédent date de plus de 6 appels ou de 10 minutes, si le contexte a été compacté, pour un sous-agent, ou si l'agent redemande un résultat qui n'a pas bougé. Sur une vraie session Playwright de huit étapes : −73 %. C'est une petite page de test ; le gain dépend de ce qui change entre deux vues.

**Très gros résultats.** Si le résultat ne tient toujours pas, l'agent reçoit tous les éléments avec le début des longs textes, et la commande pour lire une valeur en entier :

```bash
node toksobre.js voir FICHIER 12.body
```

**Vérifié :** 41 274 reconstructions exactes du JSON d'origine, par un décodeur séparé, sur des données réelles et aléatoires. Sur six pages Playwright, 1 316 éléments cliquables sur 1 316 gardés, avec tous les textes et toutes les adresses. Exceptions au « sans perte » : une donnée encodée de plus de 400 caractères (une image en base64, par exemple) et, dans Chrome DevTools, une description codée pour une machine sont remplacées par leur début ou leur taille. L'original reste lisible.

## Comparaison

Mêmes contenus, même compteur (o200k), décembre 2026. Versions : Headroom 0.46.0, RTK 0.49.0, Kompact 0.4.0.
Entre parenthèses : part des informations utiles encore présentes (échec, types d'alerte, fichiers, valeurs).

| Contenu | toksobre | RTK | Headroom | Kompact |
|---|---|---|---|---|
| `npm test`, 1 échec sur 1 290 | −98 % (100) | −100 % (0) * | 0 % (100) | −15 % (100) |
| `grep -rn` | −40 % (100) | −51 % (63) | −40 % (100) | −22 % (69) |
| `find` | −62 % (100) | −98 % (10) | −59 % (100) | −22 % (98) |
| `git log -20` | −24 % (100) | −47 % (79) | 0 % (100) | −11 % (71) |
| `ls -la` | 0 % (100) | −66 % (100) | 0 % (100) | 0 % (100) |
| Gros JSON | −21 % (100) | 0 % (100) | −25 % (100) | −98 % (9) |
| 5 logs utilisés pour le réglage | −91 % (100) | −99 % (8) * | −57 % (61) | −42 % (79) |
| 5 autres logs | −37 % (100) | −100 % (0) * | −44 % (62) | −42 % (86) |
| 54 fichiers de code | −1 %, −30 % avec `--max` | 0 %, −87 % * | 0 % | −14 % |

\* Commande RTK choisie à la main (`rtk test`, `rtk log`, `rtk read -l aggressive`). Son hook ne l'applique pas seul ici.

### Résultats MCP

32 réponses, 513 000 tokens : captures réelles publiées par context-mode, vrais serveurs lancés sur place (Playwright, fichiers, git), et exemples publics de GitHub, Jira et Confluence.
Versions : terse-mcp 0.52.2, compressmcp 0.4.0, mcpslim 0.1.0, mcp-rtk 1.6.0. RTK ne traite pas les MCP.

**Outils qui gardent le contenu** (entre parenthèses : part encore présente ; pour toksobre, tout est reconstructible, aux exceptions citées plus haut) :

| Contenu | toksobre | terse-mcp | compressmcp | Headroom |
|---|---|---|---|---|
| Playwright, 6 pages | −35 à −55 % | 0 % | 0 % | 0 % |
| Chrome DevTools, Wikipédia | −43 % | 0 % | 0 % | −4 % (94) |
| GitHub, 40 issues avec de longs textes | −11 % | −4 % | 0 % | −76 % (21) |
| GitHub, issues React | −6 % | **−7 %** | 0 % | 0 % |
| GitHub, 25 PR avec leurs checks | −30 % | −25 % | −5 % | −33 % (49) |
| GitHub, 6 PR complètes | −90 % | −65 % | −21 % | −17 % |
| Issues GitHub brutes (Next.js) | −49 % | −38 % | −17 % | −50 % (19) |
| Lint en JSON | −64 % | −56 % | −1 % | −2 % |
| Recherche npm | −50 % | −35 % | −29 % | −63 % (54) |
| Jira, commentaires | −59 % | **−64 %** | −23 % | −22 % |
| Jira, recherche | −37 % | **−38 %** | −15 % | −29 % |
| Confluence | −25 % | **−27 %** | −1 % | 0 % |
| Documentation, fichier Java, `git log`, `git show` | 0 % | 0 % | 0 % | 0 % |
| **Total des 32 réponses** | **−44 %** | **−24 %** | **−6 %** | **−22 %** |

**Outils qui retirent du contenu :** mcpslim −82 %, mcp-rtk −58 %, Kompact −40 %. Sur les plus gros résultats, mcpslim ne garde que 3 à 16 % du contenu et mcp-rtk souvent moins de 15 %. toksobre avec `--max` : −60 %, avec les coupures signalées et la commande pour lire chaque valeur.

Avec Haiku ou Codex, le total de toksobre est de −31 %. Le gain des appels répétés n'est pas compté dans ces tableaux.

À savoir : RTK et Headroom permettent aussi de retrouver l'original. Headroom a tourné sans son modèle d'IA, impossible à télécharger pendant ce test. Il laisse volontairement les fichiers lus intacts pour ne pas gêner les modifications. Trois formats de logs sur dix ne sont pas reconnus par toksobre (0 %).

## Limites

- Un long texte (corps d'une issue, page de documentation) n'est pas résumé : c'est ce qui limite le gain sur ces résultats.
- **L'effet sur la qualité des réponses n'a pas été mesuré**, ni l'effet sur le coût total d'une tâche. [Des bancs d'essai indépendants](https://cc.bruniaux.com/token-savings/) ont vu le coût monter avec des outils de ce type. Si l'agent relit souvent les mêmes fichiers avec `--max`, reviens au mode normal.
- Codex lit les fichiers par commandes : seul un `cat fichier` simple est réduit. Il n'indique pas non plus le code de sortie quand une sortie est remplacée, et affiche « Blocked » même si la commande a bien été exécutée.
- Dans Claude Code, une commande en échec n'est réduite que pour les outils de build et de test courants. toksobre ajoute alors `|| echo "[toksobre-echec]"` à la commande. En mode auto, si une commande ainsi modifiée n'aboutit pas, toksobre arrête de le faire jusqu'à la prochaine installation.
- Un PDF n'est converti que si `pdftotext` est installé (il fait partie de poppler). Un PDF avec une page scannée ou presque sans texte reste intact.
- Le texte courant (.md, courrier, contrat) n'est pas résumé : on perdrait du sens.
- Les tokens affichés sont une estimation (4 caractères par token), pas le chiffre facturé.

## Données locales

Tout est dans `~/.toksobre`. Les sorties originales peuvent contenir des informations sensibles : elles sont supprimées après 7 jours, au nettoyage suivant. Pour tout effacer, lance `uninstall`, puis supprime ce dossier.

L'installation ajoute des hooks dans `~/.claude/settings.json` et `~/.codex/hooks.json`. Tes hooks existants sont gardés et une copie `.toksobre-backup` est créée.

## Branches et versions

| Branche | Pour qui |
|---|---|
| `main` | tout le monde : la dernière version stable |
| `dev` | essayer les nouveautés avant tout le monde, avec plus de risques de bugs |

Chaque version a son tag et sa [release](https://github.com/mouadelkbabty/toksobre/releases).

```bash
git switch dev             # essayer les nouveautés
git switch main            # revenir à la version stable
git checkout v0.6.0        # une version précise
node toksobre.js install   # à relancer après chaque changement
```

Une version passe de `dev` à `main` seulement si les tests passent et si les mesures ne sont pas moins bonnes. Le tag est posé sur `dev` avant la fusion. Les changements sont dans le [CHANGELOG](CHANGELOG.md).

## Contribuer

1. Crée ta branche depuis `dev` : `git switch dev && git switch -c ma-branche`
2. Ajoute un test pour chaque changement, puis lance `npm test`
3. Ouvre une pull request vers `dev`

Deux règles : aucune dépendance, et aucune perte d'information utile en mode normal. Si un contenu est mal réduit, ouvre une issue avec un exemple, sans donnée confidentielle.

## Licence

[MIT](LICENSE) : tu peux l'utiliser, le modifier et le partager librement, y compris au travail.
