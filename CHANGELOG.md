# Changelog

## 0.5.0

- Résultats MCP en JSON : valeurs communes et URL déduites écrites une seule fois, sans perte.
- Résultats MCP de plus de 50 000 caractères donnés directement s'ils tiennent une fois réduits.
- Builds en échec réduits aussi en mode auto de Claude Code.
- Commande `conseils` : coût des outils MCP, serveurs inutilisés, réglages.
- Mode normal plus sûr : commentaires, JSON et txt restent exacts. Leur réduction passe dans `--max`.
- Les longs paragraphes ne sont plus coupés.

## 0.4.0 (sans branche dédiée)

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
