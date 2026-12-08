# Connecter le Radar immobilier à claude.ai (connecteur MCP)

Guide utilisateur — 5 minutes. Prérequis : un compte claude.ai **Pro, Max, Team ou Enterprise**
(sur Team/Enterprise, l'ajout de connecteur se fait par un **admin** dans les réglages d'organisation).

## Paramètres à avoir sous la main

| Champ | Valeur |
|---|---|
| URL du serveur MCP | `https://immo.sent-tech.ca/mcp` |
| OAuth Client ID | *(fourni par l'équipe — client public)* |
| Client Secret | **aucun** (laisser vide — flux PKCE) |
| Scopes accordés au login | `immo:read`, `immo:search`, `immo:documents:read` |
| Scopes artefacts (préproduction `https://preprod.immo.sent-tech.ca/mcp`) | `immo:artifacts:read` (`artifacts_list`, `artifacts_get`), `immo:artifacts:write` (`artifacts_ensure`, `artifacts_publish`) |
| Rester connecté (préproduction) | `offline_access` — à accepter avec les autres scopes : sans lui, claude.ai ne reçoit pas de refresh token et chaque expiration (1 h) ou redémarrage du pod exige une reconnexion manuelle |

### Scopes artefacts et transition

- Les outils d'artefacts exigent un scope **explicite** ; `immo:read` ne permet
  jamais d'écrire. Sans `immo:artifacts:write`, `artifacts_ensure` et
  `artifacts_publish` répondent
  `{"error":"artifact_scope_denied","retryable":false,"requiredScope":"immo:artifacts:write"}`.
- Transition : drapeau serveur `IMMO_MCP_ARTIFACTS_LEGACY_READ_SCOPE` (défaut
  `false` ; `true` en préproduction pendant la transition). Actif, il laisse
  `immo:read` satisfaire **la lecture seule** (`artifacts_list`, `artifacts_get`)
  pour les connecteurs autorisés avant ces scopes. Il ne s'applique jamais à
  l'écriture. Retrait prévu quand les connecteurs ont été ré-autorisés.
- À la connexion préproduction, **accepter** `immo:artifacts:read`,
  `immo:artifacts:write` **et `offline_access`** en plus des trois scopes de
  données. Prérequis : le catalogue de l'IdP préprod et le client `immo-mcp`
  déclarent ces scopes (la ligne `immo-mcp` préprod est éligible au
  rafraîchissement).
- En production, depuis la bascule v1.2.20 (2026-11-14), le serveur annonce la
  même liste (scopes de données, scopes artefacts, `offline_access`).
  Prérequis identique : le catalogue de l'IdP prod et la ligne client
  `immo-mcp` prod déclarent ces scopes et autorisent `refresh_token`. Si une
  demande est refusée (`invalid_scope`), vérifier d'abord ce prérequis.

## Étapes

1. Ouvrir **claude.ai → ⚙️ Settings → Connectors**
   (raccourci : `https://claude.ai/settings/connectors`).
2. Cliquer **« Add custom connector »**.
3. Renseigner :
   - **Name** : `Radar immobilier`
   - **Remote MCP server URL** : `https://immo.sent-tech.ca/mcp` (URL exacte, sans `/` final)
4. Ouvrir **Advanced settings** dans la même boîte de dialogue, option
   **« Your own OAuth client »** (ni enregistrement automatique, ni client
   pré-rempli : l'IdP n'expose ni `registration_endpoint`, ni document de
   métadonnées client) :
   - **OAuth Client ID** : coller le client ID fourni ;
   - **Client Secret** : laisser **vide**.
5. Cliquer **Add**. Une fenêtre de connexion `auth.sent-tech.ca` s'ouvre :
   se connecter avec son compte sentropic, puis **accepter** les autorisations.
6. Dans une conversation : ouvrir le menu **Search & tools** (icône curseurs,
   en bas de la zone de saisie) → activer **Radar immobilier**.

## Utilisation

Poser des questions en langage naturel ; Claude appelle les outils du radar :

- « Quels signaux de rezonage récents à Sainte-Catherine ? »
- « Cherche les signaux PPCMOI dans Roussillon »
- « Montre-moi le procès-verbal source de ce signal »

## Dépannage

- **La fenêtre OAuth ne s'ouvre pas / erreur client** : vérifier le Client ID
  (Advanced settings) — champ exact, pas d'espace, secret vide.
- **401 après connexion** : les autorisations n'ont pas été accordées — refaire
  le flux et accepter les scopes.
- **`artifact_scope_denied`** (préproduction) : le scope `requiredScope` n'a pas
  été accordé — déconnecter puis reconnecter le connecteur et accepter les scopes
  artefacts.
- **Le connecteur n'apparaît pas dans une conversation** : l'activer dans
  **Search & tools** (il est désactivé par défaut par conversation).
- **`invalid_target` au retour du login** : l'URL saisie n'est pas l'URL exacte
  (`https://immo.sent-tech.ca` au lieu de `https://immo.sent-tech.ca/mcp`, ou
  `https://immo.sent-tech.ca/mcp/` avec slash final) — ressaisir l'URL exacte,
  sans slash final.
- **`invalid_scope`** : un scope demandé n'existe pas côté IdP (p. ex. `openid`
  ajouté à la main) — ne demander que les scopes listés ci-dessus, puis
  déconnecter et reconnecter le connecteur.

## Références

- Doc officielle Anthropic : *Getting started with custom connectors using
  remote MCP* (centre d'aide support.claude.com).
- Runbook interne serveur : `docs/spec/mcp/immo-mcp-remote-deploy.md`
  (déploiement, OAuth RS, manifests k8s).
