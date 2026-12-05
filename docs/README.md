# docs/ — Navigations-Index

Dieser Ordner ist das kollektive Gedächtnis des idaria-Projekts. Mehrere Agents (Claude Code, teilweise parallel) arbeiten am Projekt — **verbindliche Regeln stehen in [`/AGENTS.md`](../AGENTS.md)**. Dieses README hilft dir, das richtige Dokument in Sekunden zu finden.

## Einstiegsreihenfolge (neue Session, neuer Agent)

1. [`/AGENTS.md`](../AGENTS.md) — Dokumentations-Policy, Kernregeln, Anti-Pattern
2. **dieses README** — Landkarte
3. [`architecture.md`](architecture.md): System-Überblick (Component-Map, Request-Flow), Einstieg vor dem Deep-Dive
4. [`middleware-agent-handoff.md`](middleware-agent-handoff.md) — Vollständige Tech-Übersicht
5. [`changelog.d/`](changelog.d/README.md) (neueste Fragmente) und [`CHANGELOG.md`](CHANGELOG.md) — Was ist zuletzt passiert
6. [`security-architecture.md`](security-architecture.md) — Security-Design-Patterns

## Dokument-Verzeichnis

| Doc | Scope | Update-Frequenz | Wer pflegt |
|---|---|---|---|
| [`/AGENTS.md`](../AGENTS.md) | **Policy** für Multi-Agent-Arbeit | Nur bei Regelwechsel | Jeder, der die Regeln ändert — MIT Changelog-Fragment |
| [`architecture.md`](architecture.md) | System-Überblick: Component-Map, Request-Flow, Key-Decisions. Die **Landkarte** vor den Deep-Dive-Docs | Bei strukturellen Architektur-Änderungen | Feature-Agents |
| [`middleware-agent-handoff.md`](middleware-agent-handoff.md) | Architektur, Layout, Commands, Config, Roadmap — der **primäre** Tech-Einstieg | Bei jeder strukturellen Änderung | Feature-Agents |
| [`upgrading.md`](upgrading.md) | Upgrade- und Migrations-Pfade pro Minor-Version (Env-Vars, Schema, Plugin-API) | Bei jedem Release mit Breaking Changes | Release-Thread |
| [`rca/`](rca/) | Root-Cause-Analysen für operative Incidents (Template + Index) | Nach jedem Incident | Operator / betroffener Thread |
| [`changelog.d/`](changelog.d/README.md) | Changelog-Fragmente: ein File pro PR (`<YYYY-MM-DD>-<slug>.md`), die laufende Chronik aller signifikanten Änderungen (ADR 0380) | Nach jeder Aufgabe | Der Agent, der die Änderung macht |
| [`CHANGELOG.md`](CHANGELOG.md) | Spiegel der Releases; Fragmente werden per `generate-changelog.mjs fold` hineingefaltet. **Nie direkt schreiben** | Beim Fold-PR (Label `changelog-fold`) | Wer foldet |
| [`changelog-journal-2026-07-06-to-2026-12-03.md`](changelog-journal-2026-07-06-to-2026-12-03.md) | Eingefrorenes Journal: der frühere `[Unreleased]`-Block (721 Einträge, alle ausgeliefert) | Nie | — |
| [`security-architecture.md`](security-architecture.md) | Security-Design-Patterns (Vault-Credentials, Proxy-Routes, Scope-Locked Sub-Agents, signed URLs) | Bei Security-Architektur-Änderungen | Security-Thread |
| [`model-gateway-call-sites.md`](model-gateway-call-sites.md) | Jede Modell-Aufrufstelle mit ihrem Ausführungskontext (Spec 2042 §5.10, #2053) und die Lücken bis zum `enforce`-Schritt | Bei jeder neuen Modell-Aufrufstelle | Wer die Aufrufstelle einführt |
| [`creating-plugins.md`](creating-plugins.md) | HowTo: Plugin bauen (Scaffold → Manifest → ZIP) + Publish auf den Hub | Bei Änderungen am Package-Contract / Publish-Flow | Plugin-/Registry-Thread |
| [`teams-multi-agent-identities.md`](teams-multi-agent-identities.md) | HowTo: mehrere idaria-Agenten als eigene benannte Bots in Microsoft Teams (Provisionierung, Team-Zuordnung, Rechte, Persona, Kontext-Memory-ACL) | Bei Änderungen an der Teams-Identitäts-Provisionierung oder an `teamsProvisioner@1` | Epic-#860-Thread |
| [`ai-act-transparency.md`](ai-act-transparency.md) | Was idaria bei KI-Antworten kennzeichnet und was **nicht** (EU AI Act Art. 50) + DE/EN-Textbausteine für die Transparenzseite. Bindend: keine Aussage ohne Codestelle | Bei jeder Änderung an Kennzeichnung oder Provenienz-Markierung | Epic-#642-Thread |
| [`getting-started.md`](getting-started.md) | Lokale Installation, erster Lauf, optionale Features, Troubleshooting (öffentlich, Englisch, aus dem README ausgelagert) | Bei Änderungen an Quickstart, Overlays oder Setup-Wizard | Feature-Agents |
| [`local-dev.md`](local-dev.md) | Runbook der lokalen Testumgebung `scripts/dev-env/idaria-dev`: Kernel + Postgres in Docker (Image-Tag oder Worktree-Build), Admin-UI per `next dev` aus einem `idaria-admin`-Worktree, Seed „Belegschaft“ über die Operator-API, Teams-Dev-Bot über einen Tunnel mit fester URL | Bei Änderungen an `scripts/dev-env/` | Wer die Skripte ändert |
| [`deployment.md`](deployment.md) | Render, Fly.io, eigener Host, Pflicht-Secrets für Produktion (öffentlich, Englisch) | Bei neuen Deploy-Zielen oder Boot-Pflicht-Secrets | Feature-Agents |
| [`rebrand-instance-migration.md`](rebrand-instance-migration.md) | Runbook der einmaligen Instanz-Migration auf den Namen idaria (ADR-0362): `scripts/rebrand/migrate-instance.mjs`, was migriert wird und was nicht, Abläufe für Fly und Compose, Neuinstallation hochgeladener Pakete | Bis alle bestehenden Instanzen migriert sind; danach mit dem Skript löschen | Wer das Skript ändert |
| [`trust-and-privacy.md`](trust-and-privacy.md) | Defaults, Reichweite und Grenzen von Privacy Shield, Verifier, Receipts, Plugins. Die Positiv-Prüfungen von `docsClaimsGuard.test.ts` lesen diese Seite | Bei jeder Änderung an Default oder Grenze dieser Controls | Security-Thread |
| [`readme-guidelines.md`](readme-guidelines.md) | Rolle, Dramaturgie und Wording des Root-README, durchgesetzt von `readmeShape.test.ts`; Begründung, Quellen und Benchmark in [ADR-0011](adr/0011-readme-as-landing-page.md) | Bei Regeländerung | Jeder, der das README ändert |
| [`adr/`](adr/README.md) | Architecture Decision Records mit **Themenlandkarte**: jeder Bereich des Repos und die ADRs, die ihn binden. Pflicht-Abgleich bei jeder Aufgabe (`/AGENTS.md`, „ADR-Abgleich“); `adrIndexGuard.test.ts` hält Dateien, Index und Landkarte zusammen | Bei jeder Architektur-Entscheidung, im selben PR | Wer die Entscheidung trifft |
| [`design.md`](design.md) | Lume, die visuelle Sprache der Operator-UI (die UI selbst liegt seit ADR 0364 in `byte5ai/idaria-admin`; hier nur der eingefrorene Token-Stand für das Plugin-UI-Stylesheet) | Bei Theme-Änderungen | Frontend-Thread |
| [`testing/memory-acl-mutation-record.md`](testing/memory-acl-mutation-record.md) | Memory-ACL-Testplan Schritt 6: jedes Zugriffsprädikat einmal entfernt, welche Suite rot wird, Überlebende und ihre Issues, nächtlicher Stryker-Lauf (Englisch) | Bei neuen Zugriffsregeln oder einem neuen Lauf von `scripts/mutation/handMutate.mjs` | Wer die Memory-ACL-Tests ändert |
| [`competitive/`](competitive/) | Eingefrorene Außenwelt-Analysen (Datum-Suffix): Wettbewerber ([`qm-2026-08.md`](competitive/qm-2026-08.md)) und Protokolle ([`personal-agent-protocol-2026-10.md`](competitive/personal-agent-protocol-2026-10.md): PAP/Poppy ↔ Conductor, Company-Rolle, Operations-Extension) | Nie (eingefroren); neue Analyse = neues File | Der Agent, der die Analyse macht |

## Lebende Docs (öffentliche Untermenge)

Werden aktiv gepflegt, müssen stimmen:
- `AGENTS.md`
- `docs/README.md`
- `docs/middleware-agent-handoff.md`
- `docs/changelog.d/` (Fragmente) und `docs/CHANGELOG.md`
- `docs/security-architecture.md`

> Operator-UI: Quellcode, Tests und i18n-Kataloge liegen seit 2026-11-30 in [`byte5ai/idaria-admin`](https://github.com/byte5ai/idaria-admin) (ADR 0364). Dieses Repo pinnt den ausgelieferten Commit in `admin-ui.json`; `node scripts/admin-ui-checkout.mjs` holt ihn nach `./web-ui`.

> Hinweis: weitere interne Doku (Frontend-Handoff, Graph-Deployment, Day-One-Learnings, Plans) liegt im internen byte5-Repo. Was öffentlich ist, steht hier.

## Konventionen

- **Sprache**: Prosa auf Deutsch (byte5-Arbeitssprache), Code-Identifier + API-Namen englisch.
- **Datum in Doc-Namen**: `YYYY-MM-DD`-Suffix signalisiert eingefroren.
- **Dateinamen-Case**: lowercase mit Bindestrich, außer `README.md`, `CHANGELOG.md`, `AGENTS.md` (Konvention).
- **Headings**: H1 einmal pro File, H2 für Abschnitte, H3 sparsam.
- **Absolute Pfade in Commands** — keine `cd`-Verschachtelung, damit kopierbar.

## Wo ein Fakt NICHT steht

Wenn du einen Fakt dokumentieren willst und keinen passenden Ort findest:
1. Prüfe die Tabelle oben
2. Zweifel → Changelog-Fragment in `docs/changelog.d/` + Hinweis „gehört eigentlich nach X"
3. Konsolidierung erfolgt später — wichtig ist, dass der Fakt persistiert ist

## Meta-Regel

Jede signifikante Änderung an diesem Repo erzeugt **mindestens** ein Changelog-Fragment (`docs/changelog.d/`, ADR 0380). Viele erzeugen zusätzlich einen thematischen Doc-Update. **Kein Changelog-Fragment = Aufgabe nicht fertig.**

— byte5
