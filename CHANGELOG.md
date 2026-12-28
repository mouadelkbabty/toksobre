# Changelog

## 0.7.0

- Appels MCP répétés et pages revues après un clic : seulement les lignes changées (Claude Code).
- Tableaux : une valeur répétée est écrite une seule fois. L'écriture choisie est la plus courte en tokens estimés, plus en caractères.
- Chrome DevTools : −43 % au lieu de −19 % sur la page de test.
- `--max` : dans les grosses listes MCP, début des longs textes et champs techniques retirés.
- `git log` lu par MCP : empreintes courtes.
- Comparaison avec terse-mcp, compressmcp, mcpslim et mcp-rtk.
- Un tag et une release par version, à la place des branches `version/…`.

## 0.6.0

- MCP en JSON : tableaux, phrases et débuts d'adresses répétés, objets déjà écrits. Toujours sans perte.
- Format adapté au modèle : tableau pour Opus, Sonnet, Fable et Mythos, noms de champs gardés pour les autres.
- Pages Playwright et Chrome DevTools allégées, sans perdre d'action, de texte ni d'adresse.
- Très gros résultats MCP : tous les éléments avec le début des longs textes, et la commande `voir`.
- Correction : une donnée encodée dans une adresse web n'est plus coupée.

## 0.5.0

- Résultats MCP en JSON : valeurs communes et URL déduites écrites une seule fois, sans perte.
- Résultats MCP de plus de 50 000 caractères donnés directement s'ils tiennent une fois réduits.
- Builds en échec réduits aussi en mode auto de Claude Code.
- Commande `conseils` : coût des outils MCP, serveurs inutilisés, réglages.
- Mode normal plus sûr : commentaires, JSON et txt restent exacts. Leur réduction passe dans `--max`.
- Les longs paragraphes ne sont plus coupés.

## 0.4.0 (sans tag)

- `audit` et `stats` par projet, avec le détail par session.
- Compteurs réels de Claude Code.

## 0.3.0

- Vrais logs regroupés par type de message, avec trois exemples par alerte.
- `git log` et `git status` plus courts.
- L'audit ne plante plus quand un ancien résultat a été effacé.

## 0.2.0

- Fichiers lus, recherches, listes de fichiers, diffs et résultats MCP.
- Code, JSON, PDF, docx, xlsx, pptx et odt.
- Builds en échec dans Claude Code.
- Modes `--max` et `--court`.

## 0.1.0

- Première version : logs, stack traces, JSON, coach de prompt, `audit` et `stats`.
- Claude Code et Codex.
