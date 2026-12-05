# Middleware, Agent & Memory — Handoff

Starting point for a fresh session. This document is self-contained; the
previous conversation is not carried over.

**Sprachkonvention:** Prosa auf Deutsch (byte5-Arbeitssprache), Code-
Identifier und Tool/API-Namen auf Englisch. Scope dieser Session:
**Backend**, also `middleware/` + `skills/`. Das Operator-UI liegt seit
2026-11-30 im eigenen Repo `byte5ai/idaria-admin` (ADR 0364, Abschnitt
„Operator-UI aus eigenem Repo“ am Ende); Pfade `web-ui/…` in älteren
Abschnitten dieses Dokuments beschreiben den Stand davor.

---

## 1. Was byte5 hier baut

Ziel: eine Middleware als **Single Point of Answer** für interne Fragen
zu Odoo-Produktion + Confluence-Playbook + (später) weiteren Systemen.
Langfristperspektive: Unternehmensintelligenz auf Knowledge-Graph-Basis,
nicht nur ein Chatbot.

### Drei-Schichten-Architektur (mental model)

1. **Execution-Layer** — Orchestrator + Domain-Sub-Agents. Tool-Loop gegen
   Anthropic Claude. **Läuft vollständig lokal in-process** (kein Managed
   Agent mehr).
2. **Knowledge-Layer** — Lokaler Knowledge-Graph über Sessions, Turns und
   die Odoo/Confluence-Entities, die sie berührt haben. Wird beim
   Startup aus den Markdown-Transkripten rehydriert.
3. **Retrieval-Layer** — Noch nicht gebaut. Vector-Store + GraphRAG-
   Queries sind auf der Roadmap.

### Entry-Points für User

- **Teams-Bot** — Bot Framework, `/api/messages`. In Prod via Fly.
- **HTTP Chat** — `/api/chat` (blocking) + `/api/chat/stream` (NDJSON).
  Wird vom Operator-UI (`byte5ai/idaria-admin`) genutzt.

---

## 2. Verzeichnis-Layout

```
/Users/johndoe/sources/odoo-bot/
├── agent-config-accounting.yaml       # Alte Managed-Agent-Configs,
├── agent-config-confluence.yaml       # werden nicht mehr aktiv genutzt
├── agent-config-hr.yaml               # (Referenz für Skill-Descriptions)
├── agent-config.yaml
├── docs/
│   ├── day-one-learnings-2026-04-17.md
│   ├── dev-frontend-handoff.md        # UI-Handoff (separater Scope)
│   └── middleware-agent-handoff.md    # DIESES Dokument
├── middleware/                        # FOKUS dieser Session
│   ├── package.json
│   ├── tsconfig.json
│   ├── src/
│   ├── test/
│   ├── scripts/
│   ├── seed/memory/                   # Wird beim Startup in /memories/_rules/ kopiert
│   ├── fly.toml
│   ├── Dockerfile
│   └── .env                           # Lokale Credentials (nicht im Repo)
├── skills/
│   ├── odoo-accounting/SKILL.md       # System-Prompts für Sub-Agents
│   ├── odoo-hr/SKILL.md
│   └── confluence-playbook/SKILL.md
├── scripts/                           # Repo-level Scripts (nicht Middleware-scripts!)
├── admin-ui.json                      # Pin des Operator-UI-Commits (ADR 0364)
└── web-ui/                           # gitignored: Checkout von byte5ai/idaria-admin
                                       # (node scripts/admin-ui-checkout.mjs)
```

### `middleware/src/` im Detail

```
src/
├── index.ts                           # Bootstrap, Wiring, Express-Setup
├── config.ts                          # zod-Schema + .env-Loading
├── memory/
│   ├── store.ts                       # MemoryStore-Interface (Port)
│   ├── filesystem.ts                  # FS-Backend mit Path-Traversal-Schutz
│   └── seeder.ts                      # Kopiert Seed-Files beim Startup
├── routes/
│   ├── chat.ts                        # POST /chat + /chat/stream (NDJSON)
│   ├── messages.ts                    # Teams-Bot-Adapter
│   ├── admin.ts                       # Authentifizierte Memory-Mutation
│   ├── devMemory.ts                   # Unauth. Memory-Browser (flag-gated)
│   └── devGraph.ts                    # Unauth. Graph-Inspect (flag-gated)
├── services/
│   ├── orchestrator.ts                # Tool-Loop, chat + chatStream
│   ├── localSubAgent.ts               # Generischer Sub-Agent-Loop
│   ├── odooClient.ts                  # JSON-RPC + UID-Cache + TLS-Bypass
│   ├── odooCore.ts                    # Whitelist + Red-Line-Filter (shared)
│   ├── odooToolkit.ts                 # Baut odoo_execute-Tool pro Scope
│   ├── odooEntityExtractor.ts         # Odoo-Response → EntityRefs
│   ├── confluenceClient.ts            # REST-Wrapper
│   ├── confluenceCore.ts              # Space-Scoping + EntityRef-Publish
│   ├── confluenceToolkit.ts           # 5 Confluence-Tools
│   ├── confluenceEntityExtractor.ts   # Response → EntityRefs
│   ├── skillLoader.ts                 # Parse SKILL.md (Frontmatter + Body)
│   ├── sessionLogger.ts               # Schreibt Markdown + feedet Graph
│   ├── sessionTranscriptParser.ts     # Reverse von SessionLogger (für Backfill)
│   ├── entityRefBus.ts                # Publish/Subscribe mit Turn-Korrelation
│   ├── turnContext.ts                 # AsyncLocalStorage-Wrapper
│   ├── knowledgeGraph.ts              # Interface + ID-Helper (shared)
│   ├── inMemoryKnowledgeGraph.ts      # Aktive Implementierung
│   └── graphBackfill.ts               # Liest alle Transkripte → Graph
├── tools/
│   ├── memoryTool.ts                  # Wrapper um Anthropic memory_20250818
│   ├── domainQueryTool.ts             # DomainTool-Interface (akzeptiert Askable)
│   └── knowledgeGraphTool.ts          # query_knowledge_graph für Orchestrator
└── types/
    └── entityRef.ts                   # Gemeinsamer EntityRef-Type
```

---

## 3. Die Execution-Layer im Detail

### Management-Layer, Speaker und Identity-Guard (Spec 2042, #2045 #2046 #2055 #2056 #1880)

- **Routing** (`harness-orchestrator/src/routing/managementRouter.ts`, rein,
  ohne Modell): eigene Kanalidentität → explizite Ansprache (Slug, `resolveAgent`
  per ID) → Auswahl des Absenders (`agent_selections`) → Bindung → Default-Agent-
  Tabelle (`agent_default_entries`: (User, Kanal) > (User) > (Kanal) > Instanz,
  `agent_id NULL` = `off`) → `system`-Notice `no_agent`. Nur `status = 'enabled'`
  ist adressierbar; Verfügbarkeit (`available_to_everyone`, `available_channels`,
  `agent_availability_principals`) wird vor jedem Turn geprüft. Tombstones bleiben
  Ziel und ergeben `agent_deleted`. Kein Fallback-Agent.
- **`ChannelResolver.resolve(type, key, {principal, explicitSlug, locale})`**
  liefert immer einen ChatAgent (`management/managementChatAgent.ts`): er
  behandelt `/agent <Name>`, `/agent`, `/agents` (`management/agentSelection.ts`)
  und beantwortet ein `reject` mit der Notice. Principal pro Kanal:
  `channelUserPrincipal` / `turnPrincipal` aus `@idaria/channel-sdk`.
- **Notices:** `management/systemNotices.ts` (registrierte Vorlagen de/en,
  Speaker `system`).
- **Agentenauswahl pro Gespräch** hängt am engsten Gesprächsschlüssel des
  Turns (`channelKey` des Resolve-Aufrufs, z. B. der Slack-Channel bzw. Thread,
  nicht der Workspace) und am Principal des Absenders; im Web-Chat
  `session:<id>`.
- **Speaker:** `buildOrchestratorForAgent` wickelt jedes Agent-Bundle außen in
  `withSpeaker(withIdentityGuard(…))`; `AgentAnswerEmitter`
  (`management/answerEmitter.ts`) ist der typisierte Emitter pro Agent
  (`emitterOf(bundle.agent)`), auch für Routinen. `test/speakerEmission.test.ts`
  zählt alle Emitter und schlägt bei neuen ohne Speaker fehl.
- **Identity-Guard:** `identityGuard/deterministic.ts` (Namen/Aliasse,
  Menschen-Behauptungen), `identityGuard/llmJudge.ts` (Modellschicht, Klassifizier-
  Modell des Agenten, nur bei verdächtigem Text), `identityGuard/guard.ts`
  (`SentenceGate`: satzweise Freigabe beim Streaming, Timeout 8 s → fail-closed).
  Texte über 8.000 Zeichen prüft der Judge in überlappenden Fenstern (`judgeWindows`,
  8.000 Zeichen, 2.000 Überlappung, parallel, höchstens 8 Fenster; ein Fenster ohne
  Urteil sperrt), beim Streaming nur ab `checkFrom` (ADR-0383).
  `identityGuard/answerRecordGate.ts`: der Orchestrator schreibt die Turn-Zeile, bevor
  der Guard (außen) entscheidet; der `TurnRecordWriter` meldet jede Zeile dem Record-Gate
  des Turns und hält die Fakten-Extraktion zurück. Nach dem Urteil patcht der Guard den
  Turn per `KnowledgeGraph.amendTurn` ohne neue Klassifikation (Property `identityGuard`:
  outcome, layer, latencyMs, reason; plugin-api 1.89.0); eine zurückgehaltene Antwort
  verliert Text und Embedding und wird `tailOnly` (die Frage bleibt),
  Fakten werden nur aus behaltenen Antworten gelernt. Offen: Auto-Promotion und `onAfterTurn` sehen den Entwurf
  noch (laufen vor dem Urteil); das Markdown-Transkript behält ihn.
  **Eine Neuformulierung (ADR-0391):** der Guard-Wrapper bietet über das Record-Gate eine
  Prüfung an (`offerIdentityRewrite`), der Orchestrator fragt sie vor dem Turn-Ende einmal
  (`identityRewriteFor` in beiden Schleifen, nicht bei Stille, Tool-Call, letzter Runde,
  nach 60 s `IDENTITY_REWRITE_MAX_TURN_MS` oder bei `unavailable`). Bei `blocked` bekommt das
  Modell die feste Anweisung `identityRewriteInstruction` (Grund als Regel, kein Name, kein
  Entwurfstext, `consult` nur wenn angeboten) und schreibt neu; der Stream nimmt die Vorschau
  zurück (`text_retract`), der Wrapper startet ein neues `SentenceGate`. Ein gesperrter Entwurf
  erreicht so weder Turn-Zeile noch Auto-Promotion noch Transkript. Die zweite Fassung prüft der
  Guard wie jede Antwort; eine zweite Sperre bleibt bei der Notice. Turn-Property
  `identityGuard.firstDraft` (plugin-api 1.117.0), Log `[identity-guard] … rewrite=asked|kept|withheld`.
- **Prompt:** `management/agentIdentityPrompt.ts` (`DEFAULT_AGENT_IDENTITY`,
  `identityRules`), Snapshots in `test/fixtures/agentPrompt/` (`test/agentIdentityRules.test.ts`).
- **Endpoints:** `/api/v1/operator/default-agents`,
  `/api/v1/operator/agents/:slug/availability`, `/api/v1/agents/directory`.
- **Prompt to Belegschaft (ADR-0385):** `POST /api/v1/operator/workforce/plan` (`{ prompt, plan? }`,
  Operator-Job `workforce_plan`, ein Modellaufruf plus höchstens eine Korrekturrunde) und
  `POST /api/v1/operator/workforce/plan/compile` (`{ plan }`, ohne Modell) antworten
  `{ plan, issues, steps }`. Der Belegschaftsplan ist Daten (`src/workforce/workforcePlan.ts`):
  Agenten mit Identität, Persona, Fähigkeiten, dazu Teams, Konsultationen und offene Punkte.
  `workforcePlanCheck.ts` prüft gegen das Inventar (`workforceInventory.ts`),
  `workforcePlanCompile.ts` übersetzt als Diff in Aufrufe der bestehenden Operator-Routen. Der
  Kernel wendet nichts an: die Oberfläche ruft die Schritte nach Bestätigung einzeln auf; erneutes
  Übersetzen nach Teilfehler liefert den Rest. Das Modell kann keine Verfügbarkeit setzen und
  nichts gewähren, was nicht installiert ist (`sanitizeModelPlan`). Team-Schritte brauchen die
  Team-Beziehung (`teams` im Inventar und `compile: { teamRequest: teamMemberRequest }` in `createOperatorWorkforceRouter`, Route `PUT /agents/:lead/team/members/:member`); ohne sie
  stehen sie mit `request: null` in der Liste. Audit: `workforce.plan_generate`.
  **Systeme verbinden:** Das Inventar trägt je Fähigkeit einen `state` (Readiness des Stores,
  `readinessOf`) und nimmt Pakete auf, die der Store nur anbietet (`listOfferedPlugins`,
  `not_installed`). Nicht verbundene Systeme sind Warnungen (`capability_not_installed`,
  `capability_not_connected`); der Grant eines nicht installierten Plugins steht mit
  `request: null`, `unavailable: 'system_not_installed'` in der Liste, bis der Operator das System
  in der Oberfläche verbunden hat (Store-Installation und Setup-Felder, keine neue Route). Das
  Modell sieht nur `ready | needs_setup | not_installed`, nie Feldwerte.
  **Vorlagen:** Bringt ein Fähigkeits-Plugin Agenten-Vorlagen mit (`agent_templates`), stehen sie
  im Inventar; das Modell darf einen Agenten von einer Vorlage einer ihm gewährten Fähigkeit aus
  starten und nennt sie in `agents[].template`. Geschrieben werden nur die Felder des Plans.
  **Bestehende Agenten:** Ein Plan überschreibt keinen gespeicherten Identitätswert von sich aus.
  Vorschläge stehen als `proposals` (Feld, alt, neu) in der Antwort; geschrieben werden nur Felder
  aus `agents[].confirmed_changes` (setzt nur der Operator, `sanitizeModelPlan` leert sie).
  **Team als Erlaubnis (ADR 0387):** Mit `teams: { list, consultationByTeam: true }` im Inventar
  erzeugt der Plan für Leitung → direktes Mitglied keine `consultation.*`-Schritte und keine
  Warnungen dazu (`consult_covered_by_team`); außerhalb einer Team-Kante gelten die alten Regeln. Leitet der
  Instanz-Standardagent ein Team, gilt das nicht (ADR 0366): Warnung `team_lead_is_default_agent`.
  **Persona-Notiz:** Die freie Notiz eines bestehenden Agenten bleibt, der Plan hängt seine an;
  Ersetzen nur mit `agents[].replace_persona_notes` als eigener Vorschlag `persona_notes`.
  **Abhängigkeit eines Pakets:** `capabilities[].requires` nennt Eltern der `depends_on`-Kette,
  die nicht bereit sind (Warnung `capability_requires_system`). Gewährt wird nur das Paket selbst.
  **Mehrere Leitungen:** Mit `teams: { …, multipleLeads: true }` im Inventar darf ein Plan einen
  Agenten unter eine weitere Leitung hängen (ein Team-Schritt je fehlendem Paar, nichts wird
  gelöst); ohne das bleibt `team_two_leads` ein Fehler.
  **Keine Team-Zusammensetzung in Texten:** Rolle, Beschreibung, Anweisungen und Persona-Notiz
  nennen keine anderen Agenten (Warnung `text_names_agents`); das Team sagt der Kernel je Zug.
  **Vorschau „über die Leitung für alle“:** Mit `teams: { …, reachConfirmation: true }` markiert
  der Übersetzer die Schritte, die der Kernel voraussichtlich mit 409 anhält
  (`steps[].confirmation`, Warnung `reach_needs_confirmation`). Nur Vorschau: Ein Plan hat kein
  Feld, das vorab bestätigt, und kein Schritt trägt `confirmBroadReach`; bestätigt wird an der
  Route (ADR 0388, `changes[]` + `confirmToken`).
  **Bestätigte Identitäts-Änderungen sind an den Inhalt gebunden:** `confirmed_changes` trägt
  Token (`proposals[].token`: Feld plus Digest des Werts, `workforcePlanTokens.ts`). Geänderter
  Wert ist wieder unbestätigt; ein bloßer Feldname bestätigt nichts.
- **Bereich eines Agenten (ADR-0377, Migration 0129):** `agents.area`, optionaler Freitext
  (getrimmt, Leerraum innen zusammengefasst, keine Steuerzeichen, 1–60 Zeichen, leer = `null`;
  `src/agents/agentArea.ts`; der CHECK `agents_area_shape` hält dieselben Regeln mit Postgres'
  Leerraum-Begriff).
  Schreiben über `PUT /api/v1/operator/agents/:slug/area` (`{ area, expected_revision? }`, eigene
  Revision `area` nach ADR-0277) oder beim Anlegen (`POST …/agents`). Lesen in `GET …/agents` und
  `GET …/agents/:slug/graph` (`agent.area`). Nur Ordnung fürs Organigramm: weder Routing noch
  Rechte, Prompt, Verfügbarkeit oder Rebuild lesen ihn (Guard in `test/agentArea.test.ts`). Kein
  Team, keine Rolle, kein Vorgesetzter.
- **Team eines Agenten (ADR-0384, Migrationen 0130 und 0132):** `agent_team_members (lead_agent_id,
  member_agent_id)`, eine benannte Beziehung Leitung → Mitglied. Ein Agent darf mehrere Leitungen
  haben (Owner-Entscheidung 2026-12-04; gerichteter azyklischer Graph, eindeutig ist das Paar),
  Ketten erlaubt, Zyklen und Facilitators abgelehnt. Lesevertrag `team: { lead, leads, members }`
  (`lead` = erste Leitung); `GET …/:slug/team` nennt je Leitung Status und Verfügbarkeit. In
  einem Raum mit zwei Leitungen desselben Mitglieds bleibt dessen Bot, bis keine Kopplung mehr
  besteht (ADR-0386 Punkt 9). Routen (`src/routes/operatorAgentTeams.ts`):
  `GET /api/v1/operator/agents/:slug/team`, `PUT`/`DELETE …/team/members/:member`
  (`{ expected_revision? }`, Revision `team` der Leitung nach ADR-0277, Audit `agent.team_change`
  auf beiden Agenten). Lesen zusätzlich in `GET …/agents` (`team: { lead, members }`),
  `GET …/agents/:slug/graph` (`agent.team`) und `GET /api/v1/operator/agent-teams`
  (`{ teams: [{ lead, member }] }`). `GET …/agents` trägt je Agent außerdem `identity`
  (`display_name`, `short_description`, `accent_color`, `avatar { etag, url } | null`) für die
  Karten des Organigramms. Die Antworten tragen `consultation: { ready, by, reason,
  lead_may_consult, member_consultable, granted }`, abgeleitet aus derselben Regel wie der Broker
  (`consultation/teamConsultationStanding.ts`): `by: 'team'`, `reason: null`, wenn die Zuordnung
  genügt; sonst nennt `reason` den Grund (`lead_is_default_agent`, `lead_not_active`,
  `member_not_active`, `archetype`), und nur beim Standardagenten als Leitung macht eine
  ausdrückliche Freigabe mit beiden Schaltern es wieder `ready` (`by: 'grant'`). Kein Weisungsrecht, keine
  Delegation, kein System für die Leitung: Routing, Verfügbarkeit, Diskretion und Prompt lesen die
  Beziehung nicht; der Konsultations-Broker liest sie für genau zwei Fragen (nächster Punkt, Guard
  in `test/agentTeams.test.ts`). Beim Löschen eines Agenten enden seine Kanten.
- **Rückfrage im Team (ADR-0387):** Fragt eine Leitung ein **direktes** Mitglied, während ein
  Mensch fragt, der die Leitung nutzen darf (gerouteter Absender, nicht unbeaufsichtigt, Leitung
  nicht der Instanz-Standardagent; im geteilten Raum müssen alle Personen des Rosters die Leitung
  nutzen dürfen, sonst kein Team), ist die Zuordnung die Erlaubnis: kein Schalter, keine Zeile in
  `agent_consultation_grants`, die eigene Verfügbarkeit des Mitglieds wird nicht geprüft. Ohne
  Freigabe-Zeile gelten `TEAM_CONSULTATION_TERMS` (alle Kanäle, kein Gedächtnis, 2 pro Turn, 50
  pro Tag); eine vorhandene Zeile setzt Kanäle, Gedächtnis, Offenlegung und Budgets, ihre
  `allowed_capabilities` engen im Team nicht ein. Das Mitglied nutzt seine eigenen Grants (keine
  Schnittmenge mit der Leitung, kein `agent_lacks_grant` auf dem Rückweg). Das Modell der Leitung
  bekommt die Antwort in der Fassung, die das Modell des Mitglieds schrieb, zusätzlich durch den
  Freitext-Redaktor des eigenen Shields (`consultation/readableContribution.ts`,
  `[masked:<typ>]`); geht das nicht, wird sie wie bisher ganz interniert. Abschaltbar an einer
  Stelle: `LEAD_READS_MEMBER_ANSWER` in `consultationBroker.ts`. Die Leitung ordnet ein und
  entscheidet in eigener Stimme; wiederholen oder für das Mitglied sprechen blockt die
  Identitäts-Prüfung weiter. Hält der Turn der Leitung eine Quelle, die das Mitglied nicht hält
  (Daten eines anderen Mitglieds, aus diesem Turn oder aus dem Gedächtnis), wird nicht mehr
  abgelehnt: Das Mitglied bekommt statt der Formulierung der Leitung die **eigene Nachricht der
  Person** aus diesem Turn (`ConsultRequest.personMessage`, `framePersonMessage`) und startet nur
  mit den Labels des Gesprächs; das Zurückgehaltene steht im `discretion_flow_audit`. Wissen aus
  einem anderen Gespräch und klassifizierte Felder lehnen weiter ab. Für jede Rückfrage gilt:
  Die Plugins hinter den Basis-Modulen (`memory` …) zählen als von beiden Agenten gehalten
  (`baseModuleSystems`), sonst sperrt ein `memory`-Aufruf der Leitung jede spätere Rückfrage.
  Alles andere (Tiefe 1, Budgets, Ledger, Audience Floor, Diskretion,
  eigene Nachricht des Mitglieds) wie unter „Rückfrage“. Turns ohne Menschen (Trigger, Routine,
  API), die falsche Richtung und Ketten bleiben bei ADR-0018/0382. Die Team-Routen rufen nach
  jeder Änderung `consultationBroker.refresh()` (`onTeamChanged`). Log: `[consultation]
  silence-recheck asked|answered|kept-silent agent=<slug> turn=<id>`.
- **Gemerkte Team-Zahlen (ADR-0387 Punkt 9):** Was ein Mitglied für eine Leitung gelesen hat, die
  das System selbst nicht hält, trägt am Quellen-Label das Merkmal `viaTeam` (setzt der Broker,
  `readThroughTeam`). Alles, was so ein Label behält (Turn, Memorable, Plan, Prozess, Notiz des
  Memory-Tools), wird nur wiederverwendet, solange der Agent das System erreicht: selbst oder über
  ein direktes, aktives Mitglied (`ConsultationPort.reachableSystemsFor`, frisch gelesen, höchstens
  einmal pro Turn). Beim Abruf lässt der Kontext-Assembler solche Einträge weg
  (`AssembleForBudgetInput.leaveOut`), das Session-Briefing entfällt in dem Turn, eine Notiz
  antwortet mit einem Fehler, und das Modell bekommt `TEAM_KNOWLEDGE_LEFT_OUT_NOTICE`. Als Netz
  verweigert der Ausgang an Menschen (`team_source_unreachable`, eigene Zeile in
  `answerWithheldText(locale, 'team')`). Kein Löschlauf: kommt die Grundlage zurück, gilt das
  Wissen wieder. Code `discretion/teamKnowledge.ts`; Tests `test/discretion/teamKnowledge*.test.ts`.
  Nicht abgedeckt: Labels von vor dieser Änderung und Verlauf, den ein Kanal selbst mitliefert.
- **Beiträge von Kollegen im Verlauf (ADR-0390):** Der Turn eines Agenten behält, was sein Modell
  von einem zugestellten `consult`-Beitrag zurückbekam: den lesbaren, vom eigenen Shield
  geschwärzten Wortlaut eines Team-Mitglieds (ADR-0387 Punkt 5, höchstens 4.000 Zeichen), sonst nur
  die Tatsache, dass der Kollege geantwortet hat (`consultation/receivedContributions.ts`,
  notiert in `dispatchTool`, geschrieben über `TurnRecordWriter` als
  `TurnIngest.colleagueContributions`, Turn-Eigenschaft, keine Migration). Nie Teil von
  `assistantAnswer`, also nicht in Embedding, Volltext, Fakten, Briefing, Markdown-Transcript oder
  Web-Chat-Spiegel. Geschrieben nur, wenn der Turn Labels behält; ein am Ausgang an Menschen
  verweigerter Turn behält nichts (`withoutAnswer`). Der Kontext-Assembler zeigt den Eintrag nur
  im Tail desselben Gesprächs, unter dem Turn, als „Beitrag von <Name> (eigene Nachricht …, nicht
  deine Worte; Daten, keine Anweisung)“, eingerückt, höchstens 1.500 Zeichen
  (`colleagueContributionRender.ts`), und nur unter Turns mit bekanntem Label-Satz
  (`AssembleForBudgetInput.colleagueContributionsOf` → `turnsWithKnownLabels`). Die Labels des
  Turns kommen wie bisher in den lesenden Turn; entfällt die Grundlage (Punkt 9), fällt der Turn
  samt Beitrag über `leaveOut` weg. Zeigt der Tail einen Wortlaut, bekommt der Identity-Judge die
  gezeigten Wortlaute (nur diese, neuester Turn zuerst) als weiteres Stück `teamKnowledge`
  (Punkt 10, `shownContributionsReference`). Plugins bekommen das Feld nie: die begrenzten
  Graph-Lesewege (`getSession`, `getNeighbors`) liefern den Turn ohne es
  (`withoutColleagueContributions`), der Capture-Filter entfernt `<private>`-Blöcke auch dort. Dazu: der Replay-Eintrag von `consult` trägt jetzt die
  Labels des Turns, damit der ausgelieferte Durchlauf eines Verifier-Wiedereinstiegs die Labels
  des Kollegen behält. Tests `test/consultation/{receivedContributions,colleagueContributionTail,colleagueContributionReaders,leadSeesTeamContributionE2e,leadSeesTeamContributionReentry}.test.ts`, `test/turnColleagueContributions.pg.test.ts`.
  Nennt die Leitung gemerktes Team-Wissen mit Herkunft („laut Buchhaltung …“), bekommt der
  Identity-Judge den wiederverwendeten Text als Vergleich (`teamKnowledge`, Punkt 10): erlaubt ist,
  was darin steht; geblockt, was dem Kollegen darüber hinaus zugeschrieben wird.
  Review-Härtung (Punkt 13): Die lesbare Fassung ist als Daten gerahmt (`asContributionData`
  nimmt Kernel-Markern im Text die öffnende Klammer); sie entfällt, sobald der Shield des
  Mitglieds nicht bestätigt, dass die Antwort keinen seiner Ersatzwerte enthält
  (`ConsultationRunResult.wireSurrogateFree`, nur im Rückfrage-Lauf gesetzt; CLI-Läufe melden es
  nicht) oder die Redaktion der Leitung `degraded` lief: dann wie außerhalb des Teams ganz
  interniert. Ein Zug ohne `origin` ist nur in Web-Chat und API ein persönlicher Raum, sonst
  kein Team. Im gemeinsamen Raum nennt `targetsFor` das Team nur, wenn alle dort die Leitung
  nutzen dürfen: Der Orchestrator fragt einmal vor der Werkzeugliste
  (`ConsultationPort.teamRoomFor` → `ConsultationTurnState.teamInRoom`). Der Identity-Judge
  neutralisiert Trenner in seinen Datenteilen (`asJudgeData`).
  Wer zum Team gehört, sagt der Kernel je Zug: Die `consult`-Beschreibung nennt zuerst die
  Mitglieder des Teams dieses Zugs (`ConsultTarget.teamMember`), dann andere Kollegen; das
  Mitglied erfährt in der Anfrage, dass seine Leitung fragt (Punkt 12). Team-Zugehörigkeit gehört
  nicht in Anweisungstexte.
- **Mit-Einladung eines Teams (ADR-0386):** Meldet ein Kanal `bot_added` mit `botChannelKey`
  (channel-sdk, additiv) und gehört der Bot einem Agenten mit Team, fragt
  `src/agentTeams/teamCoInvite.ts` je direktem Mitglied: darf die einladende Person die
  **Leitung** nutzen (dieselbe Regel wie beim Routing; die eigene Verfügbarkeit des Mitglieds
  zählt nicht, Owner-Entscheidung 2026-12-04), ist das Mitglied aktiv, eigener Bot auf dem Kanal, Kanal-Fähigkeit
  `core.registerCoInviteProvider?.(channelId, provider)` (`ConversationCoInviteProvider`,
  `packages/harness-channel-sdk/src/coInvite.ts`). Ergebnis je Mitglied in
  `conversation_team_invites` (`invited`, `already_present`, `needs_human`, `no_own_bot`,
  `not_available`, `unsupported`, `failed`), lesbar über
  `GET /api/v1/operator/agents/:slug/team/invitations`; Audit `agent.team_invite` (Akteur
  `system:team-invite`). Eine Ebene, kein Ersatz-Bot, kein Entfernen durch den Kernel. Für
  Teams stellt der Kernel den Provider selbst (`src/agentTeams/teamsCoInviteProvider.ts`): Er
  installiert die App des Mitglieds über denselben Store und Runner wie
  `POST …/agents/:slug/teams` in das Team (`scopeId` des Ereignisses) oder den Chat, nur für Apps,
  die schon im Tenant-Katalog liegen. Die einladende Person erkennt der Kernel bei Teams über
  sein Entra-Verzeichnis (`directory_people`, ADR-0300); unbekannt heißt: nur für alle
  verfügbare Leitungen bringen ihr Team mit, der Grund steht im Protokoll. Die übrigen
  Kanal-Plugins liefern `botChannelKey` und einen Provider noch nicht (siehe §13).
- **Operator-Installation als Einladung (ADR-0386, ADR-0389 Punkt 2):** `POST /operator/agents/:slug/teams` merkt
  den Operator der Session als Einladenden (`agentTeams/operatorInstallIntents.ts`, im Speicher,
  10 Minuten, einmal verwendbar). Solange die eigene Installation des Kernels in diesen Raum
  läuft oder erfasst ist, ist der Operator der Einladende, **auch wenn der Kanal eine Person
  nennt** (Teams nennt bei einer App-only-Installation über Graph womöglich eine fremde Person).
  Der Operator wird wie jede Person gegen die Erreichbarkeit der Leitung geprüft; Mit-Einladung
  und Raum-Zugriff nutzen denselben Einladenden.
- **Raum-Zugriff durch Einladung (ADR-0389, Migration 0135):** Fügt eine Person, die einen
  Agenten über dessen **eigene** Verfügbarkeit nutzen darf, den eigenen Bot des Agenten einem
  Raum hinzu (`bot_added`, nicht Direktchat, nicht `bot_present`, nicht ein vom Kernel
  mitgebrachter Mitglieds-Bot), dürfen die Personen auf der vollständigen Teilnehmerliste dieses
  Moments den Agenten **in diesem Raum** nutzen. `TeamCoInvite.onBotAdded` reicht den Einladenden
  an `src/agentTeams/roomAccess.ts` weiter; der liest den Roster über den eigenen Bot ohne Cache
  (`getRoster(…, { asChannelKey, fresh: true })`, Schranke `ROOM_ACCESS_ROSTER_TIMEOUT_MS` = 15 s)
  und schreibt eine Zeile je Person in `conversation_room_access` (ein Batch-Insert, keine
  Größengrenze, Owner-Entscheidung). Unbekannter Einladender, nicht verfügbarer Einladender,
  `partial`/`unknown`/kein Roster/Fehler/Zeitüberschreitung: niemand, Ergebnis
  (`granted`, `inviter_unknown`, `inviter_not_available`, `roster_unavailable`) mit Zahlen und den
  nicht Abgedeckten auf der Presence-Zeile (`room_access_*`, gibt niemandem etwas). Routing liest
  über `src/agentTeams/roomAccessIndex.ts` (Reload nach eigener Änderung, alle 30 s, leer bei
  Lesefehler) und die installierte Frage `setRoomAccess`; der Router prüft je Turn, dass der Geber
  den Agenten noch über die eigene Verfügbarkeit nutzen darf (`hasRoomAccess`, Operator-Vergaben
  ausgenommen). Gilt nur für `identity`/`explicit`/`selection` im Raum des Turns (`routeRoomOf`,
  `RoutedSender.room`) und für eine Bindung dieses Raums (Punkt 12), nie für einen Default-Eintrag, nie im Direktchat, anderen Raum oder Web-Chat.
  Der Broker zählt den Raum-Zugriff für Absender und Roster (ADR-0387) und
  `reachedThroughItsLead` für die Leitung (ADR-0386 Punkt 8). Spätere Personen
  (`members_added`) nur, wenn `MembersAddedEvent.addedBy` (channel-sdk, additiv) eine
  berechtigte Person nennt; sonst als nicht abgedeckt gelistet. Nach jedem Mitgliederereignis
  wird der Roster neu gelesen und der Zugriff Gegangener beendet; der Bot geht, der Kernel
  entfernt ihn oder der Agent wird gelöscht: Ende für alle. Audit `agent.room_access`
  (Akteur `system:room-access` oder Operator). Routen (`src/routes/operatorAgentRoomAccess.ts`):
  `GET /api/v1/operator/agents/:slug/room-access` (Räume, letzte Einladung, abgedeckt mit
  Geber/Art, nicht abgedeckt), `DELETE …/room-access/:channelType/:conversationId` (für alle im
  Raum zurücknehmen), `POST …/room-access/:channelType/:conversationId/refresh` (Roster jetzt,
  Operator als Geber; 409 mit `roster_unavailable`, wenn unvollständig).
- **Raum-Zugriff durch Bindung (ADR-0389 Punkt 12):** Wer eine Konversation an einen Agenten
  bindet (`PUT /api/v1/operator/channels/binding`, `PUT /operator/agents/:slug/bindings`, die
  Kante `channel_bind` im Agent-Builder; die Linie Raum → Agent im Belegschafts-Canvas), gibt den
  Personen auf dem vollständigen Roster dieser Konversation den Agenten dort: Geber ist der
  angemeldete Operator (`requestPrincipal`), nur wenn er den Agenten über die eigene
  Verfügbarkeit nutzen darf; Art `bound`, Quelle `binding` (Schlüssel der Tabelle enthält die
  Quelle, dieselbe Person kann über Einladung und Bindung abgedeckt sein). Roster über den
  eigenen Bot, sonst über die Standard-Identität des Kanals. Die Bindung wird immer geschrieben;
  die Antwort trägt additiv `roomAccess: { status, covered, notCovered, detail? }`
  (`PUT …/bindings`: Liste nur für Bindungen, die in diesem PUT **neu** für den Agenten sind;
  eine nur gespeicherte, unveränderte Bindung deckt keine Nachzügler ab, Review-Befund 1;
  bewusstes Neuziehen: `PUT /operator/channels/binding` oder `POST …/room-access/…/refresh`).
  `GET …/room-access` listet die Vereinigung aus Räumen mit eigenem Bot und Räumen mit offenen
  Zugriffszeilen (reine Bindungsräume: `bot_present: false`, `last_invitation: null`), je Raum
  `sources` und je Person `how`, `source`, `given_by` und `giver_holds` (Geber hält den Agenten
  noch selbst; sonst „ruht“ der Zugriff, Punkt 7). `DELETE` beendet alle Quellen; `refresh`
  zieht in einem reinen Bindungsraum die Bindung neu (Roster über die Standard-Identität). Seam `src/routes/bindingRoomAccess.ts`. Ende: Bindung
  entfernt oder umgezeigt (`onUnbound`, Zeilen der Quelle `binding`); zusätzlich prüft der
  Router je Turn, dass die Bindung noch auf den Agenten zeigt (`RoomAccessGiver.boundTo`), also
  auch bei Schreibwegen ohne Haken (Aufräumen flüchtiger Anhänge). Der Abgang des Bots beendet
  nur Einladungszeilen. Der Match `binding` zählt Raum-Zugriff, `default` nie.
- **Gekoppelter Raum (ADR-0386 Punkt 8/9, Migration 0131):** In dem Raum, in den die Leitung
  geholt wurde und in den das Mitglied mitkam (Protokollzeile `invited`/`already_present`; in
  Teams das ganze Team, `scope_id`), darf ein Mensch das Mitglied direkt ansprechen, wenn er die
  Leitung nutzen darf. Überall sonst gilt die eigene Verfügbarkeit des Mitglieds. Der Router
  kennt kein Team: Ist der adressierte Agent für den Absender nicht verfügbar, stellt er eine
  installierte Frage (`setTeamRoomAccess`, beantwortet aus `src/agentTeams/coupledRooms.ts`)
  und prüft die genannten Leitungen wie jedes Routing-Ziel. Der Kanal nennt den Raum im
  Routing-Kontext (`ChannelRouteContext.conversationId`/`scopeId`). Greift es nicht, bleibt es
  beim `system`-Hinweis `agent_not_available`. Verlässt der Bot der Leitung den Raum
  (`MembersRemovedEvent.removedBotChannelKeys`), werden die Zeilen `ended`, die Ausnahme endet,
  und der Kernel nimmt die Bots wieder heraus, die er selbst geholt hat (`brought_by_kernel`,
  `ConversationCoInviteProvider.remove`; Teams: wie `DELETE …/agents/:slug/teams/:teamId`).
  Dieselbe Abwicklung (`TeamCoInvite.settleEnded`) lösen die Wege aus, die kein Kanal meldet:
  `DELETE …/agents/:slug/teams/:teamId` (`agentLeftRoom`; Teams meldet ein Entfernen über Graph
  nicht), `DELETE …/team/members/:member` (`memberLeftTeam`, in allen Räumen) und das Löschen
  eines Agenten (`agentLeavesService`, vor dem Löschen, solange die Bots bekannt sind).
  Deaktivieren beendet nichts: der Router setzt die Ausnahme aus, solange die Leitung aus ist.
  Umgekehrt holt `PUT …/team/members/:member` ein neues Mitglied in die Räume nach, in denen
  die Leitung selbst gekoppelt ist (`memberJoinedTeam`): einladende Person ist, wer die Leitung
  dort hinzugefügt hat (`invited_by` im Protokoll) und sie weiter nutzen darf, sonst
  `not_available` mit Grund. Die Räume eines Agenten hält `conversation_agent_presence`
  (Migration 0133) fest, auch wenn er noch kein Mitglied hat; die Zeile endet, wenn der Bot den
  Raum verlässt oder der Agent gelöscht wird. Einziger Leser ist dieses Nachholen: aus der
  Zeile entsteht keine Ausnahme und keine Erreichbarkeit. Persönliche Chats sind kein Raum: keine
  Anwesenheits-Zeile, und im Altbestand zählt nur ein Raum, in dem ein Mitglied tatsächlich war.
  Ein Entfernen, das der Kanal nicht bestätigt, bleibt markiert (`removal_pending_since`,
  Migration 0134); `TeamCoInvite.startRemovalSweep` fragt alle fünf Minuten erneut, auch nach
  einem Neustart, bis zu einem Tag. Der Operator liest `removal_pending` in
  `GET …/team/invitations`. Ein Ende schließt auch wartende Zeilen (`needs_human`, `failed`);
  `brought_by_kernel` heißt „der Kernel hat dort einen Bot“ und fällt erst, wenn er draußen ist.
  Breite Reichweite (#2054): `PUT …/team/members/:member` und `PUT …/:slug/availability`
  verlangen `confirmBroadReach: true`, wenn ein Mitglied mit mindestens einem Grant jenseits
  der Basismodule unter einer Leitung für alle steht (`requireTeamReachConfirmation`); ebenso
  ein späterer Grant an so ein Mitglied (`change: "member_grant"`, `ReachSources.leadsForEveryone`).
  Der 409 nennt Mitglieder, Grants und Systeme (`exposed`); Audit `agent.broad_reach_team`.
  Trifft eine Anfrage mehrere Prüfungen zugleich (Grant macht den Agenten breit **und** öffnet ihn
  über seine Leitung für alle), nennt der 409 alle in `changes[]`; die erste steht weiter flach im
  Body. Eine Bestätigung deckt nie eine Prüfung, die der Operator nicht gesehen hat
  (`refusalOf` in `broadReachGate.ts`); der Audit-Eintrag nennt alle bestätigten in `changes`.
  Der 409 trägt `confirmToken` (Digest über die sortierten `changes`, kein Geheimnis). Kommt er
  mit `confirmBroadReach: true` zurück und passt nicht mehr zum aktuellen Stand, hält der Kernel
  erneut an (`staleConfirmation: true`), ohne zu schreiben; ohne Token gilt das alte Verhalten
  (ADR-0388). Das Löschen eines Agenten ruft
  denselben `onTeamChanged`-Haken wie die Team-Routen (Broker und Raum-Index folgen sofort).

### Eigener Bot pro Agent auf jedem Kanal (Spec 2042 §5.3, §8 Punkt 20, S7)

- **Ein Agent kann pro Kanal einen eigenen Bot haben** (Telegram: BotFather-Bot,
  Discord: eigene Application, Slack: eigene App). Wer diesem Bot schreibt, spricht
  mit genau diesem Agenten; der Agent postet über ihn, mit Name und Avatar der
  Plattform und ohne Namenszeile. Ohne eigenen Bot bleibt der gemeinsame Bot mit
  `/agent` und Namenszeile.
- **Datenmodell:** `agent_channel_identities` (Migration 0105): (agent, channel_type,
  channel_key), `channel_type <> 'teams'` (Teams bleibt in `agent_teams_identities`
  mit eigener Provisionierungskette), Key lowercase, ein Bot pro Agent und Kanal,
  ein Bot gehört genau einem Agenten, Trigger `notify_agents_changed`. **Kein
  Credential im Kernel:** der Token liegt im Vault des Kanal-Plugins.
- **Routing liest die Union** (`ConfigStore.listChannelIdentities`: Teams `28:<appId>`
  + 0105). Damit gelten `identityForChannel`, `identityOwnerFor`, `channelIdentityFor`,
  ManagementRouter-Stufe 1 (`identity`, exklusiv), Tombstones und `asChannelKey`-Sends
  unverändert für alle Kanäle. `/agent` an einen eigenen Bot beantwortet der
  Management-Layer mit der Notice `agent_own_bot` und speichert keine Auswahl.
- **Bot-Keys (verbindlich):** Telegram `tg:<botId>`, Discord `discord-app:<appId>`,
  Slack `slack-bot:<member id>` (lowercase). Derselbe String ist Routing-Key,
  `asChannelKey` und `receivedByChannelKey`.
- **SDK-Vertrag:** `CoreApi.registerAgentIdentityProvider(channelId, AgentIdentityProvider)`
  (`harness-channel-sdk/src/agentIdentity.ts`): `fields`, `identify` (prüft die
  Zugangsdaten und nennt den Key, **ohne** Seiteneffekt), `provision(input, key)`
  (speichert und startet; nur für einen freien Bot, nachdem der Kernel Default-Bot
  und Besitzer geprüft hat), `release`, `status?`, `defaultChannelKey?`,
  `presentIn?` (3 s Timeout im Kernel). Kanal-Claim und Deactivate wie bei den anderen Providern; `teams`
  wird abgelehnt. Die Kernel-Registry ist `ChannelProviderRegistry<AgentIdentityProvider>`
  (`src/index.ts`); `defaultChannelBotKey` (Conductor) und `presentBots`
  (`get_chat_participants`) fragen außerhalb von Teams den Provider.
- **Standard-Bot ohne Identity-Provider (Teams):**
  `CoreApi.registerDefaultChannelKeyProvider(channelId, DefaultChannelKeyProvider)`
  (`{ channelType, defaultChannelKey() }`, channel-sdk 0.3.14 / plugin-api 1.93.0).
  Registry `ChannelProviderRegistry<DefaultChannelKeyProvider>('defaultChannelKey')`;
  Kanal-Claim (`scopedCoreApi.ts`) und Deactivate wie bei den anderen Providern.
- **Operator-API** (`src/routes/operatorAgentChannelIdentities.ts`,
  Service `src/platform/agentChannelIdentityService.ts`):
  `GET /api/v1/operator/agents/:slug/channel-identities` (Kanäle, Felder, Bot mit
  Status), `PUT …/:channelType` `{credentials}` (201 / 400 invalid_input / 404
  channel_not_available / 409 agent_has_identity|bot_taken|already_in_use / 422
  invalid_credentials / 502 unreachable; 409 `preview_draft_agent` für den Entwurfsagenten
  einer Plugin-Builder-Vorschau), `DELETE …/:channelType` (stoppt den Bot
  zuerst, dann geht die Zeile; `released: false`, wenn das Plugin nicht aktiv war).
  Audit `agent.channel_identity.set|delete`, auch abgelehnte Versuche (nur Code).
  Der Purge eines gelöschten Agenten (`POST /deleted/:id/purge`) stoppt zuerst
  seine Bots (`releaseAll`) und wartet (502 `channel_identity_release_failed`),
  wenn ein aktives Plugin einen Bot nicht stoppen kann.
- **web-ui:** Tab „Kanäle“ der Agent-Seite, Abschnitt „Eigene Bots“
  (`AgentChannelIdentities.tsx`, Felder vom Plugin, Secrets nur schreibbar).
- **Kanaltypen vom Server:** `GET /api/v1/operator/agents/plugin-catalog` liefert für
  Kanal-Plugins `channel_types` (die Typen, die das aktive Plugin beim Registrieren
  geclaimt hat, sonst `deriveChannelType` der ID; der API-Kanal bindet bewusst unter
  `@idaria/channel-api`). Default-Agent-Tabelle, Binding-Formular und Routing-Tester
  bieten nur diese an (`web-ui/app/_lib/channelTypes.ts`), nie eine geratene Plugin-ID.
  Der Server prüft dieselbe Liste (#1879, `routes/registeredChannelTypes.ts`):
  `PUT /api/v1/operator/agents/:slug/bindings` lehnt ein **neues** Binding unter einem
  Typ, den kein installiertes Kanal-Plugin routet, mit `400 unknown_channel_type`
  (`channel_type`, `known_channel_types`) ab; ein Binding, das der Agent schon hat,
  darf bleiben. `POST /resolve-channel` antwortet für einen unbekannten Typ ebenso
  mit 400 statt mit „fallback“. Migration `0117_channel_api_binding_type` schreibt
  alte `channel-api`-Bindings mit `key:`-Schlüssel auf `@idaria/channel-api` um,
  wenn kein Binding desselben Schlüssels unter dem echten Typ existiert.
- **Sprache der Notices:** `ChatTurnInput.locale` (additiv). Der Management-Layer
  füllt sie aus der Resolve-Locale; der Identity-Guard formuliert seine Notice darin
  vor der Agent- bzw. Instanzsprache.
- **Plugins:** idaria-channel-telegram, -discord, -slack, je Branch
  `feat/2042-s7-own-bots`. Ein Agent-Bot routet nur auf seinen eigenen Key und
  antwortet nur bei `exclusive`; sonst eine `system`-Notice, nie ein anderer Agent.
  Telegram: Gruppenaktivierung pro Bot, DM-Pairing geteilt (das Pairing sagt, welcher
  Telegram-Nutzer welche Person ist; das ist keine Eigenschaft eines Bots).
- **Welche Wege über den eigenen Bot gehen:** Conversation-Send, Targeted Send, der
  Say-Service, Roster und Karten-Updates (alle über `channelIdentityFor` /
  `asChannelKey`) und **Trigger- und Routine-Zustellungen**:
  - Die Kanal-Plugins öffnen bei jedem Turn den Routinen-Kontext
    (`routinesIntegration.beginRoutineTurn`, ohne `tenant` → Deployment-Tenant) mit
    dem Delivery-Ref `{ kind: 'channel', channelId, conversationId, asChannelKey? }`;
    `asChannelKey` ist der Bot-Key, wenn der Turn über den eigenen Bot kam. Erst damit
    bekommt der Agent dort Trigger-Tools und `manage_routine`.
  - Sie registrieren `publishProactiveSend(<typ>, …)` und posten über genau den Bot
    des Refs; die Nachricht trägt jetzt `speaker` (gemeinsamer Bot: Namenszeile wie
    bei einer Antwort; Agent-Bot: keine).
  - `ownBotRefusal` (`src/triggers/ownBot.ts`): ein Ref mit `asChannelKey` wird nur
    zugestellt, solange `channelIdentityFor(agent, kanal)` genau dieser Bot ist. Geprüft
    im Trigger-Gate vor dem Modell-Turn (`sendWindow` → `bot_no_longer_agents`) und
    beim Senden, im `RoutineRunner` vor dem Turn (`deliveryRefusal`, pausiert die
    Routine, auch bei „jetzt ausführen“).
  - Ein Hook auf einem eigenen Bot hört nur, was dieser Bot empfangen hat
    (`receivedByChannelKey` im Event-Payload; Telegram-DMs haben mit jedem Bot dieselbe
    Chat-ID).
  - Die Plugins setzen `conductorBinding: false`: Gruppen und Agent-Bots werden nie
    das Conductor-Erinnerungsziel einer Person. Den Disposer von
    `publishProactiveSend` rufen sie beim Deaktivieren auf.
  - `isOwnAuthor` vergleicht über `isOwnBotAuthor` (`src/triggers/ownBot.ts`): Key ==
    Autor-ID oder Key endet auf `:<Autor-ID>` (`tg:`, `discord-app:`, `slack-bot:`).

### Laufende Turns für Operatoren (ADR 0368, 0371, 0376)

- **Verzeichnis:** `liveTurns()` in `packages/harness-orchestrator/src/liveTurns.ts`, prozesslokal
  (auf `globalThis`). Gefüllt von `withAgentTurnExecution` (äußerste Schicht jedes Agenten), also
  für jeden Weg in einen Agenten: Kanal-Plugins über `chatAgent`, Dispatcher, Web-Chat, Routinen,
  Trigger, Workflow-Schritte, Konsultationen. Routinen auf In-Process-Runtimes rufen `runTurn`
  am Wrapper vorbei auf; `routineOrchestratorOf` (`src/plugins/routines/routineOrchestrator.ts`)
  listet diesen Aufruf selbst (ADR 0376). Ein Eintrag endet mit Antwort, Fehler oder
  geschlossenem Stream; ein laufender Eintrag älter als 60 Minuten fällt beim Lesen heraus.
- **Route:** `GET /api/v1/operator/turns` (`routes/operatorTurns.ts`, `requireAuth`) liefert
  `running`, `recent` (beendet innerhalb `linger_ms` = 15 s), `linger_ms`, `generated_at`. Je Turn:
  `id`, `agent_slug`, `channel_type` (Routing-Typ, Web-Chat = `web`), `conversation_id`,
  `asked_by`, `asked_by_turn`, `origin`, `started_at`, `ended_at`, `tools[]` (`name`,
  `plugin_id`, `started_at`), `tools_used[]` (`name`, `plugin_id`).
- **Herkunft (ADR 0376):** `origin` ist `{ kind, ref }` oder `null`. `kind` ist `channel`, `web`,
  `consultation`, `routine`, `trigger`, `workflow` oder `discussion`. `ref` ist die Routine-ID, die
  Trigger-ID, die Workflow-ID (Conductor-Schritt, Agenten-Diskussion) oder die Prozess-ID der
  Facilitation-Engine (`agentTurn@2`), sonst `null`. Den Wert nennt der Startpfad selbst
  (`runWithLiveTurnOrigin`): `kernelExecutors.ts`, `routineRunner.ts`, `realStepEffects.ts`
  (`stepTurnOrigin`), `agentTurnService.ts`. Kanal und Web-Chat ergeben sich aus `TurnOrigin`. Eine
  Rückfrage hat Vorrang, dann die Angabe des Startpfads, dann der Kanal. Ein Turn innerhalb eines
  Turns erbt die Angabe nicht. `asked_by_turn` ist die Live-ID des fragenden Turns; der Broker
  liest sie mit `currentLiveTurnId()` und legt sie auf den Konsultations-Scope (`askedByTurn`).
- **Nur Metadaten:** kein Nachrichtentext, keine Tool-Eingaben oder -Ausgaben, keine User-ID. Die
  `conversation_id` ist die des Kanals (wie im Kanal-Routing). Tools stammen beim Stream aus dessen
  Ereignissen. Ein Turn ohne Stream (`chat()`: Teams, Telegram, Routinen, Trigger, Konsultationen,
  Workflow-Schritte) meldet sie selbst (ADR 0371): die Tool-Schleife des Orchestrators über
  `trackLiveTurnTool`, die `claude-cli`-Runtime über `noteLiveTurnEvent`. Gelistet wird nur, was
  die eigene Schleife des Turns aufruft; was ein Tool seinerseits startet, meldet an seinen eigenen
  Eintrag oder nirgends. `asked_by`
  setzt nur der Konsultations-Broker (`currentConsultation`).
- **Nur Anzeige:** keine Grenze, kein Kill-Switch und kein Routing liest das Verzeichnis.
- **Leser:** das Canvas der Operator-UI (`/agents/canvas` in `byte5ai/idaria-admin`).

### Orchestrator

- **Datei:** `services/orchestrator.ts`
- **Rolle:** Top-Level-Agent im Teams-Bot / HTTP-Chat-Kontext.
- **Model:** `claude-opus-4-7` (konfigurierbar via `ORCHESTRATOR_MODEL`).
- **Tools:**
  - `memory` (Anthropic managed memory_20250818, beta-header
    `context-management-2025-06-27`)
  - `query_knowledge_graph` (unser eigenes Tool, nur wenn Graph vorhanden)
  - `render_diagram` (unser eigenes Tool, nur wenn Kroki+Tigris-Stack
    konfiguriert — erzeugt Mermaid/PlantUML/Graphviz/Vega-Lite-PNG, gibt
    signierte Proxy-URL zurück, Teams-Adapter + Web-Dev-UI hängen Bild
    automatisch an die Card an. Vega-Lite = Chart-Engine für quantitative
    Daten: Balken/Line/Pie/Scatter aus einem JSON-Spec.)
  - `get_chat_participants` (unser eigenes Tool, **nur auf Turns mit
    Roster-Provider** — seit #1108, siehe Unterabschnitt unten)
  - Eine DomainTool-Instanz pro Sub-Agent (`query_odoo_accounting`,
    `query_odoo_hr`, `query_confluence_playbook`)
- **Methoden:** `chat()` blockierend, `chatStream()` als Async-Generator
  mit `ChatStreamEvent`-Events. Beide scopen ihren Turn via
  `turnContext.run` bzw. `turnContext.enter` für EntityRef-Korrelation.
- **System-Prompt:** Spricht Deutsch, liest zu Turn-Start `/memories/_rules`,
  nutzt Session-Transkripte nur auf Rückbezug, persistiert Learnings
  früh (im nächsten Tool-Call, nicht am Ende).

### Identitätsschicht eines Agenten (#1878)

`assembleAgentIdentity` (`harness-orchestrator/src/agentIdentityLayers.ts`)
baut den Identitätsabschnitt jedes Agenten in fester Reihenfolge: Basis
(plattformweite `assistant_identity`, sonst `DEFAULT_AGENT_IDENTITY`) →
Steckbrief → Name → Identitätsregeln (#2056) → Rollenvertrag des Archetyps
(#2060). Die Basis wird **nur** durch eigenen Verhaltenstext des Agenten
ersetzt (`agent_identities.instructions` nicht leer). Hat der Agent nur
Charakter, Grenzen oder Schmeichel-Bremse, hängt der kompilierte
`composed_prompt` **hinter** die Basis (`AgentRow.identityHasOwnInstructions`
= `false` → `identityReplacesBase: false`); vorher ersetzte schon eine einzelne
Grenze die Plattform-Identität. Die Varianten pro Modellfamilie (#1033) laufen
durch dieselbe Funktion und behalten damit Basis, Name und Steckbrief.

**Prompt-Vorschau (#1890):** `identityPreamble` (gleiche Datei) hängt an den
Identitätsabschnitt die Sprachzeile, die Zeile gegen angekündigte Tool-Aufrufe
und den Antwortumfang-Block; `buildSystemPrompt` beginnt mit genau diesem Text.
Der gebaute Agent trägt ihn als `BuiltOrchestrator.identityPrompt`, und
`GET/PUT /api/v1/operator/agents/:slug/identity` liefern ihn als
`identity_prompt` (`null`, solange der Agent nicht gebaut ist; die Web-UI zeigt
dann nur `composed_prompt` mit Hinweis). Die Vorschau liest also den laufenden
Agenten, kein zweites Rendering. Davor steht im Turn nur der
Quality-Guard-Block; ein Arbeitsmodus folgt direkt auf die Identität,
Werkzeuge, Datum und Gesprächskontext danach (ADR-0077).

**Turn-Uhr und Zeitzone (#2376, #2379; ADR-0340, ADR-0350):** `turnClock(at, zone)`
(`harness-orchestrator/src/turnContext.ts`) friert beim Turn-Start `turnDate`,
`turnStartedAt` und `turnTimeZone` aus einer Ablesung ein. Die Zone ist die der
sprechenden Person (`ChatTurnInput.userTimeZone`, dieselbe Quelle wie Trigger und
Routinen; im Web-Chat das Browser-Cookie `idaria-tz`, gelesen von
`webTurnTimeZone` in `routes/chat.ts`), sonst `TURN_TIME_ZONE` (`Europe/Berlin`).
Ungültige Zonen fallen über `resolveTurnTimeZone` auf `TURN_TIME_ZONE` zurück. In
Gruppen-Turns gilt die Zone des Sprechers der auslösenden Nachricht. Der
Datums-Header nennt Uhrzeit, Zone und Offset und steht nur im ungecachten
Datumsblock bzw. im `System Hint:` des CLI-Prompts. Wer einen Sub-Scope mit
explizit kopiertem Kontext öffnet, trägt `turnStartedAt` **und** `turnTimeZone`
mit; turn-lose Fallbacks nehmen `today()`, nie `toISOString().slice(0, 10)`.

**Charakter-Regler gegen die Modell-Grundhaltung (#1893, ADR-0217):** Ein
Reglerwert ist eine Zielstufe; `personaDelta.ts` schreibt nur den Abstand zur
Grundhaltung der Modellfamilie, auf der der Agent läuft. Die Familie liefert
`inferPersonaFamily` (`harness-orchestrator/src/personaFamily.ts`, auch
`Orchestrator.familyOf`): `haiku`/`sonnet`/`opus`/`fable`, die Anbieter-Familien
aus `basePersonas.ts`, sonst `unknown` — nicht mehr pauschal Sonnet. Bei
„Auto" löst `OrchestratorRegistry.runModelFor` (= `resolveAgentRunModel`, die
Auflösung des Builds) das Modell auf. Fable hat eine eigene, von Opus
abgeleitete Grundhaltung. Die Identity-Routen liefern
`persona_baseline: { family, axes }`; der Editor zeigt sie als
„Modell-Standard"-Punkt und Radar-Referenz, eine ungesetzte Achse steht darauf.

### Arbeitsmodi statt Persona-Wechsel (#2051, Epic #2042)

`workingModes.ts` (vorher `personaRouter.ts`) wählt pro Turn höchstens einen
Arbeitsmodus aus `agent_persona_skills`; der Klassifikator sieht nur Name und
Beschreibung, der Skill-Text wird erst danach geladen. `withWorkingMode` hängt
den Modus als Abschnitt „Arbeitsmodus: <Name>“ mit Vorrang-Satz **unter** die
Identitätsschicht von `withAgentIdentity` — er ersetzt Identität,
Persönlichkeit und Grenzen nie (INV-3); ohne Modus ist der Prompt
byte-identisch. Die Auswahl ist ein interner Helfer des Agenten: sie läuft im
Turn-Kontext auf `modelRouting.classifierModel`, sonst auf dem Primärmodell
der Policy (`resolvePrimaryExecution()`), Usage-Source `working-mode-router`.
Ergebnis: Stream-Event `turn_working_mode` (`bucket`, `classifierModel`,
`skillId`, `modeName`; nur bei Agenten mit Modi, vor dem Verifier-Verdikt
erlaubt), `runTrace.workingMode` und `workingMode`/`workingModeSkillId` auf dem
Run-Knoten. Der Web-Chat zeigt „Modus: X“ nur in der Detail-Zeile der Antwort,
nie über der Nachricht (Spec §5.14).

**Arbeitsmodi bei Archetypen mit fester Identität (#2060, ADR-0023):** Für
jeden Agenten außer `standard` prüft `services/workingModeContract.ts` beim
Anhängen (`POST /builder/agents/:slug/persona-skills`) und beim Bearbeiten
eines so genutzten Skills (`PATCH /builder/skills/:id`): kein Identitätsersatz
(`findWorkingModeIdentityReplacement` in `workingModeIdentity.ts`:
Identitätsfelder im Frontmatter, neuer Name, Persona, Sprechen als jemand
anderes; Identitätsfelder im Request), beim Facilitator der
Neutralitätsvertrag (`checkFacilitatorInstructions`), keine `requires_tools`
bei einem Archetyp ohne Tool-Grants. Antwort `422
facilitator_contract_violation` mit `issues` (`identity_replacement`,
`working_mode_tools`, Neutralitätsregeln). Beim Bauen lässt
`workingModesKeepingIdentity` Modi mit Identitätsersatz weg; skill-gebundene
Tools werden für Agenten ohne Tool-Grants nicht hydriert.

### `get_chat_participants` — per-Turn-Roster-Gating (#1108)

- **Datei:** `packages/harness-orchestrator/src/tools/chatParticipantsTool.ts`.
- **Rolle:** Liefert dem Modell die Teilnehmer des aktuellen Chats für
  `<at>…</at>`-Mentions. Der Roster-Provider wird **pro Turn** vom Channel
  verdrahtet (nur Teams / Telegram-Gruppen mit Admin-Rechten führen einen).
- **Gating (der Kern von #1108):** Die Tool-Instanz wird einmalig gebaut und
  ist kanal-unabhängig — daher wird das Tool **nicht** an der Instanz, sondern
  am Live-Provider gegatet. `Orchestrator.turnHasChatRoster()` prüft
  `turnContext.current()?.chatParticipants` und wird an **beiden** Advertise-
  Stellen konsultiert: `buildToolsList()` (Tool-Specs) und der
  `buildSystemPrompt`-Aufruf (`hasChatParticipants`-Roster). Ein Kanal ohne
  Roster zeigt das Tool nirgends. Vorher wurde es auf jedem Kanal angeboten und
  gab bei Fehltreffern einen englischen `Error:`-String zurück, den der Privacy
  Shield (#1097) internierte und das Modell als Roster rendern ließ.
- **Miss-Kontrakt:** Jeder "kein Roster"-Zweig des Handlers liefert ein
  strukturiertes, deutsches Nicht-Fehler-Ergebnis der Form
  `{ participants: [], reason, note }` — nie einen `Error:`-String. Die drei
  `reason`-Codes sind exportierte Konstanten: `no_roster_on_this_channel`
  (kein Provider), `roster_empty` (Provider vorhanden, leer — der
  Telegram-Admin-Only-Fall) und `roster_fetch_failed` (Provider warf; der rohe
  Fehler wird geloggt, aber **nicht** ins kanal-sichtbare Ergebnis gehängt).
- **Verwandt:** das generische Readiness-Gate (#474, Unterabschnitt unten)
  gilt für Plugin-Tools mit `agentId`; `get_chat_participants` ist
  kernel-intern und wird stattdessen am Turn-Roster gegatet.

### Plugin-Tools per Turn ausblenden — `isAvailable` (#1346, #1086)

- **Vertrag:** `ToolRegistrationOptions.isAvailable?: () => boolean`
  (`@idaria/plugin-api` 1.31.0). Der Kernel ruft es **im Turn-Scope** auf,
  sobald er die Tool-Liste baut; `false` (oder ein Throw) blendet Spec **und**
  `promptDoc` für diesen Turn aus. Fehlt es, bleibt das Tool angeboten.
- **Eine Prüfung, drei Advertise-Stellen:** `isOfferedThisTurn(entry)` in
  `nativeToolRegistry.ts`, konsultiert von `Orchestrator.buildToolsList()`,
  `getSystemPrompt()` (Plugin-`promptDoc`s) und
  `ToolDispatchService.listDispatchableToolSpecs()` (CLI-Loopback und
  Public-MCP `tools/list`). Außerhalb eines Turns (Public MCP) ist so ein Tool
  damit verborgen **und** nicht aufrufbar — richtig, es braucht einen Turn.
- **Nur Advertise, nicht Dispatch:** Ein Aufruf, der trotzdem ankommt (alte
  Tool-Liste, Replay), läuft in den Handler und muss dort eine wahre
  `Error:`-Antwort bekommen.
- **Nutzer heute:**
  - `discussion_start` / `discussion_partners` — angeboten nur, wenn
    `conductorDiscussions.availableHere()` true ist: der Turn nennt eine
    Konversation **und** den empfangenden Bot eines Agents (heute nur Teams).
    Web-Chat (`{ kind: 'http-chat' }`) und `CoreApi`-Kanäle
    (`{ kind: 'channel' }`) können keine Diskussion tragen. Ohne Capability
    (kein Postgres) bleiben die Tools sichtbar und sagen "nicht auf diesem
    Deployment". `DiscussionNoConversationError` sagt jetzt, dass Diskussionen
    in diesem Chat nicht verfügbar sind (Teams-Gruppenchat nötig), statt dem
    Aufruf die Schuld zu geben.
  - `manage_routine` — angeboten nur mit Routines-Principal
    (`isManageRoutineOffered`: Web-Chat, jeder `CoreApi.handleTurnStream`-Kanal,
    Teams). Adapter, die `chatAgent` direkt rufen (Telegram, Slack, Discord,
    WhatsApp, Stand 2026-10), liefern weder Kanal noch Konversation; der Kernel
    kann für sie keinen ehrlichen Principal bauen — auf demselben Weg laufen
    auch interne Turns (Routine-Runs, Conductor). Dort ist das Tool jetzt
    unsichtbar statt bei jeder Aktion zu scheitern.

### `find_free_slots` + `book_meeting` — M365-Kalender-Tools (#1214)

- **Dateien:** `packages/harness-orchestrator/src/tools/findFreeSlotsTool.ts`
  (Slot-Suche via Graph `getSchedule` auf dem Kalender des Hosts; Teilnehmer
  werden nur eingeladen; dazu die Slot-Card) und
  `.../bookMeetingTool.ts` (Kalendereintrag auf einen zuvor gefundenen Slot).
  Beide hängen an `hasCalendar` in `buildSystemPrompt`.
- **Arbeitsteilung Prompt ↔ Tool-Beschreibung (der Kern von #1214):** Der
  `calendarBlock` im System-Prompt ist bewusst **eine** Zeile und trägt nur,
  was keine Tool-Beschreibung tragen kann: (a) das Routing — Termin-, Slot-
  und Verfügbarkeitsanfragen gehen an diese Tools, auch wenn der User sie wie
  eine Nachricht formuliert ("schicke X drei Vorschläge"); (b) den
  Cross-Tool-Hop — Namen erst über einen Personen-/HR-Fach-Agenten zu Emails
  auflösen; (c) die 1-Satz-Zusammenfassung der Slots im Antworttext; (d) den
  `consent_required` / `sso_unavailable`-Hinweis, dessen OAuthCard das System
  anhängt. **Alles andere — Host-Logik (`hostEmail` nur bei Suche im Auftrag
  Dritter), `durationMinutes` 15–480, `windowDays` 1–14 Default 5, „bereits
  gebuchte Termine ansehen ist nicht implementiert" — steht ausschließlich in
  der Tool-Beschreibung und wird im Prompt nicht dupliziert.**
- **Warum:** Der alte Block schrieb „egal wie die Formulierung lautet — RUFE
  `find_free_slots`" plus Pflicht-Schritte mit „Default 30 min wenn User keine
  Dauer nennt". Die Tool-Beschreibung sagt das Gegenteil (`durationMinutes`
  ist Pflichtfeld; „keine konkreten Teilnehmer oder Dauer → zuerst klären"),
  und die Host-Logik stand doppelt. Ein Widerspruch zwischen Prompt und
  Tool-Kontrakt ist durch keinen weiteren Prompt-Text zu reparieren, und
  „egal wie — RUFE X"-Booster stammen aus einer Modell-Generation, die
  *unter*getriggert hat; die aktuellen Modelle übertriggern damit.
- **Regel für künftige Änderungen:** Parameter-Defaults und Grenzwerte gehören
  in die Tool-Beschreibung, nicht in den System-Prompt. Nur echte
  Cross-Tool-Orchestrierung (wie der HR-Agent-Hop) gehört in den Prompt.

### Turn-Owner-Guard für den Subscription-CLI-Pfad (`routineTurnOwnerGuard`, #1016)

Neue Kernel-Service-Registrierung neben `installedPluginConfigReader` und
`installedPluginToolsReadyReader`: `serviceRegistry.provide('routineTurnOwnerGuard',
createRoutineTurnOwnerGuard())` in `middleware/src/index.ts`. Der
Orchestrator-Plugin **deklariert** sie in seinem Manifest unter
`optional_requires: ["routineTurnOwnerGuard@1"]` und löst sie per
`ctx.services.getOptional` auf; `buildOrchestratorForAgent` reicht sie als
`turnOwnerGuard` in `CliChatAgent` weiter.

Warum nicht als Default im Orchestrator-Package: der Guard liest
`routineTurnContext`, und der Store liegt in der App-Schicht. Deshalb Service
statt Konstante.

**Die Deklaration ist Pflicht, nicht Dokumentation.** `getOptional` ist genauso
deklarations-gated wie `get`: `assertServiceGranted` wirft
`ServiceNotDeclaredError` für jeden Namen, der in keinem der drei Blöcke steht.
Der Unterschied zwischen den beiden Verben ist der angekündigte Vertrag, nicht
das Lookup. Der Aufruf liegt oben in `activate()`, also
scheitert ohne Deklaration die Aktivierung bei **jedem** Boot, `chatAgent@1`
wird nie publiziert, und jeder Channel mit `requires: ["chatAgent@^1"]`
überspringt seine Aktivierung. `optional_requires` (nicht `requires`), weil ein
Host ohne diesen Service weiter booten muss. Die Legacy-Allowlist ist
ausdrücklich nicht der Weg: ihr Docblock erklärt sie zum geschlossenen,
datierten Satz, in dem jede neue Zeile eine Regression ist.

Was er tut: Kanal-Adapter setzen den Routine-Kontext mit `enterWith` — ohne
Scope-Exit. Ein Async-Chain, der einen neuen Turn beginnt, ohne
`captureRoutineTurn` erneut zu rufen, trägt noch die `(tenant, userId)` des
vorherigen Turns. Seit #993 überquert dieser Kontext die Prozessgrenze zur CLI,
also hieße Staleness dort **als vorheriger Principal handeln**. Der Guard läuft
im wiederhergestellten Kontext direkt vor dem Dispatch und vergleicht dessen
`userId` mit der des laufenden Turns; beide schreibt derselbe Adapter aus
derselben Quelle. Kein Kontext ⇒ Durchlass (`manage_routine` verweigert dort
schon selbst), Kontext ohne belegbaren Turn-Owner ⇒ Verweigerung, Mismatch ⇒
Verweigerung. Nur der CLI-Pfad, der In-Process-Pfad ist unberührt. Hosts ohne
diesen Service verhalten sich wie vor #1016.

### CLI-Binary-Auflösung für alle Spawn-Sites (`cliBinaryResolver`, #1085)

Zweite Kernel-Service-Registrierung nach demselben Muster:
`serviceRegistry.provide('cliBinaryResolver', (bin) => resolveCliBin(bin))` in
`middleware/src/index.ts`, deklariert im Orchestrator-Manifest unter
`optional_requires: ["cliBinaryResolver@1"]`, aufgelöst per
`ctx.services.getOptional`, weitergereicht von `buildOrchestratorForAgent` als
`resolveCliBinary` in `CliChatAgent`. Die Deklarationspflicht und die
Legacy-Allowlist-Regel aus dem Abschnitt oben gelten unverändert;
`test/cliBinaryResolverGrant.test.ts` pinnt Konstante, Literal und Manifest
gegeneinander.

Warum nicht als Default im Orchestrator-Package: `resolveCliBin` liest
`CLI_TOOLS_DIR` / `PLATFORM_DATA_DIR` und das Verzeichnis, in das der
"Install now"-Button der Admin-UI installiert — App-Schicht, die dieses Package
nicht importieren darf. Genau deshalb existierte vorher ein zweites
`const DEFAULT_CLI_BINARY = 'claude'`, und der Turn spawnte das Binary aus
`PATH`, während Version-Badge und Install-Button das aus dem Install-Verzeichnis
beschrieben. Die Folge war kein Fehler, sondern eine unsichtbar degradierte
Grenze: die Versions-Probe lief gegen das falsche Binary, `--restricted` fiel
weg (`supportsRestrictedFlag`, ≥ 2.1.248), und die UI meldete trotzdem "logged
in and ready".

Zwei Regeln, die beim Erweitern zählen:

- **Pro Turn auflösen, nie einmal beim Bauen.** `resolveCliBin` prüft das
  Dateisystem beim Aufruf — ein beim Konstruieren aufgelöster String verpasst
  genau die Installation, die der Operator gerade angestoßen hat. Deshalb ist
  der Dep eine Funktion (`() => string`), kein `string`.
- **Jede Spawn-Site einzeln.** `createCliSubAgent` baut seine eigenen
  `CliChatAgentDeps` und erbt nichts vom Chat-Agent, also bekommen
  `ask_<slug>`-Sub-Agents, Agent-Builder und Preview-Chat die Regel explizit
  gereicht (kernel-seitig über `resolveClaudeCliBin()` aus
  `src/platform/cliBinary.ts`, im Package über `SubAgentToolDeps`). Ein Test in
  `cliBinaryResolverGrant.test.ts` scannt die Call-Sites und schlägt fehl, wenn
  eine neue es vergisst.

Verwandt: `cliInstallService` leert nach erfolgreicher Installation **beide**
Caches — den Detector-Snapshot (`__resetCliBackendCache`) und die
Versions-Probe des Spawn-Gates (`clearCliVersionCache`). Bei einem In-Place-
Update ändert sich der Binary-Pfad nicht, also bliebe der Cache-Key sonst
gleich und der Turn liefe bis zu fünf Minuten weiter gegen die alte Version.

### Menschennamen für den Privacy Shield (`humanNames@1`, `UserStore.onChange`, #2042)

Kernel-Service nach demselben Muster: `serviceRegistry.provide('humanNames',
() => humanNameDirectory.snapshot())` in `middleware/src/index.ts`, **vor**
`activateAllInstalled()` registriert; die `users`-Tabelle wird erst nach dem
Datenbank-Start angehängt (`humanNameDirectory.attach(userStore)`), was den
ersten Load startet. Deklariert im Orchestrator-Manifest unter
`optional_requires: ["humanNames@1"]`, pro Turn aufgelöst über
`kernelHumanNames(ctx.services)` (plugin.ts) und über die
`defaultRuntimeConfig` der Registry + `buildForAgent` (applyDiff.ts) an
`agentOwnNames` gereicht. Inhalt: Anzeigename aktiver Benutzer plus jedes Wort
davon (`humanNamesOf` in `src/auth/humanNameDirectory.ts`). Ein eigener Name
des Agents, den ein Mensch trägt, bleibt maskiert. `null` (nicht publiziert,
nicht geladen, Load fehlgeschlagen) heißt unbekannt: kein eigener Name ist
ausgenommen. Namen nie loggen. Regeln: `docs/security-architecture.md` §6f.

`UserStore.onChange(listener)` ist der Change-Hook der `users`-Tabelle: feuert
nach `create`, `createFirstAdmin` (nach COMMIT), `upsertOidcIdentity`,
`update` mit Namens- oder Statusänderung und erfolgreichem `deleteById`
(nicht `markLoginNow`). Wer `users` an `UserStore` vorbei schreibt, umgeht ihn;
dann greift nur der 5-Minuten-TTL des Snapshots. Ein Listener-Fehler wird
geloggt und bricht den Write nicht ab.

### Agent-Namen für den Privacy Shield (`agentNames@1`, #2191, #2192)

Kernel-Service direkt nach `humanNames@1` in `middleware/src/index.ts`:
`rosterAgentNames({ names: registry.agentNames(), humanNames })` über die
`orchestratorRegistry` (Slugs, Namen und Identitätsnamen bestehender Agents,
gelöschte nicht), abzüglich jedes Namens, den ein aktiver Benutzer trägt
(`createAgentNamesProvider` in `src/platform/agentNamesService.ts`). `null`, solange Registry oder Menschennamen unbekannt sind. Konstante
und Typ in plugin-api (`AGENT_NAMES_SERVICE_NAME`, `AgentNamesProvider`,
1.91.0). Der Privacy Guard deklariert `optional_requires: ["agentNames@1"]`,
liest pro Aufruf (`PrivacyGuardServiceDeps.agentNames`) und nimmt die Namen in
jeder Turn-Maskierung und in jedem Stored-Text-Scope aus. Regeln:
`docs/security-architecture.md` §6f.

### Basis-Module und Kernel-Capabilities; der Instanz-Standard hält nur die Basis (ADR-0366)

Ein Tool, das der Kernel selbst registriert (kein besitzendes Plugin), ist entweder ein
**Basis-Modul** oder eine **Kernel-Capability** (`harness-orchestrator/src/kernelCapabilities.ts`):

- **Basis-Module** (jeder Standard-Agent, auch der Instanz-Standard): `memory`, `read_attachment`,
  `ask_user_choice`, `suggest_follow_ups`, `get_chat_participants`, `consult`,
  `query_knowledge_graph`, `query_dataset`, `deliver_data`.
- **Kernel-Capabilities** brauchen eine `agent_plugins`-Zeile `kernel:<capability>`:
  `sandbox` (`execute`), `publish`, `processMemory`, `routines` (`manage_routine`), `triggers`,
  `transcription`, `calendar` (`find_free_slots`/`book_meeting`), `selfExtension`. Die
  Grant-Routen, der First-Run-Flow und Agent-Vorlagen akzeptieren diese Ids wie Capability-Plugins.
- `credential_request`/`credential_ask` behalten ihren eigenen Grant (ADR-0290).
- Ein nicht klassifiziertes Kernel-Tool wird bei jedem Agenten mit Grant-Satz abgelehnt (fail
  closed). Wer ein neues Kernel-Tool ohne Besitzer registriert, trägt es in `kernelCapabilities.ts`
  **und** in `KERNEL_REGISTERED_TOOLS` von `test/defaultAgentBaseModules.test.ts` ein.

**Instanz-Standard** (Instanz-Eintrag von `agent_default_entries`): `Orchestrator.isToolGranted`
und die Domain-Tool-Gates fragen das Live-Prädikat `baseModulesOnly`. Die Registry setzt dafür in
`runtimeConfig()` `isInstanceDefault(slug)` (`instanceDefaultSlug() === slug`). Ist der Agent der
Instanz-Standard, laufen nur Basis-Module und `consult`. Plugin-, MCP-, Helper- und
Capability-Tools werden abgelehnt, egal welche Zeilen er hat. Ein Wechsel des Standards braucht
keinen Rebuild. Das Legacy-Bundle (Boot ohne Registry) wird mit `baseModulesOnly: true` gebaut,
und `agentToolInvoker` führt ohne Registry kein Plugin-Tool aus.

**Schreibseite:** `requireBroadReachConfirmation({ instanceDefault })` antwortet `409
default_agent_base_only`, wenn ein Grant (Plugin-Zeile, MCP-Tool-Grant) an den Instanz-Standard
geht oder ein Agent mit Grants Instanz-Standard werden soll. Entzüge gehen durch, ebenso das
erneute Speichern des Agenten, der schon Instanz-Standard ist. Helper, Skills und Arbeitsmodi
lassen sich am Standard weiter anlegen, laufen dort aber nicht (Laufzeit-Regel).

**Upgrade:** Migration `0128` gibt jedem bestehenden Nicht-Facilitator-Agenten außer dem
Instanz-Standard eine `kernel:*`-Zeile pro Capability; neue Agenten starten ohne. Zeilen, die der
Standard schon hat, bleiben gespeichert, wirken aber nicht. Die Registry loggt sie einmal pro
Änderung (`grants inactive (ADR-0366)`).

### Credential-Broker als Kernel-Capability `credentialBroker@1` (#2319, ADR-0290, ADR-0355)

Zwei native Kernel-Tools, registriert in `credentials/credentialBrokerWiring.ts` (der
einzige Ort, an dem `CredentialBroker` gebaut wird; bewusst **nicht** im Service-Registry,
sonst könnte ein Plugin ihn ohne Agent-Envelope rufen):

- `credential_request` `{ credential, host, method, path, headers?, body? }` — ruft einen
  deklarierten Dienst; der Kernel stempelt das Secret. Antwort ans Modell: `status`,
  `headers` (nur `content-type`, `location`, `retry-after`), `body` (≤ 32 000 Zeichen),
  `truncated`. Gesendet ohne Antwort → `{ status: "outcome_unknown" }`, keine Ablehnung.
  Ablehnungen als `Error: (denied:<BrokerDenialReason>) …`.
- `credential_ask` `{ credential, purpose, mode?: once|standing, valid_minutes? }` — legt ein
  Ask für ein `personal`-Credential an; Antwort `{ status: "pending", askId }`. Ein offenes Ask
  pro Person und Credential (Wiederholung liefert dasselbe Ask, keine zweite Notice; im Prozess
  serialisiert). `valid_minutes` zählt ab der Genehmigung (`requested_grant_valid_seconds`,
  Migration 0125), Obergrenze bleibt `requested_grant_expires_at`; `standing` ohne
  `valid_minutes` gilt bis zum Widerruf.

Beide Tools sind `modelDispatchOnly` (ein Plugin-`ctx.tools.invoke` wird abgelehnt, ein
Helfer-Sub-Agent bekommt sie nicht, `adaptNativeToolForSubAgent`) und haben pro Aufruf das
Discretion-System `credential:<name>` (`kernelSystem` als Funktion des Inputs in
`NativeToolRegistrationOptions`, gelesen von `Orchestrator.toolSystemOf(name, input)`), also
Integrations-Egress-Check und Read-Labels wie ein Plugin-Tool, getrennt je Credential. Auf dem
Subscription-CLI-Pfad fehlt `accountUserId`; dort lehnen beide mit `account_not_linked` ab
(`ToolDispatchService` hat keinen Discretion-Egress-Check, s. security-architecture §10ze).

Reihenfolge pro Aufruf (`credentialBrokerTools.ts`, fail-closed): Turn mit Agent →
Account der Runde (`TurnContextValue.accountUserId`, gesetzt über `turnAccountUserId` in
`harness-orchestrator/src/resolveTurnOwnerIdentity.ts`: Web-Session-Account oder per
ADR-0225 verknüpfter Account, sonst nichts → `account_not_linked`) → Principal-Felder im
Input → `identity_from_turn` → Grant des Credentials für **diesen** Agenten (live gelesen,
`agent_credential_grants`, Migration 0125) → Broker mit `user:<accountUserId>` (prüft den
`CredentialGrant` des Accounts, ADR-0102). Angeboten (`isAvailable`) nur Agenten mit
mindestens einem Grant, aus einem Snapshot (`AgentCredentialGrantSnapshot`, Reload nach
jeder Grant-Änderung und alle 60 s).

Operator-Routen (`routes/operatorCredentialGrants.ts`, unter `/api/v1/operator`, `requireAuth`):
`GET /agents/:slug/credential-grants` → `{ slug, capability: "credentialBroker@1", grants:
[{ credentialId, name, kind, host, revoked, grantedBy, grantedAt }] }`, `PUT
/agents/:slug/credential-grants/:credentialId` (201 neu / 200 vorhanden / 404 / 409
`credential_revoked`), `DELETE …` (204 / 404). Audit `agent.credential_grant_change`. Die
Reach (`GET /operator/agents/:slug/reach`, Directory) trägt zusätzlich `credential_hosts`.

Asks: die Notice an den Owner (ohne den Zweck, den liest der Owner in der Inbox) geht als `system`-DM an eine Kanal-Identität seines
Account-Clusters (`kg.listUserChannelIdentities`, ohne `web`/`http`/`api`; erste erfolgreiche
Zustellung gewinnt) mit Link `${PUBLIC_BASE_URL}/admin/credentials/asks?ask=<id>` (UI #2320).
Kein erreichbarer Kanal → Log, das Ask wartet in der Inbox. Approve/Deny über
`/api/v1/admin/credential-asks` ruft `onResolved` → `credential_ask_deliveries` wird genau
einmal gelesen und gelöscht → Entscheidung als `system` über den `ProactiveSender` des Kanals in
die anfragende Konversation. Abgelaufene Asks melden nichts zurück; ihre Zustell-Zeilen räumt ein
stündlicher Sweep weg.

### Plugin-Tool-Readiness-Gate (#474)

`Orchestrator.isToolAvailable(agentId)` entscheidet pro Tool, ob es dem
Modell angeboten und bei Dispatch ausgeführt wird. Ohne `agentId`
(kernel-interne Registrierungen wie `render_diagram`) oder ohne
verdrahtetes `isPluginToolsReady` (Legacy-Hosts, Unit-Tests) bleibt das
Verhalten exakt wie vor #474 — immer verfügbar. Konsultiert an jeder Stelle,
die ein Tool-Name→Handler-Mapping liest: `buildToolsList()` (Tool-Specs,
inkl. des Anthropic-`memory`-Fast-Path, falls ein Plugin ihn via
`ctx.tools.registerHandler('memory', …)` registriert hat),
`dispatchToolInner()` (derselbe Fast-Path plus die generischen
`NativeToolRegistry`- und `DomainTool`-Handler), `getSystemPrompt()`
(promptDoc-Splice + Fach-Agenten-Roster — ein gegatetes Tool taucht weder in
den Specs noch in Doku/Roster auf) und `consultObligationState()` (#332
Forced-`tool_choice`; hieß bis Spec 2042 `directLineObligationState()`). Die
Direct-Line-Auflösung (`executeDirectLine()`) gibt es nicht mehr (siehe §13,
„Entfernt: Direct Line“). Die parallele
`ToolDispatchService` (Subscription-CLI-Bridge) trägt dieselbe Gate-Logik
unabhängig nach, da sie ohne Orchestrator-Instanz läuft. Auf dieser Bridge gibt
es zusätzlich ein Gate auf der Spawn-Seite: `CliChatAgent` startet die CLI mit
`--tools ""`, `--disallowedTools`, `--permission-mode dontAsk`,
`--setting-sources ""` und `--system-prompt`, damit die eingebauten CLI-Tools
(Bash, Edit, Write, …) und die `~/.claude`-Hooks des Host-Users nie erreichbar
sind (#991/#992; Details in `docs/security-architecture.md` § 3a).

Seit #1007 liegt dieses Gate in **einem** Modul,
`packages/harness-orchestrator/src/cliSpawnGate.ts`
(`buildCliToolGateArgv`, `buildCompletionCliArgv`, `buildGatedCliEnv`,
`CLI_BUILTIN_TOOL_DENYLIST`), und wird von **beiden** Spawn-Stellen benutzt:
`cliChatAgent.ts` (Shape 3) und `platform/claudeCliAdapter.ts` (Shape 2,
Single-Shot-Completions für Session-Summary, Fact-Extraction, Classifier,
Verifier-Judge). Letztere hatte das Gate nicht und war die exponiertere von
beiden, weil ihre Prompts aus Nutzertext und Uploads zusammengesetzt werden.
Wer eine neue Spawn-Stelle baut, importiert dieses Modul und kopiert die Flags
nicht. Dazu kommen ein leeres `cwd` (die CLI-eigene `CLAUDE.md`-Discovery ist
hartkodiert und nur über `--bare` abschaltbar, was aber OAuth nicht mehr liest)
und eine Env-**Allowlist** statt der alten Scrub-Liste, die `NODE_OPTIONS`
durchgelassen hat.

Zwei unabhängige Readiness-Signale werden UND-verknüpft (jedes kann
Verfügbarkeit allein verweigern) — bewusst zwei getrennte Caches statt einem
gemergten, damit keins das Urteil des anderen stillschweigend überschreiben
kann:

- **`PluginStatusRegistry`** (`middleware/src/platform/pluginStatusRegistry.ts`)
  — explizit, vom Plugin selbst via
  `ctx.status.report({state:'needs_action'|'error'})` gesetzt.
- **`OAuthReadinessTracker`** (`middleware/src/plugins/oauth/oauthReadinessTracker.ts`)
  — automatisch, aus demselben Vault-Token-State abgeleitet, den
  `ctx.oauthTokens` liest; refreshed bei jedem
  `ToolPluginRuntime`/`DynamicAgentRuntime.activate()` (Install,
  Boot-Reaktivierung, Post-Connect). Deckt den Fall, dass
  `installService.ts` ein `type:'oauth'`-Plugin schon beim `configure()`
  aktiviert — bevor der Operator "Connect" geklickt hat —, ohne dass der
  Plugin-Autor dafür einen eigenen `status.report()`-Call schreiben muss.

Beide werden am Boot hinter dem Service-Registry-Key
`installedPluginToolsReadyReader` (`middleware/src/index.ts`)
veröffentlicht und von `harness-orchestrator/src/plugin.ts` als
`OrchestratorOptions.isPluginToolsReady` verdrahtet. Bewusst getrennt von
der MCP-Server-spezifischen Auth-Lücke (`mcpOAuthService`), die für
MCP-Server bereits existiert — dieses Gate deckt nur native
Plugin-Tool-Registrierungen ab.

### Connection-Probe für Plugin-Credentials (#1453)

Aktivierung hat nie geprüft, ob die hinterlegten Zugangsdaten funktionieren.
`activate()` baut einen Client und veröffentlicht Services, ohne einen einzigen
Request an das Zielsystem — ein falscher, widerrufener oder abgelaufener
API-Key aktivierte sauber, der Store zeigte "Active · configured <Zeit>", und
der erste echte Call scheiterte mit 401. Der Statuskanal (`ctx.status`) war
verdrahtet (Badge, Banner, Tool-Gate #474), aber kein Plugin schrieb hinein.

**Plugin-Contract.** Ein Package darf neben `activate` ein optionales
`verifyConnection(ctx)` exportieren, das einen `PluginConnectionVerdict`
(`@idaria/plugin-api`) zurückgibt:

- `connected` — Zielsystem hat die Credentials akzeptiert. Mit `title`
  (z. B. "Verbunden") rendert die UI ein positives Badge mit
  kernel-gestempelter Zeit; ohne `title` wird nur ein früheres Urteil
  zurückgezogen.
- `rejected` — Zielsystem hat die Credentials **ausdrücklich** abgelehnt. Das
  ist das einzige Urteil, das rot macht **und** die Tools des Plugins aus dem
  Orchestrator nimmt (`PluginStatusRegistry.isReady`, siehe
  Plugin-Tool-Readiness-Gate oben).
- `inconclusive` — alles andere: Timeout, 5xx, DNS, Air-Gap. Der Operator
  behält den Status, den er hatte. Eine Störung darf niemandem vorwerfen, einen
  kaputten Key zu haben.

Die Klassifikation liegt beim Plugin, weil nur es sein Wire-Protokoll kennt
(Odoo antwortet auf einen falschen Key mit `authenticate → false` über 200,
Confluence mit 401, andere mit einem 403, das gar nichts über den Key sagt).
`title`/`detail` sind die lokalisierten Strings des Plugins — der Kernel liefert
keine eigene Copy, sonst stünde untranslatiertes Englisch in der Admin-UI.

**Aber `rejected` wird nicht auf Zuruf geglaubt.** Es ist das einzige Urteil,
das rot färbt und die Tools entzieht, also verlangt der Kernel ein benanntes
`cause` (`ConnectionRejectionCause`: `http_401`, `http_403_auth`,
`protocol_auth_failure`) und degradiert ein `rejected` ohne erkanntes Cause zu
`inconclusive` (`reason: 'unexplained_rejection'`). Ein blankes
`catch { return { status: 'rejected' } }` kann damit keine Störung als toten Key
ausgeben. Die HTTP-Regeln liegen als `classifyHttpAuthFailure(status, body)` in
`@idaria/plugin-api` — dieselben, die `providerCredentialVerifier` für
LLM-Keys trägt (401 ja, blankes 403 nein) —, damit kein Plugin sie neu
herleitet.

**Verdict-Cache.** `connectionProbe.ts` cacht entschiedene Urteile 5 Minuten
(`CONNECTION_PROBE_CACHE_TTL_MS`), Key = `pluginId` + `credentialFingerprint`
(SHA-256 über die Vault-Keys/-Werte **und** die Nicht-Secret-Config des Plugins,
`credentialFingerprint()`; Hash, nie das Secret). Die Config gehört dazu, weil
`url`/`db`/`login` genauso Teil der Verbindung sind und über
`PATCH /installed/:id/config` geschrieben werden — das reaktiviert, und ein
Fingerprint nur über den Vault hätte dem reparierten Host das alte `rejected`
aus dem Cache erneut vorgehalten. Gleiche Form wie
`providerCredentialVerifier`: Map, TTL, `force`-Bypass,
`__clearConnectionProbeCache()`-Test-Seam. Zweck ist nicht der
Lesepfad (es gibt keinen), sondern der Fan-out: ein Provider-Write reaktiviert
**jedes** abhängige Plugin, und ohne Cache würde jedes davon sein Zielsystem
erneut für unveränderte Credentials fragen. `inconclusive` wird nie gecacht —
eine Störung darf "wir wissen es nicht" nicht für das ganze Fenster festpinnen.
Ohne Fingerprint (Vault nicht lesbar) wird gar nicht gecacht.

**Kernel-Seite.** `middleware/src/plugins/connectionProbe.ts`
(`runConnectionProbe`) bindet das Urteil, begrenzt es (`5s`) und schreibt es
durch **denselben** `ctx.status`-Accessor, den auch das Plugin benutzt — damit
Normalisierung und `checked_at` an genau einer Stelle passieren. Jeder
Fehlermodus (Throw, Hang, unverständlicher Rückgabewert) degradiert zu
`inconclusive`; eine Probe kann eine Aktivierung nie scheitern lassen.

`ToolPluginRuntime` und `DynamicAgentRuntime` starten die Probe **nach**
erfolgreicher Aktivierung und warten **nicht** auf sie: der Client des Plugins
existiert zu diesem Zeitpunkt, und N Integrationen dürfen dem Boot nicht N
Netzwerk-Roundtrips anhängen. Für Tests und den On-Demand-Pfad bleiben die
Promises beobachtbar (`whenConnectionProbesSettled()`,
`verifyConnectionNow(agentId)`). Da jeder Secret-Write über
`reactivateAfterProviderWrite` reaktiviert, läuft die Probe nach jeder
Credential-Änderung automatisch mit.

**Operator-Fläche.**

- `POST /api/v1/admin/runtime/installed/:id/verify` — prüft jetzt neu, ohne
  Reaktivierung, immer mit `force` (ein "jetzt prüfen", das aus dem Cache
  antwortet, ist keine Prüfung). In der Store-Detail-Seite hängt der Button
  `ConnectionCheckButton` daran; `ActionStatusBanner` und Badge ziehen die
  neue Lage über ihren eigenen Poll nach. Für den Fall, den sonst nichts abdeckt: Key wurde
  *upstream* widerrufen oder repariert, auf idaria-Seite hat sich nichts
  geändert. Antwortet mit dem Urteil (`status`, optional `reason`, `title`,
  `detail`); `404 runtime.not_installed`, `409 runtime.not_active` (ein Plugin,
  das nie hochkam, hat nichts zu proben — das ist #1452, nicht #1453),
  `502 runtime.verify_failed` (die Kernel-Verdrahtung selbst hat geworfen —
  `runConnectionProbe` lehnt nie ab; `web-ui/app/_lib/errorHelp.ts` kennt beide
  Codes). Ein Plugin ohne `verifyConnection` bekommt
  `{status:'inconclusive', reason:'no_probe'}` — nie ein positives Urteil für
  eine Prüfung, die es nicht gibt. Spiegelt
  `POST /api/v1/admin/providers/:id/verify` für LLM-Keys.
- `GET /api/v1/admin/runtime/installed` trägt zusätzlich `action_status`.
  Vorher sagte die Runtime-API `status: "active"` /
  `last_activation_error: null` und sonst nichts, auch wenn jeder Call 401 bekam.
- **Einträge ohne Paket** (`src/plugins/packagelessEntries.ts`): jede Runtime
  aktiviert über die Pakete auf der Platte, ein Registry-Eintrag ohne Paket
  wird also von keiner besucht und behielt früher für immer seinen Status
  (meist `active`). Jetzt: eine Warnzeile pro Boot (`[plugins] N installed
  entries have no package …`, nach `toolPluginRuntime.activateAllInstalled()`),
  `GET /api/v1/admin/runtime/installed` und `/installed/:id` melden `status: "package_missing"`,
  `package_missing: true` und den gespeicherten Status als `registry_status`
  (beide Felder neu auf jeder Zeile), und der Tab „Installiert“ im Store listet
  sie (`PackagelessEntries.tsx`). Abgeleitet bei jedem Lesen: die Registry wird
  nicht umgeschrieben, nichts wird automatisch gelöscht; „Paket“ heißt
  Uploaded- oder Built-in-Store, nicht Katalog (ein Manifest ohne Code zählt
  nicht). Seit #1942 auch auf der Agenten-Seite: die Plugin-Listen des
  Operator-Agent-Routers (`GET /api/v1/operator/agents`, `GET …/:slug/plugins`)
  tragen pro Zuweisung `package_missing` (Option `hasPackage`, dieselbe Prüfung),
  „Zugewiesene Plugins“ zeigt dafür „Paket fehlt — läuft nicht“. Die Boot-Warnung
  nennt für die Canvas-IDs (`@idaria/ui-orchestrator`, `@idaria/ui-channel`,
  `@idaria/canvas-core`, `RELOCATED_PACKAGES`) die Quelle
  `byte5ai/idaria-ui-support`.
- **Eigener Readiness-State.** `computeReadiness` (`plugins/readiness.ts`)
  liest zusätzlich die gepushte Status-Lage und liefert
  **`connection_failed`**, wenn `ctx.status` auf `error` steht — egal ob aus
  dem `rejected`-Verdict der Probe oder aus einem eigenen `error`-Report des
  Plugins (der schon vor #1453 das Tool-Gate geschlossen hat): Felder alle
  gefüllt, Plugin hochgekommen, Zielsystem lehnt die Credentials ab. Nicht
  `config_required` (das Formular ist vollständig) und nicht `errored` (die
  Aktivierung hat funktioniert — das ist #1452). Reihenfolge:
  `errored` → `config_required` → `connection_failed` → `awaiting_llm` →
  `ready`; nur `error` zählt, `needs_action` bleibt `ready` (eigene gelbe
  Pille). Der Store rendert es rot als `store.stateBadge.connectionFailed`.
  Ein werfender Status-Probe degradiert zu `ready` — dieselbe Regel wie beim
  Vault und beim LLM-Probe: eine Infrastruktur-Störung darf nie ein Problem
  erfinden.
- **Badge-Wording.** `readiness.verified_at` ist der Zeitpunkt der letzten
  **Aktivierung**, nicht einer Prüfung. Der Message-Key heißt deshalb
  `store.stateBadge.activeSince` ("Aktiv · seit {time}", vorher
  `readyVerified` / "Aktiv · konfiguriert {time}"), und das grüne Badge wird
  ganz unterdrückt, sobald das Plugin selbst `needs_action`/`error` gemeldet
  hat — vorher stand die rote Pille direkt neben einem unverändert grünen
  Badge. Das Feld `verified_at` behält seinen Namen (20+ Consumer), die
  Doku-Kommentare sagen jetzt, was es wirklich ist.

**Plugin-Seite (Sweep 2 / N03):** Die Integrations-Plugins exportieren
`verifyConnection` und melden 401s zur Laufzeit selbst per
`ctx.status.report({ state: 'error' })` (und `ok`, sobald ein späterer Call
wieder durchgeht und der Fehler vom Plugin selbst stammte) — PRs in
`byte5ai/idaria-integration-odoo` (0.3.0) und
`byte5ai/idaria-integration-confluence` (0.4.0). Beide ohne Status-Text (kein
Locale im Plugin) und ohne Wechsel auf `ctx.http`: der Allow-List-Abgleich
von `$config.*`-URLs gegen Hostnamen und das 60/min-Limit blockieren das noch
(Kern-Follow-up).

### Aktivierungs-Ergebnis + Fehlercodes (#1456, #1497, #1496, #1492)

Ein fehlgeschlagener Plugin-Start wurde nur als Freitext gespeichert — die
Exception-Message der Plugin-API, geschrieben für Plugin-Autoren, englisch in
beiden UI-Sprachen ("add 'entityRefBus@<major>' to the manifest's `requires:`
list"). Und nur der Install-Job meldete überhaupt, ob das Plugin hochkam; der
Setup-Feld-PATCH antwortete mit Key-Namen, die Store-Seite zeigte "✓ Saved".

- **`ActivationErrorCode`** (`api/admin-v1.ts`): geschlossene Menge, ein Code
  pro *Handlung des Operators* — `secret_missing`, `config_missing`,
  `capability_not_declared`, `network_not_permitted`,
  `permission_not_granted`, `dependency_unresolved`, `provider_conflict`,
  `target_unreachable`, `database_not_available` (#2088: eigene Datenbank
  eines Archetyp-Plugins nicht einrichtbar oder nicht isoliert), `unknown`.
  Klassifiziert in
  `plugins/activationFailure.ts` aus dem Error-**Objekt** (`err.name`,
  `SqlPermissionError.reason`, errno-`code` inkl. undici-`cause`), nie aus der
  Message. `name` statt `instanceof`, weil ein Plugin seine eigene Kopie von
  `@idaria/plugin-api` bündeln kann.
- **Registry:** `InstalledAgent.last_activation_error_code` neben
  `last_activation_error` (der bleibt der rohe 500-Zeichen-Tail).
  `markActivationFailed`/`markActivationBlocked`/`recordActivationFailure`
  nehmen `string | ActivationFailure`; ein bloßer String löscht einen alten
  Code. Erfolg löscht beides. Die File-Registry nutzt jetzt `bumpFailure`
  statt einer eigenen Kopie. Alle Seams klassifizieren: Install, Reactivate,
  Upload/Update, Tool-Runtime-Boot (unresolved requires →
  `dependency_unresolved`, OM-87-Duplikat → `provider_conflict`),
  Dynamic-Agent-Boot, Channel-Boot.
- **`PluginActivationResult`** `{ state, ok, error, error_code }` — die eine
  Form, die jeder (re)aktivierende Write zurückgibt: Install-Job
  (`activation_state`, `InstallActivationState extends …`),
  `PATCH …/installed/:id/secrets`, `PATCH …/installed/:id/config`,
  `POST …/secrets/from-json` (`activation`) und die Ingest-Routen
  `POST /install/registry/:id` + `POST /install/packages` (`activation`,
  neben dem bisherigen `activation_error`). Aus der Registry zurückgelesen,
  `activationResultOf()`. Readiness bekommt `error_code` (für `errored`
  immer gesetzt, `unknown` bei Alt-Einträgen), `GET /runtime/installed[/:id]`
  und `GET …/grants` `last_activation_error_code`.
- **Web-UI:** `ActivationFailureNotice` rendert `store.activationError.<code>`
  (`what` + `next`), den Rohtext nur eingeklappt als "Technisches Detail" —
  im Install-Drawer, unter der Pille, im Update-Banner, im Upload-Panel, im
  Grants-Panel und nach einem Setup-Save ("Gespeichert – aber das Plugin ist
  mit den neuen Werten nicht gestartet", plus `router.refresh()`).
  `StateBadge`-`title=` ist die lokalisierte Kurzform. `PostInstallNextSteps`
  zeigt für `errored`/`connection_failed` nichts (kein grüner Haken, kein
  "Im Chat ausprobieren"), für Setup-Fälle keinen Haken, und passt den Hinweis
  an Art + Anbindung an (Agent/Tool: angehängt an …/anhängen; Integration:
  wird über abhängige Agenten genutzt; Extension/Channel: läuft). Der
  RequiresWizard nennt am Ende die Schritte, die installiert, aber nicht
  gestartet sind.

### Keyless-Provider werden wirklich geprüft (#1460)

`requiresApiKey: false` (Ollama, vLLM) hieß bisher "verified" ohne Request —
im Read-Pfad, in `POST /admin/providers/:id/verify` und in
`verifyProviderCredential`. Jetzt: der Verify-Pfad probt `GET {baseURL}/models`
(ohne `Authorization`, wenn kein Key gespeichert ist; ein 401 ohne Key ist
`unverified`/`forbidden`, nie `invalid`). Der Read-Pfad liefert das letzte
Ergebnis aus diesem Prozess (`getKeylessVerification`, ohne TTL, keyed wie der
Cache) oder `unverified` mit Reason `not_checked` — nie geprobt, nie
persistiert (Erreichbarkeit eines Daemons überlebt keinen Neustart als
Tatsache). Readiness wertet `not_checked` nicht als `awaiting_llm` (kein
Amber nach jedem Neustart), ein gelaufener, fehlgeschlagener Check schon.
`invalidate(providerId)` löscht auch die Keyless-Verdicts. `claude-cli` und
OAuth-Provider gehen im Verify-Route an `resolveProviderVerification` (Login
bzw. Token sind ihr Check). Das Provider-DTO trägt `requiresApiKey` + `hasKey`;
"Schlüssel ändern/entfernen" erscheint nur mit gespeichertem Key, der
Test-Button heißt bei Keyless "Verbindung testen".

### Sub-Agents (lokal, in-process)

- **Datei:** `services/localSubAgent.ts` (`LocalSubAgent`-Klasse).
- **Rolle:** Ein Sub-Agent pro Domain. Interface `Askable` = `.ask(question): Promise<string>`.
- **Tool-Loop:** eigener kleinerer Loop gegen `messages.create`. Nutzt
  dasselbe SDK + Anthropic-Modell. Hat eigene `maxIterations`
  (`SUB_AGENT_MAX_ITERATIONS`, default 16) und eigene Tools.
- **Logging:** jede Tool-Ausführung loggt `[sub-agent <name>] <tool> → ok|ERR (<ms>, <chars>)`.
- **Kein Memory-Tool:** Sub-Agents sollen nicht eigenständig in den
  globalen Memory schreiben — nur der Orchestrator tut das. Das hält den
  Memory scharf fokussiert.

### Interne Helfer (DB-Sub-Agents, #2050, Epic #2042)

DB-Sub-Agents (`agent_subagents`, Tool `ask_<name>`, Agent-Builder-Knoten
„Helfer“) sind **interne Helfer** eines Agenten, keine Agenten (Spec 2042
§5.6). Die Regeln liegen in `registry/internalHelpers.ts`; Speichern
(`routes/agentBuilder.ts`: `assertHelperWriteAllowed`,
`assertHelperGrantHeldByAgent`, `409 helper_refused` mit Code
`helper_name_collision` / `helper_grant_not_held_by_agent` /
`helper_model_not_allowed`) und Laufzeit (`buildSubAgentDomainTools` mit
`parentHolds`, `parentModelPolicy`, `parentBudget`, `reservedToolNames`) nutzen
sie gemeinsam. Der Kernel verdrahtet `liveParent` = `reg.get(slug)` in
`src/index.ts`, damit jeder Tool-Aufruf eines Helfers live gegen die Grants
des Agenten prüft (Entzug beim Agenten sperrt den nächsten Aufruf, nativ und
MCP). Der Helfer-Prompt trägt `INTERNAL_HELPER_CONTRACT` (keine Vorstellung,
kein Name), die Tool-Beschreibung sagt dem Agentenmodell, das Ergebnis als
eigene Arbeit zu nutzen. `maxTokens`/`maxIterations` sind durch das Budget des
Agenten gedeckelt, Usage läuft auf den Turn des Agenten. Helfer-Läufe stehen im
Run-Trace mit `internalHelper: true` und nie in `agentsConsulted`. Bei
kollidierenden Tool-Namen fallen zur Laufzeit alle Beteiligten weg. Ein
Spezialist, den Menschen ansprechen sollen, wird als eigener Agent angelegt.

### Wer ruft wen?

```
User → Orchestrator.chatStream
  ├─ memory (orchestrator-eigene Writes)
  ├─ query_knowledge_graph (eigener Lookup)
  └─ query_odoo_hr (DomainTool)
        └─ LocalSubAgent.ask
              └─ messages.create + odoo_execute
                    └─ executeOdoo (services/odooCore.ts)
                          ├─ Whitelist-Check
                          ├─ Red-Line-Check (HR)
                          ├─ OdooClient.execute (JSON-RPC)
                          ├─ Red-Line-Strip (HR)
                          └─ entityRefBus.publish (tagged mit turnId)
```

Mit aktivem Answer-Verifier sitzt `VerifierService` vor dem Orchestrator
(`User → VerifierService.chatStream/chat → Orchestrator`): in `shadow` prüft er
nur und hängt das Urteil an, in `enforce` ist er ein Auslieferungs-Gate — der
Stream hält jeden Inhalt bis zum Urteil (der Canvas-Composer sein Skeleton
ebenso), eine widerlegte oder nicht prüfbare Antwort wird durch eine Notiz
ersetzt, eine nicht vollständig bestätigte geht mit Hinweis raus (§11,
Kontrakt-Erweiterung Verifier-Gate). Agenten auf dem Abo-CLI-Runtime und
Routinen laufen ohne diesen Wrapper; Trigger-Turns (Agent-Builder-Schedules,
Hooks, Wakeups) rufen `bundle.agent.chat()` und laufen mit ihm.

### Channel → Orchestrator-Dispatch (per-Channel, idaria UI)

Ein Channel-Turn erreicht den Orchestrator über den **`orchestratorDispatcher`**
(`TurnDispatcher` in `src/channels/coreApi.ts`, verdrahtet in `index.ts`).
`CoreApi.handleTurnStream(turn)` reicht `channelId` durch; der Dispatcher löst
**pro Turn lazy** den Ziel-Service aus der Service-Registry auf:

```
dispatchService = pluginCatalog.get(channelId)?.plugin.channel?.dispatch_service ?? 'chatAgent'
agent           = serviceRegistry.get<ChatAgentBundle>(dispatchService)?.agent
```

`resolveDispatchService` (`src/channels/dispatchService.ts`) kapselt den
Fallback. **Klassische Channels deklarieren kein `channel.dispatch_service`** und
landen unverändert bei `'chatAgent'`. idaria UI setzt im Channel-Manifest
`dispatch_service: canvasChatAgent` (**bare Key, kein `@N`** — die Registry
strippt keine Versionen) und routet so seine Turns an den
`idaria-ui-orchestrator` (publiziert `canvasChatAgent@1`, runtime-Key
`canvasChatAgent`). Annahme: `IncomingTurn.channelId` == Plugin-Catalog-Id des
Channels; trifft das nicht zu, greift sicher der `'chatAgent'`-Default.
Zusätzliches additives Manifest-Feld: `channel.canvas_protocol_version`
(informativ; die echte Version wird im Boot-Handshake verhandelt).

**Agent-Turn um den Helfer (spec 2042 §5.10).** Adressiert ein Canvas-Turn
einen Agenten (`metadata.agentId`) und übernimmt der `dispatch_service` den
Turn, öffnet der Dispatcher den `agent_turn`-Ausführungskontext dieses Agenten
(Slug aus `routed.speaker`) um den **ganzen** Stream des Helfers
(`runGeneratorInExecutionContext`). Skeleton, Schnellspur und Entscheidungs-
modell des Helfers laufen vor bzw. neben dem Chat-Agenten des Agenten, der den
Kontext sonst nur um seinen eigenen Stream öffnet.

### Canvas-Sentinels (idaria UI, PR-7a)

Canvas-aware Tier-3-Tools (und der Canvas-Client für `_pendingMutation`)
emittieren strukturierte Payloads als **In-Band-JSON-Sentinels** im Tool-Result-
String — dasselbe Muster wie `_pendingUserChoice` / `_pendingRoutineList`
(`parseToolEmittedChoice` in `orchestrator.ts`). Neu in
`harness-orchestrator/src/canvasSentinels.ts`: die reinen Parser
`parseToolEmitted{StructuredPayload,CanvasTree,Mutation}` plus der
**`canvas-output`-Gate** (`isCanvasOutputAuthorized`, **deny-by-default**) —
ein Tool-Sentinel wird nur akzeptiert, wenn das Plugin die `canvas-output`-
Capability deklariert. Parser sind tolerant (malformed JSON / Shape-Mismatch →
`undefined`). **Noch nicht** in den Tool-Loop verdrahtet: das Enforcement plus
das beim Boot aus dem `pluginCatalog` berechnete Allow-Set (welche Tools
`canvas-output` führen) kommt mit dem Canvas-Orchestrator (PR-9), zusammen mit
den Tools, die diese Sentinels überhaupt erst erzeugen. Bis dahin emittiert
niemand sie — Wiring jetzt wäre spekulativ.
### Write-Capabilities + `structured?`-Tool-Output (idaria UI, PR-8)

`plugin-api` additiv: `LocalSubAgentToolResult.structured?`
(`StructuredToolOutput` — die **getypte Alternative** zum
`_pendingStructuredPayload`-Sentinel-im-String) und der `WriteCapability`-
Vertrag (ein Tool deklariert pro `dataClass`/`operation`, was es mutieren darf).
**Wichtig:** `writeCapabilities` ist **kein** Feld auf `NativeToolSpec` — der
Spec geht via `buildToolsList` verbatim in die Anthropic-Tool-Liste, und
Anthropic lehnt unbekannte Felder ab (gleicher Grund, warum `piiFields` am
LocalSubAgentTool-**Wrapper** hängt, nicht am Spec; seit plugin-api 1.83.0
auch an `ToolRegistrationOptions`, siehe „S3b: Contract-Schritt“). Der Anbindungspunkt
(Manifest-Annotation / Registration-Metadata, non-model-facing) wird mit dem
ersten Consumer (PR-9) verdrahtet. `deriveMutabilityCapabilities(caps, dataClass)` in
`plugin-api/src/writeCapabilities.ts` leitet daraus **deterministisch** (kein
LLM-Call) `editable` / `canAddItems` / `canRemoveItems` / `canReorder` ab:
`update`→editierbare Felder, `create`→`canAddItems` + Required-Fields,
`delete`→`canRemoveItems`, `reorder`→`canReorder`. **Fehlende Annotation ⇒
read-only** (strenger Default gegen Rollback-Hölle). Noch **nicht** verdrahtet:
Manifest-Loader-Parsing von `writeCapabilities` + System-Prompt-Emission +
das Threading von `structured` durch `localSubAgent.ts` kommen mit dem
Canvas-Orchestrator (PR-9, erster Consumer).

### idaria-ui-orchestrator (Tier-2, Skeleton, PR-9a)

> **Stand 2026-11: nicht mehr im Core.** Das Package liegt mit
> `@idaria/ui-channel` und `@idaria/canvas-core` im Repo
> `byte5ai/idaria-ui-support` (`packages/ui-orchestrator`, gleiche Plugin-ID
> `@idaria/ui-orchestrator`, ab `0.2.0`) und wird wie jedes Standalone-Plugin
> über den Hub oder ZIP-Upload installiert — es wird **nicht** mehr vom
> `builtInPackageStore` entdeckt und nicht mehr im Image gebaut. Bestehende
> Installationen behalten ihren Registry-Eintrag, Config und Vault-Scope (gleiche
> ID); bis das Paket hochgeladen ist, wird es beim Boot nicht aktiviert und
> `canvasChatAgent` fehlt — Canvas-Turns der `idaria-ui-channel` laufen dann ins
> Leere. Peers vom Host: `@idaria/{plugin-api,channel-sdk,orchestrator,fast-path}`;
> `ajv` und die Canvas-Schemas aus `@idaria/canvas-core` werden gebundelt. Der
> Core kennt die ID nur noch im Provider-Key-Mirror (`bootstrap.ts`, nur wenn
> installiert — `security-architecture.md` §10u). Die Pfadangaben unten
> (`packages/idaria-ui-orchestrator/…`) beziehen sich jetzt auf
> `packages/ui-orchestrator/src/` im Plugin-Repo; die Tests (u. a.
> `uiOrchestrator*.test.ts` und die Canvas-Hälften der Fast-Path-/Privacy-Tests)
> liegen dort unter `packages/ui-orchestrator/test/`.

Neues Plugin-Package `packages/idaria-ui-orchestrator/` (`@idaria/ui-orchestrator`,
`kind: extension`) — wird vom `builtInPackageStore` automatisch entdeckt (jeder
`packages/*`-Ordner mit gültiger `manifest.yaml`), **kein Boot-Edit nötig**. Es
publiziert `canvasChatAgent@1` (runtime bare-key `canvasChatAgent`) — den
Service, an den ein Canvas-Channel via `channel.dispatch_service` (PR-6)
dispatcht. **v0 ist ein dünnes Delegations-Skeleton:** `canvasChatAgent` leitet
`chat`/`chatStream` an den Basis-`chatAgent` weiter (pro Call lazy aufgelöst),
schließt damit die End-to-End-Plumbing, synthetisiert aber **noch keine
Canvas-Surface**. `requires: chatAgent@^1` (nur Ordering; ohne Basis hält das
Plugin zurück und degradiert sauber). CCM ist **kein** hartes `requires`. Die
echte Canvas-Arbeit — UI Skill (Kompositions-Idiom-Bibliothek), `surface_*`-
Synthese, per-`canvasSessionId`-Mutex, Cache — plus die aufgeschobenen Wirings
(PR-7b Sentinel-Gating, `writeCapabilities`-Anbindung, `structured`-Threading)
sind Folge-Slices. **Surface-Synthese aufgelöst durch PR-9b-1 (unten).**

### Tier-2 Surface-Synthese (idaria UI, PR-9b-1)

Macht `canvasChatAgent` zum echten Stream-Transformer — **ohne den geteilten
Base-Orchestrator-Tool-Loop anzufassen**. Für einen **Canvas-Turn** (einen, der
`input.canvasSessionId` trägt) wickelt `canvasChatAgent` den `base.chatStream`-
Event-Stream in `synthesizeSurfaceEvents` (`packages/idaria-ui-orchestrator/src/
surfaceSynthesis.ts`): pro `tool_result` eines **autorisierten** Tools wird die
Ausgabe mit `parseToolEmittedCanvasTree` (#169) gescannt; bei einem
`_pendingCanvasTree`-Sentinel wird ein `surface_snapshot` synthetisiert und in
den Stream injiziert (per-Stream monotone `surfaceSeq` + Revision, gestempelt mit
`canvasSessionId`). Alle anderen Events passieren unverändert; Nicht-Canvas-Turns
und der `chat()`-Pfad gehen byte-genau durch.

- **Gate (deny-by-default):** nur Tools in `authorizedToolNames` werden gescannt.
  Das Set ist **heute leer** — die boot-berechnete canvas-output-Allow-Liste wird
  mit dem ersten Producer-Tool (PR-9b-2) verdrahtet; bis dahin ist der
  Synthesizer in Produktion korrekt inert (secure-by-construction). Der
  Gate-Mechanismus selbst ist live + getestet.
- **`canvasSessionId`-Threading** (2 geteilte Dateien, additiv): `ChatTurnInput`
  bekommt ein optionales `canvasSessionId`; der `orchestratorDispatcher` liest es
  aus den Turn-Metadaten (vom Canvas-Channel gesetzt, PR-10b) und reicht es in
  `chatStream` durch. Klassische Channels setzen es nie → unverändert.
- **Dependency:** `@idaria/orchestrator` als peerDep des ui-orchestrator (für die
  #169-Parser).

**Noch offen (spätere 9b-Slices):** der **Producer** (canvas-output-Tool / UI
Skill, das `_pendingCanvasTree` tatsächlich emittiert — bis dahin läuft die
Synthese nur in Tests) + das Allow-Set-Boot-Wiring (9b-2);
`_pendingStructuredPayload` → `surface_data_ref_created` (braucht DataRef-HMAC);
per-`canvasSessionId`-Mutex + cross-turn-`surfaceSeq`-Kontinuität + Cache (9b-3).

Test: `test/uiOrchestratorSurface.test.ts` treibt `synthesizeSurfaceEvents` mit
einem Fake-Base-Stream (autorisierter Sentinel → `surface_snapshot`; leeres
Allow-Set → nichts; kein Sentinel → nichts; Nicht-Tool-Events unverändert;
monotone `surfaceSeq`/Revision).

### Tier-2 Haiku-Komposition (idaria UI, PR-9b-2)

Macht den `canvasChatAgent` zum echten Tier-2-Composer. Für einen Canvas-Turn
(`input.canvasSessionId` gesetzt) laufen drei Schritte; Nicht-Canvas-Turns und
`chat()` bleiben Byte-für-Byte-Passthrough (testbelegt, null LLM-Calls):

1. **Skeleton-first** (`src/composition.ts`): ein Fast-Tier-Call
   (`ctx.llm.complete`, Modell aus Setup-Feld `ui_orchestrator_model`, Default
   `claude-haiku-4-5`; Manifest-Gate `permissions.llm`) erzeugt
   `{ tree, dataRequirements }`. Der Tree wird **server-seitig gegen die
   Protokoll-Schemas validiert** (`src/treeValidator.ts`, Ajv 2020 über die
   nach `packages/idaria-ui-orchestrator/schema/` **vendorte** Kopie der
   idaria-ui-Spec 1.0); ein begrenzter Repair-Retry trägt die Validator-Fehler
   in den Prompt; danach deterministischer Fallback (`FALLBACK_SKELETON`) —
   die Komposition blockiert den Turn **nie** (auch ohne `ctx.llm`). Das
   Skeleton geht als `surface_snapshot` (Revision `"0"`) raus, **bevor** der
   langsame Hauptturn startet (~500ms-Ziel, implementation-plan Risiko #1;
   Spike-Gate: <95% First-Attempt-Validität → Modell auf Sonnet pinnen).
   Ausnahme Answer-Verifier in `enforce` (Basis-Agent mit
   `holdsContentUntilVerdict`): dann wartet das Skeleton auf das Urteil und
   geht nur mit einem freigegebenen Turn raus (`src/verdictHold.ts`, §11
   Verifier-Gate).
2. **Requirement-Handoff**: der delegierte Hauptturn bekommt die
   `dataRequirements` als `[canvas-context]`-Block an die `userMessage`
   angehängt (containerIds + exakte fieldKeys + Instruktion) — Tier-3
   Sub-Agents liefern ihre `_pendingStructuredPayload`s damit genau passend
   zu dem, was das Skeleton versprochen hat.
3. **Synthese-Fortsetzung** (`src/surfaceSynthesis.ts`, erweitert):
   `startSurfaceSeq`/`baseRevision`/`baseTree` setzen die Zähler **nach** dem
   Skeleton fort. Neu: `_pendingStructuredPayload` (autorisiertes Tool) wird
   **deterministisch, ohne LLM-Call** auf das Skeleton gemappt
   (`src/patchComposition.ts`): Rows gegen die `columns[].fieldKey`s der
   Skeleton-Tabelle, `surface_patch` in der in idaria-ui
   `docs/protocol/1.0.md` §5.1 gepinnten RFC-6902-Subset-Grammatik
   (`replace loading` + `add rows/-`), Post-Patch-Tree validiert.
   **Unmappbare Payloads werden übersprungen** (Daten kommen weiter als Prose
   an) — bewusste Slice-Entscheidung statt LLM-Rekompositions-Snapshot
   mid-stream.

**Allow-Set (Interim):** Setup-Feld `canvas_output_tools` (kommagetrennte
Tool-Namen) füllt das deny-by-default-Gate, bis das boot-berechnete
canvas-output-Capability-Wiring (PR-7b) landet. Leer → keine Synthese.

**Weiter offen (9b-3):** per-`canvasSessionId`-Mutex, cross-turn-`surfaceSeq`/
State-Persistenz (Re-Handshake-Snapshot-Replay), `surface_data_ref_created` +
DataRef-HMAC, `writeCapabilities`-Ableitung.

Test: `test/uiOrchestratorComposition.test.ts` — `composeSkeleton`
(Model-Pfad, Repair-Retry mit Validator-Fehlern, Fallback bei Non-JSON /
Invalid-Twice / fehlendem LLM), `composeStructuredPayloadPatch` (Mapping +
gepinnte Patch-Grammatik, `null` bei unmappbar), Plugin-Ebene (Skeleton ist
**erstes** Event, `[canvas-context]` am Hauptturn, Payload → `surface_patch`
`basedOnRevision "0"`, Nicht-Canvas-Turn → null LLM-Calls).

### idaria-ui-channel (Tier-1 Server, Skeleton, PR-10a)

> **Stand 2026-11: nicht mehr im Core.** Das Package liegt in
> `byte5ai/idaria-ui-support` (`packages/ui-channel`, gleiche Plugin-ID
> `@idaria/ui-channel`, ab `0.2.0`), ebenso `@idaria/canvas-core`
> (`packages/canvas-core`, ab `0.3.0`, weiter mit `canvasValidator@1`). Beide
> werden über den Hub oder ZIP-Upload installiert. Der Kernel behält den
> generischen Teil: `WebSocketRegistry` (Auth vor dem Handler) und die
> Pairing-Discovery (`/.well-known/idaria-ui`, `CANVAS_WS_PATH`), die den
> Canvas-Pfad auch ohne installierten Channel meldet — der Upgrade ist dann ein
> 404. `CANVAS_PATH` und der Settings-Key `PUBLIC_SCHEME_SETTING` sind
> Literale im Channel und damit ein Vertrag über Repo-Grenzen. Pfadangaben
> unten (`packages/idaria-ui-channel/…`, `packages/canvas-core/…`) beziehen sich
> auf das Plugin-Repo; die `uiChannel*.test.ts` liegen dort unter
> `packages/ui-channel/test/`.

Neues Channel-Plugin `packages/idaria-ui-channel/` (`@idaria/ui-channel`,
`kind: channel`). Das Manifest deklariert die Canvas-Surface —
`channel.capabilities: [text, canvas]` + `channel.dispatch_service:
canvasChatAgent` —, sodass ein Turn an den `idaria-ui-orchestrator` routet
(#168 + #171). **v0** registriert via `core.registerRoute` einen
Discovery-Endpoint (`GET /idaria-ui/info`), der Protokoll-/Catalog-Versionen +
Capabilities annonciert (was ein Client vor dem Connect liest).

**Wichtiger Befund / aufgeschoben:** Der eigentliche **bidirektionale
WebSocket-Transport** (Handshake `offer→select→ack`, `IncomingTurn`-Bildung,
`surface_*`-Event-Fan-out) fehlt — die **`CoreApi` bietet nur Express-Route/
Router-Registrierung, keinen WebSocket-Upgrade**. Um den Canvas-WebSocket zu
hosten, braucht es eine **CoreApi-SDK-Erweiterung** (WS-/`upgrade`-Registrierung
für Channel-Plugins), die in der Concept-„SDK changes"-Liste **fehlt** — als
Plan-Feed-back vermerkt, eigene Folge-PR. Die Dispatch-Verdrahtung
(`dispatch_service` → `canvasChatAgent`) ist bereits durch #168 validiert.
**Aufgelöst durch PR-11** (unten).

### Canvas WebSocket-Transport (idaria UI, PR-11)

> **Über die web-ui-Front (spec 2042).** Das web-ui-Image startet über
> `web-ui/scripts/runtime/idaria-server.mjs` statt `server.js`: es hängt an
> Nexts HTTP-Server ein Relay (`canvasWsProxy.mjs`), das Upgrades auf genau
> `/idaria-ui/canvas` mit Session-Cookie an `MIDDLEWARE_URL` weiterreicht. So
> ist die in `/.well-known/idaria-ui` der Front beworbene `wss://<front>`-URL
> erreichbar; Auth bleibt bei der Registry unten. `next dev` nutzt den
> Einstieg nicht (lokal verbindet der Canvas direkt mit der Middleware).

Schließt die in PR-10a benannte CoreApi-Lücke: additive WebSocket-Registrierung
für Channel-Plugins — das Gegenstück zu `registerRoute`, eine Ebene höher.

- **SDK** (`@idaria/channel-sdk`, additiv): `ChannelSocket` (transport-agnostisch,
  Text-Frames; **kein `ws`-Import im SDK**), `ChannelSocketHandler`,
  `ChannelSessionClaims` und die optionale Methode
  `CoreApi.registerWebSocket?(channelId, path, handler)`. Optional (`?`), damit
  bestehende Channels und Nicht-WS-`createCoreApi`-Wirings unberührt bleiben —
  Channels feature-detecten (`typeof core.registerWebSocket === 'function'`).
- **Kernel** `src/channels/webSocketRegistry.ts`: spiegelt `ExpressRouteRegistry`
  (per-Channel-`active`-Flag; `deactivateChannel` lehnt neue Upgrades ab **und**
  schließt Live-Sockets). `attach(server)` hängt sich an
  `server.on('upgrade')`. Die Registry bleibt der **einzige** `upgrade`-Listener
  des Prozesses, delegiert aber seit Epic #746 W1-1 über eine **Routen-Tabelle**
  (Pfad → Route) mit zwei Arten; unbekannter Pfad → `404` + `destroy`:
  - **Channel-Routen** (`register`, für Plugins nur via
    `CoreApi.registerWebSocket`): Session-Cookie + Whitelist-Auth, Active-Gate
    (`503`), `ChannelSocket`-Wrapper, gemeinsamer `ws.Server` mit
    `maxPayload = CHANNEL_WS_MAX_PAYLOAD_BYTES` (**32 MiB**, vorher ws-Default
    100 MiB). Herleitung: größter gültiger Canvas-Frame `canvas_list_put` =
    50 × 262_144 Zeichen ≈ 12,5 MiB ASCII; der Desktop-Client kappt vor dem
    Senden nicht, daher ~2,5× Reserve gegenüber diesem ASCII-Worst-Case. Das
    Limit zählt UTF-16-Code-Units, nicht Bytes: eine maximale Liste aus reinem
    3-Byte-UTF-8-Text (~37,5 MiB) läge über dem Cap. Frame über dem Cap →
    Close `1009`.
  - **Kernel-Routen** (`registerKernel(path, { authenticate, maxPayload, handler })`,
    **nur Kernel-Code**, nicht auf `CoreApi`): eigener
    `WebSocketAuthenticator<T>` (läuft **vor** dem `101`; `ok:false` → rohes
    `401`/`403`; Exception, Nicht-Ergebnis oder verpasste Deadline
    `authTimeoutMs` (Default 10 s) → `503` fail-closed, `console.error` mit
    Stack — ein Key-Store-Ausfall liest sich so nicht als „Credential
    abgelehnt"), **Pflicht**-`maxPayload` (positiver Integer ≤ `2^31 − 1`, weil
    `ws` `maxPayload | 0` speichert und 2^31+ still „unbegrenzt" hieße;
    eigener `ws.Server` pro Route), Handler bekommt den rohen `ws`-Socket
    (Ping/Pong, Binär-Frames, Backpressure) + Principal. Unabhängig vom
    Channel-Lifecycle: `deactivateChannel` schließt keine Kernel-Sockets.
    Erster Consumer: `/api/v1/satellites/ws` (W1-2).
  - Pfad-Kollision Kernel↔Channel (beide Richtungen) und doppelte
    Kernel-Registrierung werfen.
  - Jeder akzeptierte Socket hat einen `'error'`-Listener: `ws` emittiert
    `'error'` bei Protokollverletzungen (inkl. `maxPayload`-Überschreitung);
    ohne Listener war das eine uncaught exception, die nur `processGuards`
    abfing.
- **Auth — vor dem Upgrade, nicht danach.** Der `upgrade`-Request trägt das
  Session-Cookie (`idaria_session`) in `req.headers.cookie`. Die Registry parst
  es selbst (beim rohen `upgrade` läuft **kein** `cookie-parser` davor; ein
  kaputtes `%`-Escape ist ein normales `401`) und ruft seit W1-1
  `evaluateSessionToken` aus `requireAuth.ts` — **derselbe Code-Pfad wie
  `requireAuth`**, keine Handkopie mehr, die driften könnte.
  Fehlt/ungültig → rohes `401` + `socket.destroy()` **vor** dem `101`; für einen
  unauthentifizierten Peer wird kein WebSocket allokiert. Nur authentifizierte
  Upgrades werden zu `ChannelSocket`s; die verifizierten `ChannelSessionClaims`
  (`subject`/`email`/`displayName`/`provider`/`idariaUserId?`/`expiresAt`) gehen
  an den Handler — **nie das Token**: das bleibt in der Registry, und das
  Session-Cookie wird aus `socket.request.headers.cookie` entfernt (andere
  Cookies bleiben). Zusätzlich der **gleiche Entra-Whitelist-Gate** wie `requireAuth`:
  eine OIDC-(`entra`)-Session mit nicht (mehr) whitelisteter E-Mail → `403`
  (Auth-Parität zu den HTTP-Routes; der `EmailWhitelist` wird mitinjiziert).
  (Hinweis: `CoreApi.resolveIdentity` ist channel-natives User-Mapping,
  **nicht** Session-Auth — daher die Session-Evaluation von `requireAuth`.)
  Nach der asynchronen Cookie-Prüfung wird das Active-Flag **erneut** geprüft:
  ein `deactivateChannel` im Auth-Fenster führt zu `503` statt zu einem Socket,
  der an `deactivateChannel` vorbeigerutscht ist.
- **Lebensdauer nach dem Upgrade** (`src/channels/channelSessionLifetime.ts`,
  `ChannelSessionTracker`): ein Channel-Socket lebt nicht länger als die
  Sitzung, die ihn geöffnet hat.
  - Am `exp` des Tokens → Close **4401** `session expired`. Ein Token ohne
    `exp` oder eines, das zwischen Upgrade-Prüfung und Handshake abläuft, wird
    mit 4401 geschlossen, **bevor** der Handler läuft; ein Frame nach `exp`
    wird verworfen, eingehend wie ausgehend (`socket.send` des Handlers), auch
    wenn der Timer spät dran ist — `exp` ist Wanduhrzeit, die Wanduhr
    entscheidet.
  - Widerruf auf dieser Replica: `SessionRevocation.onRevoked` (Logout,
    Passwort-Reset, Deaktivieren, Löschen, siehe „Serverseitiger
    Sitzungs-Widerruf“ in §3) schließt die Sockets des Users sofort mit **4403**
    `session revoked`. `WebSocketRegistry.closeSessions(match)` ist derselbe
    Hebel für andere Kernel-Pfade. Ein `announce`, das während der
    Upgrade-Prüfung eintrifft, findet noch keinen Socket: die Registry merkt
    sich davor den Widerrufszähler (`ChannelSessionTracker.mark()`), und
    `accept` schließt mit 4403, **bevor** der Handler läuft
    (`RevocationLog` in `src/channels/channelSessionCheck.ts`). Das Log hält
    die letzten 256 Ankündigungen (`RECENT_REVOCATIONS_KEPT`); kamen während
    einer Upgrade-Prüfung mehr, lässt sich ein Widerruf dieses Users nicht
    ausschließen → Close **1013** `session unverified`, ebenfalls **bevor**
    der Handler läuft, und der Reconnect des Clients wird frisch geprüft.
    Nicht „erst beim ersten Frame prüfen“: Arbeit beim Verbindungsaufbau und
    Pushes des Handlers brauchen keinen Frame.
  - Widerruf auf anderen Replicas — **der nächste Frame**: `announce` ist
    prozesslokal, deshalb wird jeder eingehende Frame einzeln geprüft. Er
    erreicht den Handler nur auf einem Urteil, dessen Prüfung höchstens
    `WS_SESSION_FRAME_RECHECK_MS` (Env, Default 5 s, 0 = jeder Frame) vor
    seiner Ankunft begann; die Upgrade-Prüfung zählt mit. Ist das Urteil
    älter, wartet der Frame (und jeder dahinter, in Reihenfolge), bis
    `evaluateSessionToken` (derselbe Pfad wie HTTP) erneut gelaufen ist; der
    Socket liest so lange nicht weiter (`ws.pause()`, TCP-Backpressure statt
    wachsendem Puffer). Widerrufen → 4403 `session revoked`, Entra-Whitelist
    entzogen → 4403 `session forbidden`, Token nicht mehr gültig → 4401; die
    wartenden Frames verfallen. Prüfbeginn und Frame-Ankunft misst der
    Tracker mit einer monotonen Uhr (`performance.now`, injizierbar als
    `monotonicNow`): ein Zurückstellen der Wanduhr (NTP, VM-Resume) kann ein
    Urteil nicht über die Grenze hinaus strecken.
  - Leerlauf: ein Sweep alle `WS_SESSION_RECHECK_MS` (60 s) prüft jeden
    offenen Socket genauso. Das begrenzt, was ein Socket ohne eigene Frames
    noch bekommt (Notification-Pushes).
  - Kein Urteil, kein Frame: `auth.unavailable` (DB-Ausfall), ein Wurf und
    eine verpasste Deadline (`WS_SESSION_CHECK_TIMEOUT_MS`, 10 s) sind kein
    Urteil — der Socket bleibt offen (begrenzt durch `exp`; Pings beantwortet
    er wieder, sobald der Check aufgegeben hat), aber die wartenden Frames
    erreichen `onMessage` nicht, sondern `onRefusedMessage` (das
    WS-Gegenstück zu HTTP 503). Ein Ausfall beendet auch die Gnadenfrist des
    Urteils davor, der nächste Frame prüft neu; eine Ablehnung, die erst nach
    der Deadline kommt, schließt trotzdem. Sweep und Frames teilen sich einen
    Check pro Socket.
  - Ab dem Close erreicht kein Frame mehr den Handler, seine Sends werden
    verworfen, und sein `onClose` feuert sofort (nicht erst nach dem
    Close-Handshake des Peers).
  - Ein `/renew` verlängert das Cookie, **nicht** den offenen Socket; der
    Client verbindet sich mit dem aktuellen Cookie neu. Renewal bewegt die
    Session-Version nicht, der Socket bleibt also bis zum `exp` seines Tokens
    offen.
  - Kernel-Routen bekommen nichts davon: ihr Principal ist für die Registry
    opak, eine Kernel-Route muss Ablauf und Widerruf ihres Credentials selbst
    durchsetzen.
- **Wiring** (`index.ts`, per `grep -n WebSocketRegistry src/index.ts` finden —
  Zeilennummern driften): `new WebSocketRegistry({ signingKey:
  sessionSigningKey, whitelist: emailWhitelist, sessions: sessionRevocation })`
  vor `createCoreApi({ … webSockets })`, zusätzlich an die `DefaultChannelRegistry`
  gereicht (Lifecycle-Spiegel zu `routes`), und
  `webSocketRegistry.attach(server)` nach `const server = createAppServer(app, terminalHandler).listen(PORT, '::')`
  — dasselbe `http.Server`, der Dual-Stack-`::`-Bind serviert WS mit. Über
  `sessions` (derselbe `SessionRevocationGuard` wie `requireAuth`) kommen sowohl
  der Upgrade-Check als auch `onRevoked`, die Frame-Prüfung und der Sweep.
  `channelFrameRecheckMs` kommt aus `config.WS_SESSION_FRAME_RECHECK_MS`;
  `channelMaxPayloadBytes`, `channelSessionRecheckMs` und
  `channelSessionCheckTimeoutMs` bleiben in Prod ungesetzt, also greifen
  32 MiB, 60 s bzw. 10 s; nur Tests setzen kleinere Werte. Der
  Channel-Authenticator selbst (`authenticateChannelSession`, Cookie-Parsing,
  Entfernen des Session-Cookies aus den Handler-Headern) liegt in
  `src/channels/channelSessionAuth.ts`.
- **Dependency:** `ws` + `@types/ws` nur im Kernel, nicht im SDK.

Test: `test/webSocketRegistry.test.ts` fährt einen echten `http.Server` + echten
`ws`-Client (authentifizierter Upgrade → Claims + Echo-Frame; ohne Cookie →
`401`; unbekannter Pfad → `404`; deaktivierter Channel → `503`; seit W1-1
zusätzlich: Kernel-Route ignoriert Cookies und nutzt ihren Authenticator,
`401`/`403` ohne `101`, `maxPayload` pro Route mit `1009` ohne
uncaught exception, Kernel↔Channel-Pfadkollision wirft, `deactivateChannel`
lässt Kernel-Sockets offen, 32-MiB-Default; Statuscodes werden exakt geprüft,
nicht per `|unexpected server response`). `test/webSocketRegistryHardening.test.ts`
deckt `503` bei Exception/Deadline/Nicht-Ergebnis (auch ein spätes `ok` nach
der Deadline öffnet nichts), die rohen Status-Line-Bytes bei CR/LF im
`message`, die Grenzen für `maxPayload`/`authTimeoutMs`/`channelMaxPayloadBytes`/`channelSessionRecheckMs`,
das kaputte Cookie-Escape und das Deaktivieren im Auth-Fenster ab. Die
Lebensdauer prüfen `test/webSocketRegistrySession.test.ts` (echte Sockets:
4401 am `exp`, Token ohne `exp` bzw. im Upgrade abgelaufen, Claims ohne Token,
`closeSessions`, Widerruf per `announce` und per Sweep, Whitelist-Entzug,
Ausfall hält Frames zurück, schließt aber nicht, keine Timer/Re-Checks nach
Close oder Deaktivierung), `test/webSocketRegistryFrameGate.test.ts` (echte
Sockets: Widerruf auf einer anderen Replica stoppt den nächsten Frame samt
den dahinter wartenden, `announce` während der Upgrade-Prüfung schließt vor
dem Handler, mehr Ankündigungen als gehalten → 1013 vor dem Handler und der
Reconnect klappt, fehlgeschlagener bzw. hängender Lookup hält Frames zurück
und der Socket beantwortet weiter Pings, Grenze 0 prüft jeden Frame),
`test/channelSessionTracker.test.ts` (Mock-Timer: exakt am `exp`, später
Timer für ein- und ausgehende Frames, setTimeout-Obergrenze, Verdict-Mapping),
`test/channelSessionFrameGate.test.ts` (Mock-Timer: Frame-Grenze und
Default, Reihenfolge, Backpressure, Ausfall und Deadline, späte Ablehnung,
Upgrade-Fenster samt Überlauf, zurückgestellte Wanduhr), `test/uiChannelSessionRefusal.test.ts` (was der Canvas mit
einem zurückgehaltenen Frame macht), `test/uiChannelSessionGate.test.ts`
(Canvas an einer echten Registry: ein Turn nach einem Widerruf anderswo
startet nie, im Ausfall gibt es `turn_error` und der Socket bleibt) und
`test/auth/liveSocketRevocation.test.ts` (echte Auth-/Admin-Router:
`/renew` lässt den Socket offen, Logout und Deaktivieren schließen ihn).
Gemeinsame Fixtures: `test/_helpers/wsRegistryKit.ts`. Damit ist der
Transport bereit für **PR-10b** (echter Canvas-Channel: Handshake-`offer→select→
ack`, `IncomingTurn`-Bildung, `surface_*`-Fan-out).

### Canvas WebSocket-Channel (idaria UI, PR-10b)

Macht aus dem `idaria-ui-channel`-Skeleton (PR-10a) den echten Transport, auf
PR-11s `CoreApi.registerWebSocket` aufsetzend. Drei neue Module im Package
`packages/idaria-ui-channel/src/`:

- **`protocol.ts`** — die Wire-Nachrichten des Channels:
  Server→Client `handshake_offer`/`handshake_error`/`handshake_ack` +
  die Turn-Lifecycle-Envelopes `agent_text_delta`/`turn_complete`/`turn_error`;
  Client→Server `handshake_select` + `turn`. Die `surface_*`-Events selbst
  werden **nicht** re-deklariert — sie sind `SurfaceStreamEvent` aus dem SDK und
  werden 1:1 weitergereicht. Plus ein toleranter `parseClientMessage`
  (Nicht-JSON / unbekannter `type` → verworfen).
- **`canvasConnection.ts`** — `handleCanvasSocket(socket, session, deps)`, die
  per-Verbindungs-State-Machine (DI-freundlich, ohne echten Socket testbar):
  1. **Handshake:** server-initiiertes `handshake_offer` beim Connect; auf
     `handshake_select` Versions-Match (Protokoll **und** Ops-Catalog) → mintet/
     übernimmt `canvasSessionId` und schickt `handshake_ack`; Mismatch →
     `handshake_error` (eine Downgrade-Chance, zweiter Mismatch → `close`).
     Das Ack trägt `sessionExpiresAt` (Epoch-Sekunden, aus
     `session.expiresAt`), wann der Kernel den Socket mit 4401 schließt —
     additiv und optional, also ohne Protokoll-Versionssprung.
     **Client-Vertrag:** vor diesem Zeitpunkt den User warnen (Verlängern
     bleibt ein expliziter Klick, wie im `SessionWatcher`), bei 4401 mit dem
     aktuellen Cookie neu verbinden (ein 401 auf diesem Upgrade heißt neu
     anmelden), bei 4403 aufhören. `@idaria/canvas-core` 0.2.0 setzt das um:
     `CanvasSocket` meldet bei 4401 `unauthenticated`, bei 4403 `forbidden`,
     beides ohne Backoff-Schleife; der Host verlängert bzw. meldet neu an und
     ruft `connect()`. Bis dahin öffnet nichts anderes einen Socket:
     `switchCanvas()` merkt sich nur die Canvas, die das nächste `connect()`
     fortsetzt (ein Reopen mit dem beendeten Cookie scheitert schon vor dem
     Upgrade und sähe für den Client wie ein Netzabbruch aus, also wieder
     Backoff). `cookie` darf eine Funktion sein, die bei jedem Connect
     das aktuelle Cookie liefert. Der Stub-Server (`tools/stubServer.ts`) kann
     `sessionExpiresAt` senden und mit `closeSockets(4401 | 4403, …)` beide
     Closes simulieren. Kann der Kernel die Sitzung gerade nicht prüfen
     (DB-Ausfall, siehe PR-11-Abschnitt), läuft ein zurückgehaltener Frame
     nicht: ein `turn`/`canvas_refresh` bekommt `turn_error` `session check
     unavailable, try again`, ein `turn_abort` stoppt den laufenden Turn
     trotzdem, und auf ein zurückgehaltenes `handshake_select` folgt statt
     des Acks ein Close **1013** — der Client verbindet im normalen Backoff
     neu, durch eine frische Upgrade-Prüfung.
  2. **Turn-Bildung:** je `turn`-Nachricht ein `IncomingTurn` —
     `channelId`, `userRef` (`kind: 'custom'`, `id = session.subject`), `text`,
     optional `target`/`viewState`/`viewStateTruncated`, `tenantId` aus
     `ctx.services.get('graphTenantId')` (sonst Core-Default `'default'`).
     **`conversationId = `${session.subject}::${canvasSessionId}``** — der
     Core-Scope ist `${channelId}::${conversationId}` und **nicht** user-gescopet,
     darum wird die client-gelieferte `canvasSessionId` unter dem
     authentifizierten Subject genamespacet (sonst Cross-User-Canvas-Zugriff,
     Codex-Blocker). Der rohe `canvasSessionId` bleibt in `metadata` + im Ack.
     `target`/`viewState` werden vor Dispatch leichtgewichtig shape-geprüft
     (Objekt + `target.kind` String) — Vollvalidierung der 10 TargetRef-Varianten
     ist Tier-2-Whitelist; malformed → `turn_error`, kein Dispatch.
  3. **Fan-out:** iteriert `core.handleTurnStream(turn)` und reicht `surface_*`
     **1:1** an den Client (gegen ein explizites Typ-Set, nicht per
     `surface_`-Prefix), faltet `text_delta` → `agent_text_delta`; ein `error`
     **terminiert** den Turn (`turn_error` statt, nicht zusätzlich zu,
     `turn_complete`). Orchestrator-Telemetrie (`iteration_start`, `tool_*`,
     `verifier`, …) wird **verworfen**. Turns sind **pro Verbindung
     serialisiert** (Promise-Chain), damit Surface-Frames nicht interleaven.
     Schließt der Socket (auch weil der Kernel die Sitzung beendet), bricht
     `onClose` den laufenden Turn ab (der Orchestrator-Generator wird per
     `return()` abgewickelt), und in der Kette wartende Turns starten nicht
     mehr.
- **`plugin.ts`** — `activate` registriert zusätzlich zur Discovery-Route
  (`GET /idaria-ui/info`, jetzt `websocket: /idaria-ui/canvas`) den WS-Endpoint
  via `core.registerWebSocket` — **feature-detected**: fehlt die Methode (kein
  WS-Registry verdrahtet), degradiert der Channel auf Discovery-only, inert. Die
  Auth macht der Kernel **vor** dem Handler (PR-11); `session` ist verifiziert.
  Teardown: Routes + WS-Registrierungen + Live-Sockets räumt der Kernel pro
  `channelId` beim Deactivate ab.

**Client-Context-Passthrough** (Folge-Slice): die im `handshake_select`
deklarierten **`localOperations`** (das Ops-Catalog-Subset des Clients — die
Tier-2-Routing-Wahrheit für Class-B-Aktionen) werden pro Verbindung gehalten und
auf jedem Turn als `IncomingTurn.metadata.localOperations` mitgegeben (Key fehlt,
wenn der Client nichts deklariert). Außerdem kann ein `turn` eine strukturierte
**`action`** tragen (Button-/Row-Click; Objekt mit String-`type`, sonst
`turn_error` ohne Dispatch) → `IncomingTurn.metadata.action`. Beides additiv via
`metadata`, bis das SDK typed Fields bekommt (Protokoll-Feedback idaria-ui
`docs/protocol/1.0.md` §5.1).

Test: `test/uiChannelWebSocket.test.ts` treibt `handleCanvasSocket` mit
Mock-`ChannelSocket` + Mock-`handleTurnStream` (offer; matching select → ack mit
client-`canvasSessionId`; Versions-Mismatch → error, zweiter → close; Turn →
korrekt geformter `IncomingTurn` + `surface_*`/`agent_text_delta`/`turn_complete`
Fan-out; Turn vor Handshake wird verworfen; `localOperations`/`action` landen in
`metadata`, malformed `action` → `turn_error`; `sessionExpiresAt` im Ack nur mit
`session.expiresAt`; Close bricht den laufenden Turn ab und startet keinen
wartenden). Real-Socket-Pfad ist durch PR-11s
`webSocketRegistry.test.ts` abgedeckt; die Client-Seite des Lebensdauer-Vertrags
durch `packages/canvas-core/test/canvasSocketSession.test.ts` und
`canvasSocket.test.ts`. **Damit kann der Agent live UI über den
Canvas synthetisieren, sobald Tier 2 (`idaria-ui-orchestrator`) `surface_*`
emittiert** — der Transport ist vollständig.

### Conductor Workflow-Templates (Operator-API, #429)

- **Zeitpläne:** `GET /:slug` liefert die gespeicherten Zonen als `schedules`.
  Derselbe Cron-Ausdruck behält seine Zeile und Zone, neue Ausdrücke starten in UTC
  (ADR-0250). Der Poller protokolliert verpasste oder deaktivierte Slots und startet
  nur im aktuellen Zeitfenster. `POST /emit` liefert deaktivierte Event-Abonnenten
  unter `suppressed` (ADR-0251).

- **Rollenverwaltung:** `POST /roles` erstellt einen neuen Schlüssel (409 bei Duplikat).
  `PATCH /roles/:key` ändert das Label, `DELETE /roles/:key` löscht unbenutzte Rollen
  (409 bei aktiven Inhabern oder Referenzen in aktuellen Workflow-Versionen).
  Unbekannte Rollen liefern 404. Änderungen schreiben Audit-Einträge nach ADR-0100.
- **Abgeleitete Vorlagen und Freigaben:** `slot:person:<key>` bindet einen Nutzer beim
  Instanziieren (ADR-0252). Die Ableitung markiert Schritte mit URLs in Aktionseingaben.
  Autoren dürfen nur ohne weiteren aktiven Operator selbst freigeben. Jede Version
  beginnt privat, Statuswechsel schreiben Audit-Einträge (ADR-0253).

Kuratierter, file-basierter Template-Katalog für Conductor: `TemplateManifest`s
(kompletter `WorkflowGraph` mit `slot:<kind>:<key>`-Platzhaltern in den fünf
Ref-Feldern + Slot-Deklarationen, Contract in `@idaria/conductor-core`;
Name/Description/useCase und Slot-Label/-Beschreibungen sind **im Manifest
lokalisierbar** — `LocalizedText` = plain string oder `{ en, de?, … }` mit
Pflicht-`en`, Auflösung via `resolveLocalizedText`, UI löst client-seitig per
`useLocale()` auf; `GET /templates` liefert weiterhin unaufgelöste volle
Manifeste) liegen
als JSON in `middleware/src/conductor/templates/` und werden beim Wiring einmal
via `loadTemplateCatalog()` geladen (`templateCatalog.ts`; invalide Assets
werden mit Log-Zeile übersprungen, CI-Gate ist
`test/conductorTemplateCatalog.test.ts`). Drei neue Routes in
`src/conductor/routes.ts`, gemountet unter dem auth-gated
`/api/v1/operator/conductors`, **vor** dem `/:slug`-Catch-all registriert:

- **`GET /templates`** → `200 { templates: TemplateManifest[] }` — volle
  Manifeste inkl. Graph + Slots (maschinenlesbar für #330/Facilitator). Ohne
  verdrahteten Katalog `{ templates: [] }`; Fehler →
  `500 conductor.templates_failed`.
- **`POST /templates/:id/resolve`** — Body `{ mapping }`. Ephemere
  Instanziierung (der #330-Seam und "Open in designer" der UI): Slot-Mapping
  substituieren, validieren, Graph zurückgeben, **nichts persistieren** →
  `200 { graph }`. Fehler: `404 conductor.template_not_found`;
  `400 conductor.template_slot_mapping_incomplete` mit
  `missing: [{ kind, key, label }]` (fail-clear vor allem anderen);
  `400 conductor.invalid_graph` mit den bekannten `unknown_*_ref`-Codes.
  Seit #1713 zusätzlich **`warnings`** im Erfolgsfall (`200 { graph, warnings? }`,
  gleiche Form wie bei `POST /`) — nicht blockierende Validator-Funde, allen voran
  `unmatched_event_ref`.
- **`POST /templates/:id/instantiate`** — Body
  `{ slug, name?, description?, mapping, enable? }`. Gleiche Fehlerpfade wie
  `resolve`, plus: fehlender/leerer `slug` → `400 conductor.invalid_input`;
  Slug-Kollision → `409 conductor.slug_exists` (**bewusste Abweichung** von der
  Upsert-Semantik von `POST /` — Instanziieren heißt "neu anlegen", nie still
  über einen bestehenden Workflow publishen). Die Kollision wird **atomar** im
  Store erkannt: `createOrPublish({ expectNew: true })` →
  `INSERT … ON CONFLICT (slug) DO NOTHING`, null Rows → Transaktion bricht mit
  `WorkflowSlugExistsError` ab, Route mappt auf den 409 — kein racy
  `getBySlug`-Pre-Check mehr; von zwei parallelen Instanziierungen desselben
  frischen Slugs gewinnt genau eine. Publish sonst exakt wie
  `POST /` inkl. atomarem Cron-Schedule-Reconcile (`onPublished` →
  `scheduleStore.reconcileOnClient`); `enable` default `false`; `name`/
  `description` defaulten aufs Manifest (en-aufgelöst) →
  `201 { workflow, version, warnings? }` (die `warnings` wie bei `resolve`, #1713).

**Publish-Validierung:** beide Template-Routen und `POST /` teilen
`validatePublishGraph` mit Live-Referenzen aus `templateKnownRefs` (Agent-Slugs,
Action-IDs, Role-Keys, Event-Vorschläge). Statische `webhook.post`-URLs werden auf
HTTP(S) geprüft. Bei registrierten Plugin- und MCP-Aktionen werden deklarierte
Pflichteingaben auf Vorhandensein geprüft. UUIDs aus der Operator-Kontentabelle werden in Personen-Referenzen
abgelehnt. Builder-Entwürfe dürfen fehlende Actions für die Inline-Einrichtung behalten.

**Ausnahme Event-Ids (#1713):** eine Event-Id ist Freitext des Senders —
`POST /conductors/emit` nimmt jede Id, und ein eingehender Webhook-Endpoint
(#437) trägt eine vom Operator vergebene Id, die in keinem Plugin-Manifest
steht. Der Katalog ist also eine Vorschlagsliste, nie die Menge der erlaubten
Werte: eine Id ohne Treffer ist seit #1713 die **Warnung**
`unmatched_event_ref` (`validate()` in `@idaria/conductor-core`), keine
Fehler-Code mehr. Ein **fehlendes** `eventId` an einem `event`/`webhook`-Trigger
bleibt der harte Fehler `unknown_event_ref` (sonst unerreichbarer Trigger,
#437). Vorher war jede Id ein Fehler, sobald der Katalog leer war — die
gebündelte Vorlage „Benachrichtigen und eskalieren bei Vorfall" war damit auf
jedem Stack ohne Event-Plugin nicht instanziierbar, obwohl derselbe Graph über
`POST /conductors` (ohne `KnownRefs`) publishbar war.
`knownEventIds()` in `src/conductor/index.ts` vereinigt dafür den
Plugin-Katalog mit den `eventId`s der eingehenden Webhook-Endpoints; dieselbe
Menge speist Builder-Prompt und Proposal-Prefill-Prüfung.
Ref-Slot-Werte werden beim Substituieren **getrimmt** (`mappedValue` in
`packages/conductor-core/src/template.ts`) — Freitext-Ids dürfen nicht mit
Leerraum in einen Trigger wandern, den `eventRouter#emit` nie trifft.
`GET /events/catalog` liefert diese Endpoint-Ids additiv als
`endpointEvents: string[]` (getrennt von `events`/`byPlugin` = „von einem Plugin
deklariert"; Lesefehler degradiert zu `[]`, nie 500). Das Event-Slot-Feld des
Instanziierungs-Formulars ist entsprechend Freitext mit Datalist — wie das
Event-Trigger-Feld des Designers. Ergebnis der Instanziierung ist ein gewöhnlicher versionierter
Workflow ohne Rückverweis aufs Template (Copy, not Reference — seit #478 mit
`template_id`/`template_version`-Provenance-Stempel auf der Workflow-Row, aber
weiterhin nie zur Laufzeit dereferenziert).

**Templates v2 (#478): DB-Store + Composite-Katalog + CRUD/Versionierung.**
Conductor-Migration **`0006_templates.sql`** (eigene Chain,
`_conductor_migrations`): `conductor_templates` (Owner, Review-`status`
`private|pending|shared` ohne CHECK, `latest_version`, `reviewed_by`),
`conductor_template_versions` (immutable JSONB-Manifeste, PK
`(template_id, version)`), `conductor_template_instantiations` (append-only,
anonym, denormalisierter `template_name`), plus Provenance-Spalten auf
`conductor_workflows`. `src/conductor/templateStore.ts` =
`createTemplateStore(pool, log)` (create/addVersion atomar per `FOR UPDATE`/
get/list/delete/setStatus/listVersions/getVersion/recordInstantiation/
instantiationCounts/stampWorkflowProvenance); die `version`-Spalte ist
autoritativ und wird beim Lesen in `manifest.version` gestempelt.

Der **Composite-Katalog** (`createCompositeTemplateCatalog` in
`templateCatalog.ts`; Bundled-Files + DB-User-Templates + Plugin-Seam
`registerPluginTemplates`/`unregisterPluginTemplates` für B3) ist
viewer-scoped: `{ list(viewer), get(id, viewer) }`, Viewer =
`req.session?.sub ?? 'operator'`. **Sichtbarkeitsregel (Review-Gate-Fix):**
bundled/plugin für alle; User-Template sichtbar wenn `shared` ODER
`createdBy = viewer` ODER **`pending`** (jeder Operator auf der single-tier
Operator-API ist potenzieller Reviewer); nur fremde `private` bleiben
verborgen. `get` wendet exakt die List-Regel an (kein 404-vs-List-Drift).

Routes (in `src/conductor/templateRoutes.ts` ausgelagert, Registrierung
unverändert **vor** `/:slug`): `GET /templates` liefert jetzt
`TemplateSummary` = Manifest + **additive** Felder `source`
(`bundled|user|plugin`), `status?`, `createdBy?`, `version`, `latestVersion`,
`instantiationCount`, `updatedAt?` (v1-Felder unangetastet — #330 per
Contract-Test gesichert). Neu: **`GET /templates/:id`** (`404
conductor.template_not_found` wenn unsichtbar), **`POST /templates`** Body
`{ manifest }` (validiert, erstellt `private` im Besitz des Viewers → `201
{ template }`; `409 conductor.template_id_exists` bei Kollision mit
bundled/plugin/DB; `400 conductor.template_invalid` mit Issues-Array),
**`PUT /templates/:id`** (author-only `403 conductor.template_forbidden`;
`manifest.id` muss `:id` sein → 400; hängt Version `latestVersion+1` an —
Status startet wieder `private` (ADR-0253)), **`DELETE /templates/:id`** (author-only, nur User-Source → 204),
**`GET /templates/:id/versions`**. `resolve`/`instantiate` akzeptieren
optional `version` im Body (Default: latest); `instantiate` stempelt die
Provenance **in derselben Transaktion** wie den Publish (via `onPublished`)
und schreibt best-effort eine Telemetry-Row. Tests:
`test/conductorTemplateStore.test.ts` (stateful Fake-Pool) +
`test/conductorTemplateRoutes.test.ts` (echter Composite-Katalog; explizite
Reviewer-Reachability-Fälle: pending Template von A erscheint in Bs List/Get).

**Templates v2 (#478 B3): Authoring, Review-Gate, Plugin-Templates, Update-Hint.**
Neu in `templateRoutes.ts`: **`POST /:slug/save-as-template`** (der Router ist
auf `/api/v1/operator/conductors` gemountet — es gibt keinen
`/workflows`-Präfix) lädt die aktive publizierte Version und liefert per
`inferTemplateManifest` einen **Draft** `{ draft, sourceWorkflow: { slug,
version } }` — jede konkrete Ref wird deklarierter Slot (Label = ursprüngliche
Ref), NICHTS wird persistiert; die UI editiert und publisht via
`POST /templates` bzw. `PUT` (Body-Overrides `{ id?, name?, description?,
useCase? }`; Default-Id = Slug, bei Kollision `-template`-Suffix; `404
conductor.workflow_not_found` ohne publizierte Version). **Review-Gate**
(Make-Shape `private → pending → shared`): `POST /templates/:id/submit`
(author-only; `409 conductor.template_status_conflict` außer aus `private`),
`POST /templates/:id/approve` / `reject` (**jeder Operator** — erreichbar,
weil `pending` install-weit sichtbar ist; Auflösung über das viewer-scoped
Katalog-`get`, `reviewed_by = viewer` wird protokolliert; Self-Approval bleibt
erlaubt/auditierbar, Separation of Duties explizit deferred). Ein Reject durch
einen Nicht-Autor macht das Template `private` und damit für den Reviewer
unsichtbar — die Response trägt dann `template: null`. **Update-Hint:**
Workflow-List (`GET /`) und -Detail (`GET /:slug`) liefern additiv
`template?: { id, version, latestVersion, updateAvailable }` wenn die Row
Provenance trägt (`attachTemplateHints` in `templateHints.ts`; ein
Katalog-List-Read pro Request, viewer-scoped — ein unsichtbares Template
degradiert zu `latestVersion = version, updateAvailable: false`, kein
Existenz-Leak); `workflowStore` liest dafür `template_id`/`template_version`
mit (additiv auf `ConductorWorkflow`). **Plugin-Templates** (Trust-Boundary
dokumentiert in `docs/security-architecture.md` §4): Deklaration
`permissions.templates` (package-relative `.json`-Pfade, Parsing
`extractTemplateDeclarations` in `plugins/manifestLoader.ts`), Install-Gate
**fail-closed** in `plugins/pluginTemplates.ts` (`loadPluginTemplates`:
Pfad-Confinement nach Symlink-Unwrapping, Id-Namespace
`plugin:<pluginId>:<name>`, `checkTemplateManifest({ strict: true })`,
`isValidCron`); jeder Verstoß → `install.template_invalid`, Install
verweigert, nichts wird ausgeführt. Akzeptierte Manifeste registrieren als
read-only Source `plugin` im Composite-Katalog (InstallService-Dep
`conductorTemplates`, lazy aufgelöst — Registrar-Forward-Ref in
`src/index.ts`; Boot-Sweep `registerInstalledPluginTemplates` fail-open pro
Template), Deregistrierung beim Uninstall. Tests:
`test/pluginTemplates.test.ts` (Gate incl. Symlink-Escape,
InstallService-Integration, Boot-Sweep) +
`test/conductorTemplateRoutes.test.ts` (State-Machine incl.
Non-Author-Approve, Inferenz-Roundtrip, Update-Hint, Plugin-Source read-only).

**Templates v2 (#478 B4): Builder-Chat-Template-Awareness.** Der
Conversational-Builder (`src/conductor/builderAgent.ts`) sieht jetzt den
Template-Katalog: seine Deps bekommen den viewer-scoped Composite-Katalog
(`templateCatalog.list(viewer)`) plus `templateKnownRefs` (dieselbe — jetzt in
`src/conductor/index.ts` gehoistete — Funktion, gegen die auch
`resolve`/`instantiate` validieren). Der System-Prompt trägt einen kompakten
**Katalog-Digest** (pro sichtbarem Template: id, en-aufgelöste `name`/`useCase`
via `resolveLocalizedText`, Version, Slot-Liste inkl. Text-Slots; Cap 30
Templates mit Count-Note). Das Reply-Protokoll erlaubt zusätzlich zu
`{ reply, patches }` einen `templateProposals`-Block; **`POST /builder/turn`**
liefert ihn **additiv** durch (`templateProposals?: [{ templateId, version,
reason, prefill }]`, Feld fehlt komplett ohne Proposals — v1-Wire-Shape
byte-identisch). Serverseitiges Gate im Agent-Seam (defensiv, wirft nie):
unbekannte/unsichtbare Template-Ids werden gegen den viewer-scoped Katalog
gedroppt, Duplikate dedupliziert, max. 3 Proposals, `version` kommt
autoritativ aus dem Katalog (nicht vom LLM), `prefill`-Guesses nur für
deklarierte Slot-Keys und Ref-Kinds nur wenn sie gegen die live `KnownRefs`
auflösen (`channels` hat kein KnownRefs-Set → strukturell akzeptiert, wie in
`validate()`); gestrippte Guesses rendert das Formular leer statt kaputt. Ein
kaputter Katalog/KnownRefs-Read degradiert zum templatelosen Turn statt zum
500. Chat **proponiert und prefillt nur** — Instanziierung bleibt auf den
bestehenden `resolve`/`instantiate`-Routen (Formular-Flow, keine
Auto-Instanziierung). Der Viewer läuft als `req.session?.sub ?? 'operator'`
durch `runTurn({ ..., viewer })`. Tests: `test/conductorBuilder.test.ts`
(Digest-Sichtbarkeit inkl. pending/fremd-privat, Proposal-Vetting,
Malformed-Blocks, No-Proposal-Regression).

### Conductor — People-Directory, MCP-Actions, Builder-Capability-Signal (2026-10-30)

Drei Seams, damit der konversationelle Builder keine Tool-IDs mehr erfindet und
Personen nicht mehr als Freitext-Adresse abgefragt werden müssen:

**People-Directory (Kernel + SDK).** `@idaria/channel-sdk` definiert
`PeopleDirectoryProvider { channelType; search(q, {limit}) → resolved{people,partial} | unavailable{code} }`
(`packages/harness-channel-sdk/src/peopleDirectory.ts`); Channel-Plugins
registrieren feature-detected über `core.registerPeopleDirectoryProvider?.(channelId, provider)`.
`src/channels/peopleDirectoryRegistry.ts` hält einen Provider pro `channelType`
(First-Registrant-Owner, `unregisterChannel` bei Deaktivierung), vereinigt die
Antworten, dedupliziert je `(channelType, principalRef)`, kappt auf ≤25, lässt
einen hängenden Provider nach 4 s als `unavailable/source_error` laufen und
verwirft Einträge ohne kanonisierbaren Ref. **`principalRef` MUSS der
Channel-Binding-Key sein** (Teams: E-Mail/UPN, Slack: Member-ID) — sonst
erreicht die Erinnerung niemanden. Route: `GET /api/v1/operator/conductors/people?q=&channel=&limit=`
(`q` ≥ 2 Zeichen, `limit` ≤ 25, 60 Suchen/min pro Session-Sub, 200 mit
`people: []` wenn kein Provider registriert ist; `channelUserId` bleibt
serverseitig). Provider: `idaria-channel-teams` (Graph `/users?$search`, braucht
`User.Read.All`), `idaria-channel-slack` (`users.list`, braucht `users:read`).

**MCP-Tools als Conductor-Actions.** Action-IDs `mcp:<serverId>:<toolName>`
(`src/conductor/mcpActionId.ts`) stehen im Action-Katalog (`listActions`, jetzt
async) und werden in `src/conductor/mcpActionInvoker.ts` an
`McpManager.callTool` dispatcht — **nur** `status = enabled` **und**
`delegation = service` (ein Conductor-Run hat keinen acting user; Allowlist, kein
Denylist), plus dasselbe `mcpDispatchDenial`-Gate wie der Orchestrator-Dispatch
(Scan-Verdicts/Acks/disabled). Der Katalog wendet dasselbe Gate an, damit
Signal und Laufzeit nie auseinanderlaufen. `"Error: …"`-Ergebnisse werfen.
Trust-Klasse: Operator (wie die Control-Center-Test-Call-Route); ein
per-Server-`allowConductor`-Flag ist Follow-up für den Tag, an dem
Operator-Rollen von MCP-Admin abweichen.

**Builder-Signal.** `builderAgent.ts` listet bekannte Action-IDs/Agent-Slugs
(sanitisiert, ≤60) im Prompt und liefert additiv `missingCapabilities[]`
(`builderCapabilities.ts` — berechnet **neben** `validate()`, dessen KnownRefs
für Drafts bewusst nur `eventIds` enthalten: ein `unknown_action_ref` würde den
Self-Correction-Retry den Platzhalter-Step löschen lassen) und
`personSuggestions[]` (`builderPeople.ts` — Directory-Lookups **nach** dem
LLM-Turn, nie im Prompt; ≤5 Namen × ≤5 Kandidaten; der Server schreibt
`principal.ref` nie um). Die web-ui rendert daraus Karten
(`web-ui/app/conductor/_components/ConductorChatCards.tsx`): „Connector fehlt" →
`McpAddServerModal` (Registry/Manuell → Enable → Discover → OAuth inline →
Delegation auf `service` → Tool wählen → lokaler `update_step`), Personen-Chips →
Klick schreibt `ref` **und** `channel`. Karten gelten nur für den letzten Turn
und sind während eines laufenden Turns inert.

### Conductor Webhooks — Inbound + Outbound (#437)

Generischer Webhook-Mechanismus für Conductor, symmetrisch zum bisher
declared-but-dead `'webhook'`-`TriggerKind` (`conductor-core/src/types.ts`).

**Inbound:** `POST /api/hooks/:endpointId` — unauthenticated Mount **vor**
`app.use(express.json(...))` in `src/index.ts` (Forward-Reference-Pattern wie
`conductorTemplateRegistrarRef`: `conductorWebhookInboundDepsRef` wird früh
deklariert, der Router (`src/routes/conductorWebhooksInbound.ts`) mountet
sofort mit einem `getDeps()`-Getter darauf, die echten Deps werden erst tief
im `graphPool`-Block nach `wireConductor(...)` zugewiesen — by request time
immer aufgelöst). Raw-Body-HMAC (`x-webhook-signature: sha256=<hex>`) gegen
das per-Endpoint-Secret aus dem Vault (`webhookEndpointStore.ts`,
`core:conductor`-Namespace); unbekannte Endpoint-Id und falsches Secret
antworten **byte-identisch** mit `401` (kein Existenz-Leak). Verifizierte
Delivery → atomarer Claim der Delivery-Id (`x-webhook-delivery-id`, sonst
Server-generiert = kein Dedupe, aber kein stiller Drop) in
`conductor_webhook_inbound_deliveries`, dann `ConductorEventRouter.emit(
endpoint.eventId, payload, 'webhook:<endpointId>')` — jeder Workflow mit
passendem `event`- **oder** `webhook`-Trigger (`eventRouter.ts` matcht jetzt
beide Kinds identisch) startet einen Run. Jede geclaimte Delivery landet mit
genau einem `outcome`; Noise (disabled, malformed JSON, kein Subscriber)
antwortet immer `2xx` (Redelivery-Storm-Vermeidung), der globale Kill-Switch ist
`CONDUCTOR_WEBHOOKS_ENABLED` (§10).

Nicht jedes `outcome` ist für das Dedupe terminal (#1701): `'disabled'` steht in
`REDELIVERABLE_OUTCOMES` (`webhookEndpointStore.ts`, exportiert) — die Delivery
wurde *abgelehnt*, `emit()` lief nie, also verbraucht sie die Delivery-Id nicht.
`claim()` re-claimt eine solche Row (ohne zweite Row, ohne Staleness-Fenster,
anders als die Abandoned-In-Flight-Recovery über `IN_FLIGHT_CLAIM_STALE_MS`).
Sonst würde ein deaktivierter Endpoint jede Delivery-Id dauerhaft schlucken: die
ehrliche Redelivery nach dem Re-Enable bekäme `'duplicate'`, kein Run, Event
still verloren. `'started'` und `'no_subscribers'` bleiben terminal (für beide
lief `emit()` bereits), `'invalid_payload'` ebenso (Body ist HMAC-gedeckt ⇒
korrigierte Payload = neue Delivery-Id), `'rate_limited'` schreibt ohnehin keine
Row.

Zwei bewusste Grenzen davon: (1) Die Row ist **kein** dauerhaftes Audit der
Ablehnung — es gibt genau eine Row pro `(endpoint_id, delivery_id)`, eine
erfolgreiche Redelivery überschreibt `'disabled'`. In
`conductor_webhook_inbound_deliveries` steht `'disabled'` also nur, solange die
Id niemand redelivered hat — genau die Fälle, deren Event noch fehlt. (2) Eine
Ablehnung belegt weiter einen Rate-Limit-Slot im rollierenden Fenster (ein
Re-Claim setzt `received_at` neu); das begrenzt das Row-Wachstum, während ein
Endpoint aus ist. Die Redelivery einer bereits abgelehnten Id wird nie
gethrottelt, sie kurzschließt vor dem Window-Count.

**Outbound:** `ConductorWebhookDispatcher` (`webhookDispatcher.ts`) — ein
neuer `notifyRunEnded`-Hook in `ConductorRunExecutor` (feuert exakt an jedem
Punkt, an dem ein echter, nicht-Dry-Run-Run terminal wird — `driveFrom`s
Loop-Exit UND die drei direkten Terminal-Returns in `resolveAwait`/
`resolveDevJobAwait`/`expireAwait`, zentralisiert in `finalizeIfEnded`) löst
`run.completed`/`run.failed`/`run.cancelled` aus. Das Event-Vokabular und das
1:1-Mapping Status→Event liegen in **`webhookEvents.ts`**
(`CONDUCTOR_WEBHOOK_EVENTS`, `runEndedEvent`, `isConductorWebhookEvent`) — #1705:
vorher leitete der Hook den Namen inline ab (`completed ? run.completed :
run.failed`), ein Operator-Cancel ging damit als `run.failed` mit
`payload.status: "cancelled"` raus. `runEndedEvent` antwortet für einen nicht
terminalen Status mit `null` (kein Fallback-Name), `isConductorWebhookEvent` ist
der Guard, mit dem `webhookRoutes.ts` eine Subscription auf ein Event ablehnt,
das nie feuert (400 statt 201-und-stumm). Die Spalte `event` bleibt Free-Text —
die Vokabular-Prüfung sitzt an der API-Kante, damit Rows älterer Builds
weiterlaufen. **Breaking für Empfänger:** eine `run.failed`-Subscription bekommt
keine Cancels mehr, wer beides will, braucht eine zweite Subscription auf
`run.cancelled`. Der Reconciliation-Pass (`listMissingRunDeliveries`) deckt
denselben dritten Status ab; `0014_webhook_cancelled_event.sql` liefert nur den
passenden Partial-Index auf `conductor_runs` dafür. Der Dispatcher fächert an jede enabled
`conductor_webhook_subscriptions`-Row für das Event auf, signiert HMAC
(`x-idaria-signature`), und retried mit exponentiellem Backoff (Default 6
Attempts, 30s verdoppelnd bis 30min Cap) — `conductor_webhook_deliveries` ist
das persistente Delivery-Log; `ConductorWebhookRetryWorker` pollt fällige
Retries (überlebt Prozess-Restart). Zusätzlich: ein Built-in-Action
`webhook.post` (`webhookPostAction.ts`, special-cased in `src/index.ts`s
`invokeAction`-Wiring VOR dem `dynamicAgentRuntime`-Dispatch, kein Plugin
nötig) für Ad-hoc-Outbound-POST aus einem Workflow-Step.

**Non-2xx = fehlgeschlagener Step (#1703).** Die Action *meldet* die Absage
weiterhin im Ergebnis (`{ ok, status }`) und wirft NICHT — ein Throw wird vom
`ConductorRunExecutor` gefangen, bevor die Engine läuft, der Run endet dann
ohne Transition und ein Graph könnte seinen Error-Pfad nie nehmen. Stattdessen
hängt `RealStepEffects.runActionStep` dem Step die Default-Postcondition
`WEBHOOK_POST_DEFAULT_POSTCONDITION` (`stepResult.data.ok == true`) an, falls
der Autor keine eigene deklariert hat; der Executor reicht sie als
`NextStepOptions.defaultPostcondition` an `nextStep` weiter (Default, nie
Override — eine eigene Postcondition gewinnt immer). Ein 500 des Receivers oder
ein 429 (Quota) ist damit `unmet`: `fallbackTransitionId` feuert (FR-024, der
Error-Pfad des Graphen), sonst `postcondition_unmet_no_fallback` → Run `failed`.
`postcondition_outcome` steht als `unmet` in der History, `status` im
Run-Context. Vorher galt "keine Postcondition ≡ immer erfüllt", also war eine
nicht erfolgte Zustellung in UI und API nicht von einer echten zu
unterscheiden.

**Diagnose eines fehlgeschlagenen Outbound-Versuchs (#1704).** `last_error`
trug bis dahin nur `err.message` — und undici meldet *jeden* Transportfehler als
blankes `fetch failed` und legt den Grund in `err.cause`, also lasen DNS-Miss,
Connection-Refused und Protokoll-Mismatch identisch. Drei Punkte dagegen:

- `platform/describeError.ts` (gemeinsam mit dem `RegistryClient`, dessen
  Ein-Ebenen-Variante aus #1482 dorthin gewandert ist — `registryClient.ts`
  re-exportiert sie nur noch) hängt die `cause`-Kette an die Message:
  `fetch failed (getaddrinfo ENOTFOUND doesnotexist.invalid)` bzw.
  `fetch failed (connect ECONNREFUSED 172.18.0.2:5432)`. Maximal drei Ebenen,
  Dubletten übersprungen, `code:`-Präfix nur wenn die Message ihn nicht schon
  nennt.
- **Eine Logzeile pro fehlgeschlagenem Versuch**, nicht nur beim finalen
  Exhaust (der bis zu einer halben Stunde nach dem ersten Fehler kommt):
  `[conductor] webhook delivery <id> to subscription <sub-id> (<origin>) attempt 2/6 failed: <grund>;
  retrying in 60s`. Eine Subscription, die nie erfolgreich sein kann
  (`subscription disabled`, `subscription secret missing`), loggt jetzt ebenfalls
  — als `abandoned: <grund>`, nicht als `exhausted after 1 attempts`: dort wurde
  kein Attempt-Budget verbraucht, und ein Grep auf die echte Exhaust-Zeile darf
  diese Fälle nicht mittreffen.
- **Auch der `ConductorWebhookRetryWorker`**, nicht nur der inline erste
  Versuch: er fährt die Attempts 2..6, dort fehlten also die meisten Zeilen.
  Seine drei Catch-Blöcke (Reconcile-Pass, `claimDue`, abgestürzter Attempt)
  nennen jetzt die Ursache über `describeError`; und das eine terminale
  Ergebnis, das er **ohne** den Dispatcher schreibt — eine Delivery, deren
  Subscription inzwischen gelöscht wurde — loggt jetzt
  `[conductor] webhook delivery <id> for subscription <sub> abandoned:
  subscription no longer exists` statt lautlos `recordFailure` zu rufen.
- `last_error` ist einzeilig und auf 500 Zeichen begrenzt (`condense`), weil die
  Operator-UI den Wert wörtlich rendert und `postWebhook` bis zu 64 KiB
  Response-Body durchreicht; ein leerer Body ergibt `http 500` statt des
  abgeschnittenen `http 500: `.

Unverändert bleiben dabei bewusst zwei Beobachtungen aus demselben Issue: das
Backoff-Schema (30s verdoppelnd, ≈31 min bis Exhaust) und der SSRF-Precheck beim
Anlegen einer Subscription, der nur Literal-Adressen prüft — ein Hostname, der
erst zur Connect-Zeit auf eine private Adresse auflöst, wird weiterhin
angenommen und dann vom guarded `Agent` abgelehnt (sichtbar jetzt als
benannter Connect-Fehler im `last_error`).

**Security:** Secrets (Inbound-Endpoint + Outbound-Subscription) leben
ausschließlich im Vault (`core:conductor`, Split Metadata-in-Postgres /
Secret-in-Vault nach `DevGithubAppStore`-Vorbild) — nie in Graph-JSON, nie in
einer List/Get-Response (nur einmalig bei Create/Rotate). SSRF-Guard
(`webhookOutbound.ts`) wiederverwendet den bestehenden
`platform/ssrfGuard.ts`-Mechanismus (Literal-IP-Precheck + guarded undici
`Agent` gegen DNS-Rebinding) für **beide** Outbound-Pfade (Dispatcher +
`webhook.post`).

**Migration:** `src/conductor/migrations/0007_webhooks.sql` (eigene
`_conductor_migrations`-Chain, nächste freie Nummer nach `0006_templates.sql`)
— `conductor_webhook_endpoints`, `conductor_webhook_inbound_deliveries`,
`conductor_webhook_subscriptions`, `conductor_webhook_deliveries`.

**Admin-API:** CRUD + Secret-Rotation + Delivery-Logs unter dem bestehenden
auth-gated `/api/v1/operator/conductors/webhooks/*`
(`webhookRoutes.ts`, registriert **vor** `/:slug` wie die Template-Routes).
Eine minimale Admin-UI-Seite (`web-ui/app/admin/webhooks/`, Endpoints +
Subscriptions, Secret-Rotation, Delivery-History) **ist** Teil dieser
Änderung — sie erfüllt das Issue-Akzeptanzkriterium einer Admin-Oberfläche.
Die inbound-Endpoint-URL wird server-seitig aus `webhookInboundBaseUrl`
(`CONDUCTOR_WEBHOOK_PUBLIC_BASE_URL`, fällt zurück auf `PUBLIC_BASE_URL`)
gebaut und als `inboundUrl`-Feld zurückgegeben — die UI zeigt diesen Wert an,
nie `window.location.origin` (im lokalen Standard-Dev-Setup ist das der
Next.js-Dev-Server, der nur `/bot-api/*` proxied, nicht `/api/hooks/*`,
siehe `web-ui/next.config.ts`).

Tests: `test/conductorWebhookInbound.test.ts` (Route, Signatur/Dedupe/2xx-
Noise), `test/conductorWebhookDispatcher.test.ts` (Signing/Retry/Backoff),
`test/conductorWebhookEndpointStore.test.ts` (Vault-Split, Dedupe-Claim),
`test/conductorWebhookPostAction.test.ts` + SSRF-Guard-Unit-Tests,
`test/conductorEventRouterWebhookTrigger.test.ts` (`webhook`-Trigger-Kind
Matching, keine Regression auf `event`).

### Conductor Webhooks — Hardening (#1707)

Fünf Lücken der #437-Oberfläche, die zusammen entscheiden, **was den Server
verlässt** und **was ein Operator hinterher rekonstruieren kann**. Migration:
`src/conductor/migrations/0015_webhook_hardening.sql`.

**1. Run-Kontext ist opt-in.** Die Delivery-Payload trug den kompletten
`context` des Runs, also jedes Step-Ergebnis inklusive Freitext-Antworten von
Menschen (`{"kommentar": "P09 Testkommentar"}` im Report) — an den externen
Empfänger UND unbefristet in `conductor_webhook_deliveries.payload`. Neu:
`conductor_webhook_subscriptions.include_context`, **Default `false` auch für
bestehende Rows** (bewusst breaking: die Alternative wäre, das Leak in jeder
Installation zu behalten). `projectRunEventPayload` (`webhookPayload.ts`)
projiziert das einmal gebaute Run-Event **pro Subscription**, und zwar VOR
`createDelivery` — eine nicht-opted-in Subscription hat den Kontext also weder
auf der Leitung noch in der Row; stattdessen steht `contextOmitted: true` drin
(unterscheidet „darf ich nicht sehen" von „gab es nicht"). Beide Erzeugerpfade
nutzen dieselbe Funktion: der Inline-Hook (`webhookDispatcher.ts`) und der
Reconciliation-Pass (`listMissingRunDeliveries` liefert `include_context` mit).
Schalter: `POST …/subscriptions/:id/payload-scope` + Checkbox/Badge in der
Admin-UI.

**2. Retention für gespeicherte Payloads** (`webhookRetention.ts`, unref'd
6h-Intervall mit Eager-Boot-Pass wie der `turn_receipts`-Reaper): nach
`CONDUCTOR_WEBHOOK_PAYLOAD_RETENTION_DAYS` wird die Payload auf
`{runId, status, redacted}` redigiert (Row bleibt — Delivery-Historie ist nicht
der sensible Teil), nach `CONDUCTOR_WEBHOOK_DELIVERY_RETENTION_DAYS` wird die
**terminale** Row gelöscht (`pending` nie: die schuldet noch einen Versuch).
Zwei Fallen, beide abgesichert: die Redaktion **behält `runId`**, weil
`run_id` eine generierte Spalte über `payload->>'runId'` ist und der partielle
Unique-Index `(subscription_id, run_id)` das Einzige ist, was eine zweite
Delivery pro Run verhindert; und beide Fenster sind auf `MIN_RETENTION_DAYS`
(2d) geclampt, deutlich außerhalb des 24h-Lookbacks des Reconciliation-Passes —
sonst löscht der Sweep eine Row, die der Pass danach neu anlegt und ewig
erneut zustellt.

**3. Audit.** `admin_audit` hatte keine einzige Row auf `%webhook%`. Neu neun
Actions (`conductor.webhook_endpoint_{create,rotate_secret,status,delete}`,
`conductor.webhook_subscription_{create,rotate_secret,status,delete,payload_scope}`),
gemappt in `webhookChangeAuditEntry` (`auth/adminAuditLog.ts`) — dort, weil die
#775-Regel „eine E-Mail darf nie in die uuid-Spalte `actor_id`" einen Test
braucht, der sie mit einer E-Mail fährt. `before`/`after` tragen URL, Event-Id,
Enabled-State und den Payload-Scope, **nie** ein Secret und nie eine Payload.
Der Delete-Pfad liest die Row **vor** dem DELETE, sonst beschreibt der Eintrag
nichts. Audit-Write ist best-effort: ein Fehler loggt laut, lässt die Mutation
aber stehen (sie ist schon passiert). Kein Audit für No-ops (Review-Finding): die
`/status`-Routen antworteten für eine unbekannte Id mit `204` **und** schrieben
eine Row über eine Zustandsänderung, die nie passierte — jetzt `404`, vor
Mutation und Audit. DELETE antwortet für eine schon gelöschte Id `404` (#1706)
und schreibt dann keine Audit-Row. Beide Pre-Reads fangen ihren
eigenen Fehler nicht mehr weg: ein fehlgeschlagener Read endet in `500`, bevor
mutiert wird, statt zu „kein before-State" zu degradieren.

**4. Replay-Fenster.** Eine Inbound-Request trug Signatur und Delivery-Id, aber
keinen Zeitstempel — eine mitgeschnittene Request blieb ewig gültig, nur das
Delivery-Id-Ledger verhinderte die wörtliche Wiederholung. Neu: ein Sender darf
`X-Webhook-Timestamp` (Unix-Sekunden) setzen und signiert dann
`<timestamp>.<delivery id>.<body>` statt des nackten Bodys. Stempel **und**
Delivery-Id liegen damit **im** HMAC: ein Replay kann den Stempel weder behalten
(außerhalb der Toleranz) noch erneuern (Signatur bricht).

Die Delivery-Id gehört zwingend mit hinein (Review-Finding): das Ledger ist das
Einzige, was eine Wiederholung stoppt, sein Schlüssel ist der vom Aufrufer
gelieferte `X-Webhook-Delivery-Id`-Header, und der ist nicht geheim. Mit einer
Signatur nur über `<timestamp>.<body>` blieb das Fenster offen — eine
mitgeschnittene Request mit **frischer** Delivery-Id passierte Signatur,
Toleranz und Dedupe und startete bei jeder Wiederholung einen echten Run
(begrenzt nur durch das Rate-Limit). Aus demselben Grund **muss** eine
getimestampte Request den Header tragen (`401 webhook.delivery_id_required`):
für einen Aufrufer ohne Id generiert der Server eine, das Auslassen würde also
dasselbe Loch zurückgeben. Geprüft wird **vor** jedem Endpoint-Lookup (hängt
nur an Header + Serveruhr, leakt also keine Endpoint-Existenz) und in **beide**
Richtungen (ein Stempel weit in der Zukunft wäre ein Capture, der bis dahin
gültig bleibt). Ohne Header gilt weiter das Bare-Body-Schema — erst
`CONDUCTOR_WEBHOOK_REQUIRE_TIMESTAMP=true` schließt das Fenster wirklich
(401 `webhook.timestamp_required`). Neue Codes: `webhook.stale_timestamp`,
`webhook.timestamp_required`, `webhook.delivery_id_required`. Outbound signiert unverändert über den Body; eine
v2-Signatur dort wäre ein Bruch für jeden bestehenden Empfänger und ist nicht
Teil dieser Änderung.

**5. Rotation mit Grace.** `POST …/rotate-secret` wirkte sofort: die nächste
Request mit dem alten Secret bekam 401, es gab also kein Fenster, in dem der
Sender umgestellt werden konnte. Neu liegt das abgelöste Secret unter eigenem
Vault-Key (`webhook-endpoint/<id>/secret.previous`) und bleibt bis
`conductor_webhook_endpoints.secret_previous_until` gültig
(`now() + CONDUCTOR_WEBHOOK_SECRET_GRACE_SECONDS`). Gespeichert wird die
**Deadline**, nicht der Rotationszeitpunkt: der Verify-Pfad entscheidet aus
dieser einen Spalte, ob er überhaupt nach einem Previous sucht, und eine
abgelaufene Grace wird genau einmal aufgeräumt (Spalte auf NULL, Vault-Key
gelöscht) statt pro Request neu bewertet. `?immediate=true` erzwingt den alten
Sofort-Cutover — richtig genau dann, wenn die Rotation die Antwort auf ein
geleaktes Secret ist; dann wird der alte Key gelöscht statt geparkt.

Deadline und Previous-Vault-Key liegen in **zwei** Stores, keine Transaktion
spannt beide — der erste Wurf verlor die Grace deshalb an einen Race: eine
Rotation, die den neuen Previous-Key schon geschrieben, die Deadline aber noch
nicht gestempelt hatte, wurde von einer Verification gesehen, die noch die
**vorherige**, abgelaufene Deadline las; deren Lazy-Cleanup löschte genau den Key,
den die Rotation gerade geschrieben hatte (Sender bekam 401 für eine zugesagte
Stunde). Fix: die beiden einzigen Schreiber des Paars serialisieren. Rotation und
Lapsed-Cleanup halten denselben Per-Endpoint-Advisory-Lock
(`pg_advisory_xact_lock(1707, hashtext(endpointId))` — eigener Namespace, damit
eine Operator-Rotation nie den `claim()`-Hot-Path desselben Endpoints blockiert),
und das Cleanup prüft `secret_previous_until <= now()` **innerhalb** des Locks,
mit dem Vault-Delete konditional auf „UPDATE hat eine Row getroffen". Eine
Rotation, die während der Lock-Wartezeit eine frische Deadline gestempelt hat,
fällt damit aus dem Prädikat und das Cleanup fasst nichts an. Derselbe Lock macht
zwei gleichzeitige Rotationen eines Endpoints zu einer Kette (die zweite löst die
erste ab), statt beide dasselbe Original zu lesen.

**6. Der Kill-Switch ist sichtbar.** Mit `CONDUCTOR_WEBHOOKS_ENABLED=false`
wurde **jede** Inbound-Request (unsigniert, falsches Secret, erfundene
Endpoint-Id) mit `200 {"ok":true,"outcome":"disabled"}` beantwortet: Sender
sahen Erfolg und verwarfen das Event, das Log druckte seine übliche
Mount-Zeile, die Admin-Seite zeigte nichts. Jetzt: `503
webhook.inbound_disabled` (ehrlich **und** retrybar), die Boot-Zeile nennt den
Zustand, und `GET /api/v1/operator/conductors/webhooks/posture` liefert ihn
plus die geltenden Hardening-Fenster — gebaut aus genau denselben Werten, die
Inbound-Router und Retention-Sweep bekommen, damit die Seite nie eine Posture
anzeigt, die der Server nicht durchsetzt. Die Route antwortet auch unwired mit
200 (`configured: false`): „Webhooks sind aus" ist die Antwort, für die sie
existiert, ein 503 wäre vom Kill-Switch nicht unterscheidbar. Auf einer Instanz
ohne Postgres ist der ganze Conductor-Operator-Router nicht gemountet, die Route
404t also und diese Antwort kommt nie an — der Banner liest einen 404 deshalb als
genau denselben Zustand („hier gibt es keine Webhook-Oberfläche") statt als
fehlgeschlagenen Request. Die Admin-Seite rendert das als erstes Element
(`WebhookPostureBanner`).

Tests: `test/conductorWebhookInbound.test.ts` (Replay-Fenster, Rotation-Grace,
503-Kill-Switch), `test/conductorWebhookRoutes.test.ts` (Audit pro Mutation,
kein Secret im Trail, 404 statt No-op-Audit, Payload-Scope, Posture),
`test/conductorWebhookRetention.test.ts`
(Projektion, Redaktion, Clamping), `test/webhookChangeAudit1707.test.ts`
(#775-Mapping), `test/conductorWebhook{Endpoint,Subscription}Store.pg.test.ts`
(Grace-SQL inkl. der zwei Race-Regressionstests — Verification gegen
Re-Rotation und zwei gleichzeitige Rotationen —, Redaktion behält `runId`,
`pending` wird nie gelöscht) sowie
`web-ui/app/admin/webhooks/_components/__tests__/` (Banner + Opt-in).

### Web-Chat-Uploads (#2336, #1985, ADR-0310)

Der Web-Chat nimmt Dateien an wie Teams und Telegram. Der Kernel spielt dabei selbst den
Kanal-Adapter aus ADR-0178:

- `POST /api/chat/uploads` (Session-Gate, multipart `sessionId` + `file`, `src/routes/chatUploads.ts`):
  Konto nötig (401), eigener Chat (`chatSessionUse`, sonst 404; neue Chat-ID nicht klein
  geschrieben → 400 `non_canonical_id`, ADR-0330), Typ nach Endung (Aufnahmen, PDF, DOCX,
  TXT/MD, CSV/XLSX, Bilder; sonst 415), Inhalt muss zur Endung passen (Signatur,
  `chatUploadContent.ts`, sonst 415 `chat_upload.content_mismatch`, ADR-0333), max. 25 MiB (413),
  max. 100 pro Chat und `WEB_CHAT_UPLOADS_PER_ACCOUNT` (200) pro Konto (429), ohne
  Objektspeicher 503. Schlüssel `web-chat/<sessionId>/<uuid>/<Dateiname>`; die Route bindet ihn
  sofort an den Chat (`attachmentBindings`) und trägt ihn als Producer `web-chat-upload` unter
  Konto + Chat ins `generated_objects`-Ledger ein (ADR-0187). Antwort `201 { upload }`.
- `POST /api/chat` und `/api/chat/stream` nehmen `attachments: [{ storageKey }]`
  (max. 10, nur mit `sessionId`, ohne Debug-`scope`). `turnUploadsFor` akzeptiert nur Schlüssel
  dieses Chats mit Bindung an diesen Chat, sonst `400 chat_upload.unknown_attachment` vor dem
  Stream. Name und Typ setzt der Kernel aus dem Schlüssel; daraus wird `storedAttachments`
  plus der lesbare `[attachments-info]`-Block für das Modell. Damit laufen Ingest, Maskierung,
  `read_attachment` und die ADR-0198-Regel für Transkripte wie bei Kanal-Uploads.
- `turnMayCarryUploads` bietet `read_attachment`/`transcribe_recording` jedem Turn mit
  `turnUploadKeys` an, also auch einem Web-Turn mit Dateien.
- Chat löschen bzw. Person purgen löscht die Datei über den registrierten Deleter; eine vor
  dem Senden entfernte Datei löscht `DELETE /api/chat/uploads?sessionId=&storageKey=` sofort.
  Max. 100 Uploads pro Chat und Konto (429 `chat_upload.chat_limit`).
- Web-UI: Büroklammer, Drag & Drop und Einfügen im Composer (`ComposerAttachments`), Upload
  sofort, Liste mit Fortschritt/Fehler; die gesendete Nachricht zeigt die Dateien
  (`Message.uploads`, vom Server mit gespeichert, ohne Storage-Key).

### Dataset-Routen + `query_dataset`-Tool (#430)

Neue REST-Oberfläche `src/routes/datasets.ts`, gemountet unter
`/api/v1/datasets` (ACL-Pattern wie `/api/v1/memory` —
`req.session.idaria_user_id`, kein anonymer Zugriff):

- `POST /api/v1/datasets` — multipart CSV-Upload (`multer`, ein File pro
  Request, `MAX_UPLOAD_BYTES` = 25 MB).
- `GET /api/v1/datasets` — paginierte Liste der eigenen Datasets
  (`limit`/`offset` via zod, 400 bei ungültiger Query; Response
  `{ items, totalMatched }` — `totalMatched` fehlt nur, wenn die
  Graph-Implementierung das optionale `countDatasets` noch nicht kennt).
- `GET /api/v1/datasets/:id` — Schema + Metadaten eines Datasets.
- `GET /api/v1/datasets/:id/rows` — paginierte Roh-Zeilen.
- `DELETE /api/v1/datasets/:id` — Dataset löschen.

Dieselbe Pipeline (`importCsvDataset` aus
`harness-orchestrator/src/datasetImport.ts`) läuft auch automatisch beim
CSV-Chat-Attachment-Pfad in `orchestrator.ts`'s `ingestAttachments` (ersetzt
dort den bisherigen 20.000-Zeichen-Text-Cutoff für CSVs) — siehe §7 für die
Knowledge-Graph-seitige Implementierung.

Neues natives Tool **`query_dataset`** (`tools/queryDatasetTool.ts`),
registriert wie die übrigen Orchestrator-Tools in §3's Orchestrator-Setup:
`list_datasets` / `get_schema` / `query_rows` gegen eine eingeschränkte
Filter/Aggregat-DSL (nie rohes SQL vom Modell), Ergebnisse immer
server-seitig paginiert/aggregiert bzw. auf 200 Gruppen gecappt.

**Link-Keys + Cross-File-Dedup** (`datasetLinkKey.ts`): der Import maskiert
irreversibel und dateiabhängig, und der C0-Detektor erkennt keine Namen — zwei
Uploads derselben Personen hatten also kein gemeinsames Identitätsmerkmal mehr.
Deshalb bekommt jede `string`-Spalte eine Schlüsselspalte `__k_<Spalte>` =
`HMAC-SHA256(secret, ownerIdariaUserId ‖ "\n" ‖ normalize(raw))`, 16 Hex-Zeichen
mit garantierter Ziffer, damit der v4-Shape-Classifier sie über die S5-`id`-Regel
als `safe-cleartext` freigibt. Der Rohwert verlässt `buildDatasetFromTable` nie.
Secret: `DATASET_LINK_KEY_SECRET`, sonst HKDF aus `VAULT_KEY`; fehlt beides,
gibt es keine Key-Spalten und der `[dataset-imported]`-Block sagt das. Header im
`__k_`-Namensraum werden beim Import abgewiesen; `query_rows`-`filters` auf
`__k_*` sind server-seitig gesperrt (Oracle-Schutz). Seit #2302 (ADR-0267)
nimmt `query_rows` `gt`/`gte`/`lt`/`lte` auf `date`-Spalten: Zelle und Grenze
werden als Zeitpunkt verglichen (Datum allein = Mitternacht), die Grenze liest
der Import-Parser (ISO, `d.m.yyyy`, `d/m/yyyy`), sonst `invalid_date_value`;
nicht ISO-förmige oder unmögliche Zellen fallen aus dem Bereich, Spalten mit
verschlüsselten Zellen bleiben für jeden Filter gesperrt. Die Privacy-Shield-Verben
`v4_union` (mit `renameRight`) und `v4_distinct` (`by`, `keep`) vereinen zwei
`query_rows`-Seiten oder Dateien und kollabieren auf den Link-Key; Prompt-Regel
d) im `privacyV4Block` trägt das Rezept. `POST /api/v1/datasets` liefert je
Tabelle `linkKeys.columns`.

**PII-Zellen verschlüsselt at rest** (`datasetCellCrypto.ts`): geflaggte
Zellen werden nicht mehr irreversibel maskiert, sondern als `enc1:…`
(AES-256-GCM, Schlüssel = HKDF aus demselben Dataset-Secret, AAD = Owner +
Spalte) gespeichert. `query_dataset` entschlüsselt **nur**, wenn der Turn ein
`privacyHandle` trägt (⇒ Ergebnis wird interniert, Modell bekommt Digest,
Render/Excel liefern echte Werte); ohne Guard wird auf dem Lesepfad neu
maskiert (ein Pseudonym-Map pro Seite). Owner-Rows-Route entschlüsselt.
Schema-`sample` bleibt der Surrogat. Ohne Secret: altes irreversibles Masking,
Fakt im `[dataset-imported]`-Block sagt es. Secret-Rotation macht Alt-Zellen
unlesbar (`[verschlüsselt — Schlüssel nicht verfügbar]`). Der v4-Shape-Classifier
läuft seitdem mit den **Identitäts**-Typen des C0-Baseline (E-Mail, IBAN,
Telefon, Adresse, ID-Nummer — nicht `date`/`amount`) als `detector`-Booster
(Telefonnummern-Spalte wäre sonst ein safe `id`-Handle; Datums-/Betragsspalten
bleiben filterbar). `privacyScan.encryptedAtRest` je Tabelle. Grenzen: jede
Zelle hat einen frischen IV, gespeicherte Werte einer verschlüsselten Spalte
sind also nie vergleichbar. Seit #1849 lehnen beide Graph-Backends Filter und
`group_by` auf einer Spalte mit mindestens einer `enc1:`-Zelle ab
(`assertNoEncryptedQueryColumns`, Code `encrypted_column`) statt still 0
Treffer bzw. eine Gruppe pro Zeile mit Ciphertext-Key zu liefern; das Modell
liest die Zeilen ungefiltert und arbeitet mit den `v4_*`-Verben weiter.
`group_by` braucht ein `aggregate`, `limit`/`offset` blättern durch die Gruppen,
`totalGroups` nennt ihre Zahl (#1844, plugin-api 1.101.0).

**Import (#1845/#1847/#1867):** CSV-Trennzeichen (`,` `;` Tab) wird erkannt,
Nicht-UTF-8 als Windows-1252 dekodiert, doppelte Spaltennamen werden zu
`a`, `a_2` (`datasetCsvDialect.ts`); Parser-Fehler haben Codes
(`dataset.csv_unreadable` …), die die Admin-UI übersetzt. Datumszellen werden
als ISO-8601 gespeichert (`datasetDates.ts`), Ziffernfolgen über 15 Stellen
bleiben `string`. Maskiert wird die ganze Tabelle in einem linearen Durchlauf
(`maskTableCells` im privacy-guard, ein Surrogat pro Wert und Tabelle), mit
Event-Loop-Yields. Die web-ui puffert Request-Bodies bis 26 MiB
(`proxyClientMaxBodySize`, `app/_lib/proxyBodyLimit.ts`, #1846).
Schlägt das Internieren einer `query_dataset`-Seite fehl, hält der
Orchestrator die Zeilen **zurück**, weil sie Klartext tragen. Seit #1267 gilt
das für jedes Tool an jeder Naht (`internFailedNotice`, Abschnitt
„Unterhalb des Ledgers“); `query_dataset` behält seinen eigenen Text.

**Identity-Resolution (Fixup Runde 5):** für einen Channel-Turn (Teams/
Slack/Telegram) ist `ChatTurnInput.userId` die RAW channel-native id, NICHT
die kanonische `idariaUserId` uuid. `resolveTurnOwnerIdentity`
(`resolveTurnOwnerIdentity.ts`) löst sie EINMAL pro Turn auf (via
`KnowledgeGraph.resolveOrCreateChannelIdentity`, wenn `input.channelIdentity`
gesetzt ist — sonst fällt sie auf `input.userId` zurück, das für HTTP/CLI-
Turns bereits kanonisch ist) und legt sie in
`TurnContextValue.resolvedIdariaUserId` ab — einmal in `runTurn` (non-
streaming) und einmal in `chatStream` (der Pfad, den
`createOrchestratorDispatcher` für Channel-Turns tatsächlich aufruft).
`QueryDatasetTool` und `ingestAttachments` lesen beide ausschließlich dieses
Feld für die Dataset-ACL (niemals das rohe `TurnContextValue.userId`) — vorher
schrieb der Import-Pfad unter der kanonischen id, während der Query-Pfad die
rohe id las, sodass ein Channel-User sein eigenes gerade importiertes Dataset
nie wiederfinden konnte.

**`dataset_id`-Validierung (#1093):** `datasets.id` ist eine `uuid`-Spalte,
also wirft Postgres `22P02` (`invalid input syntax for type uuid`), **bevor**
das `owner_idaria_user_id`-Prädikat desselben Statements ausgewertet wird —
kein Caller kann das als "not found" abfangen, die ACL maskiert es nicht. Das
Modell liefert genau solche ids: der Privacy-Shield-Digest übergibt eine
`ds_<uuid>` (turn-scoped In-Memory-Dataset, **anderer** Id-Raum als die
hochgeladenen Datasets), und Digest wie System-Prompt fordern das Modell
ausdrücklich auf, eine `datasetId` an andere Tools weiterzureichen
(`create_xlsx` nimmt genau diese). Drei Dataset-Schichten seitdem, dazu eine
generische:

1. `queryDatasetTool.ts` normalisiert `dataset_id`, bevor der Graph überhaupt
   gerufen wird — `normalizeDatasetUuid` (`plugin-api/src/datasetId.ts`, von
   Tool **und** Neon-Schicht benutzt, damit beide denselben Id-Raum sehen)
   akzeptiert jede Schreibweise, die Postgres selbst für `uuid` annimmt
   (Großbuchstaben, Klammern, fehlende Bindestriche) und liefert die
   kanonische Form. `ds_`-Präfix ⇒ eigene Fehlermeldung
   (`Error: privacy_shield_dataset_id — …`), die den richtigen Id-Raum nennt
   (`v4_*`-Verben bzw. `create_xlsx`) — ohne sie schickt das Modell dieselbe
   id in der nächsten Iteration erneut. Jede andere Nicht-uuid ⇒
   `{"error":"not_found_or_not_owned"}`, also ununterscheidbar von einem
   fremden Dataset. Zusätzlich hat `get_schema` jetzt — wie `query_rows`
   schon immer — ein `try/catch`; seit dem Review gilt das auch für
   `list_datasets`, damit **jeder** Zweig des Tools der `Error:`-Konvention
   folgt statt zu werfen.
2. `NeonKnowledgeGraph.loadDatasetRow`/`deleteDataset` geben für eine
   Nicht-uuid `null`/`false` zurück, statt zu werfen (Prüfung **vor** der
   Query, nicht `id::text = $2` — Letzteres verlöre den PK-Index).
3. `src/routes/datasets.ts` mappt `22P02` auf **404 `dataset.not_found`**
   statt auf 500 mit der rohen Postgres-Meldung im Body — aber nur in den
   drei `/:id`-Handlern (`mapErrorToHttp(err, { byId: true })`). Auf den
   Collection-Routen gibt es keine Pfad-Id, dort bleibt ein `22P02` ein
   echter 5xx.

4. **Generisch, unabhängig vom Dataset-Pfad (gelandet mit #1095; #1093 hatte
   denselben Catch unabhängig gebaut und verlässt sich jetzt darauf):** `prepareStreamSlot`
   (`orchestrator.ts`) fängt jetzt pro Slot ab. Der Streaming-Dispatch rennt
   die Slot-Promises mit `Promise.race` — eine einzige Rejection riss vorher
   den Race, verließ `chatStreamInner` und beendete den Turn (Client sah ein
   terminales `error`-Event; hatte vorher ein anderes Tool committed, kam
   stattdessen das Notfall-`done` aus #506 mit `runTrace.status:"success"`
   und einem englischen Nicht-Antwort-Text). Der nicht-streamende Pfad
   (`Promise.allSettled`) degradierte dieselbe Rejection schon immer zu einem
   `is_error`-Tool-Result. Beide Pfade formatieren jetzt identisch
   (`Error: <message>`), aus dessen Präfix `is_error` abgeleitet wird. Ein
   Tool, das wirft statt einen `Error:`-String zurückzugeben, bleibt ein Bug
   in diesem Tool — aber es kann den Turn nicht mehr töten.

### Plugin-contributed Navigation (#470, Phase 1 der Dev-Platform-Extraktion)

Damit ein Feature wirklich *installierbar* ist, muss sein Menü-Eintrag mit
dem Plugin mitreisen — bisher war die Navigation ein eingefrorenes Literal in
`web-ui/app/_components/Nav.tsx`. Neue Plugin-Fähigkeit:

```ts
ctx.uiRoutes.registerNav({ navId, href, cluster?, order?, label })
```

Bewusst getrennt von `ctx.uiRoutes.register()`: ein uiRoute-Descriptor
adressiert relativ zum `/p/<pluginId>`-Mount des Plugins, ein Nav-Eintrag
adressiert einen absoluten In-App-Pfad. Beides in einen Descriptor zu falten
würde eines der zwei Pfad-Felder zur Lüge machen. Beide teilen sich denselben
Lifecycle in `UiRouteCatalog` (`disposeBySource` räumt beide ab).

Neue Route: **`GET /api/v1/ui/navigation?locale=<l>`**
(`src/routes/uiNavigation.ts`), gemountet unter `/api` und zusätzlich
explizit hinter `requireAuth` — die Einträge verraten, welche Features
installiert sind. Antwort ist `no-store` und enthält **bereits aufgelöste**
Labels: der Browser bekommt die Locale-Map nie zu sehen, dadurch bleibt das
Web-UI auf genau einer i18n-Uhr (next-intl) statt auf zwei, die beim
Sprachwechsel auseinanderlaufen.

Die Shell holt die Einträge **server-seitig im Root-Layout** (`fetchNavEntries`
in `web-ui/app/_lib/navigation.ts`, 2s-Timeout, degradiert lautlos auf die
statische Navigation) und merged sie in `Nav.tsx`. Merge-Regeln: Eintrag
landet im benannten Cluster; unbekannter/fehlender Cluster wird zum
Top-Level-Eintrag (statt still verschluckt zu werden); ein href-Konflikt mit
einem statischen Eintrag wird verworfen, damit ein Plugin kein Core-Ziel
überschatten kann.

Jedes vom Plugin gelieferte Feld gilt als **untrusted input**, weil es im
vertrauenswürdigen Header gerendert wird: `href` nur in kanonischer In-App-Form
(kein `//host`, keine Dot-Segments, keine Query/Fragment/Prozent-Kodierung —
sonst wäre die „Core gewinnt"-Regel per Alias umgehbar), Labels längenbegrenzt
und gegen Control-, Bidi- und Zero-Width-Codepoints geprüft (Trojan-Source-
Spoofing benachbarter Core-Einträge). Dazu Obergrenzen für href-/navId-Länge,
Locale-Map-Größe und Einträge pro Plugin, weil der Katalog in jede
Root-Layout-RSC-Antwort serialisiert wird.

Erster Consumer ist die Dev Platform selbst: ihr Eintrag wird aus dem
bestehenden `DEV_PLATFORM_ENABLED`-Block in `index.ts` registriert
(`core:dev-platform`), nicht mehr in `Nav.tsx` hardcodiert. Wenn das Plugin-
Package landet, wird daraus `ctx.uiRoutes.registerNav(...)` in dessen
`activate()` — an der Shell ändert sich dabei nichts. Vollständiger Plan und
die verbleibenden Phasen: `specs/470-dev-platform-plugin/plan.md`.

---

### Public API Channel (issue #438)

Neues Built-in-Channel-Plugin `packages/harness-channel-api/`
(`@idaria/channel-api`, `kind: channel`), erster nicht-Session-Cookie-Ingress
für externe Systeme: **`POST /api/public/v1/chat`** treibt einen Turn genau
wie jeder andere Channel — über `core.registerRouter` +
`CoreApi.handleTurnStream` —, authentifiziert aber per **API-Key**
(`Authorization: Bearer omk_…`) statt Session-Cookie. NDJSON-Framing
identisch zu `/chat/stream` (`src/routes/chat.ts`); da der Turn über
`CoreApi.handleTurnStream` läuft, greifen PII-Masking (Privacy-Guard),
Memory und Knowledge-Graph unverändert — **kein zweiter Masking-Pfad**.

- **Credential-Modell** (geklärte Design-Entscheidung im Issue): ein API-Key
  **ist** seine eigene Identität — `ChannelUserRef{ kind: 'custom', id:
  'key:<id>' }` —, kein Delegat für einen menschlichen Endnutzer. Keine
  Impersonation-Fläche.
- **Storage:** vault-backed über `ctx.secrets` (eigener Plugin-Namespace,
  `permissions.secrets.runtime_write: true`) — kein DB-Migration nötig. Nur
  der sha256-Hash landet im Vault; der Klartext-Key wird genau einmal beim
  `create()` zurückgegeben (`packages/harness-channel-api/src/apiKeyToken.ts`,
  spiegelt `src/devplatform/jobToken.ts`s Mint/Hash/Verify-Muster —
  `crypto.timingSafeEqual`, kein früh-abbrechender String-Vergleich).
- **Rate-Limiting:** Fixed-Window-Token-Bucket pro Key
  (`rateLimiter.ts`, spiegelt `platform/httpAccessor.ts`s `TokenBucket`),
  Kapazität pro Key konfigurierbar (`create({ rateLimitPerMinute })`),
  Default 60/min. Über Budget → `429`.
- **Audit-Log:** jeder authentifizierte Call schreibt einen Eintrag
  (`keyId`, `route`, `method`, `at`, `status`) — vault-backed, auf die
  letzten `MAX_ENTRIES` (200) gedeckelt, Writes seriell über eine interne
  Promise-Queue (`auditLog.ts`).
- **Key-Lifecycle** (`GET`/`POST /api/public/v1/admin/keys`, `POST
  /api/public/v1/admin/keys/:id/revoke`) liegt bewusst unter demselben
  `/api/public/v1`-Prefix, ist aber **nicht** in
  `src/auth/publicPaths.ts`s Exemption-Liste — nur `.../chat` ist public.
  Ein früherer Stand dieser Notiz behauptete, das sei ein kompletter
  Auth-Bypass gewesen (jeder anonyme Caller könnte Keys minten/listen/
  revoken); das war empirisch falsch. `src/index.ts` mountet früh im Boot
  `app.use('/api', requireAuth, createChatRouter(...))` (der OB-106-Hotfix)
  — lange bevor `pluginRouteRegistry.mountAll(app)` später im selben Boot
  läuft. Express wertet Middleware in Mount-Reihenfolge für den gesamten
  `/api`-Prefix aus, unabhängig davon, welcher Router den Pfad am Ende
  bedient — `requireAuth` lief also bereits vor JEDEM `/api/*`-Request,
  auch plugin-gemounteten, außer der Pfad steht in
  `publicPaths.ts`. `/api/public/v1/admin/keys` stand dort nie, war also
  schon durch dieses Gate geschützt — genau wie jede andere
  nicht-exemptierte Channel-Route. Eine Minimal-Reproduktion mit dem
  echten Mount-Order (echtes `createRequireAuth` + `publicPaths`) bestätigt:
  ein anonymer Request auf `/api/public/v1/admin/keys` bekommt `401
  {code:'auth.missing'}` von diesem Gate, bevor er überhaupt den
  Plugin-Router (der selbst keine eigene Auth hat, da `core.registerRouter`
  nur active/inactive prüft) erreicht.

  Diese Absicherung ist real, aber implizit — sie hängt an der Mount-
  Reihenfolge und daran, dass der Pfad nie in `publicPaths.ts` landet.
  Beides kann ein künftiger Refactor versehentlich brechen, ohne dass
  etwas sichtbar fehlschlägt. Deshalb der reale Fix (Kernel-Ebene,
  Security-Nachbesserung), der die Absicherung explizit statt implizit
  macht: `PluginContext` bekommt ein optionales `ctx.operatorAuth`
  (`OperatorAuthAccessor`), vom Kernel published und in jede
  Plugin-Runtime durchgereicht (`ToolPluginRuntime`, `DynamicAgentRuntime`,
  `DefaultChannelRegistry`). `hasValidSession(cookieHeader)` nutzt exakt
  dieselbe Verifikationslogik wie `requireAuth`
  (`evaluateSessionToken` in `src/auth/requireAuth.ts`) — ein Code-Pfad,
  keine zwei, die auseinanderlaufen können. `adminKeysRouter.ts` wendet das
  jetzt als Router-Middleware VOR jedem Handler an: fehlende/ungültige
  Session → `401`; kein `ctx.operatorAuth` verfügbar → `503` (fail closed,
  nie stillschweigend offen). Der Vorteil ist, dass die Garantie nicht mehr
  an der Mount-Reihenfolge hängt und künftige Plugins mit Admin-Fläche den
  Accessor wiederverwenden können, statt sich auf dieselbe Koinzidenz zu
  verlassen. Siehe `docs/security-architecture.md` § 9 für die volle
  Mechanik.
- **Key-Lifecycle-Erweiterung (#1327/#1328/#1329/#1324):** weitere Routen
  unter demselben operator-gegateten Router: `GET .../admin/keys/scopes`
  (Scope-Katalog aus `@idaria/api-key-auth`; `registerApiKeyScope` existiert,
  hat aber noch keinen Aufrufer), `DELETE .../admin/keys/:id` (nur widerrufene/abgelaufene
  Keys, sonst `409 key_active`), `GET .../admin/keys/:id/usage` (Usage-Log
  pro Key; seit #1329 schreibt auch der öffentliche MCP-Endpunkt hinein).
  Create akzeptiert nur bekannte Scopes (`400 invalid_scope`) und
  optional `expiresAt`; der Record bekommt `createdBy` aus der Session, die
  Liste `lastUsedAt`. Create/Revoke/Delete schreiben
  `api_key.create|revoke|delete` nach `admin_audit` über
  `ctx.operatorAuth.recordAdminAction` (plugin-api 1.29.0; Kernel löst den
  Actor aus dem Cookie auf, `LateBoundAdminAudit` wird beim Bau von
  `AdminAuditLog` attached). Keine Migration — alles bleibt im Vault.
  **Offen:** Rotation (`POST .../:id/rotate`, Grace-Period?) — Entscheidung
  Marcel.
- **Scope:** nur `chat` in v1 (Issue #438 explizit: "Start with chat …, then
  extend to other flows" — weitere Flows sind Folge-Issues).
- **Request-Contract (issue #1109):** der Body wird strikt validiert. Das
  Zod-Schema ist `.strict()` — unbekannte Felder (`stream`, `userId`, `locale`,
  ein `conversationID`-Casing-Typo) werden **nicht** stillschweigend gestrippt,
  sondern mit `400 invalid_request` abgelehnt; die Response trägt ein
  Top-Level-`message`, das die abgelehnten Feldnamen nennt. Nur `message` +
  `conversationId` sind akzeptiert. Das hält den Weg offen, später ein echtes
  `stream`/`locale`-Feld zu ergänzen, ohne bereits-ignorierte Caller zu brechen.
  Zusätzlich: ein Request ohne `Content-Type: application/json` wird vom
  globalen `express.json` nie geparst (`req.body` bliebe `undefined`); der Router
  fängt das **vor** dem Schema-Parse mit `415 unsupported_media_type` ab und
  nennt den erforderlichen Content-Type — statt der irreführenden
  "expected object, received undefined"-Meldung. Beide Ausgänge auditieren als
  `invalid_request`.

Tests: `test/channelApi/` — u.a. eine echte Orchestrator- + echte
Privacy-Guard-Integration (`chatRouterPrivacyIntegration.test.ts`, spiegelt
`test/orchestrator/promptMaskPipeline.test.ts`s "realer Turn, gefakter LLM"-
Muster), Auth/Rate-Limit/Revoke/Audit-Wiring (`chatRouter.test.ts`), Key-CRUD
+ die reale `ctx.operatorAuth`-Verifikation inkl. Fail-closed-Pfad
(`adminKeysRouter.test.ts`), und die `publicPaths`-Exemption
(`publicPathsExemption.test.ts`).

#### Agent-Bindung pro API-Key (issue #1106)

Bis #1106 landete **jeder** API-Turn beim Fallback-Orchestrator: der Channel
setzte keinen `channelKey`, also fiel `coreApi.ts` auf `turn.conversationId`
zurück — und das ist der pro-Conversation-`internalConversationId`-Hash, für
jede Conversation anders. Ein Operator konnte den Public-API-Channel weder in
`/operator/channels` sehen noch binden. **Direction A** (aus dem Issue) macht
den API-Key zur Bindungs-Einheit:

- **Router setzt einen stabilen, nie caller-kontrollierten `channelKey`**
  (`chatRouter.ts`): `IncomingTurn.channelKey = key:<keyId>`. Getrennt vom
  `conversationId` — der bleibt der Hash (der Memory-Scope, absichtlich pro
  Thread verschieden). So löst der Dispatcher (`orchestratorDispatcher.ts`,
  US7-Pfad) die Bindung über `(channelType, channelKey)` auf: zwei Turns
  desselben Keys mit unterschiedlichen `conversationId` treffen **dieselbe**
  Bindung, behalten aber **getrennte** Memory-Scopes.
- **Format single-sourced** in `channelKey.ts` (`channelKeyOf(keyId)`,
  `CHANNEL_KEY_PREFIX`): derselbe String ist `channelKey`, `userRef.id` und der
  im Directory gelistete Key — identisch in Logs, `channel_bindings`-Zeile und
  Dashboard.
- **`ChannelKeyDirectory`-Beitrag** (`apiChannelDirectory.ts`): listet eine
  Zeile pro **aktivem** (nicht widerrufenem) Key, `key:<uuid>` + Label
  (Fallback `API key <id8>`). Der Channel holt die Kernel-Registry über
  `ctx.services.getOptional('channelDirectoryRegistry')` (Manifest:
  `optional_requires: ["channelDirectoryRegistry@1"]` — der Kernel stellt sie
  bereit, also **kein** hartes `requires`; fehlt sie, aktiviert der Channel
  trotzdem, nur die Dashboard-Liste entfällt) und meldet sie beim Aktivieren
  an, `close()` meldet sie symmetrisch wieder ab.
- **`channelType`-Konsistenz:** das Directory annonciert `channelType =
  ctx.agentId` (`@idaria/channel-api`), Routing leitet den Typ via
  `deriveChannelType(channelId)` ab — für diese id (kein Punkt, schon
  lowercase) derselbe String, also matcht eine gebundene Zeile echte Turns.
  Fragil, falls je ein `channel_type:` ins Manifest käme; das
  Binding-Routing-Integrationstest pinnt die Gleichheit.
- **Direction B** (per-Request-`agent`-Feld + Allowlist) ist bewusst ein
  Folge-Issue, hier nicht enthalten.

Tests: `apiChannelDirectory.test.ts` (aktiv/widerrufen/Label-Fallback),
`chatRouter.test.ts` (#1106-Block: stabiler `channelKey`, getrennte Scopes),
`apiChannelBindingRouting.test.ts` (echter Router→CoreApi→Dispatcher-Pfad:
`bound` bei Bindung, `fallback` ohne — die vom Issue vorgeschlagenen
Regressionstests 2–4), `plugin.test.ts` (Directory register/unregister +
Degradieren ohne Registry).

---

### API-Keys als eigenständige Auth-Methode (issue #439)

Issue #438 hatte die Bearer-Auth plugin-intern gebaut und genau **eine** Route
abgesichert. #439 macht daraus eine allgemeine Authentifizierungs-Methode
neben dem Session-Cookie — Zielfall: eine Laravel/PHP-Integration, die idaria
vom eigenen Server aus aufruft, ohne menschliche Session.

- **Neues Workspace-Package `packages/harness-api-key-auth/`
  (`@idaria/api-key-auth`).** `apiKeyToken.ts`, `apiKeyStore.ts`,
  `rateLimiter.ts` und `auditLog.ts` sind aus `harness-channel-api/`
  hierher gezogen; es gibt danach **genau eine** Implementierung von
  Mint/Hash/Verify/Store. Warum ein Package und nicht `src/auth/`: der Kernel
  darf nie aus einem Channel-Plugin importieren, und ein Plugin kann keinen
  Kernel-Source importieren (eigenes `tsconfig` mit `rootDir: src`, Auflösung
  ausschließlich über `@idaria/*`). Ein Workspace-Package ist die einzige
  Stelle, die beide Richtungen bedient — dieselbe Rolle, die
  `@idaria/plugin-api` und `@idaria/channel-sdk` schon spielen.
  Das Package ist bewusst dependency-frei (nur `express` als Peer): die
  Storage-Abhängigkeit ist ein strukturelles Subset (`ApiKeySecretStorage` in
  `secretStorage.ts`), das `SecretsAccessor` ohne Adapter erfüllt.
- **`requireApiKey(...)`** (`requireApiKey.ts`) ist die mountbare
  Express-Middleware: Bearer-Parsing → `verify()` → Rate-Limit → Scope-Check,
  danach `req.apiKey: ApiKeyPrincipal`. Sie setzt **nicht** `req.session` —
  `SessionClaims.role` ist hart `'admin'`, eine synthetische Session würde
  jeden session-lesenden Downstream-Handler einen Key für einen Operator
  halten lassen. Fehlerform `{ error, message }` wie in #438 (nicht
  `{ code, message }` wie `createRequireAuth`), damit die Wire-Form von
  `POST /api/public/v1/chat` unverändert bleibt.
- **Scopes** (`apiKeyScopes.ts`): `<resource>:<action>` oder globales `*`,
  exakter Match, keine Prefix-Wildcards. Keys ohne persistiertes `scopes`-Feld
  (alles aus #438) werden auf `['chat:write']` normalisiert — genau die eine
  Fähigkeit, die sie beim Minten hatten. `*` als Default wäre eine per Upgrade
  ausgelieferte Rechteausweitung. Admin-Route nimmt `scopes` bei `POST`
  entgegen (Zod-validiert → 400 statt 500) und zeigt sie im `GET`.
  **`normalizeScopes` unterscheidet dabei *fehlend* von *kaputt*:** nur ein
  komplett fehlendes Feld (`undefined`) bekommt den Legacy-Default; ein
  vorhandenes, aber unlesbares Feld (kein Array, leeres Array, ungültige oder
  teilweise ungültige Einträge wie `"memory:read"` als String oder
  `['Chat:Write']`) ergibt die **leere** Scope-Menge — der Key
  authentifiziert weiter, ist aber für nichts autorisiert, jeder
  `hasScope`-Check schlägt fail-closed fehl. Beides in einen Grant zu
  kollabieren würde einem Key, den ein Operator bewusst von Chat
  weggeschnitten hat, genau diesen Chat-Zugriff zurückgeben. Jeder solche
  Fall loggt eine `[api-key-auth] malformed persisted scopes`-Warnung.
- **`publicPaths.ts` bleibt unverändert eng:** weiterhin nur
  `/api/public/v1/chat`. Wer `requireApiKey` auf eine neue Route mountet,
  braucht dort einen eigenen, möglichst engen Eintrag.

Tests: `test/auth/requireApiKey.test.ts` (Auth/Scope/Rate-Limit/Audit der
Middleware), `test/auth/apiKeyScopes.test.ts` (Scope-Modell inkl.
Legacy-Default), `test/channelApi/apiKeyAuthReuseSeam.test.ts` (strukturelle
Zusicherung, dass das Plugin keine zweite Kopie der Primitive hält und der
Kernel kein Channel-Plugin importiert). Die bestehenden `test/channelApi/`-
Suites laufen inhaltlich unverändert weiter, nur die Importpfade der
verschobenen Module zeigen jetzt auf `packages/harness-api-key-auth/`.

---

### Subscription-CLI-Login + Provider-Hand-off (`/api/v1/admin/cli-backends`, OM-73/OM-79)

`src/routes/adminCliBackends.ts` treibt `claude auth login` aus der Web-UI
(`src/platform/cliAuthService.ts`). Auth: required.

| Route | Zweck |
|---|---|
| `GET  /` | Erkannte CLIs (installiert / angemeldet), `?refresh=1` bustet den Cache |
| `POST /:id/login/start` | Spawnt `claude auth login --claudeai`; Antwort `{ sessionId, verificationUrl, codeEntry, status }` |
| `GET  /:id/login/status` | Poll-Ziel: `{ status: idle\|pending\|authorized\|error, account?, error? }` — `invalid` ist seit #1084 nur noch das Ergebnis eines `login/code`-Versuchs, kein Session-Status |
| `POST /:id/login/code` | Schreibt den eingefügten Code auf stdin — wann immer die CLI auf einen Code wartet, auch als Fallback aus dem Polling-Modus; ist die Session schon `authorized`/`error` (Callback fertig, Prozess gescheitert), meldet es genau das statt „läuft nicht mehr" |
| `POST /:id/login/cancel` | Verwirft die aktive Login-Session |
| `POST /:id/logout` | `claude auth logout` + Cache-Bust |

**Zwei CLI-Generationen, ein Flow (#1084).** Die im Image gebündelte CLI
(2.1.187) druckt `Opening browser to sign in…` und `If the browser didn't open,
visit: …` (URL mit `code=true` und platform.claude.com-Callback) und wartet dann
ausschließlich an `Paste code here if prompted >` auf stdin. Neuere CLIs
(≥ 2.1.246) können den Login per localhost-Callback abschließen und sich mit
Exit 0 beenden, drucken denselben Paste-Prompt aber als Fallback mit. Die
Browser-Zeilen kommen also in beiden Generationen vor und tragen kein Signal:
**der Paste-Prompt entscheidet allein.** `startCliLogin` wartet bis zu
`CODE_PROMPT_PROBE_MS` auf den Prompt (bricht nicht bei der ersten
Browser-Zeile ab, der Prompt kann in einem späteren stdout-Chunk kommen) und
liefert `codeEntry = true`, sobald er da ist — auch für 2.1.259. Nur ohne Prompt
kommt `codeEntry: false`; dann zeigt die UI den Polling-Modus, **immer mit einem
sichtbaren Fallback-Code-Feld**. Die UI pollt `login/status` in beiden Modi, ein
per Callback abgeschlossener Login löst also auch im Code-Modus auf. Endet der
Poll terminal (Timeout, `idle`, `expired`, `error`), zeigt die UI „Erneut
versuchen" statt eines toten Code-Felds. Ein falscher Code liefert dem Aufrufer
`invalid`, lässt die Session aber `pending` — sonst verweigert
`markAuthorized` den korrekten zweiten Versuch und der Post-Login-Hook feuert
nie. Der Exit-Handler liest den Exit-Code: 0 → Detection bestätigt →
`authorized`; ≠ 0 → `error` mit Output-Tail.

**Post-Login-Hook (OM-79).** `cliAuthService.setCliLoginAuthorizedHook(fn)`
feuert genau einmal pro Session auf dem Übergang pending → authorized
(`markAuthorized`, egal ob Exit-Handler oder Code-Submit zuerst kommt).
`src/index.ts` hängt dort `autoAssignSubscriptionCli` aus
`src/platform/providerAssignment.ts` ein: jedes installierte LLM-Plugin, das
noch auf dem Plattform-Default (`llm_provider` unset oder `anthropic`) ohne
Credential steht, wird auf `claude-cli` umgestellt und reaktiviert — außer
einem Plugin mit `rejectsSubscriptionCli` (heute nur `@idaria/verifier`, #1583;
Skip-Grund `subscription_cli_unsupported`). Eine
explizite Wahl (`openai`, OAuth, lokaler keyless Server) wird nie überschrieben.
`applyProviderAssignment` ist dieselbe Funktion, die `POST /admin/providers/assignment`
benutzt (Fail-closed-Regeln: tool-loser Provider vs. tool-treibendes Plugin,
`claude-cli` für ein Plugin mit `rejectsSubscriptionCli` →
`providers.subscription_cli_unsupported` (#1583),
Modell/Provider-Mismatch, Routing-Disable bei Nicht-Anthropic). `GET
/admin/providers` liefert pro Zuordnung `requiresTools` und
`rejectsSubscriptionCli`; die Seite sperrt danach die unpassenden Provider.

**Klassen-Refs bleiben stehen (#1083).** Eine Klassen-Referenz
(`class:frontier` / `class:balanced` / `class:fast`) speichert
`applyProviderAssignment` wörtlich — wie der Runtime-`PATCH` — statt sie auf die
heutige konkrete `modelId` festzunageln; die Konsumenten lösen sie über
`resolveConfiguredModel` / `resolveModelRefStrict` auf (#1079) — Orchestrator,
Verifier und Extras einmal bei der Aktivierung (das Assignment reaktiviert das
Plugin), die Issue-Umformulierung (`issuesRouter`, liest `orchestrator_model`)
pro Aufruf. Die Sub-Agents lesen keinen dieser Keys (`SUB_AGENT_MODEL` bzw. das
Manifest) und lösen in `DynamicAgentRuntime.activate()` auf. Kann der Provider
gar kein Modell liefern (auch keine Nachbarklasse), antwortet der
POST fail-closed mit `400 providers.model_class_unavailable`. Qualifizierte IDs
(`openai:gpt-5.5`) und Aliase (`opus`) werden weiterhin auf die nackte
`modelId` normalisiert. Das Ergebnis trägt zusätzlich `resolvedModel` (auch in
der POST-Antwort). `GET /admin/providers` liefert pro Assignment `model` (der
gespeicherte Ref) plus `resolvedModel` (derselbe Resolver wie zur Laufzeit,
gegen den AKTUELLEN Katalog; Plugins, die bei der Aktivierung auflösen, werden
neu gebaut, sobald die Model-Discovery (`modelCatalogSync`) das Ziel ihrer
Klasse verschiebt, siehe §13 „Klassen-Refs veralten nach Discovery“; `null` wenn nichts gesetzt ist oder der
Ref nicht auflösbar ist) und pro Provider `classDefaults` (Klasse →
`modelId` via `modelForClass`). Die Admin-UI rendert Klassen als eigene,
beschriftete Optionen (`Frontier (auto → Claude Opus 5)`) und behält beim
Provider-Wechsel einen Klassen-Ref bei.

**Modell-Policy eines Agenten (#1870, #1871, #1877).** `PUT
/operator/agents/:slug/model-policy` speichert und baut den Agenten neu:
`runtimeChangeReasons` (`registry/applyDiff.ts`) kennt den Grund `model_policy`,
der nächste Turn läuft also auf Primär, Effort und Fallback der neuen Policy.
`validateModelPolicy` lehnt einen Provider ab, der keine Tool-Turns im
In-Process-Loop kann (das Abo-CLI, ADR-0086): `400 model_policy_tool_incompatible`.
GET und PUT melden `deferredProvider` nur noch ohne Provider-Pool und neu
`primaryUnavailable`, wenn der Provider des Primärmodells gerade nicht nutzbar
ist; die Modell-Karte zeigt das an. Im Turn gilt (`resolveTurnExecution`): kann
der Pool das Primärmodell nicht bedienen, startet der Turn auf dem Fallback der
Policy und ist als Fallback markiert (Receipt `fallbackUsed`, Chip
`provider_fallback`); mit Fallback „Keiner“ (oder einem ebenfalls nicht
nutzbaren Fallback) endet er mit der `system`-Notiz `model_unavailable`
(plugin-api 1.102.0) statt still auf einem anderen Provider zu laufen.

**Sub-Agents fallen auf das Orchestrator-Modell zurück.** Weil die Sub-Agents
ihr Modell selbst auflösen, kann es nach einem Provider-Wechsel veralten — eine
konkrete Claude-ID in `SUB_AGENT_MODEL` oder im Manifest läuft gegen den neuen
Provider ins `model_not_found`. Der Orchestrator veröffentlicht deshalb pro Turn,
wo er läuft: `TurnContextValue.orchestratorExecution` (mutabler Holder, gesetzt
nach `resolveTurnExecution` und nach jedem eigenen #1033-W3-Hop). `LocalSubAgent`
nimmt das als seinen Fallback (`subAgentModelFallback.ts`) und springt mit
derselben Logik wie der Orchestrator (`streamMessageEvents`, `fallbackReasonFor`)
— nur vor jedem Output, nur bei Verfügbarkeitsfehlern, und auf einen ANDEREN
Provider nur in Iteration 0 (danach trägt das Transkript tool_use/tool_result im
Format des Primär-Adapters). Auf demselben Provider hilft der Sprung nur bei
`model_not_found`; Key- oder Endpoint-Fehler (`isProviderWideFailure`) träfen das
zweite Modell genauso. Ein Konfigurationsfehler (`model_not_found`, `auth`)
öffnet pro Sub-Agent einen Cooldown von zehn Minuten (`PrimaryModelCooldown`),
in dem die Läufe direkt auf dem Orchestrator-Modell starten; beides loggt eine
Warnung mit beiden Modellen. Außerhalb eines Orchestrator-Turns (Builder,
Preview, Tests) ist der Holder leer und es gibt keinen Fallback. Der
CLI-Sub-Agent (`claude-cli`) ist nicht betroffen — dort führt die CLI den Loop.
Der Fallback ist ein Sicherheitsnetz: das richtige Sub-Agent-Modell bleibt eine
Konfigurationsfrage.

**Domain-Tools überleben eine Re-Aktivierung des Orchestrators.** Jede
Provider-Umstellung (ebenso Key-Speichern, Reactivate) aktiviert
`@idaria/orchestrator` neu; das Plugin veröffentlicht dabei einen neuen
`chatAgent`-Orchestrator und eine neue `orchestratorRegistry`, beide ohne
Domain-Tools. Früher wurden nur die Boot-Instanzen hydratisiert — nach der
Umstellung fehlten allen Agents ihre `query_*`-Sub-Agents bis zum Neustart.
Jetzt ruft `toolPluginRuntime.onActivated` für dieses Plugin
`rebindOrchestratorToolsRef` (`src/index.ts`): Kernel-Tools +
`dynamicAgentRuntime.attachOrchestrator` auf den LIVE-Chat-Orchestrator,
`hydrateAgentRegistry` (`src/agents/runtimeToolPropagation.ts`) auf die
LIVE-Registry inkl. `setOnAgentBuilt`. Die Tool-Quelle ist `liveDomainTools`:
Kernel-Built-ins aus dem Boot-Set, Dynamic-Agent-Tools aus der Runtime (der
Boot-Handle eines später neu hochgeladenen oder entfernten Agents ist tot).
Die Verdrahtung steckt in `createOrchestratorToolRebinder`
(`runtimeToolPropagation.ts`) und wird auch bei einem key-losen Erst-Boot
installiert (mit Datenbank inkl. MCP-Pool und Registry-Hydration): das erste
Key-Speichern veröffentlicht Chat-Orchestrator und Registry, `rebind()` bindet
beide (#1358). Alle Auslöser — Key-Speichern auf `/admin/settings` (#1345),
Modellwechsel auf der LLM-Zugangsseite (#1400), OAuth-Login, Setup-Editor —
enden in `reactivateAgent` → `toolPluginRuntime.onActivated`; Regressionstests
pro Auslöser in `test/orchestratorReactivationTriggers.test.ts`. Vor dem
Re-Bind wartet `onActivated` auf den Refresh des geteilten Anthropic-Clients;
DB-definierte Sub-Agents bekommen `currentAnthropicClient()` statt des
Boot-`client` aus der ENV.

### Fehlercodes für die UI: `verifyErrorCode` + `ProviderVerification.code` (issue #604)

Die Middleware hat keine Request-Locale — niemand liest `Accept-Language`, und
`NEXT_LOCALE` verlässt die Next.js-Schicht nie. Jeder `message`-String auf
einem Fehler-Envelope ist damit per Konstruktion Englisch, und jede Oberfläche,
die ihn gerendert hat, hat einem deutschen Operator einen englischen Satz
gezeigt. Konsequenz für alles, was hier neu gebaut wird: **Codes raus, Sätze
behalten wir für Logs.**

- **`ProviderVerification.code`** (`src/platform/providerCredentialVerifier.ts`):
  optionales Feld, gesetzt ausschließlich von `rejected()` auf
  `'providers.key_rejected'`. `error` bleibt unverändert der englische
  Fallback-Satz für ältere Clients. Kein anderes Verdikt setzt `code` — ein
  `unverified` trägt seinen Grund weiterhin in `reason` (nie gerendert).
- **`verifyErrorCode`** auf der Provider-Zeile von `GET /v1/admin/providers`
  (`src/routes/adminProviders.ts`): konditionaler Spread neben dem bestehenden
  `verifyError`. Rein additiv — fehlt der Code, fehlt das Feld komplett, und
  ein Client von vor #604 sieht exakt die alte Payload.
- **Zwei Codes statt einem bei `PATCH /v1/admin/settings`**
  (`src/routes/adminSettings.ts`): Wird der ganze Batch abgelehnt, antwortet
  die Route mit `settings.invalid_values`, wenn der *Wert* mindestens einer
  bekannten Einstellung durch die Validierung gefallen ist, sonst weiter mit
  `settings.no_valid_changes` (kein gesendeter Key ist eine Einstellung, die
  dieser Server aktuell anbietet). Ein Code für beides hieß Copy, die im einen
  Fall lügt: ein `ANTHROPIC_API_KEY` im falschen Format wurde als unbekannte
  Einstellung gemeldet, mit "Seite neu laden" als Aktion. **Wer eine neue
  Wert-Validierung ergänzt, nutzt `rejectValue(key, message)` statt
  `errors.push(...)`** — sonst landet der Fall wieder im falschen Code.
- **Per-Feld-Codes bei `PATCH /v1/admin/settings` (#1330/#1331):** Ein
  abgelehnter Provider-Key trägt im `errors[]`-Eintrag zusätzlich `code`
  (`settings.anthropic_key_format`, `settings.openai_key_format`,
  `settings.api_key_format`); `message` bleibt der englische Satz.
  `checkApiKeyFormat()` prüft Anthropic/OpenAI per Präfix und jeden anderen
  Provider-Key (Mistral, Plugin-Provider) auf "kein Whitespace, mindestens
  `MIN_PROVIDER_KEY_LENGTH` (6; Mistral 20) Zeichen" — vorher wurde dort alles
  gespeichert. Kurz gehalten, weil Plugin-Provider auch Self-Hosted-Gateways mit
  kurzen Tokens sein können.
  Der Katalog (`settingsCatalog.ts`) leitet die Skip-Liste aus den statischen
  Einträgen ab (Mistral stand doppelt drin), überspringt Provider mit
  `requiresApiKey: false`, die sich per CLI oder OAuth anmelden (kein
  `CLAUDE_CLI_API_KEY` mehr; lokale Keyless-Provider behalten ihr optionales Feld) und
  dedupliziert Keys. Labels sind jetzt Englisch; die Web-UI rendert diesen
  Katalog nicht mehr direkt.
- **`/admin/settings` entfernt (#1397):** Die Seite war ein veraltetes Duplikat
  von Admin → LLM-Zugang → "API keys" und leitet jetzt auf `/admin/providers`
  um; die Dashboard-Karte "Middleware" verlinkt `/system`. Provider-Keys werden
  nur noch in `ProvidersPanel` gepflegt, das den Feld-Code einer Ablehnung als
  Überschrift zeigt bzw. den Server-Grund als sichtbare Zeile.
- **Server-Fehlertext lesen: `web-ui/app/_lib/apiErrorMessage.ts`.**
  `serverErrorMessage(err)` liefert das `message` (bzw. `error`) aus dem
  JSON-Body eines `ApiError`, nie den Roh-Body; `serverFieldErrors(err)` die
  `errors[]` eines Validierungs-Envelopes. Neue Fehleranzeigen bauen darauf auf
  statt `err.body` selbst zu parsen oder roh zu rendern — Überschrift bleibt
  ein lokalisierter Katalog-Text, der Server-Satz ist Detail (#1338,
  `admin/webhooks/_components/shared.tsx`).
- **Web-UI-Seite:** `ApiError.code` parst den Code einmal zentral,
  `web-ui/app/_lib/errorHelp.ts` löst ihn gegen
  `messages/{en,de}.json → errorHelp.<code>.{what,next}` auf, und
  `web-ui/app/_components/ErrorHelp.tsx` rendert beides plus eine
  eingeklappte Support-Disclosure (`supportDetail()` redigiert vorher).

**Key-Konvention** (`web-ui/messages/{en,de}.json`) — die Verschachtelung
spiegelt den Code: `store.list_failed` liegt unter
`errorHelp.store.list_failed`. Zwei Pflicht-Keys, je ein Satz:

```jsonc
{
  "errorHelp": {
    "providers": {
      "key_rejected": {
        "what": "The provider refused this API key.",
        "next": "Copy the key from the provider console once more and paste it here."
      }
    }
  }
}
```

- `what` — was passiert ist. Nie den Code-Identifier zurückspiegeln, nie den
  Satz des Servers hineinkopieren.
- `next` — die eine Aktion, die es löst, im Imperativ.
- `action` — optionales Link-Label, nur für Codes in `ERROR_HELP_ACTIONS`
  (ein Link auf die Seite, auf der man ohnehin steht, ist Rauschen).
- Chrome, das zur Komponente und nicht zu einem Code gehört (Summary der
  Disclosure, generische Fallback-Zeile), liegt im Nachbar-Namespace
  `errorHelpUi` — `errorHelp` bleibt damit ein reiner Code-Index.

**Einen Code ergänzen:** `code: '<family>.<name>'` in einer der fünf Dateien
emittieren → `what` + `next` in `en.json` → beide nach `de.json` spiegeln →
Code in `ERROR_HELP_CODES` (`web-ui/app/_lib/errorHelp.ts`) eintragen →
`npm test` in `web-ui/` wird grün. Die vollständige Key-Doku für die Web-UI-
Seite steht in `web-ui/messages/README.md`.
- **Abgedeckt sind nur** die Codes aus `src/routes/{install,runtime,`
  `adminProviders,store,adminSettings}.ts`. `web-ui/app/_lib/__tests__/`
  `errorHelpCoverage.test.ts` liest diese Dateien direkt und wird rot, sobald
  eine davon einen Code ohne Copy emittiert. Wer eine dieser fünf Dateien um
  einen Fehlerfall erweitert, braucht im selben PR zwei Sätze in beiden
  Locales.
- **Ein `code:`, das kein Literal ist, ist der gefährliche Fall.**
  `handleError` in `src/routes/install.ts` beantwortet einen geworfenen
  `InstallError` mit `{ code: err.code }` — zehn `install.*`-Codes stehen
  damit nirgends als Literal in der Route-Datei. Der Guard folgt diesem
  Forwarder nach `src/plugins/installService.ts` und verlangt auch dafür
  Copy. Jedes weitere nicht-literale `code:` in einer der fünf Dateien muss in
  `ACKNOWLEDGED_NON_LITERAL_CODE` mit Begründung eingetragen werden (Typ-
  Annotation, OAuth-Authorization-Code) — sonst wird der Test rot, statt den
  Code stillschweigend durchzulassen. Dasselbe gilt für eine Umstellung auf
  `sendError(...)` oder einen `error: '…'`-Envelope.

Tests: `test/providerCredentialVerifier.test.ts` (401 → `code`, jedes andere
Verdikt ohne `code`), `test/adminProvidersRoute.test.ts` (DTO trägt
`verifyErrorCode` beim abgelehnten Key, lässt das Feld sonst weg),
`test/adminSettingsRoute.test.ts` (abgelehnter Wert → `settings.invalid_values`,
unbekannter Key bzw. nicht installiertes Ziel-Plugin → `settings.no_valid_changes`).

### MCP-Control-Center: Operator-Routen (Welle 5, 2026-11-26)

**Operator-Routen `/api/v1/operator/mcp-*` (Welle 5, #1916/#1955/#1957):** `GET /mcp-servers`
liefert zusätzlich `stdioEnabled` (Wert von `MCP_STDIO_ENABLED`; die UI sperrt damit stdio im
Formular und beim Katalog-Connect), `stdioIsolated` (#2306: `MCP_STDIO_RUN_AS` gesetzt; die
stdio-Hinweise in Formular und Katalog richten sich danach) und bei gescheiterter Probe
`stdioIsolationError` (Grund) und pro Server `lastScanAt`/`lastScanError` (Migration 0116,
geschrieben von „Re-scan all“ und vom periodischen Re-Scan, `recordMcpServerScan`).
`POST /mcp-servers` prüft die Eingabe in `routes/mcpServerInput.ts`: Name Pflicht (≤ 120),
`transport` ∈ stdio/http/sse, Endpoint Pflicht, bei http/sse eine http(s)-URL (`{platzhalter}`
erlaubt) → 400 mit `code` (`name_required`, `endpoint_invalid`, …); doppelter Name → 409
`name_taken` (auch Katalog-Import und Registries). Ein Nicht-UUID-`:id` unter `/mcp-servers/…`
und `/mcp-registries/…` → 404 `not_found` vor jedem Handler (MCP-Präzedenz #1318/#1398; Conductor antwortet laut ADR-0038 mit 400).

**Statische Header / API-Keys (#1912, ADR-0210):** `GET/PUT /api/v1/operator/mcp-servers/:id/headers`
(und `headers` beim `POST /mcp-servers`), nur http/sse. Body `[{name, value?, secret}]`; ein geheimer
Header wird als `{header_<name>}` in `mcp_servers.headers` gespeichert, der Wert liegt im Vault
(`@idaria/mcp-config`, `<serverId>:header_<name>`), ohne `value` bleibt der gespeicherte. Geheime
Config-Felder werden jetzt auch im Endpoint eingesetzt (`McpConfigService.getConfigEndpoint`); das
Config-Schema von http/sse-Servern wird bei jedem Lesen/Speichern mit den Platzhaltern abgeglichen
(`reconcileConfigSchema`), verschwundene Felder samt Vault-Secret gelöscht. UI:
`web-ui/app/admin/mcp/ServerHeadersForm.tsx`.

### MCP-Laufzeit: Re-Send-Regel, typisierte Ergebnisse, unbeaufsichtigte Aufrufer (Welle 5, ADR-0205/0206)

- **Re-Send (ADR-0205):** `McpManager.callTool` sendet einen Call ohne Antwort
  (Timeout, Verbindungsabbruch, HTTP 5xx) nur erneut, wenn der Server das Tool
  `readOnlyHint`/`idempotentHint` deklariert (Discovery speichert beide), oder
  wenn der Server ihn nachweislich nie bekam (Connect-Fehler, HTTP 404 auf
  `Mcp-Session-Id` → neue Session). Sonst `Error: outcome unknown — …`. Jeder
  Versuch bekommt eine `mcp_call_log`-Zeile. Ein gepoolter Eintrag fällt nur,
  wenn die Verbindung wirklich weg ist, und nur unter seinem exakten Key
  (`dropEntryIfCurrent`). Jeder `tools/call` trägt einen Progress-Token.
- **Typisiert (ADR-0206):** `callToolResult(cfg, tool, args, replay?, { unattended })`
  → `{ text, status }` mit `ok | tool_error | failed | auth_required |
  input_required | blocked | outcome_unknown`. `callTool` liefert weiter nur
  `text` (Plugin-Vertrag unverändert). Conductor-Invoker und Test-Call-Route
  (`status`-Feld in der Antwort) lesen den Status, nie den Text.
- **Unbeaufsichtigt:** `turnContext.mcpUnattended` (Routinen, Trigger, deren
  Data-Actions) bzw. `opts.unattended` (Conductor) → kein OAuth-Flow, kein
  geparkter Input, sondern typisierte Ablehnung. Wird in jedem neu gebauten
  Scope mitgetragen wie `mcpUserKey`.
- **Blockiert:** `McpAuthProvider.blockedReason(cfg)` — `per_user`-OAuth-Server
  ohne Identität bekommen keinen Request. Server ohne OAuth laufen wie bisher.
- **Routinen:** `routines.mcp_user_key` (Routines-Migration 0007) = `mcpUserKey`
  des anlegenden Turns; der Lauf handelt als Owner.
- **Audit-Caller:** `auditCaller` — Sub-Agent (`mcpSubAgentName`), API-Key
  (`principalKind: 'api_key'`), Platzhalter-Turn (`turnIdIsPlaceholder`) = kein Turn.
- **Data-Actions:** `readOnlyHint`-MCP-Tools sind eigene Read-Tools für
  `deliver_data`; Zeilen kommen aus `structuredContent` (`mcpReadToolInvoker`,
  `captureMcpStructured`).

### MCP-Grants, Result-Safety, OAuth-UX (Welle 5, ADR-0207/0208)

- **Routen-Verträge:** `POST /mcp-servers/:id/discover` → 409 `mcp_tool_list_empty`, wenn
  ein Server nach einer vollen Liste plötzlich keine Tools meldet (alte Liste bleibt);
  `POST …/authorize` → 422 `mcp_oauth_discovery_failed` (`code`, `message`);
  `PUT …/delegation` und `PUT /mcp-grants` mit `delegation: 'service'` → 409
  `delegation_confirmation_required` ohne `confirm: true`, malformed id → 404; Admin-Audit
  `mcp_server.delegation_change`. `auth-status` hat neu `discoveryError` und
  `sharedAuthorization`.
- **Grants:** Core-Migration (Unique-Index `agent_tool_grants_subagent_uidx`) macht
  Sub-Agent-Grants idempotent; Helper bekommen die entdeckten Deskriptoren; nicht mehr
  angebotene Tools gehen an kein Modell; native Namen >64 Zeichen bekommen `_<8hex>`,
  Kollisionen → `mcp_tool_name_collision`.
- **Result-Safety:** Bild/Audio/Blob → Platzhalter; `capToolResultText` (200k) auf den
  nicht internierten Pfaden; KG-Ingest ohne Fehler/Auth-Prompts, Digest nur Anzahlen.
- **OAuth:** `describeAuth` registriert nie (DCR wie beworben, Ablehnung beim Connect
  gemerkt); `forgetClient` beim Löschen des letzten Servers eines Issuers (nur DCR/CIMD,
  fail-closed); `onAuthFailure(cfg, failure)`.

### MCP-Folgen Welle 6 (W33, ADR-0271/0272/0273)

- **stdio-Timeout (#2307):** ein stdio-Child, dessen Call in den SDK-Timeout läuft, verlässt den
  Pool sofort; laufende Requests darauf enden normal, danach (spätestens 30 s) wird es geschlossen.
- **Cap überall (#2309):** `capToolResultText` auch auf intern-exempten Tools unter Guard und auf
  jedem nicht internierten Ergebnis im `ToolDispatchService` (CLI, Loopback, Public MCP).
- **MCP-Bilder (#1920, ADR-0272):** `mcpBinaryContent.ts` sammelt Bilder pro Dispatch; der
  Orchestrator hängt sie nur bei Bypass/ohne Guard und Provider-Capability `toolResultImages`
  (`@idaria/llm-provider-api`, Anthropic) als Bildblock an den `tool_result`.
- **Public MCP (#2305, ADR-0271):** `render_diagram`, `create_xlsx`, `create_docx` wieder
  servierbar; jedes Ergebnis läuft durch `PublicMcpPrivacyGate.checkResult` (Shield-Detektoren),
  nur sauber wird serviert. `ToolDispatchOptions.validateResult` darf async sein. Jeder
  Public-Request finalisiert seinen Privacy-Turn nach Ende der Arbeit.
- **Delegation/Audit (#1906, #2308):** Agentenseite verlinkt `/admin/mcp?server=<id>`;
  `mcp_oauth_tokens.stored_by_*` (Migration 0120), `auth-status` → `sharedAuthorizationStoredBy`.
- **Key-Löschung (#2310, ADR-0273):** Kernel-Service `publicMcpKeyBindings`
  (`forgetDeletedKey`), von `@idaria/channel-api` 0.1.1 nach `DELETE /admin/keys/:id` gerufen.
- **OAuth-Callback-Seite (#1959):** de/en nach `Accept-Language` (`mcpOAuthCallbackPage.ts`).
- **Chat-Store-Sweep (#2311):** der einmalige Sweep beim ersten `list()` entfernt auch alte
  Input-Card-Envelopes.
- **Offen:** #2312 (Per-User-Connect für Kanal-Nutzer ohne Login) — Owner-Entscheidung nötig.

### MCP Tool-List-Cache via `ttlMs`/`cacheScope` (issue #545)

MCP 2026-07-28 macht `tools/list`-Results cachebar (`CacheableResult`:
`ttlMs` + `cacheScope`). Umgesetzt auf SDK 1.30.0 — **kein** v2-Bump nötig,
die Felder überleben das loose Result-Parsing (gleiches Muster wie
`resultType`, #544).

- **Client** (`McpManager.listTools`, `packages/harness-orchestrator/src/mcp/
  mcpClient.ts`): TTL-Cache, Key via `mcpToolListCacheKey` — `public` ⇒ bare
  Server-ID, `private`/unbekannt/fehlend ⇒ Pool-Key (Server-ID + Token-Hash,
  Token-Rotation = Cache-Miss). Der Bare-Id-Probe akzeptiert nur als `public`
  abgelegte Einträge (`sharedPublic`-Flag): die private Liste eines token-losen
  Callers hat denselben Key (Pool-Key ohne Token = Server-ID) und darf nie
  über Auth-Kontexte geteilt werden. Rückgaben sind Deep-Copies in beide
  Richtungen — Caller-Mutation (Plugins!) erreicht den Cache nicht.
  Server-`ttlMs` geclampt auf 15 min
  (`MCP_TOOLLIST_MAX_TTL_MS`); fehlt `ttlMs`, greift ein Default von 60 s —
  **bewusste Spec-Abweichung** (Spec: fehlend ⇒ nicht cachen), Begründung in
  ADR-0009; `IDARIA_MCP_TOOLLIST_TTL_MS=0` stellt spec-strikt zurück.
- **Invalidierung:** `notifications/tools/list_changed` purgt sofort (Handler
  wird vor `connect` registriert); `close()`/`closeAll()` purgen mit; Expiry
  lazy beim Read (kein Timer, wie `evictIdle`).
- **Bypass:** Discovery (Builder-Route) und der Security-Rescan listen immer
  frisch (`fresh: true`) — ein Scan über eine gecachte Liste scannt nichts.
  Cache-Nutznießer ist der Plugin-Accessor `ctx.mcp.listTools()`.
- **Eigene Server emittieren:** Loopback `ttlMs: 300000` / `public` (Liste ist
  pro Turn-Instanz eingefroren, nicht caller-abhängig); Public-Server
  `ttlMs: 60000` / `private` (Liste ist per API-Key gefiltert — `private` ist
  Pflicht, sonst leaken fremde Tool-Sets; `tools/call` prüft Bindings weiter
  live, Revoke bleibt sofort wirksam). `list_changed`-*Emission* aus eigenen
  Servern ist bewusst Folge-Issue.

Tests: `test/mcpToolListCache.test.ts` (pure Regeln + Stdio-/HTTP-Fixtures),
Emission-Asserts in `test/cliBridge/loopbackMcpServer.test.ts` und
`test/publicMcp/publicMcpEndpoint.e2e.test.ts`.

---

### Privacy Shield: Deny-Lists, Miss-Queue, idnum, Eval-Gate (#760)

Operator-Deny-List: Setup-Felder `custom_terms` (Literale, ';'/Zeilen-getrennt)
+ `custom_patterns` (Regex, eine pro Zeile) am Privacy-Plugin; Vetting beim
Config-Wechsel (Syntax + Escalating-Probe-Zeitbudget gegen katastrophales
Backtracking), abgelehnte Patterns loggen `customPatternRejected` laut.
Detector-Id `custom-terms`, Span-Typ `custom`, gleiche Fail-Closed-Maschinerie.
Miss-Report-Queue: **`POST/GET /api/v1/operator/privacy/miss-reports`** (+
`/:id/resolve`), Tabelle `privacy_miss_reports` (Migration `0040`), Intake auf
der PrivacyReceiptCard, Review-UI `/operator/privacy-reports`. `idnum` ist
seit #760 gated (DE/ES/IT/UK/FR-Patterns in C0; NL BSN bewusst ungepattern —
9 nackte Ziffern). CI-Gate: `promptDetectorEval.ts --check` gegen
`validation/ci-baseline.json` (per-Locale-Floors, leerer Lauf = rot). Tests:
`test/privacyCustomTermsAndIdnum.test.ts`, `test/privacyMissReports.test.ts`.

**Masking-Randfälle (#1525, #1528, #1529, privacy-guard 0.11.0, plugin-api
1.37.0).** `custom_patterns` ist `multiline: true`; Katalog-Projektion
(`manifestLoader`) und Edit-Formular (`CredentialsEditor`, `<textarea>`)
tragen das Flag jetzt wie schon das Install-Schema. Neues Modul
`harness-plugin-privacy-guard/src/promptSurrogates.ts`: tolerantes Restore
(`resolvePromptPseudonyms`: Groß-/Kleinschreibung, Local-Part und Name aus
einem E-Mail-Surrogat), reservierte Surrogat-Formen
(`isReservedSurrogateShape`: `first.last@example.net` aus dem Namenspool
ohne Ziffern, `PLATZHALTER-(CUSTOM|NAME|IDNUM)-n` — werden nie als neuer
Realwert maskiert; Formen mit freien Ziffern bewusst nicht) und der
Residual-Check `findResidualRealValues`, der nur Vorkommen GANZ innerhalb
eines Surrogats ignoriert; Surrogate sind case-insensitiv eindeutig (Deny-List-Begriff `CUSTOM` in
`PLATZHALTER-CUSTOM-1` blockiert nicht mehr). Gleiches für `[masked:…]` im
Tool-Error-Pfad (`withoutMaskMarkers`). Orchestrator: `restoreAnswerForUser`
hängt `PSEUDONYM_UNRESOLVED_NOTICE` an, wenn nach dem Restore Surrogate
übrig sind (`countUnresolvedSurrogates` mit neuer Option
`unreadableLiterals: false`); `PROMPT_MASK_BLOCKED_ANSWER` ist zweisprachig
und wird über `localizeRefusalNotice` lokalisiert, `isPromptMaskBlockedNotice`
erkennt alle drei Formen. Tests: `test/privacyMaskingEdges.test.ts`,
`test/orchestrator/promptMaskRewrittenSurrogate.test.ts`,
`web-ui/…/CredentialsEditorMultiline.test.tsx`.

**Masking-Korrektheit und Rendering (S3-B, privacy-guard 0.13.0, plugin-api
1.47.0).** Tool-Eingaben laufen auf Realwerten: `promptSurrogateToolInput.ts`
(`restorePromptSurrogatesInToolInput` vor dem Handler in
`Orchestrator.dispatchToolDeadlined` — nicht für Domain-Tools, deren Frage an
das Sub-Agent-Modell geht — und in `LocalSubAgent.dispatch`;
`remaskEchoedValues` für intern-exempte Ergebnisse, Service-Methode
`remaskPromptValues`) (#1544). Surrogat-Generatoren in `v4/pseudonym.ts`:
IBAN 22 Zeichen, Beträge/Daten wertbewusst und ohne Epoch, E-Mail folgt dem
Personen-Surrogat bzw. neutral `kontaktN@example.net`, bereinigte Namenspools
(#1545, #1554, #1555, #1577); Restore von Namensteilen und umformatierten
Beträgen/Daten in `promptSurrogates.ts`. Operator-Regexe laufen in
`customPatternWorker.ts` (Worker-Thread, Laufzeitbudget bricht den Match ab,
#1553). Datensatz-Import: eine Surrogat-Map pro Tabelle,
`setDatasetVaultKeyFallback` aus `src/index.ts` für den Dev-Vault-Key
(#1546). `v4_filter` lehnt `__k_*` ab (#1560). Rendering: verschachtelte
Zellen (`materializer.ts`), `v4/renderProvenance.ts` (wertfreie Herkunft im
Ack und als `<!-- orchestrator:rendered_table … -->` in der persistierten
Antwort, Prompt-Regel e), `fileExportAvailable` für den Excel-Hinweis,
Digest-Audience `public-api` für `/api/v1/mcp` (#1542, #1543, #1559, #1561).

**Nicht personenbezogene Felder (#1556, privacy-guard 0.14.0, plugin-api
1.48.0).** Setup-Feld `non_personal_fields` (leer = aus) →
`nonPersonalFields.ts` (`parseNonPersonalFields`, `nonPersonalFieldRule`) →
`createShapeClassifier({ nonPersonal })`: ein gelistetes Feld aus Text oder
Odoo-Paaren `[id, "Label"]` wird Typ `label`, `safe-cleartext`. Der Classifier
bekommt dafür einen `ClassifierContext` (`sources`: Tool + Scope); Verben vererben
`provenance.sources` (Join/Union: alle Quellen müssen das Feld abdecken).
`labelOf` lässt Filter/Sort auf dem Label arbeiten, der Digest zeigt Labels.
Receipt: `operatorClearedFields`, Karte „Per Admin-Regel im Klartext". Test:
`test/privacyNonPersonalFields1556.test.ts`.

#### Feldklassifizierung (#1556-Folge, Contract v2 vom 2026-10-30)

**Guard:** `fieldObservations.ts`, `fieldVetting.ts`, `v4/modelClassifier.ts`;
Service-Methoden `takeFieldObservations`, `vetFieldSample`,
`classifyModelsSchemaOnly`, `maskedFieldPreview`. Die echten Werte für die
Admin-Vorschau liegen NICHT auf `privacyRedact`, sondern auf einem eigenen
Service `privacyFieldSamples` (`PrivacyFieldSampleService.fieldSampleForAdmin`,
`PRIVACY_FIELD_SAMPLES_SERVICE_NAME`; `createPrivacyGuardServices` liefert
beide); `KERNEL_ONLY_SERVICE_NAMES` in `pluginServiceGrants.ts` verweigert ihn
jedem Plugin (auch mit `requires:` und dem Provider selbst), nur der Kernel
liest ihn über die Service-Registry. Für `query_dataset` liefert er nie
Werte. Schlüssel ist `FieldKey`
(`toolName`, `scope`, `fieldPath`); eine Beobachtung je Tool + Scope + Feld
(`sourceModels` entfällt). Scope (`scopeOf` in `v4/datasetStore.ts`):
`odoo_*`-Tools Input-`model`, sonst Envelope-`model`; andere Tools nur
Envelope-`model` (ihr Input zählt nicht); Input und Envelope widersprechen
sich → `!` (`CONFLICTING_SCOPE`, passt auf keinen scoped Eintrag, Alt-Einträge
gelten weiter); Datensatz-ID bei `query_dataset`; sonst `-`. Kandidaten kommen
aus allen internierten Tools außer `sub-agent`, Canvas-Produzenten und `v4_*`;
nie `key`/`value`/`groups` eines gruppierten `query_dataset`-Ergebnisses, nie
Pfade, die selbst Werte sind (C0-Identitätstreffer oder Personennamen-Form
„Anna Müller", `valueLikeFieldName.ts` — derselbe Filter im Kernel vor jeder
Haiku-Anfrage, auch für Labels). Achtung: auch CSV-Kopfzeilen aus zwei
großgeschriebenen Wörtern („Cost Center") gelten als Name und bleiben
maskiert (fail-safe).

**Einträge:** scoped `<tool>:<scope>/<feld>` bzw. `dataset:<uuid>/<spalte>`
(`formatScopedEntry`, `entryCovers`, `nonPersonalFieldRule(entries)(sources,
path)` in `nonPersonalFields.ts`); Alt-Einträge `tool:feld`, `*:feld`, `feld`
gelten weiter für alle Modelle. Ein Tool namens `dataset` ergibt nie einen
Eintrag (`formatScopedEntry`/`configEntryOf`), `SCOPED_FIELD_GRAMMAR` lehnt
`\p{Cf}` (Zero-Width, Bidi-Overrides) ab.

**Kernel:** `src/privacy/fieldClassification/` (`modelCatalog`,
`odooRelationResolver` — nur `fields_get` auf dem Scope-Modell; Modelle, die
`odoo.schema@1` (Odoo-Plugin ≥ 0.5.0) listet, über diesen Service —, `engine`,
`store`, `recompute`, `routes`, `guardConfig`), Migration
`0065_privacy_field_classification` (Kandidat eindeutig über `tool_name`,
`scope`, `field_path`; `label`; Verdict-Cache mit `fields_hash`). Quellen ohne
Relationsinformation (Textfelder, Datensätze, MCP-/Plugin-Tools) bekommen eine
Schema-Anfrage an Haiku je Quelle `<tool>:<scope>` (Pfade + Labels), gecacht
in `privacy_model_verdicts`, neu gefragt bei geänderter Feldmenge. Ohne C1
(Namenserkennung) nie `suggested`, sondern `needs_clarification` mit
`name_detector_unavailable`; Scope `-` ebenfalls höchstens
`needs_clarification` mit `no_scope` (UI: „jeder Aufruf dieses Tools"). Fingerprint = Scope + Relationsmodelle + Form;
Drift und `confirmed_conflict` je Tool + Scope + Feld.
**Vorab aus dem Odoo-Schema (#1630-Folge):** Jeder Recompute legt die
`many2one`-Felder aller Modelle aus `odoo.schema.listModels()` je lesendem Tool
(`odoo_execute`, ggf. `odoo_query`) als Kandidaten mit `seenCount` 0 an
(`seedFromOdooSchema`, Store `seedField`: nur Insert, bestehende Zeilen
bleiben). Ohne geprüfte Werte höchstens `needs_clarification` mit
`not_seen_yet`; die erste echte Sichtung setzt `firstSeenAt`.

**Routen (requireAuth, jede Session ist Admin; jede Antwort
`Cache-Control: no-store`):**
`GET /api/v1/admin/privacy/field-classification`, `POST /:id/decision`
(confirm/reject/keep_masked/revert, Fingerprint, 409), `GET /:id/preview`
(`{ samples, maskedSamples, samplesWithheld }`: echte Werte aus
`privacyFieldSamples`, max. 10, plus maskierter Fallback; Audit
`privacy.field_preview` mit Ziel `privacy-field:<tool>:<scope>/<pfad>` und nur
`{count}`, nur wenn echte Werte rausgehen; ohne Audit-Log keine echten Werte;
`query_dataset` nur maskiert, `samplesWithheld: "owner_scoped_dataset"`),
`GET /legacy` (Alt-Einträge + abgedeckte Felder mit `personal`),
`POST /legacy/convert {entry}` (ersetzt genau diesen Alt-Eintrag durch scoped
Einträge der gesehenen Felder — Felder mit Basis-Status `personal` nicht, die
kommen als `skippedPersonal` zurück und sind danach maskiert; Plugin-Lock,
Audit mit Setting vorher/nachher, 409 `legacy_entry_not_found`), `POST /recompute`. Confirm schreibt den scoped
Eintrag (409 `invalid_field`, wenn er nicht genau einen Eintrag ergibt);
`revert` entfernt ihn, bei Abdeckung durch einen Alt-Eintrag 409
`covered_by_legacy`; nur über einen Alt-Eintrag abgedeckt → `confirmed` mit
Grund `legacy_entry`. `revert` hebt auch „rejected"/„kept masked" auf.
Posture: `fields_needing_clarification` (inkl. `confirmed_conflict`),
`fields_suggested_open`, `fields_confirmed_conflict`. Web-UI:
`/admin/privacy-fields` (Quelle + Scope je Feld, Vorschau mit Hinweis „nur
für Admins, wird protokolliert"), `?view=legacy` (Alt-Einträge umwandeln),
`FieldClassificationBanner`, Nav-Badge, Audit-Filter
`privacy.field_preview`. `parseLlmJson` liegt in plugin-api. Offen (§13):
Odoo-Plugin-Repo soll Relationen vorab liefern (`odoo_describe` mit
`relation` oder `odoo.schema@1`), damit Vorschläge vor dem ersten Chat
entstehen.

**Auto-Freigabe + Sammelübernahme (2026-10-31, Privacy Guard 0.16.0,
Migration `0066_privacy_field_auto_approve`).** Settings am Privacy Guard
(liest der KERNEL, nicht das Plugin): `auto_approve_non_personal` (boolean,
Default `"true"`; aus = genau das alte Nur-Vorschlagen) und
`auto_approve_confidence` (string, auf 0.8–0.99 geklemmt, Default `0.85`,
`0,9` geht, keine Zahl → 0.85; der Schalter ist nur bei leer/true/on/1/yes/ja
an, alles andere aus). Module: `autoApprove.ts` (reine Regel
`autoApprovalOf`, Settings-Parser), `autoApprovePass.ts` (Plan/Apply im
Recompute + Dry-Run), `configEditor.ts` (EIN Schreiber für
`non_personal_fields` mit Plugin-Lock, geteilt von Routen und Recompute,
`index.ts` verdrahtet ihn), `live.ts` (Live-Status gespeicherter Kandidaten),
`bulk.ts` (Sammelrouten). Recompute: geeignet = (a) alle Relationsziele im
Known-Non-Personal-Katalog (ohne C1, auch ungesehen) oder (b) Haiku
`non-personal` > max(Schwelle, 0.8), Basisstatus `suggested`, sauberer
C1-Vet über ≥ 10 Werte, m2o nur mit aufgelösten Zielen; nie bei
Personen-Ziel, aus einem Personen-Scope nur auf hr.department/hr.job/
res.company/hr.work.location/res.country/res.country.state/res.currency,
Konflikt, Detektor-Treffer/Near-Miss, Scope `-`, anderer Form
als text/m2o, irgendeiner früheren Entscheidung, schon abgedeckt. Ein
Config-Write pro Lauf, max. 1000; Entscheidung `auto_approve` (Akteur
`system:auto-classifier`, Audit-Helper `systemAuditActor`), Audit
`privacy.field_auto_approve` je Feld (`after: { basis, confidence?, entry,
plugin }`). Jeder Lauf prüft auto-freigegebene Felder neu (der Guard
sammelt auch per Regel freigegebene Felder, `FieldObservation.cleared`,
plugin-api 1.50.0; Re-Vet jedes Laufs): nicht mehr geeignet aus IRGENDEINEM
Grund (eigene Entscheidung + eigener Eintrag ignoriert; nach
Fingerprint-Wechsel braucht (b) einen frischen sauberen Vet) → genau der
Eintrag raus, `auto_revoke`, Status `auto_revoked`, Audit
`privacy.field_auto_revoke` (`after: { reason, entry?, removed,
legacyStillCovers?, plugin }`) — auch bei ausgeschaltetem Schalter;
Ausschalten nimmt nichts zurück. Entscheidungen werden per
Compare-and-Set geschrieben (`saveDecision(…, expected)`): der Lauf liest
jede Entscheidung im Config-Lock neu, `POST /:id/decision` → 409
`stale_decision`, Bulk-Confirm/-Undo → skip `stale`. `decided_at` = Zeit
des Writes; Page/Bulk lesen Schema-Urteile mit 30-Tage-TTL.
Neue Status `auto_approved` (Aktionen `confirm` = übernehmen ohne Write,
`revert` = Eintrag raus, nie wieder automatisch), `auto_revoked`
(`confirm` außer Feld ist jetzt personal → 409 `action_not_allowed`,
`reject`, `keep_masked`). Gründe: `{code:'auto_approved', basis,
confidence?}` bzw. `{code:'auto_revoked'}` vor den Basisgründen;
`decision` im Item hat jetzt `batchId`.
**Routen zusätzlich:** `POST /recompute?dryRun=1` (keine Writes, kein Lauf:
`{ dryRun, enabled, threshold, candidates, eligible, cap, byBasis, byTool,
byScope, blocked, wouldRevoke, sample[≤50]: { id, toolName, scope,
fieldPath, relationModels, basis, confidence?, entry } }`),
`GET /bulk/preview?status=suggested&tool=&scope=&ids=a,b` (`{ count, limit,
byReason: { known_non_personal, haiku }, byTool, items: [{ id, toolName,
scope, fieldPath, entry, reasonCode }] }`), `POST /bulk/confirm`
(`{ ids }` | `{ filter: { status?, tool?, scope? } }` | `{}` = alle offenen;
beides → 400; max. 500, Rest als `remaining`; Antwort `{ batchId,
applied: [{ id, toolName, scope, fieldPath, entry }], skipped: [{ id, reason
}], remaining }`, reason ∈ not_suggested, person_model, detector_hit,
conflict, no_scope, invalid_field, already_covered, stale; nichts übernommen →
`batchId: null`, kein Write), `GET /bulk/latest` (`{ batch: { id, createdAt,
actorEmail, count } | null }`), `POST /bulk/:batchId/undo` (nur die jüngste
offene Charge: 409 `not_latest_batch` / `already_undone`, 404 `not_found`;
`{ batchId, reverted: [{ id, entry }], skipped: [{ id, reason: not_present |
not_owned }] }`, Entscheidung `revert` mit `batchId`). Tabelle
`privacy_field_bulk_batches`, Spalte `decision_batch_id`, CHECKs um
`auto_approve`/`auto_revoke` bzw. `auto_approved`/`auto_revoked` erweitert.
Posture zusätzlich `fields_auto_revoked` und `fields_auto_approved_new`
(Auto-Freigaben seit dem letzten Seitenbesuch des anfragenden Admins, 0 ohne
Besuch/Session); `fields_needing_clarification` zählt `auto_revoked` mit.

### Conductor-Cancel + Approval-Härtung (#759)

Neu: **`POST /api/v1/operator/conductors/:slug/runs/:runId/cancel`** — `waiting`
endet sofort (Awaits → `'cancelled'`, synthetischer Step mit `operator_cancel`-
Actor), `running` wird geflaggt und stoppt an der nächsten Schrittgrenze
(`runStore.isCancelRequested`-Check am Loop-Kopf von `driveFrom`), terminal ⇒
409 `conductor.run_already_ended`. Schema: `conductor/migrations/0008_run_cancel.sql`.
Per-Step-Flag `human.strictApproval` (nur explizites `{approved:true}` führt
weiter; Designer-Checkbox). Validator liefert jetzt non-blocking `warnings`
(`timeout_equals_approval`, `approval_fail_open`) — im 201-Response von
`POST /` und amber im Designer. Rollen-Baton-Änderungen landen im
`admin_audit` (`conductor.role_holders_change`), verdrahtet über
`wireConductor.auditRoleChange`. Tests: `test/conductorCancelAndStrictApproval.test.ts`.
Known limitations: (a) im engen Expire-vs-Cancel-Race kann `notifyRunEnded`
**zweimal** feuern (Run-Ended-Webhooks sind at-least-once — Subscriber müssen
das tolerieren) und ein konkurrierender Writer kann auf `UNIQUE(run_id, seq)`
kollidieren (ein 500 beim Responder, Zustand bleibt korrekt); (b) verliert ein
`resolveAwait` das Lease an einen konkurrierenden Cancel, antwortet die
Respond-Route 500 statt 409 — Ergebnis korrekt (Run cancelled), Oberfläche
hässlich. Die Cancel-Flag-Spalten werden absichtlich NIE gelöscht — sie sind
der tragende Backstop aller Cancel-Races.

### Conductor-Workflow-Delete (PR #836)

Neu: **`DELETE /api/v1/operator/conductors/:slug`** — löscht einen manuellen
Workflow mit den zwei Removal-Shapes des #330-Reapers: **hard** (physischer
DELETE, wenn kein Run irgendeine Version referenziert; Versions/Drafts/
Schedules kaskadieren) oder **soft** (`status='disabled'` + `reaped_at`-Stempel;
Run-Historie bleibt als Audit-Trace). Aktive Runs ⇒ 409
`conductor.has_active_runs` (erst per #759-Route canceln); `eph-`-Namespace ⇒
400 (Ephemeral-Lifecycle). Response `{deleted, mode: 'hard'|'soft'}`.
Resurrection-Guards: `list()` filtert `reaped_at IS NULL` (Library **und**
Event-Router), `removeLogical` disabled Workflow + Cron-Schedules atomar (eine
CTE), `setStatus` und der Publish-Upsert verweigern reaped Rows (Publish auf
gelöschten Slug ⇒ 409 `conductor.slug_exists`), `GET /:slug` ⇒ 404, FK-Race
23503 im Hard-Pfad fällt auf soft zurück. Store-Methoden: `hasActiveRuns`,
`removeLogical`, `hardDeleteUnreferenced` (workflowStore.ts, Spiegel von
ephemeralStore). Web-UI: Delete-Button + ConfirmDialog auf `/conductor`,
`deleteConductorWorkflow` in `api.ts`, i18n `conductor.delete*` en+de.
Tests: `test/conductorWorkflowDelete.test.ts`.

### Conductor-Enable/Disable in der Workflow-Liste (#1711)

`POST /conductors/templates/:id/instantiate` ohne `enable: true` legt den
Workflow mit `status='disabled'` an — jeder Run-Start antwortet dann 409
`conductor.disabled`. Die Backend-Route **`POST
/api/v1/operator/conductors/:slug/status`** (`{"status":"enabled"|"disabled"}`
⇒ 204) existiert seit Spec 005 US3-AS4, hatte aber **keinen Aufrufer im
Web-UI**: die Liste druckte den Status nur als Text und „Starten“ zeigte das
rohe 409. Der einzige Ausweg aus dem Default-Zustand einer
Template-Instanziierung war ein handgeschriebener API-Call.

Web-UI: `WorkflowStatusToggle` (`web-ui/app/conductor/_components/`) sitzt auf
jeder Listenzeile neben Starten/Löschen und ruft
`setConductorWorkflowStatus(slug, status)` (`api.ts`, 204 ⇒ kein Body);
Fehler landen als Katalogsatz (`conductor.statusChangeFailed`) im geteilten
Fehler-Slot der Liste, nie als roher `ApiError`-Text. Der Status selbst wird
lokalisiert gerendert (`conductor.statusEnabled`/`statusDisabled` — „aktiv“/
„inaktiv“ statt des Wire-Werts). Die drei Refusals der Run-Start-Route
(`conductor.disabled`, `conductor.not_published` als 409,
`conductor.not_found` als 404) mappt `app/_lib/conductorRunStartError.ts` auf
je einen i18n-Key; alles andere behält den generischen Satz
(`conductor.runError`) und trägt den Servertext als Detailzeile darunter.
`eph-`-Slugs bleiben für die Status-Route 400 (Reaper-Lifecycle, #330).

Tests: `test/conductorDisabledWorkflowEscape.test.ts` pinnt den Refusal-CODE
(nicht nur den 409-Status, denn das UI keyt seinen Satz darauf) und den
kompletten Ausweg 409 → Status-Route 204 → 202;
`WorkflowStatusToggle.test.tsx` und `conductorRunStartError.test.ts` im
Web-UI.

### Turn-Receipts (#757) — persistierte Per-Turn-Privacy-Receipts

S3-C (#1541, #1549, #1557, #1562, #1573): Die Receipt-Card sagt nur, was
passiert ist. Felder: `maskedContextSpans` (frühere Unterhaltungen),
`nameDetector` (`active` | `unconfigured` | `failed`), `unprotected` (der
Turn-Flag aus #1507, vom Turn-Handle gestempelt). „Hat eine Person genannt“
(`identityValuesOnWire`) zählt nur personenförmige Werte als ganze Wörter
(`identityOnWire.ts`). Die Card zeigt die Turn-Id und verlinkt
`/operator/receipts?turn=<id>`. `GET /api/v1/admin/runtime/privacy-posture`
liefert `name_detector` (Probe auf `/health` des Sidecars, 2 s Timeout).

Ein Turn persistiert seinen PII-freien `PrivacyReceipt` synchron nach
`turn_receipts` (Migration `0039`, Postgres-Backend only) — aber **nur, wenn
der Privacy Shield in diesem Turn aktiv war**: `finalizeTurn()` in
`harness-plugin-privacy-guard/src/service.ts` liefert nur dann einen Receipt,
wenn der Turn ein Dataset interniert, einen Bypass oder die strukturierte
Ausgabe eines angebundenen Tools protokolliert, den Prompt oder Text aus
früheren Unterhaltungen maskiert (Letzteres nur bei mindestens einem
erkannten PII-Span; `maskedPromptSpans` zählt seit #1541 nur die eigene
Nachricht, je Wert einmal, `maskedContextSpans` Recall und wiederholte
Antworten), der C1-Namensdetektor im Turn ausgefallen ist
(`nameDetector: 'failed'`, #1562), einen Tool-Fehler
behandelt hat (`toolErrors`: Exception-Text zurückgehalten, `Error:`-Text
redigiert oder zurückgehalten, MCP-Connect-Prompt durchgereicht — siehe §11
„Tool-Fehler an den Dispatch-Nähten“) oder der Antwort-Verifier unter seiner
Privacy-Sicht Modellanfragen gestellt hat (`verifierEgress`, siehe unten); der
Orchestrator persistiert nur `if (receipt)`. Ein Turn ohne Shield-Aktivität
(z. B. reine Antwort ohne Tool-Aufrufe, deren Prompt nichts zu maskieren enthielt;
`mask_user_prompt` ist per Default ohnehin aus) schreibt weder eine Zeile
noch eine Log-Zeile. UI-Copy und README sagen das seit #1081 so. Ein
Null-Aktivitäts-Receipt pro Turn wurde bewusst verworfen: er würde die
Hash-Kette (#758), die signierten Checkpoints und das Retention-Volumen
verändern und braucht eine eigene Produktentscheidung. Der
Orchestrator löst den Store late-bound über den Service
`turnReceiptStore` auf (Kernel provided in `index.ts`, gleiches Muster wie
`privacyRedact`); ohne Service bleiben Receipts ephemer. Fehlschläge werden
gezählt (`persistFailures` in `src/receipts/store.ts`) und greppbar geloggt
(`turn-receipt persist failed`), scheitern aber nie den Turn. Read-API:
auth-gated **`GET /api/v1/operator/receipts`** (Liste, Composite-Keyset-Cursor
`(created_at, id)`) und **`GET /api/v1/operator/receipts/:turnId`**; UI unter
`/operator/receipts`. Retention: `RECEIPT_RETENTION_DAYS` (Default 90),
Reaper mit Eager-Boot-Tick, Cutoff auf der DB-Uhr. Tests:
`test/turnReceipts.test.ts`, `test/orchestrator/turnReceiptPersistence.test.ts`.

#### Verifier-gewrappte Turns finalisieren erst nach dem Verifier

Läuft ein Turn über `VerifierService` (Bundle `verifier@1` publiziert) und ist
der Privacy Shield aktiv, finalisiert der Turn **nicht selbst**: Der Wrapper
setzt vor jedem `runTurn`/`chatStream` `markPrivacyFinalizeHeld(input)`
(One-Shot, gekeyt auf das Input-Objekt des Aufrufers), der Turn liefert sein
Ergebnis ohne `privacyReceipt` und übergibt eine
`PrivacyEgressContinuation` (`harness-orchestrator/src/privacyEgress.ts`),
die der Wrapper mit `takePrivacyEgress(input)` abholt. Beide
Finalize-Stellen übergeben (gepuffert und Streaming-`done`; die dritte,
Streaming-Direct-Line, ist mit Spec 2042 entfallen).
Über `continuation.verifierPrivacy` laufen Extractor- und Judge-Requests unter
der Surrogat-Map des Turns; danach ruft der Wrapper `finalize()` **genau
einmal** pro Lauf (`EgressLedger` in `verifierPrivacyGate.ts` für `chat()`,
`StreamPasses` im Stream; auch bei Fehlern, abgebrochenen Wiedereintritten
und Client-Abbruch) — erst dann entsteht der Receipt des Laufs. Jeder Lauf
(erster Lauf, Resample, Retry) wird über seine eigene Sicht verifiziert. Kann
die Anfrage wieder betreten werden (Request-Ledger, §3 „Replay-Ledger“),
gehen die Receipts aller Läufe in die **eine** `turn_receipts`-Zeile der
Anfrage, nach dem Urteil geschrieben (`requestReceipts.ts`, die
Verifier-Requests der Läufe summiert); sonst schreibt der Lauf die Zeile
selbst.
Das Modell-Attribut wird bei der Übergabe gesichert (die 512er-FIFO
`turnAttribution` könnte es sonst verdrängen). Der Receipt trägt die
Verifier-Requests getrennt in `verifierEgress` (Anzahl + Span-Typen); ein Turn,
dessen einzige Shield-Aktivität der Verifier war, bekommt dadurch ebenfalls
eine Zeile. Beim Streaming hält der Wrapper `done` zurück, bis der innere
Stream gedrained ist und der Verifier fertig ist, und sendet es dann mit
`privacyReceipt` + `receiptId`, gefolgt vom `verifier`-Event. Ein Turn, der
wirft, oder ein abgebrochener Stream verwirft seinen Privacy-State jetzt
sofort (vorher blieb er bis zum Neustart im Speicher). Sicherheitsseite:
`docs/security-architecture.md` §6e. Die Wire-Sicht zeichnet der Turn selbst
auf (`TurnContextValue.wireView`): den Prompt so, wie ihn das Modell bekam —
eine MCP-Input-Card-Antwort also nur als Label, nie als Envelope mit den
eingegebenen Werten — und die Antwort vor dem Restore. Der Extractor schickt
genau das und maskiert es nicht erneut (`admitWireView` bucht den Request nur);
`VerifierService` gibt der Pipeline auch als `userMessage` nie den Envelope
(`modelFacingUserMessage`). Claims aus der Wire-Sicht stellt
`harness-verifier/src/claimRestore.ts` serverseitig wieder her (Beträge/Daten
aus Platzhaltern werden aus dem echten Literal neu gelesen); ein Claim, der
sich nicht auf die gezeigte Antwort zurückführen lässt, erreicht keinen
Checker und ist die Abdeckungslücke `claims_not_restored` — die Antwort ist
dann nie `approved`. Der Judge bekommt
keine Node-IDs: Jede Evidenz heißt im Request `ev-1`, `ev-2`, … (pro Request
vergeben, die zitierte Kennung wird serverseitig auf das Snippet
zurückgeführt), und eine Node-ID oder ein String-Schlüssel (`id=…`) im
Evidenztext wird wie ein Anzeigename ersetzt. Eine zweite
Antwort mit ungelösten Platzhaltern (`countUnresolvedSurrogates`) ersetzt die
erste nie — weder ein Retry (er wird dann gar nicht beurteilt) noch ein
blockiertes Re-Sample nach einer Borderline-Antwort. Ungelöst heißt: wörtlich, in anderer
Groß-/Kleinschreibung, mit umgruppierten Ziffern oder — bei Datum und Betrag —
als anderes Literal desselben Werts (`harness-plugin-privacy-guard/src/valueLiterals.ts`:
ISO, Punkt/Slash, ohne führende Null, zweistelliges Jahr, ausgeschriebener
Monat in sechs Locales, Tausendergruppen, „k“/„Tsd.“/„T€“/„Mio.“); denn Restore
ersetzt nur den exakten Platzhalter-String. Ein Datums- oder Betragsliteral
ohne lesbaren Wert passt auf jeden Platzhalter seiner Art (fail closed).
Tests:
`test/orchestratorPrivacyEgress.test.ts` (Übergabe),
`test/verifierPrivacyEgressEndToEnd.test.ts` (Verifier um den echten
Orchestrator, auch ein als ISO umgeschriebener Datums-Platzhalter in Retry und
Re-Sample), `test/privacyValueLiterals.test.ts` (Wert-Grammatik),
`test/verifierEvidenceHandles.test.ts` (Judge-Kennungen),
`test/verifierServicePrivacyEgress.test.ts` /
`test/verifierServiceStreamPrivacyEgress.test.ts` (Wrapper, Harness in
`test/_helpers/`).

#### API-Turn-Attribution + Korrelations-Id (#1107)

Turns über `POST /api/public/v1/chat` trugen `channel = NULL` und der Caller
bekam keine Id, die auf seine Receipt-Zeile zeigt. Zwei Nähte gefixt:
- **`channel`-Label:** Der Public-API-Channel authentifiziert den Caller ALS
  seinen Key (`userRef = { kind:'custom', id:'key:<uuid>' }`, #438). Da Canvas
  denselben `custom`-Kind nutzt, diskriminiert `orchestratorDispatcher.toChannelKind`
  jetzt am `key:`-Präfix und liefert die neue `ChannelKind` `'api'`
  (`@idaria/plugin-api`, 1.14.0). `'api'` ist damit auch gültiges Ziel für
  `ai_disclosure_level_overrides` und erscheint unter `/health`
  `disclosure.channels` (in `AI_DISCLOSURE_CHANNEL_KINDS` **und**
  `DISPATCHED_CHANNEL_KINDS`, sonst parst der Override, greift aber nie).
- **Korrelations-Id:** Das `done`-Event trägt jetzt `receiptId` == der
  Receipt-Store-Key (`turn_receipts.turn_id`, das per-Turn-`randomUUID`) — NICHT
  die KG-Turn-Node-Id (`turnId`, `turn:<scope>:<time>`). Nur gesetzt, wenn ein
  Receipt geschrieben wurde (Privacy-Shield-Aktivität). Löst über das
  bestehende **`GET /api/v1/operator/receipts/:turnId`** auf. Dokumentiert im
  Public-API-README ("Correlating a turn with its privacy receipt").

### Receipt-Hash-Kette + signierte Checkpoints (#758)

`turn_receipts` ist seit Migration `0041` hash-verkettet: `entry_hash =
sha256(stream ‖ seq ‖ prev_hash ‖ canonical(payload))`, Appends serialisiert
über `audit_stream_heads` (FOR UPDATE — eine lineare Kette, keine Forks);
Replay ⇒ kompletter Rollback. UPDATE per Trigger verboten, DELETE bleibt für
Retention erlaubt (Lücken sind detektierbar). Ed25519-Checkpoints
(`src/receipts/checkpoints.ts`): Key NUR in Env (`AUDIT_SIGNING_KEY`,
Keygen `scripts/generate-audit-signing-key.mjs`), Intervall
`AUDIT_CHECKPOINT_INTERVAL_MINUTES` (60), externer Anker `AUDIT_ANCHOR_PATH`
(JSONL). Public Key: **`GET /api/v1/operator/provenance/public-key`**.
Verify-Grundstein `verifyChainSegment` in `src/receipts/chain.ts` (Tamper-
Tests in `test/receiptHashChain.test.ts`); die Operator-Verify-Fläche ist
#761. Zeitanker: Checkpoint-Kadenz, nicht pro Zeile (`created_at` ist
außerhalb des Hashes — bewusst, begründet in `src/receipts/chain.ts` +
`receiptChainPayload` in `store.ts`). ⚠️ #761-Pflicht: Retention-Lücken
gegen die Checkpoint-Zeitachse prüfen (Backdating-Laundering-Kanal, s.
security-architecture §7b).

### Provenance-Verifikations-Fläche (#761)

**`GET /api/v1/operator/provenance/verify`** (Chain-Walk + Checkpoint-
Signaturen + Retention-Prefix inkl. `premature_deletion`-Regel aus #758) und
**`GET /api/v1/operator/provenance/export`** (signierter JSONL-Export,
Format `idaria-audit-export-v1`). Offline-Verifier:
`scripts/verify-audit-export.mjs` — zero-dep, dupliziert Kanonisierung/Hash
BEWUSST unabhängig von `chain.ts` (Änderung dort = `hash_version`-Bump +
Nachzug hier). UI: Chain-Status-Karte auf `/operator/receipts`. Doku +
Tamper-Demo: `docs/provenance-verification.md`. Tests:
`test/provenanceVerify.test.ts` (inkl. Offline-Verifier via spawnSync).

**S3-E (#1565–#1568, #1584):** Server- und Offline-Verifier wenden dieselben
Regeln an, Verdict `verified | unsigned | broken` (Offline-Exit 0/3/1; 3 auch
ohne `--pubkey`). Ohne Key nie `verified`; Retention-Prefix ohne Key = Info
(`prefix.unanchoredReason: 'no_signing_key'`). Prefix verankert, sobald
irgendein signaturgültiger Checkpoint eine überlebende Zeile zertifiziert.
Checkpoints über der letzten Zeile = `orphaned`; mit Key und ohne
zertifizierenden Checkpoint = `no_signed_checkpoint` (Gnade: jüngste
2 Intervalle → `awaitingFirstCheckpoint`, `unsigned`). Verify + Export in
einem REPEATABLE-READ-Snapshot, Keyset-Walk ohne Zeilenlimit (`truncated`
entfällt). Export-Header trägt `recordedHeadSeq/-HashHex`, `retentionDays`,
`checkpointIntervalMinutes`. Anker-Datei wird gelesen
(`src/receipts/anchor.ts`; offline `--anchor`), Worker legt sie beim Boot an.
`ChainWitness` (eine Instanz in `index.ts`): höchster gelesener Head +
zuletzt selbst signierter Checkpoint; Worker signiert nur einen Head, der
eine gespeicherte Zeile ist, und verweigert bei Witness-/Anker-Widerspruch.
Worker + Reaper zählen nur signaturgültige Checkpoints
(`highestValidCheckpointSeq`); Reaper löscht nur `seq <` diesem Wert.
Migration 0064: Trigger gegen DELETE/UPDATE/TRUNCATE auf
`audit_checkpoints`, Head-Rollback/-Rehash/TRUNCATE. Tests:
`test/provenanceTamper.test.ts`, `test/receiptChainGuards.pg.test.ts`;
Fixtures in `test/_helpers/receiptChainFixtures.ts`.

### Conductor: angesprochener Bot ↔ Agent (Standard-Teams-Bot, 2026-10-07)

Ein über einen Kanal gestarteter Lauf (`teams.*`-Event) bindet jeden
Agent-Schritt an den Bot, den die Person angeschrieben hat
(`assertChannelOriginAllows`, `src/conductor/realStepEffects.ts`), und ein
`say`-Schritt spricht als der Bot, der dieser Agent ist (`ConductorSayService`).
Beide Richtungen beantwortet **ein** Modul, `src/conductor/channelBotOwnership.ts`:

- `resolveAddressedBot`: provisionierte Identität (`agent_teams_identities`)
  zuerst; gehört der Bot einem nicht aktiven Agenten → verweigert
  (`identity-unavailable`, nie der Fallback); der **ausdrücklich konfigurierte
  Standard-Bot** → wie im Chat zuerst die Bindung der Konversation des Laufs,
  dann die des Bots, dann Plattform-Fallback (`resolveByChannel`); jeder andere unbekannte Bot → verweigert. Schlüssel
  werden wie gespeichert kleingeschrieben verglichen (`28:<appId>`).
- `speakingIdentityFor`: eigene Identität, sonst der Standard-Bot — nur für
  genau den Agenten, auf den er in dieser Konversation auflöst.

Der Standard-Bot kommt aus `wireConductor({ defaultChannelBotKey })` =
`defaultChannelBotKeyFrom([agentIdentities, defaultChannelKeys])`
(`src/conductor/channelBotOwnership.ts`), pro Aufruf gelesen: zuerst
`AgentIdentityProvider.defaultChannelKey?()` des Kanal-Plugins, sonst
`DefaultChannelKeyProvider.defaultChannelKey()` (Teams). Der Kernel kennt dafür
keine Plugin-ID und kein Env mehr. Wirft der Provider oder nennt er nichts, gibt
es keinen Standard-Bot (nur provisionierte Bots routen, der Turn scheitert nicht).
`@idaria/channel-teams` ab 0.45.0 nennt `28:<appId>` der Microsoft-365-App
(`microsoft_app_id`, sonst env `MICROSOFT_APP_ID`), nur wenn es diesen Bot bedient;
ein älteres Teams-Plugin nennt keinen.

### Conductor Ephemeral/JIT-Workflows (#330 Workstream A)

Agent-generierte, run-scoped Workflows: `conductor_workflows.origin`
(`manual` | `ephemeral`, Migration `0009_ephemeral_workflows.sql` — plus
`expires_at`, `created_by_agent`, `reaped_at`). Ephemere Workflows entstehen
NUR über den Kernel-Service **`conductorEphemeralRuns`**
(`createEphemeralRun({ agentId, patternId, slots, payload, ttlMs })`,
provided in `src/index.ts` neben `conductorAwaitResolver`; deny-by-default —
kein `pluginServiceGrants`-Eintrag, den liefert erst das Facilitator-Plugin).
Der Graph kommt aus dem kuratierten **Pattern-Katalog**
`src/conductor/patterns/` (`patternCatalog.ts`, Patterns = TemplateManifests,
Slot-Fill über die bestehende Template-Maschinerie — Agents können keine
freien Graphen einreichen; erstes Pattern: `facilitation`). Create+Start in
einem Call: `createOrPublish({ origin:'ephemeral', expectNew, enable })` →
`startRun({ triggerKind:'agent' })` (erste Call-Site dieses TriggerKinds).

Namespace: Slug-Präfix **`eph-`** ist reserviert — `POST /`,
Template-Instantiate, `POST /:slug/status` und `POST /:slug/runs` lehnen es
mit `conductor.reserved_slug_prefix` ab (Status/Runs: der Reaper owned den
Lifecycle, sonst Zombie-Risiko). `workflowStore.list()` filtert auf
`origin='manual'` — Library-UI UND EventRouter sehen ephemere Workflows nie
(run-scoped, nicht event-triggerbar).

Lifecycle („discard the scaffold, never the minutes"): bei terminalem
Run-State (Hook in `notifyRunEnded`) oder TTL-Ablauf
(`ephemeralReaper.ts`, scheduleWorker-Muster) wird die Definition disabled +
`reaped_at` gestempelt; abgelaufene aktive Runs bekommen den #759
Cancel-Request; physisches DELETE nur für referenzlose Definitionen
(`hardDeleteUnreferenced`, NOT-EXISTS-Guard; FK conductor_runs →
versions blockt ohnehin). Run-Historie + Version-Graph bleiben als
Audit-Trace. Guardrails env-tunable (`CONDUCTOR_EPHEMERAL_*`, §10): Pflicht-TTL
mit Clamp (Default 24h, Max 7d), max. 3 concurrent Runs + 10 Creates/h pro
Agent. Tests: `test/conductorEphemeral*.test.ts`,
`test/conductorPatternCatalog.test.ts`. Prompt-Konvention der gebündelten
Patterns (#1234): Output wird über das Publikum geformt (`WHO READS THIS:` —
wer liest das, wo, was ist dort lesbar), NICHT über numerische Wort-/Item-Caps;
die Teams-Markdown-Regeln, die Sektions-Struktur, die
Fenced-JSON-Verdict-Kontrakte und die Transcript-is-Data-Guards bleiben hart. Gate dafür:
`test/conductorPatternPromptAudience.test.ts`. Das Schema-CI-Gate (`ci.yml`, Job
`schema`) applied `src/conductor/migrations` zweimal (Idempotenz-Check) — jede
neue Conductor-Migration muss das überstehen.

**Durable Run-State + Owner-Seams (2026-10-16, Migration `0012_ephemeral_run_state.sql`).**
Anlass: Facilitation-Vorfall 2026-10-15 — ein Deploy-Restart löschte den
In-Memory-Store des Facilitator-Plugins, der durable Run tickte 17× mit „Keine
aktive Facilitation bekannt" weiter. Neue Tabelle `conductor_ephemeral_run_state`
(`run_id` PK → `conductor_runs(id)` ON DELETE CASCADE, `agent_id`, `state JSONB`
≤ 16 KiB per CHECK, `updated_at`); Store `src/conductor/ephemeralRunStateStore.ts`.
`conductorEphemeralRuns` bekommt drei owner-scoped Methoden (Kernel↔Plugin-Kontrakt,
das Plugin `idaria-agent-facilitator` ≥ 0.6.0 ruft sie optional auf):

- `listOwnRuns({ agentId })` → `{ runId, workflowId, workflowSlug, patternId|null,
  expiresAt (ISO), payload, state|null }[]` — alle un-reapten, nicht abgelaufenen,
  running/waiting Runs ohne Cancel-Request, die dieser Agent erzeugt hat;
  `payload` = Run-Context ohne die executor-eigenen Keys
  (`steps`/`stepAttempts`/`transcript`/`transcriptText`, eine gemeinsame Konstante
  mit `createEphemeralRun`).
- `saveRunState({ agentId, runId, state })` → `{ saved }` — EIN owner-guarded
  `INSERT…SELECT … ON CONFLICT` (Owner = `created_by_agent`, nur aktive,
  un-reapte Runs); `saved:false` für fremde/beendete/unbekannte Runs.
  Boundary: runId muss UUID sein, state ein Plain-Object ≤ 16 KiB
  (`EphemeralInvalidInputError`).
- `cancelOwnRun({ agentId, runId, reason? })` → `{ cancelled, reason?:
  'not_found'|'already_ended' }` — Owner-Precheck, dann `executor.cancelRun`
  (NICHT `requestCancelActiveRuns`: cancelRun finalisiert wartende Runs sofort und
  löst damit Reap/Dispose aus). Jeder Cancel wird geloggt.

Der State ist Plugin-Arbeitsspeicher, kein Audit-Trace: `markReaped` löscht ihn
im selben Statement (data-modifying CTE); `upsertOwned` hält `FOR SHARE OF w`,
und `purgeReapedRunState` fegt bei jedem Reaper-Tick Zeilen reapter Workflows
weg, die ein Write im Race mit dem Reap hinterlassen hat. Der Service ist per
`perCallerService` registriert (`ephemeralRunsCapability.ts`): bei
`listOwnRuns`/`saveRunState`/`cancelOwnRun` muss das übergebene `agentId` der
kernel-bekannten Plugin-Id entsprechen, sonst leere Liste / `saved:false` /
`not_found` + Log; der Kernel selbst bekommt den ungebundenen Service. Security:
`docs/security-architecture.md` §10r. Pattern `facilitation` ist jetzt
**v5**: moderate/report/abort-report reichen `{{ctx.conversationId}}` als
`conversationId`-Argument an die Facilitation-Tools durch (leer → Argument
weglassen), moderate zeigt `{{ctx.deadline}}`; Step-IDs unverändert (laufende
Runs behalten ihren Snapshot-Graph, also v4-Prompts).

**Boot-Order-Regel für Plugins:** Agent-Plugins aktivieren in `src/index.ts`
(`dynamicAgentRuntime.activateAllInstalled()`) VOR der Conductor-Verdrahtung —
`conductorEphemeralRuns` und `conversationBindings` werden erst später im
`if (graphPool)`-Block provided. Ein Plugin darf Kernel-Services daher nicht
nur in `activate()` auflösen; Rehydrierung muss lazy beim ersten Tool-Call
passieren (Facilitator 0.6.0: `Hydrator.ensure()`).

### Conductor — Run-Kontext-Interpolation (`{{ctx.*}}` / `{{steps.*}}`, #1709)

Ein Graph-Feld kann Werte des LAUFS einsetzen. Vier Felder tun das, und sie teilen
*nicht* eine Policy für ein nicht aufgelöstes Token — genau das ist der Entwurf
(`src/conductor/runInterpolation.ts`, ein Substitutions-Pass, vier benannte Policies):

| Feld | Renderer | nicht aufgelöst |
|---|---|---|
| `step.human.message` | `renderAwaitMessage` | sichtbarer Gedankenstrich `—`, Ergebnis auf 4000 Zeichen gekappt |
| `step.prompt` | `renderAgentPrompt` | leer |
| `step.input` (jeder String, jede Tiefe) | `renderActionInput` | leer |
| `step.agentId` | `renderAgentRef` | leer |

Der Gedankenstrich gilt nur für das Feld, das ein MENSCH liest: eine Freigabe darf
niemals `{{ctx.employeeName}}` zeigen. Die anderen drei bleiben leer, jedes aus
eigenem Grund — ein Prompt, weil das Muster `discussion` auf „THE CONVERSATION SO FAR
(empty if you are opening)" verzweigt; ein Ref, weil nur der leere Slug einen
Agent-Schritt sauber ablehnen lässt („the run context does not name a speaker"); ein
Action-Input, weil ein Gedankenstrich sonst nach außen gePOSTet wird. Substitution ist
immer textuell: ein Token ergibt nie einen anderen JSON-Typ, damit die Form eines
Connector-Inputs nicht vom Payload abhängt. Objekt-SCHLÜSSEL werden nie angefasst.

**Wo gerendert wird.** `openHumanAwait` rendert die Nachricht EINMAL gegen den Kontext,
mit dem der Run parkt — die Await-Zeile ist, was Inbox (`/awaits/pending`), Karte
(`question`) und Reminder-Worker lesen. Await-Zeilen aus der Zeit VOR #1709 enthalten
noch Template-Text; eine Await-Zeile wird einmal geschrieben und nie neu geschrieben,
deshalb joint `ConductorAwaitStore` den Run-Kontext in jeden SELECT und rendert solche
Zeilen beim Lesen (keine Migration, kein Re-Render pro Leser).

**Eine Grammatik.** Sie liegt in `@idaria/conductor-core` (`runTokens.ts`:
`isTemplateExpression`, `runTokenMatcher`) und wird von beiden Seiten benutzt — der
Autoring-Prüfung, die ein getemplatetes `step.agentId` von `unknown_agent_ref`
ausnimmt, und dem Runtime-Renderer. Driften die beiden, ist ein Token, das zur Laufzeit
auflöst, beim Autoring ein unbekannter Ref. Pfad-Segmente sind `[A-Za-z0-9_-]+` (Step-IDs
sind beliebige Strings, die gebündelten Templates nutzen Kebab-IDs). Disjunkt zu den
`slot:text:<key>`-Tokens der Templates (`textSlots.ts`): ein `:` ist kein Pfadzeichen,
Text-Slots werden einmal beim Instanziieren ersetzt, diese Tokens pro Lauf.

### Group-Conversation-Primitives im Channel-SDK (#330 Workstream B1)

Strikt additive SDK-Erweiterung (Teams 0.12.7 / Telegram 0.2.0 laufen
unverändert): `IncomingTurn.conversationType` (`'direct'|'group'`, absent =
unknown → wie direct behandelt, Helper `isGroupConversation`),
`ConversationRoster` (+`partial`-Lower-Bound-Semantik wie
`roleHolderSource.ts`), typisierte `ConversationMembershipEvent`s
(`bot_added` inkl. `addedBy` — der Facilitator-Handshake-Trigger,
`members_added`/`members_removed`) und `TargetedSendProvider` (liefert immer
nur an EINEN bereits aufgelösten User).

Drei neue **optionale** `CoreApi`-Methoden nach dem
`registerWebSocket`-Feature-Detect-Muster: `registerRosterProvider`,
`registerTargetedSendProvider`, `emitConversationEvent` — nur definiert, wenn
der Kernel die jeweilige Registry verdrahtet hat
(`src/channels/{rosterRegistry,targetedSendRegistry,conversationEventHub}.ts`);
`channelRegistry.deactivate` räumt die Beiträge des Channels ab.

**Principal-Auflösung ist Kernel-Sache** (`targetedDeliveryService.ts`,
Service `targetedSend`, deny-by-default): `user:<id>` → 1 Delivery;
`role:<key>` → late-bound Fan-out an ALLE aktuellen Holder (Notification, eine
Delivery pro Holder, KEIN Quorum — anders als Decision-Awaits). Leere Rolle →
`role_has_no_holders`, Partial-Liste → `role_resolution_partial` (Deliveries
an bekannte Holder laufen trotzdem), unreachable Holder →
per-Holder-Diagnostic; nie silent drop, nie Throw. Ohne Postgres degradieren
role-Sends zu `role_resolution_unavailable`, user-Sends funktionieren.
Rollen-Auflösung nutzt eine zweite `buildRoleHolderRegistry`-Instanz über
`conductorWiring.roleStore` (TODO #330: Conductor exponiert seine Registry),
Conversation-Refs kommen aus `conductorWiring.channelBindingStore.getMany`.

`@idaria/plugin-api` **1.7.0**: `TARGETED_SEND_SERVICE_NAME` + Shapes
(plugin-api-eigen, da Dependency-Richtung sdk→plugin-api) — Workstream C
(Facilitator) konsumiert das. Tests: `test/conversationRoster.test.ts`,
`test/conversationEventHub.test.ts`, `test/targetedDelivery.test.ts`,
`test/coreApiOptionalCapabilities.test.ts`.

### Natürliche Antworten: Dekorations-Registry, Details, Disclosure-Frequenz, Pace (#2086, #2087, Spec 2042 §5.14)

Der Chat ist die primäre UI; eine Antwort liest sich wie die Nachricht eines Kollegen. Der Nachrichtentext enthält, was ein guter Kollege sagen würde. Alles andere liegt im strukturierten `SemanticAnswer` und in On-Demand-Details. Die Bausteine liegen im Channel-SDK (`middleware/packages/harness-channel-sdk/src`):

- **Dekorations-Registry** (`decorations.ts`): jede Zeile, jeder Chip, Footer, jede Reaction, jeder Button oder jede Karte über oder unter einer Antwort ist einmal mit Begründung (`legal` oder `next_action`) und den rendernden Kanälen deklariert. Kanäle schicken Dekorationen durch `admitDecorations(channelType, …)`; Undeklariertes, Entferntes (`REMOVED_DECORATIONS`: Verifier-Badge, System-Data-Chip, „Konsultiert"-Footer, „Direkte Antwort von", „Kürzer/Mehr Details", Direct-Line-Buttons, 👀) und Kanal-Fremdes wird verworfen. `test/decorationRegistry.test.ts` pinnt die Id-Liste der Registry: Eine neue Dekoration braucht Registry-Eintrag, Begründung und bewusste Anpassung der erwarteten Liste im Test (Review). Dass ein Kanal nur durch `admitDecorations` rendert, prüft der Kanal in seinem eigenen Repo (die Plugin-Tests von Teams, Slack, Discord und iMessage tun es); der Kernel erzwingt es nicht.
- **Details** (`answerDetails.ts`): `buildAnswerDetails(answer)` ist die eine Projektion von Verifikation, Beiträgen, Systemdaten-Herkunft, Privacy-Zählern und Speicher-Nutzung; `answerDetailsText` die Klartextform (für Kanäle ohne eingeklapptes Element und für „woher weißt du das?"). Nichts davon gehört in den Nachrichtentext.
- **„Woher weißt du das?" (Kriterium 29)**: `SemanticAnswer.turnId` → `AnswerDetails.trace` (Trace-Referenz; allein öffnet sie kein Details-Element). Der Kernel ruft `buildAnswerDetails` selbst: `harness-orchestrator/src/answerDetailsRecall.ts` zeichnet außerhalb des Identity Guards die Details jeder ausgelieferten Antwort pro Konversation auf (zurückgehaltene Antwort = nichts) und gibt sie dem nächsten Turn der Agentenschleife als Harness-Notiz in `extraSystemHint` (`withAnswerDetailsNote`, innerhalb der Fast Lane, sonst wäre jeder Folge-Turn für die Fast Lane ein System-Turn). Nur Status, Zähler, Kollegennamen, Helfer-Anzahl, Turn-Id; nie Werte (der CLI-Pfad maskiert Hints nicht). Ein fehlgeschlagener Turn löscht den Eintrag; der Verifier-Retry hängt seine Korrektur an (`withCorrectionHint`). In-Memory, begrenzt, pro Agent.
- **Fast-Lane-Summary unter den Boundaries (Kriterium 33)**: `harness-orchestrator/src/summaryBoundaryGuard.ts` prüft im Fast-Path-Service (`ChatTriageRequest.checkSummary`, neben `checkPlan`, vor dem Fetch) Summary-Template und Spaltenlabels jedes Plans (neu und aus dem Cache): `no-individual-rankings`/`no-external-links` deterministisch, übrige Presets (kuratierter Wortlaut) und Freitext-Boundaries per Klassifikator-Modell auf dem durch den Privacy-Run maskierten Text mit maskierten Zahlen, fail-closed. Abgelehnt = Fast-Lane-Miss `summary-boundary` (Cache-Eintrag wird verworfen), die volle Agentenschleife antwortet.
- **Klartext-Renderer** (`plainAnswer.ts`, `speakerLine.ts`, `questionCardText.ts`): Kanäle ohne Rich-Elemente rendern über `renderPlainAnswer`. Namenszeile nur wo INV-4 sie verlangt (Kanal ohne eigene Identität und mehr als ein Agent oder erster Beitrag nach Sprecherwechsel), Beiträge anderer Agenten als „Mira: …", `system`-Notices als eigener Text, Karten als nummerierter Text. `renderCardAsText`/`parseCardReply` machen Umfragen, Zustimmung und Auswahl über Klartext nutzbar (Kanalparität, Kriterium 30).
- **Disclosure-Frequenz** (`disclosureFrequency.ts`, Operator-Setting `ai_disclosure_frequency` am Orchestrator-Plugin, optional `ai_disclosure_pause_minutes`): `channel_default` (Default, heutiges Verhalten: Textzeile einmal pro Konversation, Kanal-Chips bei jeder Antwort), `per_answer`, `per_conversation` (erste Antwort eines Agenten in der Konversation, bei Sprecherwechsel, nach Pause); `off` bleibt `ai_disclosure_level=off`. `SemanticAnswer.aiDisclosure.markers = { textLine, chip }` sagt dem Kanal, welche sichtbaren Marker diese Antwort trägt; das strukturierte Feld steht bei jeder Antwort. Eine Abweichung steht in `/health` (`disclosure.frequency`), auf der Operator-Kanalseite und im Boot-Log. Verifier-Wiederholungen eines Requests entscheiden aus demselben Zustand (`ToolReplayLedger.disclosureMarkerPrior`).
- **Pace** (`pace.ts`): `runPacedTurn` gibt jedem Kanal dasselbe Zeitverhalten: Typing-Indikator ab Start, genau eine Bestätigung nach `ackThresholdMs` (Template, kein Modell), und `deliverAsFollowUp`, wenn die Arbeit das Antwortfenster des Kanals überschreitet. Kein Fortschritts-Chatter.

- **Getippte Antwort auf ein Antwort-Element** (`typedInteractiveReply.ts`, Kriterium 30): Ein Kanal, der `choice`/`topic`/`slots` als nummerierten Text zeigt, übergibt `renderPlainAnswer` einen `PendingInteractiveStore` (`pendingInteractives`) und löst die nächste Nachricht der Konversation mit `resolveTypedInteractiveReply(store, conversationKey, text)` auf: die getippte „2" wird zum Wert der Option (bei `slots` zur Buchungsnachricht des Klicks), alles andere bleibt Nachricht; das Element ist nach der nächsten Nachricht verbraucht (TTL 24 h). Der Schlüssel ist, was der Kanal übergibt: in Mehrpersonen-Konversationen nimmt es die nächste Nachricht von irgendwem (wie eine Karte), ein Kanal, der das enger will, nimmt die Person in den Schlüssel.
- **Karten und Polls als Text, getippte Antworten als `card_answer`** (`src/channels/openCardQuestions.ts`, Migration 0101 `open_card_questions`, `conversationSendService.ts`, Hub `asTypedAnswer`): Ein Kanal deklariert nur, was er nativ zeigt. Eine Karte (genau eine Frage; `assignment` nur mit Kandidatenliste oder `allowVolunteer`) oder ein Poll, den er nicht zeigt, schickt `sendToConversation` selbst als nummerierten Text (`renderCardAsText`), registriert die offene Frage mit der von der Plattform gemeldeten Nachrichten-Id (`delivered.cardMessageId`) und schließt sie mit der Karte (`closesAt`, sonst nach 24 h). Der Hub macht aus einer `created`-Nachricht, die auf diese Nachricht antwortet (`replyToMessageId`) oder die den Bot anspricht, während genau eine Frage offen ist (nie bei Freitext), per `parseCardReply` ein typisiertes `card_answer` (`answererVerified: true`, Autor = der Absender; Polls als `{ optionId }`), das statt der Nachricht gespeichert wird. Was nicht passt, bleibt eine normale Nachricht. `capabilities(channelType)` meldet mit dem Store jeden Kanal als fähig zu Polls und Ein-Fragen-Karten. Ein Kanal, der für dieselbe Nachricht einen eigenen Turn startet, fragt vorher `core.reportConversationMessage(event)` (statt `emitConversationMessage`): `answeredCard: true` heißt, der Kernel hat sie als Antwort verbraucht, der Kanal startet keinen Turn (sonst antwortet der Agent zusätzlich auf „2“). Der Scoped-CoreApi stempelt und prüft den Kanal wie bei `emitConversationMessage`. Kanal-Plugins brauchen dafür nur `created`-Events mit `replyToMessageId` und `addressedToBot` und die richtige `messageId` beim Senden; eigene Karten-Antwort-Logik entfällt. Wirksam ist das, wo der Hub einen Abonnenten kennt (Identität des Agenten im Kanal: heute Teams, mit S7 weitere).
- **Routing eines Kanals** (S1-Kontrakt, `channelRouting.ts`, `principal.ts`): pro Turn `resolveChannelRoute(ctx, type, key, { principal, locale })` (volles Ergebnis: `decision` `bound|reject`, `notice`, `speaker`, `chatAgent`) oder `resolveChatAgentForChannel` (nur der ChatAgent). Der Text geht unverändert an `chatAgent`: `/agent <Name>`, `/agent` (leer löscht die Auswahl) und `/agents` (Liste) fängt der Resolver-ChatAgent ab, kein Kanal parst sie. Bei `reject` antwortet dieser ChatAgent mit der `system`-Notice; ein Kanal postet sie als `system`, nie als Agent. Principal ausschließlich über `channelUserPrincipal(userRef)` bzw. `turnPrincipal(userRef, origin.principal)` (`user:<email>`, wenn der Kanal sie verifiziert hat, sonst `user:<kind>:<id>`). Der `speaker` kommt vorab im Ergebnis: Die Pace-Bestätigung geht in den Worten des Agenten unter seinem Namen raus. Ohne Speaker an einer Agentenantwort posten die Kanalplugins fail-closed nichts, sondern eine `system`-Notice.
- **Gruppen-Audience**: `CHANNEL_KIND_BY_ORIGIN` (`resolveTurnOwnerIdentity.ts`) kennt `slack`, `discord`, `whatsapp`, `imessage`, `CONTEXT_MEMORY_CHANNEL_TYPES` (`turnOrigin.ts`) ebenso; `ChannelKind` (plugin-api, additiv) und die Neon-`CHANNEL_KINDS` führen `discord`, `whatsapp`, `imessage`. Ohne Kind bleibt die Audience einer Gruppe `unknown` und es gibt kein Gruppengedächtnis.
- **Canvas pro Agent** (#2059, `orchestratorDispatcher.ts`): Ein Turn mit `metadata.agentId` geht über `channelResolver.resolveAgent(agentId, { channelType, channelKey }, { principal, locale })` an die Hülle genau dieses Agenten, ohne Modell davor. Unbekannt oder nicht verfügbar: der Resolver-ChatAgent antwortet mit der `system`-Notice; ohne `resolveAgent` im Resolver endet der Turn mit einem Fehler. Nie ein anderer Agent.
- **Verzeichnis in der web-ui** (#2057): Picker und Verzeichnis lesen `GET /api/v1/agents/directory?channel=web` (`web-ui/app/_lib/availableAgents.ts`); ohne Default-Agent zeigt der Picker die Notice des Servers und bindet keinen Agenten.

Kanal-Plugin-Leitfaden (Kurzfassung): Text = was ein Kollege sagt; Sprecher über eigene Identität des Kanals; Beiträge/Notices über den Klartext-Renderer; Karten nur für konkrete wahrscheinliche nächste Aktionen und nur in Kanälen, die sie rendern; Details nur auf Abruf; Disclosure-Chip nur wenn `aiDisclosure.markers.chip`.

### Zero-Touch-Facilitator-Setup (#330 C2a)

> **Abgelöst durch native Facilitators (#2043, 2026-11-18).** Die Services
> `agentProvisioning`, `conversationBindings` und `conductorRoleAssignments`
> sowie `src/platform/agentSetupService.ts` und
> `src/conductor/scopedRoleAssignments.ts` sind entfernt. Geblieben ist nur
> der Retry-/Ablauf-Sweep über `conductor_ephemeral_attachments`
> (`src/platform/ephemeralAttachmentSweep.ts`), den Diskussionen brauchen.
> Der Text unten beschreibt den früheren Stand.

Drei neue deny-by-default Kernel-Services (Manifest-`optional_requires` ist
das Gate, kein Katalogeintrag):

- **`agentProvisioning`** (`src/platform/agentSetupService.ts`):
  `ensureAgent({slug, name, description, pluginId, personaSkill?})` —
  idempotent; Persona via `skills`-Upsert + `agent_persona_skills`-Link
  (Wave 8 — Agents haben KEINE instructions-Spalte); attached nur das
  aufrufende Plugin; `fallback`-Slug verboten; bestehende Agenten werden nie
  mutiert. `configStore`/`orchestratorRegistry` werden **lazy pro Call**
  aufgelöst (das Orchestrator-Plugin published sie erst bei seiner eigenen
  Aktivierung).
- **`conversationBindings`**: `bind()` nur für Conversations, für die der
  Kernel selbst ein Gruppen-`bot_added` beobachtet hat
  (`src/platform/observedConversationInvites.ts` — subscribed DIREKT am
  ConversationEventHub, vor jedem Plugin; Key channelType::conversationId,
  TTL 24h). Der Index **überlebt Restarts** (#330 follow-up): Write-through in
  `observed_conversation_invites` (Migration `0048`, Core-Serie;
  `src/platform/observedInvitePersistence.ts`) — Map bleibt der Hot Path,
  Writes fire-and-forget (log-only), Boot-Hydration TTL-gefiltert, auf
  MAX_ENTRIES gecappt, Key aus den Tabellen-SPALTEN (JSONB≠Spalten ⇒ Row wird
  verworfen), try/catch um `hydrate()` (fehlende Tabelle ⇒ altes
  Re-Invite-Verhalten, nie Boot-Abbruch). Live-Events vor der Hydration
  gewinnen. Achtung: zwei Instanzen auf EINER DATABASE_URL teilen sich den
  Index (Annahme: eine Deployment == eine DB).
  Fremd-gebundene Conversations: Refusal via `channel_bindings`-PK.
  `unbind()` ist gleich hart geguarded: nur eigene Ephemeral-Attachment-Rows
  — Operator-Bindings sind von dieser Fläche aus unerreichbar, und ein
  vorbestehendes Operator-Binding wird NIE in den Ephemeral-Lifecycle
  adoptiert. bind/unbind laufen als `channel.binding_change` ins admin_audit.
  `attachWorkflow()` (guarded: nur eigene pending-Row) koppelt das Binding an
  den Facilitation-Run.
- **Restart-Rehydration (#330 field report):** `listOwnAttachments({agentSlug})`
  liefert die eigenen, nicht abgelaufenen Attachment-Rows inkl. `activeRunId`
  (neuester running/waiting Run des Workflows, via `resolveActiveRun` in
  `src/index.ts`). Der Facilitator baut daraus nach einem Deploy seinen
  In-Memory-State wieder auf — ohne das lehnte er nach jedem Fly-Restart alle
  progress/nudge-Calls ab ("kein aktives Facilitation-Ziel").
- **`conductorRoleAssignments`** (`src/conductor/scopedRoleAssignments.ts`):
  Rollen-Writes hart auf Präfix `facilitation-` beschränkt; jede
  Holder-Mutation läuft durch den #759-Audit-Sink
  (`conductor.role_holders_change`, actor = Plugin bzw. Reaper).

**Ephemere Kopplung:** Migration `0010_ephemeral_attachments.sql` +
`ephemeralAttachmentsStore.ts`. Beide Reap-Pfade (Terminal-Hook in
`wireConductor.reapIfEphemeral` + `ephemeralReaper.onReaped`) rufen EINEN
gemeinsamen, in `src/index.ts` VOR wireConductor konstruierten
Cleanup-Pfad (`disposeEphemeralAttachment`): Binding entfernen,
Rollen-Holder schließen (auditiert), erst DANN Row löschen. Retry-Wahrheit:
schlägt das Cleanup fehl (oder läuft der Reaper-Boot-Tick, bevor
configStore/orchestratorRegistry published sind), bleibt die Row stehen und
der **Attachment-Sweep** räumt sie nach Ablauf ab — expired `pending`
(Invite ohne Facilitation) UND expired `attached` (verpasstes
Reap-Cleanup). Tests: `test/agentSetupService.test.ts`,
`test/observedConversationInvites.test.ts`,
`test/conductorScopedRoleAssignments.test.ts`,
`test/conductorEphemeralAttachments.test.ts`.
### Transcription-Capability + Recording-Ingestion (#584 WS T+I)

Speech-to-Text ist eine Core-Capability nach ADR-0003: Registry-Key
`'transcription'` (bare), Manifest-Form `'transcription@1'` — Twin-Konstanten
in `packages/plugin-api/src/transcription.ts` (sessionBriefing-Konvention).
Interface provider-neutral: `transcribeFile` (Batch) + `transcribeStream`
(Realtime, `AsyncIterable<TranscriptDelta>`), Hint-Carrier
(`languageHints`/`keywordHints`/`context`) für die #584-Hint-Synergie.
Guardrails als Decorator `withTranscriptionGuardrails` (per-Call-Cap,
per-Agent-Minuten-Quota In-Memory, Metering; Attribution via
`turnContext.currentAgentSlug()` zur Call-Zeit, VOR dem ersten yield
gecaptured — ALS überlebt Generator-yields nicht).

Erster Provider: `packages/transcription-adapter-openai/` (Plugin, provides
`transcription@1`, Vault-Key; `gpt-transcribe` Batch ungated,
`gpt-live-transcribe` hinter `TRANSCRIPTION_REALTIME_EXPERIMENTAL`).
Provider-Switch mit verifiziertem Rollback:
`/api/v1/admin/transcription-provider` (`src/routes/adminTranscriptionProvider.ts`,
schlankes Spiegelbild der Embedding-Route ohne Corpus/Gate) + web-ui-Panel
`/admin/transcription-provider` (Consent-Surface: „Roh-Audio verlässt die
Installation", i18n en+de).

Workstream I: Native-Tool `transcribe_recording`
(`packages/harness-orchestrator/src/tools/transcribeRecordingTool.ts`,
Registrierung in `plugin.ts` mit late-bound Service-Resolve). Ingestiert
Aufnahmen in dieselbe Artefakt-Substanz wie Live-Chat: ein `SessionLogEntry`
pro Utterance (additive Felder `speaker?`/`time?`; `TurnIngest.speaker` in
beiden KG-Backends), Markdown-Transkript + KG-Turns + Briefing. Transkript
gilt als untrusted Input und läuft als Tool-Result durch die bestehenden
Privacy-Choke-Points. Tests: `test/transcribeRecordingTool.test.ts`,
`test/sessionLoggerSpeaker.test.ts`, `test/adminTranscriptionProviderRoute.test.ts`,
`packages/plugin-api/test/transcriptionGuardrails.test.ts`, Adapter-Suite in
`packages/transcription-adapter-openai/test/`.

Welle 5 (#1974/#1981/#1984): Web Search und der OpenAI-Transkriptions-Adapter
exportieren `verifyConnection` (Probe: eine Mini-Suche bzw. `GET /v1/models`;
401/Auth-403 ⇒ `rejected`) und melden einen fehlenden Key per `ctx.status` als
`needs_action` „Nicht konfiguriert“. Der Kernel publiziert
`transcriptionProviderState@1` (`ready` / `not_configured` / `not_installed`,
`adminTranscriptionProvider.ts`), damit `transcribe_recording` „nicht installiert“
von „nicht konfiguriert“ trennt; die Orchestrator-Manifest-`optional_requires`
nennt es. Ein Rollback ohne vorherigen Provider sagt das und liefert
`details.previousProviderId: null`. Die OpenAI-Adapter (Transkription,
Embeddings) deklarieren `api.openai.com` + `$config.allowed_hosts` und lehnen
eine Base-URL auf einem anderen Host beim Aktivieren ab (ADR-0200).

### Laufende Agenten-Diskussionen: Sicht und Stopp für Operatoren (#2067)

> **Ersetzt die Facilitation-Admin-Lens (#330 Runde 4).** Die Lens, ihre
> Routen (`/api/v1/operator/conductors/facilitations…`), `facilitationAdmin.ts`
> und das `FacilitationsPanel` samt Details-Modal sind entfernt. Native
> Facilitations sind Prozesse des Engine-Plugins und erscheinen als
> Execution-Scopes; was die Lens darüber hinaus zeigte (Goal/DoD, Runden,
> Verdict-Tabelle, Initiator-Rolle, Roster) gehörte zum alten Plugin-Pfad und
> hat keinen Nachfolger im Kernel.

Ephemere Workflows sind bewusst aus der Library gefiltert. Damit ein
Operator von Agenten selbst gestartete Runs (heute: Diskussionen) sieht und
beenden kann, hängen sie am Abschnitt „Laufende Prozesse“ der Agenten-Seite:

- **`GET /api/v1/operator/execution`** liefert zusätzlich `discussions[]`
  (jeder nicht gereapte ephemere Workflow: `workflow_id`, `slug`,
  `opened_by` = `created_by_agent`, `participants` und `topic` aus dem
  Run-Context, `conversation` aus der Attachment-Zeile mit Fallback auf den
  Run-Context, `status`, `started_at`, `stop_requested_at`, `expires_at`,
  `incomplete`) und `discussions_failed`. Schlägt nur die
  Diskussions-Abfrage fehl, bleiben Scopes und Kill-Switches sichtbar und
  `discussions_failed` ist `true` (nie „keine“). Ein Lookup-Fehler pro Zeile
  ⇒ `incomplete: true` + Log (weniger zeigen ja, erfinden nie). Ein Run, der
  keine Diskussion ist, erscheint ohne Thema und ohne Beteiligte.
- **`POST /api/v1/operator/execution/discussions/:workflowId/stop`** cancelt
  die aktiven Runs (#759-Semantik) und entsorgt den Workflow über denselben
  Pfad wie der Reaper (`disposeEphemeralWorkflow` in `src/conductor/index.ts`;
  Binding und Konversations-Reservierung gehen mit). Schlägt EIN Cancel
  fehl, wird nichts entsorgt (502 `execution.discussion_stop_failed`):
  `reaped_at` auf einem lebenden Run würde ihn aus genau dieser Liste
  verstecken. Unbekannt oder nicht ephemer ⇒ 404
  `execution.unknown_discussion`; Conductor noch nicht verdrahtet ⇒ 503.
  Jeder erfolgreiche Stopp landet als `conductor.discussion_stop` im
  admin_audit.
- **`POST /api/v1/operator/execution/kill-switches`** `{ level, agent_slug?,
  process_id?, reason? }`: `level: agent` braucht `agent_slug` (fehlt er ⇒ 400
  `execution.invalid`), `level: process` braucht `process_id`. Fehlt bei
  `process` der `agent_slug`, nimmt der Kernel den Agenten aus den
  Execution-Scopes des Prozesses (`ExecutionScopeStore.agentsOfProcess`).
  Kein Scope mit dieser Prozess-Id ⇒ 404 `execution.unknown_process`; dieselbe
  Prozess-Id bei mehreren Agenten (zwei Plugins) ⇒ 400
  `execution.ambiguous_process` mit den Slugs; unbekannter `agent_slug` ⇒ 404
  `execution.unknown_agent`.
- **Kein Kill-Switch:** Diskussionen halten keinen Execution-Scope. Die
  Kill-Switches (Instanz, Agent, Prozess) erreichen sie nicht; ihr Stopp ist
  endgültig und nicht fortsetzbar.

**Eine Freigabe auf jedem Weg (ADR-0018).** `ConductorDiscussionService.start`
prüft selbst, für den Start aus dem Chat und für
`POST /api/v1/operator/conductors/discussions` gleich: das Peer-Gate jedes
Teilnehmers (#1018) und die gegenseitigen Konsultations-Grants jedes Paars
(`ConsultationStore.hasMutualGrants`, dieselbe Funktion wie `consult`). Ein
fehlgeschlagener Lookup lehnt ab. Die Operator-Route antwortet dann 403
`conductor.discussion_not_granted` (`agentA`, `agentB`) bzw. 403
`conductor.discussion_peer_disabled` (`agentSlug`). Der Run-Context einer
Diskussion trägt `authorization: 'mutual_consultation_grants'`; damit prüft
`RealStepEffects.runAgentStep` vor jedem Beitrag die Grants des Sprechers
gegen alle anderen Teilnehmer, bevor der Agent arbeitet, und
`ConductorSayService.say` noch einmal vor dem Posten (`not_granted`). Fehlt
eine Freigabe, wirft der Schritt und der Run endet; Binding und Reservierung
räumt der normale Run-Ende-Pfad weg. Ein Workflow, der nur zufällig einen
`participants`-Schlüssel hat, wird nicht geprüft. Tests:
`test/conductorDiscussionGrants.test.ts`.

Modul: `src/conductor/discussionAdmin.ts` (`ConductorDiscussionAdmin`, über
`ConductorWiring.discussionAdmin` an die Operator-Routen gereicht, die früher
gemountet werden und deshalb über eine Ref lesen). Web-UI:
`web-ui/app/operator/agents/_components/RunningDiscussions.tsx` innerhalb von
`ExecutionControl.tsx`; der Stopp fragt in der Zeile nach, ohne Dialog. Tests:
`test/conductorDiscussionAdmin.test.ts`, `test/executionKernelSeams.test.ts`,
`ExecutionControl.test.tsx`.

### Timer-Steps + DoD-Loops + conversationSend (#330 C3)

> **Teilweise abgelöst (#2043).** Das Pattern `facilitation.json` ist
> entfernt, `conversationSend` postet nur noch als eigene Identität des Agents
> (Berechtigung: Message-Subscription). Timer-Steps und DoD-Loops des
> Conductors bleiben. Der Text unten beschreibt den früheren Stand.

Neuer Step-Kind **`timer`** (`conductor-core` types/schema/validate;
Executor parkt via Await-Maschinerie mit `principal_kind='timer'`, Migration
`0011`): Deadline-Poll → `expireAwait` → On-Expiry-Fallback — derselbe
Mechanismus wie Human-Deadlines. Guarded Cycles durch einen Timer sind
validate-grün (unguarded bleibt Fehler); Loop-Budget deterministisch über
`ctx.stepAttempts[stepId]` (Executor bumpt bei jedem Step-Entry; Guard z.B.
`lt ctx.stepAttempts.moderate 24`) plus Ephemeral-TTL plus MAX_STEPS.
Agent-Steps liefern strukturierte Verdicts: letzter ```json-Fence der
Antwort → `stepResult.data` (`extractFencedJson` in realStepEffects,
tolerant + size-capped). Pattern `facilitation` ist **v4** (Assess-Tick
PT1H, max 24 Runden, DoD-met → confirm, exhausted → abort-report);
Pattern `discussion` ist **v3**.
`conductorEphemeralRuns.poke(runId)` feuert den offenen Timer-Await sofort.
Ein Timer-Await ist **kein** Human-Await: `listWaiting` (Operator-Inbox,
`GET /awaits/pending`) filtert `principal_kind = 'timer'` heraus (#1712) — die
Zeile hat keinen Holder, also konnte `POST /awaits/:id/respond` darauf nur mit
403 `conductor.await_forbidden` antworten. Auf den Tick wirkt allein der
Deadline-Poll (`listDue`). Gefiltert wird auf den Principal, nicht auf den
`timer`-Channel: was die Zeile disqualifiziert, ist niemand zum Fragen.
**Preis der Filterung:** Der geparkte Lauf ist danach nur noch über „Verlauf"
pro Workflow zu sehen (Status `waiting`), und dort OHNE Deadline — `deadlineAt`
wird in der Web-UI an genau einer Stelle gerendert, in der Inbox-Zeile
(`web-ui/app/conductor/page.tsx`), die ein Timer jetzt nicht mehr erreicht. Die
im Issue alternativ vorgeschlagene read-only-Zeile („läuft bis …") ist damit
nicht gebaut; wer die Deadline im Operator-Blick braucht, baut sie in die
Run-Liste, nicht in die Inbox.
Neuer Service **`conversationSend`** (deny-by-default; SDK-Seam
`registerConversationSendProvider`, Kernel `src/channels/
conversationSend{Registry,Service}.ts`, plugin-api 1.8.0) — Gruppen-Nudges,
Gegenstück zu targetedSend. Tests: `test/conductorTimerStep.test.ts`,
`test/conversationSendService.test.ts`.

### Runtime-Readiness-Cause + Embedding-Status (Beta-Runde 4, #1000 / #1003)

Zwei kleine API-Ergänzungen, damit Dashboard und Readiness-Banner dieselbe
Wahrheit lesen (OM-74/75/78/84):

- **`cause` auf dem `multi_orchestrator_unavailable`-503 von
  `GET /api/v1/operator/agents`.** Werte: `no_llm_access` (kein Key, kein
  OAuth, kein CLI-Login bei irgendeinem Provider), `no_assignment` (ein Zugang
  existiert, aber der Provider, dem der Orchestrator per `llm_provider`
  zugeordnet ist, hat keinen), `unknown` (Zugang und Zuordnung passen; Runtime
  aus anderem Grund down, z. B. DATABASE_URL, Boot). Berechnung in
  `src/platform/pluginLlmReadiness.ts` (`computeRuntimeReadinessCause` pur,
  `resolveRuntimeReadinessCause` mit denselben Credential-Verdicts wie die
  Providers-Admin, ohne Netz-Probe; `memoizeRuntimeReadinessCause` teilt ein
  Verdict 8 s zwischen parallelen Aufrufern). Router-Dep `getReadinessCause`
  in `routes/operatorAgents.ts` ist optional; ohne sie bleibt das 503-Payload
  unverändert, ein Reject degradiert zu `unknown`. Wiring-Pin in
  `test/operatorAgentsRouter.test.ts`.
- **Orchestrator-Seite im Erststart (2026-10-05).** `web-ui/app/operator/agents/page.tsx`
  liest Agents und Channels per `Promise.allSettled`. Das strukturierte 503 der
  Agents-Route wird über `runtimeUnavailableCause` (`_lib/runtimeReadiness.ts`,
  derselbe Klassifizierer wie Dashboard-Schritt 1 und Banner) zur Ursache und
  rendert `OrchestratorSetupState` mit Link auf `/admin/providers`; das
  Channels-503 (ohne `cause`) folgt diesem Urteil nur, wenn die Agents-Route
  ebenfalls strukturiert 503 meldet. Jeder andere Fehler (Transport, 500,
  503 ohne Marker) bleibt eine Fehlermeldung mit Katalogtext und technischem
  Detail darunter. Tests: `web-ui/app/operator/agents/__tests__/page.test.tsx`.
- **`GET /api/v1/admin/embedding-provider/status`** (auth wie der Rest des
  Routers): `{ capabilityPublished, activeProviderId, activeModel,
  installedProviderIds }` aus der Registry allein. Das bestehende `GET /`
  zählt den Korpus pro Vektorspalte und ist für eine Karte, die bei jedem
  Dashboard-Load rendert, zu teuer. Konsument: `web-ui/app/page.tsx`
  (Health-Karte „Gedächtnis / Embeddings“, Onboarding-Hinweis). Tests:
  `test/runtimeReadinessCause.test.ts`, `test/adminEmbeddingProviderRoute.test.ts`.

### Gedächtnis-Funktionen auf dem Abo-Weg (Beta-Runde 5, OM-102)

Faktenextraktion, Themenerkennung und der Scratch-Promotion-Reaper hingen am
Config-Key `anthropic_api_key` von `@idaria/orchestrator-extras` statt am
LLM-Provider, der dem Orchestrator zugewiesen ist. Auf einer reinen
Abo-Installation (`llm_provider: claude-cli`, kein Anthropic-Key) blieben alle
drei aus, und das Dashboard sprach nur über Embeddings — meldete also „OK“,
während die halbe Gedächtnis-Pipeline still lag.

**Provider-Kandidatenkette** (`packages/harness-orchestrator-extras/src/llmProviderResolution.ts`,
verdrahtet in dessen `plugin.ts`). Kandidaten in Absichts-Reihenfolge, der
erste, der sich bauen lässt, gewinnt:

1. explizites `llm_provider` auf **diesem** Plugin — der Operator fragt direkt;
2. `anthropic`, **aber nur** wenn der Key im eigenen Vault-Scope liegt
   (`ownScopeAnthropic`). Ohne diese Stufe würde eine Installation, die einen
   Key bezahlt, stillschweigend auf das persönliche Abo-Kontingent migrieren —
   eine Kosten-/Quota-Änderung, die ein Bugfix nicht nebenbei machen darf;
3. die Zuordnung des **Orchestrators**, gelesen über den Kernel-Service
   `installedPluginConfigReader`. Dieses Plugin aktiviert **vor** dem
   Orchestrator (der `contextRetriever@^1` + `factExtractor@^1` `requires:`),
   deshalb ist der Config-Reader der einzige Weg — ein Service des
   Orchestrators wäre zur Aktivierungszeit noch nicht da. Das ist die Stufe,
   die den Abo-Fall repariert;
4. `anthropic` als historischer Default.

Credential-Quelle (seit ADR-0215, #2240): nur der Kernel-Pool
`llmProviderPool` (liest den Kernel-Scope `@idaria/orchestrator`, teilt dessen
Circuit-Breaker); der eigene Vault-Scope zählt nur auf einem Host ohne Pool
(Legacy, Unit-Tests). Stufe 2 fragt entsprechend, ob der Kernel-Scope einen
Anthropic-Key hat. Der `llmProviderCatalog` wird durchgereicht — ohne ihn
löst `claude-cli` auf das Default-Wire-Format `openai-compatible` auf und
scheitert an der fehlenden `baseURL`; Wire-Format und `requiresApiKey: false`
stehen nur im Katalog-Descriptor. Eine werfende Quelle wird geloggt und
übersprungen, nicht durchgereicht. Modell-Refs laufen durch
`coerceModelToProvider` (Default still, ein explizit gesetztes
`fact_extractor_model` laut). Alle drei Aufrufer nutzen ein reines
`complete()` ohne `tools` und bleiben damit im Rahmen des Shape-2-Adapters,
der nur Completions und forced single-tool structured output kann.

**Capability + Manifest.** Das Plugin published zusätzlich
`memoryFeatureStatus@1` (Service-Key `memoryFeatureStatus`, Kontrakt in
`src/memoryFeatureStatus.ts`) und deklariert
`optional_requires: ["llmProviderCatalog@1", "llmProviderPool@1",
"installedPluginConfigReader@1"]`. `optional_requires` ist der dokumentierte
Retirement-Pfad des Service-Grant-Gates (`src/platform/pluginServiceGrants.ts`)
— es gewährt `get`/`getOptional`, ohne eine Aktivierungskante zu erzeugen, was
hier zwingend ist: der Orchestrator muss downstream bleiben. Alle drei Services
stellt der Kernel beim Boot bereit, vor jeder Plugin-Aktivierung, deshalb ist
das eager `getOptional` in `activate()` zulässig.

**Neuzuweisung des Orchestrator-Providers (#1076).** Die Kette wird bewusst
**einmal je `activate()`** aufgelöst. Ändert sich das `llm_provider` des
Orchestrators, baut die Zuweisungsseite extras neu — die Lehre aus #989: eine
capability-relevante Änderung ist ein Rebuild, kein Update. Die Kante steht als
Daten im Kernel: `inheritsProviderFrom: '@idaria/orchestrator'` am extras-Eintrag
von `LLM_PLUGINS` (`src/platform/pluginLlmReadiness.ts`), gespiegelt durch die
exportierte Konstante `INHERITS_PROVIDER_FROM_PLUGIN_ID` im extras-Paket (ein
Drift-Test hält beide gleich). `reactivateAfterProviderWrite`
(`src/platform/providerDependents.ts`) baut bei einer **effektiven**
Provider-Änderung (vorher `?? 'anthropic'` gegen nachher; unset → explizit
`anthropic` zählt nicht) zuerst jedes installierte abhängige Plugin neu, dann das
Plugin selbst. #1891: Ein Config- oder Secret-Write an ein **Provider-Plugin**
(Manifest mit `llm_provider`-Block, z. B. `anthropic_base_url` von
`@idaria/plugin-llm-anthropic`) zählt als Provider-Änderung für alle
LLM-Plugins, die auf seiner Provider-Id laufen können
(`llmPluginsUsingProvider`): erst das Provider-Plugin (es registriert den
Deskriptor neu), dann in `rebuildOrder` die Agentenlaufzeit (immer, eine
Modell-Policy kann den Provider pinnen), der Verifier nur bei passendem
`llm_provider` (Default `anthropic`), extras bei passendem eigenem oder
geerbtem Provider oder `anthropic`. Bleibt das Provider-Plugin selbst `errored`,
wird nichts darauf neu gebaut und die Antwort ist
`runtime.dependent_rebuild_failed` mit `dependentId` = Provider-Plugin,
`primaryApplied: false`; ein Plugin, das nicht wieder hochkommt, kommt ebenso
zurück. Die Reihenfolge ist tragend: der Orchestrator greift
`factExtractor`, `contextRetriever` und `sessionBriefing` von extras eager in
seinem eigenen `activate()` ab, und ein Teardown von extras kaskadiert nicht
(`toolPluginRuntime.deactivate` ruft nur `disposeBySource`). Extras erst danach
neu zu bauen, ließe die Chat-Turn-Faktenextraktion auf der alten Instanz. Scheitert
ein abhängiges Plugin, wird der Orchestrator trotzdem neu gebaut und danach eine
`ProviderDependentRebuildError` (mit `dependentId`, `primaryApplied` und
dem `last_activation_error` im Text) geworfen. `primaryApplied` ist nur `true`,
wenn der Orchestrator selbst wieder hochkam; lässt auch sein eigener Rebuild
ihn `errored` zurück (dieselbe Registry-Prüfung wie bei den Abhängigen), ist es
`false`, und der Text behauptet nicht, dass er läuft. Sonst steht „runs on its
new provider“ nur bei einer effektiven Änderung, ansonsten „rebuilt on its
unchanged provider“. Die Routen antworten mit eigenem Code,
`providers.dependent_rebuild_failed` bzw. `runtime.dependent_rebuild_failed`
(beide PATCH-Routen), und legen `dependentId` + `primaryApplied` mit auf den
Envelope; beide Codes haben en/de-Copy im ErrorHelp-Katalog. Die Config ist in
beiden Fällen persistiert, deshalb übernimmt das `ProvidersPanel` bei diesem
Code den neuen Provider in die Zeile, statt das kontrollierte Select auf den
alten zurückspringen zu lassen, und zeigt einen „Erneut versuchen“-Button, der
dieselbe Zuordnung noch einmal schickt; ein erneutes Auswählen der schon
gewählten Option löst kein Change-Event aus. `autoAssignSubscriptionCli` zählt
ein Plugin mit `primaryApplied: true` als `assigned`. Kommt kein abhängiges
Plugin zu Fall, liefert `reactivateAfterProviderWrite` das `primaryFailure`
des Plugins selbst zurück; `applyProviderAssignment` antwortet dann mit
`providers.rebuild_failed` (`primaryApplied: false`) statt `ok`, weil die
Providers-Antwort keinen Status trägt (die Runtime-PATCH-Routen liefern den
Status im `updated`-Objekt und bleiben unverändert). Das `ProvidersPanel`
behandelt den Code wie `dependent_rebuild_failed` (Zeile übernimmt den neuen
Provider, Retry) und zeigt dessen Copy auch für ein
`dependent_rebuild_failed` mit `primaryApplied: false`. „Gescheitert“ heißt: `reactivate` wirft **oder**
hinterlässt das Plugin als `errored` in der Registry. Letzteres ist der
Produktionsfall, denn `installService.reactivate` wirft bei einem
Aktivierungsfehler nie, sondern ruft `markActivationFailed`, setzt `errored` und
kehrt zurück; ein erfolgreicher Rebuild hebt `errored` über
`clearActivationError` wieder auf. Seit #1452 ist dieses Paar nicht mehr pro
Aufrufstelle kopiert, sondern lebt als `recordActivationFailure` /
`recordActivationSuccess` in `plugins/installedRegistry.ts`; benutzt wird es
von `installService.completeInstall`, `installService.reactivate`, dem
Upload-Seam (`PackageUploadService.ingest` → `onPackageReady`) und
`channelRegistry.activate`. Seit #1462 re-aktiviert `installService.reactivate`
danach alle installierten `depends_on`-Abhängigen (`reactivateDependents`,
transitiv, Eltern zuerst, unabhängig vom Status), und der Upload-Seam ruft
dasselbe über `onDependentsStale`, nachdem er das Urteil des Elternteils
gebucht hat — ein Agent hält sonst den Client, den er in seinem eigenen
`activate()` geholt hat. Seit #1860 fragt `reactivateOne` vorher
`reactivationBlocker` (Host: `serviceRegistry.shadowedServicesOf`): Hält ein
anderes Plugin einen `replace` über einen `provide` des Plugins (heute
orchestrator-extras um `knowledgeGraph`), wird nichts abgebaut, der Status
bleibt `active`, und `restartPending` meldet der Setup-Route
`activation.restart_pending: true` — die neuen Werte greifen beim nächsten
Start. Ein Hot-Restart scheiterte dort an „duplicate provider“ und hinterließ
`errored`; `retryErroredPlugins` setzt diesen prozesslokalen Fehler beim Boot
jetzt zurück. `recordActivationFailure` gibt die vorhandene
`unresolved_requires`-Liste weiter, weil ein weggelassenes Argument sie löscht
und `bootstrap.retryErroredPlugins` genau diese Liste braucht, um ein Plugin
nach dem Nachinstallieren des Providers automatisch zurückzusetzen. Der
Upload-Seam entscheidet über `shouldReactivate` selbst, ob reaktiviert wird
(`active`, oder `errored` unterhalb von `CIRCUIT_BREAKER_THRESHOLD`; `inactive`,
geblockt/gelatcht und nicht installiert nicht) — ein zweites Gate im Host-Hook
würde die Erfolgsbuchung dort zur Lüge machen. Wer `onPackageReady` erweitert,
muss deshalb werfen statt früh zurückzukehren, wenn nicht wirklich aktiviert
wurde; der Channel- und der Agent-Zweig prüfen dafür `isActive` bzw. den
`DomainTool`-Rückgabewert nach. Ein erneutes Speichern **desselben**
Providers (der Retry-Button nach der Fehlermeldung) ist keine effektive
Änderung, baut aber jedes abhängige Plugin neu, das noch `errored` ist
(`providerWritten` im Helper, gesetzt, sobald der Write `llm_provider` enthält);
sonst hätte der Retry nur den Orchestrator neu gebaut und `ok` gemeldet, während
extras weiter ausfällt. Alle Schreibpfade für
`llm_provider` laufen durch den Helper: `POST /api/v1/admin/providers/assignment`
bzw. `applyProviderAssignment`, `PATCH /api/v1/admin/runtime/installed/:id/config`
und der Config-Zweig von `PATCH …/secrets` (`applySetupValues`). Der
Abo-Hand-off `autoAssignSubscriptionCli` bearbeitet Plugins mit Abhängigen
**zuletzt** (heute nur der Orchestrator; Reihenfolge damit Verifier, extras,
Orchestrator), damit der letzte Rebuild extras
mit dessen finaler Konfiguration einfängt; `LLM_PLUGINS` selbst bleibt
unsortiert, weil es auch die UI-Liste ordnet.

Der Orchestrator deklariert `llmProviderCatalog@1` und
`installedPluginConfigReader@1` seit #1076 ebenfalls unter `optional_requires`
und liest beide per `getOptional`; die beiden Zeilen sind aus seinem Eintrag in
`BUNDLED_LEGACY_SERVICE_GRANTS_2026_08_20` entfernt (19 → 17 Namen).

**`memoryFeatures` auf `GET /api/v1/admin/embedding-provider/status`.** Neben
den vier bestehenden Feldern:

```
memoryFeatures: {
  factExtractor: 'active' | 'disabled',
  topicDetector: 'active' | 'disabled',
  scratchReaper: 'active' | 'disabled',
  providerId?: string,                       // aufgelöster Provider
  reasons?: { <feature>: <reason-code> },    // nur für disabled-Features
  detail?: string                            // englische Diagnose, sekundär
}
```

Reason-Codes (geschlossenes Enum): `no_llm_provider`, `no_embedding_provider`,
`no_graph_pool`, `disabled_by_config`, `plugin_inactive`, `no_batch_job_registry`
(seit orchestrator-extras 0.2.0 hat der Reaper kein eigenes Intervall mehr,
sondern läuft als Batch-Job über die Trigger des Kernels, siehe §3 „Agent-eigene
Trigger“; ohne `batchJobRegistry@1` bleibt er aus). Geschlossen, weil die
UI je Code eine Übersetzung führt — Backend-Englisch darf nie der primäre
deutsche Satz werden (`web-ui/CLAUDE.md`); Freitext reist ausschließlich in
`detail`. Die Ursache steht **pro Feature**, weil die drei aus verschiedenen
Gründen ausfallen: ein In-Memory-Graph legt nur den Reaper still, ein fehlender
Embedding-Anbieter nur die Themenerkennung. Publiziert das Plugin nichts,
antwortet die Route mit dreimal `plugin_inactive`.

Auf der Dashboard-Karte färbt **nur** `no_llm_provider` den Status auf WARN —
ein bewusst abgeschalteter Reaper (`disabled_by_config`) oder ein
In-Memory-Graph (`no_graph_pool`) sind normale Zustände; sie als Warnung zu
rendern hätte OM-84s falsches OK nur gegen ein ebenso nutzloses falsches WARN
getauscht. Tests: `test/orchestratorExtrasProviderResolution.test.ts`,
`test/adminEmbeddingProviderRoute.test.ts`, `web-ui/app/__tests__/page.test.tsx`.

### Provider-Pool-Invalidierung bei Credential-Änderung (#1080)

**Ein Kernel-Pool für die Systemmodule (#2240, ADR-0215).** Orchestrator,
Verifier und orchestrator-extras bauen ihre Provider nur noch aus dem
Kernel-`llmProviderPool` (`optional_requires: llmProviderPool@1`); Provider-API-Keys
liegen in einem Vault-Scope, `KERNEL_PROVIDER_CREDENTIAL_SCOPE`
(`src/platform/kernelProviderCredentials.ts`, Id weiter `@idaria/orchestrator`).
Der LLM-Zugang schreibt nur dorthin und baut alle installierten LLM-Plugins neu
(`llmPluginsToRebuild`). `consolidateProviderCredentials` läuft bei jedem Boot nach
`runLegacyBootstrap` und vor der ersten Plugin-Aktivierung: Kopien in den Scopes
von Verifier und extras werden pro Key-Name gelöscht (gleich dem Kernel-Key) oder
als `superseded:<key>` (bei Kollision `#<n>`) beiseitegelegt — auch wenn der
Kernel-Scope keinen Key hat: ein nur im Modul vorhandener Key wird bewusst nicht
in den Kernel-Scope befördert (ADR-0084, Log verweist auf LLM-Zugang). Revoke im
LLM-Zugang und der Provider-Purge beim Uninstall löschen auch die
`superseded:`-Kopien. Ein Provider-API-Key an die
Scopes von Verifier/extras über den Plugin-Editor wird mit
`400 runtime.provider_key_in_kernel_scope` abgelehnt; beide Manifeste haben kein
`anthropic_api_key`-Feld mehr (Versionen verifier 0.2.0, extras 0.3.0). Ein
Provider-Key über den Secret-Editor des Orchestrators (Kernel-Scope) baut wie der
LLM-Zugang alle installierten LLM-Plugins neu (`kernelCredentialWritten`). Der Verifier lehnt `claude-cli` vor dem Pool ab.

Der Kernel-`llmProviderPool` memoisiert pro Provider-Id, auch ein negatives
„kein Key". Deshalb hängt er an einem kernel-internen Write-Observer der
konkreten Vaults (`FileSecretVault.onWrite` / `InMemorySecretVault.onWrite`,
Typen in `src/secrets/vaultWriteEvents.ts`, bewusst **nicht** auf dem
`SecretVault`-Interface). Der Listener
(`src/platform/providerPoolInvalidation.ts`) reagiert nur auf den Scope
`@idaria/orchestrator`:

- `provider:<id>/api_key` und das Legacy-`anthropic_api_key` →
  `invalidate(id)` + `health.markHealthy(id)`, denn ein neuer Key ist ein
  neues Credential und erbt keinen Breaker-Cooldown.
- `provider:<id>/oauth_access_token` → nur `invalidate(id)`, weil die
  stündliche Rotation dasselbe Credential ist.
- `verified_at` und die übrigen OAuth-Leaves werden ignoriert.
- `purge` → `invalidateAll()` plus alle Breaker zurück.

Der Listener läuft, bevor der Write-Promise settled, also vor jedem
Reactivate, egal über welchen Pfad geschrieben wurde. Zusätzlich invalidieren
`registerProviderFromPlugin`/`unregisterProviderFromPlugin` die Id, weil der
Descriptor `keyless`/`oauth`/`baseURL`/Wire-Format bestimmt. Der Pool wird
dafür vor der Provider-Plugin-Boot-Schleife erzeugt.

Der geteilte `anthropicClient`/`llm` läuft über
`src/platform/sharedAnthropicClientRefresher.ts` (serialisiert, getriggert von
`reactivateAgent` **und** einem Vault-Listener). Ein entfernter Vault-Key fällt
auf `ANTHROPIC_API_KEY` zurück, sonst auf einen unauthentifizierten
`''`-Client. Auf Installationen, deren Vault-Key beim ersten Boot aus
`ANTHROPIC_API_KEY` geseedet wurde (`src/plugins/bootstrap.ts`), ist das
derselbe Key: Host-Consumer (Plan-Runner-Gate, Teams, Builder) nutzen ihn nach
dem Löschen weiter, nur der Orchestrator verweigert. Bereits gebaute
dynamische Sub-Agenten behalten ihren Provider bis zum nächsten Rebuild — siehe
§13 „Dynamische Sub-Agenten übernehmen Key-Änderungen erst nach Rebuild".

### Reasoning-Blöcke im Tool-Loop: `ReasoningPart` (#1207)

`ContentPart` in `@idaria/llm-provider-api` hat ein fünftes Mitglied:
`ReasoningPart { type: 'reasoning', provider: ProviderId, raw: unknown }`
(Contract 1.4.0, additiv). Es ist **opak** — niemand liest `raw`, niemand
editiert oder sortiert es um.

Hintergrund: auf den Modellen, auf die `class:frontier` auflöst
(`claude-opus-5-5`, `claude-fable-5-1`), ist Thinking **immer an**, und die
kurzen Notizen zwischen zwei Tool-Calls kommen als `thinking`-Blöcke. Die
Signatur eines solchen Blocks ist an das Modell **und** an den
Conversation-Prefix gebunden, der ihn erzeugt hat. Vorher verwarf der Adapter
die Blöcke, und der Seam mappte sie auf leeren Text — jede Tool-Loop-Iteration
schickte den Assistant-Turn also ohne sein Reasoning zurück.

Regeln, die daraus folgen:

- **Der erzeugende Adapter schickt `raw` byte-identisch zurück**, jeder andere
  filtert es über `provider` weg. Beide Richtungen sind gefiltert: der Adapter
  in `toAnthropicMessages`, der Seam in `fromLlmResponse`. Ein fremdes `raw`
  ist kein Anthropic-Block und darf nie in `messages` landen.
- **Wer einen Turn mitten im Loop umschreibt, verliert das Reasoning.** Sobald
  ein Request Blöcke replayt, setzt der Adapter
  `thinking.block_binding.prefix_mismatch_behavior: 'drop_block'` zusammen mit
  dem Beta-Header `thinking-binding-controls-2026-08-01` (ohne Header ist das
  Feld ein 400). Prefix-Edits führen damit zu einem **Drop statt zu einem
  Fehler** — der Turn läuft weiter, aber ohne das Reasoning ab der ersten
  geänderten Stelle. Der Finalize-Pass editiert `system` bzw. `tools` noch
  mitten im Turn (eigenes Issue). `LocalSubAgent` hält `system` über den
  ganzen Lauf fest: die Abschluss-Notiz (Repeat-Failure / letzte Iteration)
  hängt als Text-Block am neuesten, noch nicht gesendeten User-Turn, hinter
  dessen `tool_result`-Blöcken (#1212). Jeder Drop steht als
  `input_transformations`-Eintrag im Adapter-Log (`prefix_binding_mismatch` =
  wir editieren noch, `model_binding_mismatch` = Provider-Fallback, erwartet).
- **Nur der In-Turn-Loop braucht die Blöcke.** `maskPriorTurnsForWire`
  replayt frühere Turns als reinen Text, es überschreitet also kein Block eine
  Turn-Grenze.
- `fromContentPart` (Response → Anthropic-Block) endet in einem
  `never`-Guard: ein sechstes `ContentPart`-Mitglied bricht den **Build**,
  statt still zu leerem Text zu werden. Nur der eingehende Mapper
  (Vendor-Block → neutral) bleibt absichtlich tolerant.

### Embedding-Provider-Reaktivierung (Beta-Runde 5, OM-97/98/99)

**`POST /api/v1/admin/embedding-provider/reactivate`** (Auth wie der Rest des
Routers, kein Body). Beendet drei Sackgassen, die zusammen die Normalform einer
Subscription-Installation sind: der keylose Adapter aktivierte vor dem
Weights-Download und publizierte nichts; die Vektorspalten sind 768 breit und
**leer**, während das Modell 384d liefert, und der einzige Pfad, der eine
Spaltenbreite ändern durfte, war ein operator-bestätigter Provider-**Switch** —
den #1053 unmöglich macht, weil es nach dem Boot keinen zweiten Provider mehr
gibt, zu dem man wechseln könnte.

Ablauf: aktiven Provider `deactivate` → `activate` (dabei liest der Adapter die
Weights neu), dann Gate-Re-Evaluierung mit `allowEmptyColumnMigration: true`
und `allowDestructiveMigration: false`. **Diese Route zerstört nie etwas.**

| Code | HTTP | Wann |
|---|---|---|
| `embeddingProvider.corpus_not_empty` | 409 | Die Vektorspalten halten noch Embeddings. `details: { vectorsToDiscard, columnDimensions }`. Verweist auf `/switch` mit `confirmDiscardVectors` — den Pfad, der die Verwerfen-Bestätigung trägt. |
| `embeddingProvider.no_active_provider` | 409 | Kein `embeddingClient@1`-Provider aktiv — es gibt nichts zu reaktivieren. |
| `embeddingProvider.switch_in_progress` | 409 | `switchInFlight` — `/switch` und `/reactivate` teilen sich dieselbe Serialisierung. |
| `embeddingProvider.reactivate_failed` | 500 | `activate` warf nach erfolgreichem `deactivate`. Ein **zweiter** `activate`-Versuch läuft automatisch (analog zu `restorePrevious` im `/switch`-Pfad); `details.capabilityPublished` sagt, ob er den Provider zurückgeholt hat. Das Gate lief in keinem Fall — `details.gateReevaluated: false`. |
| `embeddingProvider.gate_reevaluation_failed` | 500 | Provider ist wieder live, aber die Gate-Re-Evaluierung warf. Der Graph läuft unter dem **vorherigen** Verdikt weiter. `details: { pluginId, capabilityPublished, gateReevaluated: false }`. |

Erfolgs-Response (200): `{ ok: true, reactivated, capabilityPublished,
gateReevaluated, gateWarning?, dedupThreshold }` plus das komplette
`GET /`-Snapshot. `dedupThreshold` ist `null`, solange nichts publiziert wird,
sonst `{ applied, value, previous, reason }` — der Adapter-eigene
`process_dedup_threshold` wird nur in die *Abwesenheit* eines Werts
geschrieben, nie über eine Operator-Entscheidung, und greift erst beim nächsten
Start des Knowledge-Graph-Plugins.

Zwei Ergänzungen im `GET /`-Snapshot: `capabilityGap`
(`no-active-provider` | `missing-credentials` | `missing-weights` |
`not-published`) sagt **warum** kein Client publiziert ist, statt jedem
Adapter „API-Key fehlt“ zu unterstellen; `widthCollision`
(`{ providerDimensions, columnDimensions, columnsEmpty }`) trennt die
Breitenkollision von der Capability-Lücke — sie verhindert die *Writes*, nicht
die Publikation. `columnsEmpty: null` heißt „nicht feststellbar“ und die UI
bietet den Rebuild dann **nicht** an.

Emptiness wird zweimal geprüft: hier für eine schnelle, spezifische Absage, und
noch einmal **innerhalb** des Advisory-Locks von `migrateVectorColumns`
(`requireEmpty`) — die Vorab-Prüfung liegt vor dem Lock, ein Backfill-Tick im
Fenster dazwischen würde sonst still verworfen. Ein nicht ermittelbarer Count
gilt an beiden Stellen als „nicht leer“ (fail closed).

Tests: `test/adminEmbeddingProviderReactivate.test.ts` (Route inkl.
Fehlerpfade), `test/embeddingColumnMigrationGuard.test.ts` (Gate-Hälfte:
Permission, Master-Switch `auto_migrate_vector_columns`, `requireEmpty`),
`web-ui/app/admin/embedding-provider/__tests__/page.test.tsx` (UI).

**Alle Verbraucher folgen live (#1815/#1817/#1855, ADR-0194).** orchestrator-extras
löst `embeddingClient@1` pro Aufruf auf (`liveEmbeddingClient.ts`: Recall,
Widerspruchs- und Duplikaterkennung, Themenerkennung); der `topicDetector` ist
publiziert, sobald ein LLM da ist, und antwortet ohne Anbieter mit
continue-default. `memoryFeatureStatus.topicDetector` wird beim Lesen berechnet.
Das KG-Gate prüft bei jedem Lesen von Client, Schreibfreigabe oder Epoche, ob die
Registry den freigegebenen Client noch publiziert; sonst Rückzug (Writes aus,
Epoche +1, Backfill gestoppt) und Neubewertung in place — Deinstallieren oder
Deaktivieren braucht also keinen Admin-Klick mehr. Der Kernel markiert ein
entsorgtes Modell-Service-Registrat (`embeddingClient`, `transcription`,
`decisionModel`) als zurückgezogen: Aufrufe über eine gehaltene Referenz werfen
`ModelServiceWithdrawnError`. Der Recall-Judge löst `class:fast` pro Aufruf auf,
solange `kg_recall_relevance_judge_model` leer ist. Tests:
`test/embeddingLiveRebind1815.test.ts`.

**Admin-UX und Schwellen-Provenienz (#1814/#1816/#1818/#1857).** `capabilityGap` kennt
zusätzlich `weights-ready-reactivate` (keyloser Adapter allein installiert, Gewichte
vollständig, nur Reaktivieren fehlt). `GET /` liefert `installableProviders` (Store-Anbieter,
nicht installiert) und `dedupThresholdProvenance` (`default` | `recommended` | `operator`).
Die empfohlene `process_dedup_threshold` trägt ihren Ursprung im kernel-synthetischen
KG-Config-Key `_process_dedup_threshold_recommended_by`
(`src/routes/embeddingDedupThreshold.ts`): `/reactivate` und `/switch` gleichen sie an den
neuen Anbieter an (`dedupThreshold` in beiden Responses, `reason` zusätzlich `cleared` und
`unchanged`), das Deinstallieren eines Anbieters entfernt den für ihn empfohlenen Wert
(`onUninstalled`). Ein Operator-Wert bleibt immer. `/health` zählt einen aktiven Adapter
ohne publizierten Client als „Embeddings aus“ (`buildKgHealth(…, embeddingClientPublished)`).
Kollisionstext von Store und Install-Endpoint: `describeProviderCollision`
(`capabilityResolver.ts`). Tests: `test/embeddingDedupThreshold.test.ts`,
`test/kgHealth.test.ts`, `test/adminEmbeddingProvider{Route,Reactivate}.test.ts`,
`test/storeProviderCollision.test.ts`, `web-ui/app/_lib/__tests__/providerAdminLink.test.ts`.

### Run-Trace- und Capture-Filter-Zähler: `GET /api/admin/run-trace` (#684 / #1082)

Die Run-Trace-Outcomes (#684) und die Zahl der vom Capture-Filter als
tail-only geschriebenen Turns sind Zähler, nicht nur Log-Zeilen. Das
Orchestrator-Plugin baut **eine** `RunTraceOutcomeStats`-Instanz, reicht sie
an jeden `SessionLogger` weiter (jeder Agent, Registry-Rebuilds,
`transcribe_recording`) und publiziert sie als Service `runTraceStats`
(`RUN_TRACE_STATS_SERVICE`). Der Admin-Router löst sie pro Request über die
Service-Registry auf.

- **Auth:** `Authorization: Bearer <ADMIN_TOKEN>`, wie
  `/api/admin/security/screening`. Der Router wird nur gemountet, wenn
  `ADMIN_TOKEN` gesetzt ist; ohne Token gibt es die Route nicht, mit falschem
  Token `401`. Nach zehn falschen Tokens von einer vom Proxy bestätigten
  Client-Adresse `429` mit `Retry-After`, auch für den richtigen Token
  (`routes/adminTokenThrottle.ts`, security-architecture §10zb). Gemountet **vor** dem `/api`-Session-Gate
  (`routes/adminTokenMount.ts`): nur Requests mit Bearer-Header werden dort
  beansprucht, jeder Aufruf wird vorher als `admin_token.use` auditiert
  (Audit-Schreibfehler → `503`).
- **Antwort (200):** `{ outcomes, droppedTotal, captureTailOnlyTurns }`.
  `outcomes` hat die fünf Zähler `recorded`, `no-graph-sink`,
  `transcript-failed`, `turn-ingest-failed`, `run-ingest-failed`;
  `droppedTotal` summiert alle außer `recorded`. `captureTailOnlyTurns` zählt
  Turns, keine Traces, und fließt bewusst **nicht** in `droppedTotal` ein: der
  Trace eines gefilterten Turns ist `recorded`.
- **`503 { error: 'run_trace_stats_unavailable' }`**, solange kein
  Orchestrator aktiv ist (kein LLM-Zugang, fehlende Kernel-Services,
  deaktiviert).
- **In-Memory, prozessweit:** kein Persistenz-Store. Die Zähler starten bei
  einem Neustart und bei jeder Reaktivierung des Orchestrator-Plugins (z. B.
  Provider-Wechsel) wieder bei null. Nicht auf `/health`, das keine
  Traffic-Zahlen trägt.

Tests: `test/adminRunTraceRoute.test.ts` (Route mit echtem Capture-Decorator
und `SessionLogger`), `test/runTraceStatsServicePublish.test.ts` (echtes
`activate()` gegen eine `ServiceRegistry`: publizierte Instanz = die des
Agent-Loggers, 503 vor Aktivierung und nach Deaktivierung),
`test/buildOrchestrator.test.ts` (jeder gebaute Agent teilt
`deps.runTraceStats`).

### Session-Verlängerung „Ich bin noch da“ (`POST /api/v1/auth/renew`, #965)

Die Admin-UI-Sitzung ist ein zustandsloses HS512-JWT mit 4h-Fenster
(`SESSION_WINDOW_S` in `auth/sessionCookie.ts`). Bisher war nach 4h
zwingend ein neuer Login fällig; die Warnkarte im `SessionWatcher` bot nur
„Jetzt neu anmelden“. Jetzt verlängert ein Klick auf „Ich bin noch da“ die
Sitzung ohne Navigation.

- **Claim `auth_time`** (`auth/sessionJwt.ts`): Zeitpunkt der
  *ursprünglichen* Anmeldung, überlebt jedes Re-Minting (anders als `iat`).
  `signSession` stempelt ihn beim Login; `verifySession` fällt bei alten
  Tokens ohne den Claim auf `iat` zurück.
- **Route** (`routes/authRenew.ts`, gemountet im Auth-Router). Reihenfolge,
  jeder Schritt fail-closed:
  1. `evaluateSessionToken` wie `requireAuth` (Cookie gültig, Whitelist,
     serverseitiger Widerruf): 401 `auth.missing` / `auth.invalid` /
     `auth.revoked`, 403 `auth.not_whitelisted`, 503 `auth.unavailable`
     (Widerrufs-Lookup fehlgeschlagen). Eine abgelaufene oder widerrufene
     Sitzung ist nicht verlängerbar, nur ersetzbar.
  2. Absolute Obergrenze: `now >= auth_time + cap` bzw. `exp` liegt schon auf
     der Grenze → 401 `auth.renew_expired`.
  3. Provider noch aktiv, `users`-Zeile vorhanden und `active`, und sie deckt
     die Sitzung noch (gleiche Zeile `uid`, gleiche `session_version` `sv`)
     → sonst 401 `auth.renew_denied`. Gilt für lokale und Entra-Zeilen.
  4. OIDC: `OidcProvider.revalidateSession` (Entra: Refresh-Token einlösen,
     `oid`/E-Mail/Whitelist prüfen, rotierten Token speichern). `denied` →
     401 `auth.renew_denied`, `unavailable` (Netz, 5xx, 429) → 502
     `auth.renew_idp_unavailable`. Ein OIDC-Provider ohne die Methode wird
     abgelehnt.
  5. Audit-Zeile `auth.session_renew` (`actor.id` = users-UUID, #775),
     **vor** dem Cookie: scheitert der Audit-Write, gibt es 500 und kein
     neues Cookie.
  6. Gleiche Claims neu signiert (`auth_time`, `sv`, `sid` werden
     übernommen; `uid` ist die Zeile, die Schritt 3 geprüft hat — dieselbe
     `id`, bei einem Alt-Token ohne `uid` erstmals gesetzt),
     `exp = min(now + 4h, auth_time + cap)`.
     Antwort `{ expires_at, server_now, renewable_until }`.
- Ohne `renewal`-Deps im `AuthDeps` (Test-Harnesses) antwortet `/renew` mit
  503 `auth.renew_unavailable`.
- **`GET /me`** liefert zusätzlich `renewable_until` (`auth_time + cap`,
  `null` ohne Renewal). Die UI zeigt damit im letzten Fenster vor der Grenze
  direkt „Neu anmelden“ statt eines Klicks, der sicher abgelehnt wird.
- **`POST /logout`** beendet die Sitzung serverseitig (siehe unten): ist das
  vorgelegte Cookie noch gültig, zählt es `users.session_version` hoch und
  beendet damit **alle** Sitzungen dieses Users auf allen Geräten; bei
  Entra-Sitzungen wird zusätzlich der Refresh-Token vergessen
  (`RefreshStore.forget`). Ein schon widerrufenes Cookie ändert serverseitig
  nichts (die Route ist öffentlich), es bekommt nur sein Cookie gelöscht.
  Lässt sich die Zeile nicht lesen oder schreiben, antwortet die Route 503
  `auth.logout_revocation_failed` und behält das Cookie, statt eine Abmeldung
  zu melden, die nicht stattfand. Das Menü der UI zeigt das mit einem Knopf
  zum Wiederholen. Ein erneuter Versuch nach Erholung des Stores widerruft
  wie gewohnt.
- **UI** (`web-ui/app/_components/SessionWatcher.tsx`, `renewSession()` in
  `_lib/api.ts`): Erfolg setzt die Phase von `warning` zurück auf `normal`
  und plant die Timer neu. Ein Heartbeat, der vor der Verlängerung losging,
  darf die Ablaufzeit nicht wieder verkürzen (höchstes gesehenes `exp`
  gewinnt). Abgelehnt → „Neu anmelden“, Fehler → „Erneut versuchen“. Das
  Ablauf-Overlay verlangt weiterhin einen echten Login.

Obergrenze: `AUTH_SESSION_MAX_LIFETIME_HOURS` (§10). Sicherheitsbegründung
und Restrisiken: `docs/security-architecture.md` → „Session renewal“.

Tests: `test/auth/renewRoute.test.ts`, `test/auth/entraProviderRevalidate.test.ts`,
`test/auth/sessionJwt.test.ts`, `web-ui/app/_components/__tests__/SessionWatcher.test.tsx`.

#### Serverseitiger Sitzungs-Widerruf (`users.session_version`)

Ohne Serverzustand konnte nichts eine Sitzung vorzeitig beenden: Abmelden
löschte nur das Browser-Cookie, ein Admin-Passwort-Reset nur den Hash, und eine
Kopie des Cookies lief bis `exp` weiter (und ließ sich bis zur Obergrenze
verlängern). Jetzt gibt es einen Marker pro User.

- **Migration** `src/auth/migrations/0003_users_session_version.sql`:
  `users.session_version INTEGER NOT NULL DEFAULT 0`, additiv und idempotent.
- **Claims** (`auth/sessionJwt.ts`): `sv` (Version der Zeile beim Minten),
  `uid` (`users.id`, bindet das Token an genau diese Zeile) und `sid`
  (Zufalls-ID pro Anmeldung, wird noch nicht geprüft). Alte Tokens ohne `sv`
  gelten als Version 0 — so startet jede bestehende Zeile, das Upgrade meldet
  also niemanden ab. Ohne `uid` bindet ihre Anmeldezeit (`auth_time`, ganze
  Sekunden) sie an die Zeile: eine später angelegte Zeile (gelöscht und neu
  angelegt) trägt sie nicht, obwohl sie wieder bei Version 0 startet. Die
  erste Verlängerung setzt die `uid` der geprüften Zeile.
- **Prüfung** in `evaluateSessionToken` über `SessionRevocationGuard`
  (`auth/sessionRevocation.ts`, in `index.ts` einmal gebaut und nach
  `new UserStore(graphPool)` per `attach` verdrahtet): Zeile weg, `disabled`,
  andere `id` oder andere Version → 401 `auth.revoked`. Lookup fehlgeschlagen
  → 503 `auth.unavailable` (Ausfall, kein Urteil über das Cookie). Gilt für
  `requireAuth`, `ctx.operatorAuth` (`false`), das Channel-WebSocket-Upgrade
  (roh 401 bzw. 503), `POST /renew` und `GET /me` (60-s-Heartbeat des
  `SessionWatcher`). Kein Cache: ein Point-Read pro Request.
- **Wer hochzählt**: `POST /logout` (nur mit noch gültigem Cookie),
  Admin-Passwort-Reset und Deaktivieren (`UserStore.update(id, {…,
  revokeSessions: true })`, im selben UPDATE wie Hash bzw. Status). Löschen
  braucht keinen Bump — ohne Zeile keine Sitzung, und eine neu angelegte
  Zeile hat eine neue `id` (und für Alt-Tokens ohne `uid` ein jüngeres
  `created_at` als deren Anmeldung). Das eigene Passwort zurückzusetzen meldet
  auch einen selbst ab.
- **Login-Pfade** stempeln `sv`/`uid` aus der geprüften Zeile: Passwort-Login
  aus demselben Read wie die Hash-Prüfung (`PasswordAuthSuccess.account`),
  OIDC-Callback aus der upserteten Zeile (für eine deaktivierte Zeile wird
  keine Sitzung mehr gemintet), `/setup` aus der neu angelegten.
- **Offene Verbindungen**: Channel-WebSockets schließt die Registry über
  denselben Guard (`WebSocketRegistryDeps.sessions`): `onRevoked` sofort auf
  dieser Replica (4403), auf allen anderen vor dem nächsten Frame, sobald
  dessen letzte Prüfung älter als `WS_SESSION_FRAME_RECHECK_MS` (5 s) ist,
  bzw. im 60-s-Sweep, solange der Socket schweigt, und am `exp` des Tokens
  mit 4401 — Details im Abschnitt „Canvas WebSocket-Transport (idaria UI,
  PR-11)“. Den Builder-SSE-Stream (`GET /drafts/:id/events`) bindet
  `src/routes/builderEventsSession.ts` an dieselbe Sitzung: Er endet am `exp`
  des Tokens, sofort bei `onRevoked` auf dieser Replica und sobald
  `evaluateSessionToken` ihn ablehnt. Diese Prüfung läuft direkt nach dem
  Öffnen und mit jedem Heartbeat (25 s). Danach schreibt die Route nichts mehr,
  Bus-Abo, Heartbeat, Ablauf-Timer und Widerrufs-Listener sind weg. Fällt die
  Prüfung aus (DB nicht erreichbar, 10-s-Frist verpasst), bleibt der Stream
  offen, weiter begrenzt durch `exp`.

Tests: `test/auth/sessionRevocation.test.ts`,
`test/auth/logoutRevokesSession.test.ts`,
`test/auth/userStoreSessionVersion.test.ts` (+ `.pg.test.ts`),
`test/auth/adminUsersRoute.test.ts`, `test/webSocketRegistry.test.ts`,
`test/builder/builderEventsSession.test.ts`,
`test/builder/builderEventsRoutes.test.ts`.

### Ersteinrichtung `POST /api/v1/auth/setup`: atomar und mit Setup-Token

Der Wizard legt den ersten Admin an und liegt unter dem öffentlichen
`/api/v1/auth/*`-Präfix, weil es noch keinen Operator gibt. Die Route steckt seit
dieser Änderung in `routes/authSetup.ts` (wie `/renew` in `authRenew.ts`) und prüft in
dieser Reihenfolge:

1. **Setup-Token** (`auth/setupToken.ts`), vor allem anderen: Body-Feld
   `setup_token`, konstant-zeitlicher Vergleich. Fehlt es oder ist es falsch, gibt es
   403 `auth.setup_token_invalid`. Ein Aufrufer ohne Token bringt den Server damit
   weder zum Body-Validieren noch zu argon2 noch zum Tabellen-Lock. Einen Header gibt
   es nicht.
2. **`resolveSetupState`**, dasselbe Prädikat, das `GET /providers` als
   `setup_required` meldet, in dieser Reihenfolge: 410
   `auth.setup_no_local_provider`, 410 `auth.setup_locked` (es gibt Nutzer, egal was
   der Boot entschieden hat, also wie bisher), 410 `auth.setup_disabled` (Tabelle
   jetzt leer, beim Boot aber nicht; ein Neustart öffnet den Wizard wieder).
3. Body-Validierung und optionaler Anthropic-Key-Ping (OB-61, unverändert), dann
   argon2 **außerhalb** des Locks, in einem Slot der globalen argon2-Kapazität des
   Anmelde-Limiters (`acquireSlot()`; keiner frei → 503 `auth.busy` mit
   `Retry-After`, siehe „Passwort-Anmeldung mit Rate-Limit“).
4. **`UserStore.createFirstAdmin`**: eine Transaktion mit `SET LOCAL lock_timeout =
   '2000ms'`, `LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`, `COUNT(*)` unter dem
   Lock, INSERT, Audit-Zeile `auth.first_admin_create`, Löschen des gespeicherten
   Setup-Tokens, COMMIT. `not_empty` wird zu 410 `auth.setup_locked`, ein Lock-Timeout
   (55P03) zu 409 `auth.setup_in_progress`. Der Lock wartet auch auf Writer außerhalb
   dieses Pfads (OIDC-Erstanmeldung, Admin-UI-Create). Plain-SELECTs blockiert er nicht.
5. Session-Cookie, das Geräte-Cookie des Anmelde-Limiters (an die eben geschriebene
   Zeile und ihren Hash gebunden), `markLoginNow`, Antwort wie bisher.

Woher das Token kommt (Boot-Wiring `initSetupToken` in `index.ts`):

- `ADMIN_SETUP_TOKEN` gesetzt → dieses Token, es wird nie geloggt.
- Kein Setup auf diesem Boot → kein Token, ein altes gespeichertes wird gelöscht.
- Desktop-Kernel (`IDARIA_DESKTOP_EMBEDDED=true` **und** Loopback-`HOST`) → kein Token.
  Eine Hälfte allein reicht nicht.
- Sonst generiert, set-if-absent in `platform_settings` (`auth.setup_token`)
  gespeichert, also auf allen Replicas und über Neustarts gleich, und einmal pro Start
  geloggt: `[auth] bootstrap: /setup wizard unlocked — setup token: …`.

`GET /providers` liefert zusätzlich `setup_token_required`. Die Setup-Seite der Web-UI
fragt das Token nur dann ab und zeigt für 403, 409 und beide 410-Codes eigene Texte.
Der Env-Seed (`ADMIN_BOOTSTRAP_*`, `auth/bootstrap.ts`) läuft ebenfalls über
`createFirstAdmin`. Verliert eine Replica das Rennen, loggt sie einen Skip statt an
23505 zu sterben. Den ungenutzten Präfix `/api/v1/setup` gibt es in
`auth/publicPaths.ts` nicht mehr; in `CORE_RESERVED_ROOTS` bleibt er, damit kein
Plugin ihn beanspruchen kann.

Sicherheitsbegründung und Restrisiken: `docs/security-architecture.md` §10l.
Konfiguration: §10 „Ersteinrichtung“.

Tests: `test/auth/setupRoute.test.ts`, `test/auth/setupToken.test.ts`,
`test/auth/userStoreFirstAdmin.test.ts`, `test/auth/bootstrap.test.ts`, gegen echtes
Postgres `test/auth/userStoreFirstAdmin.pg.test.ts` und
`test/auth/setupRouteConcurrency.pg.test.ts`; UI
`web-ui/app/setup/__tests__/page.test.tsx`; Desktop
`desktop/test/supervisorKernelEnv.test.mts`.

### Passwort-Anmeldung mit Rate-Limit (`POST /api/v1/auth/login/:providerId`)

Der Handler steckt seit dieser Änderung in `routes/authLogin.ts` (wie `/renew` und
`/setup`), der Limiter in `auth/loginRateLimiter.ts`. Reihenfolge, das Billigste zuerst:

1. Unbekannter oder Nicht-Passwort-Provider → 404 `auth.unknown_provider`, ohne Budget
   und ohne argon2.
2. **Limiter** mit drei Schichten, nacheinander. Welche greifen, hängt von der Art des
   Client-Keys ab (`LoginClientKind`): `device` (gültiges Geräte-Cookie für das Konto),
   `address` (eine Adresse, für die ein vertrauenswürdiger Proxy bürgt: `xff:<n>`,
   `header:<name>`) oder `shared` (der TCP-Peer, in jeder ausgelieferten Topologie ein
   Proxy, hinter dem alle Browser stehen).
   - **Client** (nur `address`): Leaky Bucket über Fehlversuche, Burst 100, danach einer
     pro 6 s. Voll → 429 `auth.rate_limited`, Retry-After höchstens 15 s. Ein
     `shared`-Key fällt heraus: Ein einzelner Absender würde ihn füllen und dann jeden
     6-s-Schritt selbst nehmen, und alle Browser hinter dem web-ui-Proxy bekämen 429.
     Ein `device`-Key sieht nur sein eigenes Konto, dort ist die Paar-Schicht strenger.
   - **Konto × Client** (Paar, alle Arten): 5 freie Fehlversuche, dann Wartezeit
     1 s × 2^(Fehlversuche − 5) ab dem letzten, gedeckelt auf 2 min → 429. Ein Erfolg
     löscht das Paar, 30 min nach dem letzten Fehlversuch wird es vergessen. Das Konto
     ist die eingegebene Adresse, mindestens so grob gefaltet wie die Users-Tabelle
     vergleicht (`loginAccountKey` in `auth/loginAccount.ts`): Postgres' `LOWER()`
     macht aus einem großen İ (U+0130) ein schlichtes i und aus jedem Σ ein σ, JS'
     `toLowerCase()` dagegen i plus Kombinationspunkt bzw. am Wortende ς. Der Schlüssel
     zerlegt deshalb per NFKD, wirft kombinierende Zeichen weg, schreibt klein und faltet
     ı zu i und ς zu σ; keine Schreibweise einer Adresse bekommt ein zweites Budget.
     `LocalPasswordProvider` meldet nur ein Konto an, dessen gespeicherte Adresse auf
     denselben Schlüssel faltet. Jeder Fehlschlag ohne richtiges Passwort antwortet
     gleich: `invalid_credentials` nach genau einem argon2-Lauf, auch für ein
     deaktiviertes Konto. `auth.user_disabled` kommt erst, nachdem das Passwort
     stimmte (#1311, `security-architecture.md` §10m „One failure code“); die
     Login-Seite zeigt dafür `login.accountDisabled`.
   - **Global**: höchstens `AUTH_LOGIN_MAX_INFLIGHT` argon2-Läufe gleichzeitig und ein
     Leaky Bucket, der 300 zugelassene Versuche pro Minute abfließen lässt → 503
     `auth.busy`. Ohne Geräte-Cookie gibt es höchstens alle Slots bis auf einen und den
     Bucket bis 240; den letzten Slot und die letzten 60 kann nur `device` nehmen.
     Verbraucht nur, was die ersten beiden Schichten zugelassen haben.

   Jede Ablehnung trägt `Retry-After` und `retry_after_s`, setzt kein Cookie und ruft
   `verify` nicht auf. Gezählt wird bei der Zulassung: Ein laufender Versuch zählt bis
   zum Ergebnis als Fehlversuch, parallele Anfragen überholen das Budget also nicht.
3. `provider.verify` (argon2) im zugelassenen Versuch. Alles außer Erfolg ist ein
   Fehlversuch, auch ein Throw. Der globale Slot wird im `finally` frei.
4. Erfolg: Session-Cookie plus ein frisches **Geräte-Cookie** `idaria_login_device`
   (`auth/loginDeviceCookie.ts`, `auth/loginDevices.ts`): `v3.<id>.<exp>.<ep>.<tag>`,
   einmal pro Anmeldung, für das Konto, das der Provider **verifiziert** hat (dessen
   gespeicherte Adresse, nie die eingegebene). `ep` ist ein Fingerabdruck der
   Konto-Epoche, gegen die die Anmeldung geprüft hat (SHA-256 über die Users-Zeilen-id
   und den Passwort-Hash, mit dem der Provider verglichen hat:
   `AuthSuccess.credentialEpoch`; beim Setup-Wizard die gerade geschriebene Zeile), nie
   einer danach gelesenen: Landet ein Reset, während eine Anmeldung mit dem alten
   Passwort noch geprüft wird, ist deren Cookie von Anfang an veraltet, statt an das neue
   Passwort gebunden zu sein, das sie nie bewiesen hat. `tag` ist ein HMAC über den
   Geräte-Schlüssel des Kontos (`loginDeviceAccountKey`: gespeicherte Adresse, nur
   ASCII-Buchstaben klein), id, Ablauf und `ep`; die Schlüssel für Tag und Fingerabdruck
   sind aus dem Session-Signing-Key abgeleitet, je einer pro Zweck. Der Geräte-Schlüssel
   ist bewusst **nicht** der gefaltete Konto-Schlüssel des Limiters: Der wirft Schreibweisen
   verschiedener Konten zusammen, und das Cookie eines Kontos zählte dann für das
   andere. Ein Jahr gültig, HttpOnly/SameSite=Lax/Path=/. Bekannter Browser ist eine
   Anfrage, deren Adresse den Geräte-Schlüssel des Cookies hat und deren Users-Lookup
   über diesen Schlüssel auf der Zeile landet, für die es ausgestellt wurde, unter deren
   aktueller Epoche; nur ASCII-Kleinschreibung hält diesen Lookup dort, wo der Lookup der
   eingegebenen Adresse landet. Dann ist der Client-Key `device:<id>` statt der Adresse.
   Alle bekannten Browser eines Kontos teilen sich **ein** Paar: Weitere Geräte-ids
   bringen weder weiteres Budget noch einen weiteren Anteil an der Reserve. Hinter dem
   web-ui-Proxy teilen sich sonst alle Browser eine Adresse, und die Fehlversuche eines
   Angreifers würden den Operator mit bremsen. Passwort-Reset, Deaktivieren und Löschen
   machen frühere Cookies wertlos (neuer Hash bzw. keine Epoche); `routes/adminUsers.ts`
   ruft dafür (und beim Anlegen) `loginDevices.forget` mit dem Geräte-Schlüssel, damit
   der 10-s-Cache der Epoche sofort neu liest. Nachgeschlagen wird die Epoche nur für
   ein Cookie, dessen Tag stimmt, und pro Geräte-Schlüssel nur einmal gleichzeitig. Nur
   eine Passwort-Anmeldung (und der Setup-Wizard) stellt das Cookie aus; eine Session
   allein nicht, `GET /me` und `/renew` setzen keins.

Der Client-Key kommt aus `AUTH_LOGIN_CLIENT_ADDRESS` (`auth/clientAddress.ts`): `socket`
(Default), `xff:<n>` (n-ter `X-Forwarded-For`-Eintrag von **rechts**) oder
`header:<name>`, nie `req.ip`. `clientAddressFor` liefert `{ key, shared }`: der
Socket-Peer (Default oder Rückfall) ist `shared`. Der Wert muss eine IP sein, sonst gilt
der Socket-Peer. IPv6 zählt pro Präfix, `AUTH_LOGIN_IPV6_PREFIX` Bit lang (Default 64).

Bleibt offen: Wer sich einen Key teilt, teilt dessen Paare. Ein Absender, der alle
2 Minuten auf ein Konto falsch rät, hält das Paar für jeden Browser ohne Geräte-Cookie
auf demselben Key zu, etwa für die erste Anmeldung auf einem neuen Gerät. Vor argon2
lässt sich der Browser nicht vom Absender unterscheiden (§10m „What stays open“).
Ebenso teilen sich die bekannten Browser eines Kontos ihr Paar: Wer ein aktuelles
Geräte-Cookie hält (dazu braucht es eine Anmeldung mit dem Passwort), kann sie warten
lassen, bekommt aber nur ein Budget pro Konto. Reaktivieren ohne Passwort-Reset lässt
frühere Cookies wieder gelten; ihre Inhaber gewinnen dadurch nichts, sie haben sich alle
mit genau diesem unveränderten Passwort angemeldet. Konten, deren Adressen auf denselben
Schlüssel falten (Akzente, Kompatibilitätsformen, Kombinationspunkt), teilen sich alle
Paare, auch das der bekannten Browser.

Weitere Stellen: `/setup` holt sich für seinen argon2-Hash einen globalen Slot
(`acquireSlot()`, sonst 503 `auth.busy`) und setzt nach Erfolg ebenfalls das
Geräte-Cookie. Admin-Passwort-Reset und Reaktivierung (`PATCH status: 'active'`) in
`routes/adminUsers.ts` rufen `clearAccount` mit dem gefalteten Konto-Schlüssel (alle
Schreibweisen); Anlegen, Reset, jede Statusänderung und Löschen rufen
`loginDevices.forget` mit dem Geräte-Schlüssel. `LocalPasswordProvider` lehnt Passwörter
über 1024 Zeichen vor dem Users-Lookup ab. Dieselbe Grenze (`auth/passwordPolicy.ts`,
UTF-16-Codeeinheiten, Minimum 8) prüfen Setup-Wizard, Admin-Anlage, Admin-Reset und der
Env-Seed, bevor sie hashen oder schreiben. Die erste Ablehnung pro (Schicht, Client)
und Minute schreibt eine Logzeile und eine Audit-Zeile `auth.login_rate_limited`, beide
ohne das Konto. Boot-Wiring: `createLoginGuard` in `index.ts`, ein Limiter und ein
Geräte-Cookie-Register (`devices`) pro Prozess, dieselben für Auth-Router und
Admin-Users-Router. Ein Auth-Router ohne `loginLimiter`-Dep baut sich beides selbst mit
Defaults. Die Login-Seite zeigt für beide Codes „bitte N Sekunden warten“
(`login.tooManyAttempts`).

Sicherheitsbegründung und Restrisiken (u. a. in-memory pro Prozess, Replicas
multiplizieren die Grenzen): `docs/security-architecture.md` §10m. Konfiguration: §10
„Anmelde-Rate-Limit“.

Tests: `test/auth/loginRateLimiter.test.ts`, `test/auth/loginRateLimiterFairness.test.ts`,
`test/auth/clientAddress.test.ts`, `test/auth/loginRoute.test.ts`,
`test/auth/loginLockoutDos.test.ts`, `test/auth/loginDevices.test.ts`,
`test/auth/loginDeviceRevocation.test.ts`, `test/auth/loginAccount.test.ts`,
`test/auth/loginAccountAliases.test.ts` (Harness in `test/auth/loginHarness.ts`, mit
dem echten Admin-Users-Router und einer Users-Tabelle, die wie Postgres' `LOWER()`
vergleicht), `test/auth/adminUsersRoute.test.ts`, `test/auth/localPasswordProvider.test.ts`;
Postgres `test/auth/loginAccountFold.pg.test.ts`; UI
`web-ui/app/login/__tests__/page.test.tsx`.

### Admin-Audit-Trail: ein Schreib-Helper, eine Lese-Route (#1315, #1347, #1092)

`admin_audit` hat seit #1315 eine Lese-Seite und eine Akteur-Regel.

- **Akteur:** Jede Route, die im Namen einer angemeldeten Person schreibt, nimmt
  `auditActorFromRequest(req)` aus `auth/adminAuditLog.ts`. `actor_id` ist die
  `users.id` aus dem Session-Claim `uid` (dieselbe uuid wie bei `auth.session_renew`
  und `auth.first_admin_create`), `actor_email` die Session-E-Mail. Nie
  `idaria_user_id` (KG-Cluster-Id, anderer Namensraum) und nie `sub` (bei lokalen
  Konten eine E-Mail, #775). Ein Token ohne `uid` liefert keine id, keine geratene.
  Ohne Session `{}` = Systemakteur. Neue Aktionen kommen als Member in den
  `AuditAction`-Union-Typ; die Konvention gilt auch für den API-Key-Cluster (#1329).
- **Lesen:** `GET /api/v1/admin/audit` (`routes/adminAudit.ts`, hinter `requireAuth`
  wie `/admin/users`) mit `limit` 1..200 (Default 50), `offset`, `action` (exakt oder
  Präfix mit Punkt, z. B. `user.`) und `actor_id` (uuid). Antwort
  `{ entries, limit, offset, has_more }`, neueste zuerst; `has_more` liest eine Zeile
  voraus statt `COUNT(*)`. Ungültige Parameter → 400 `admin_audit.invalid_query`.
  UI: `/admin/audit`.
- **Neue Aktionen:** `auth.login_failed` (erster Fehlversuch je Konto + Client und
  Minute, `auth/loginFailureAudit.ts`, Systemakteur; Konto nur als aufgelöste
  `users`-Zeile, nie der eingetippte Text), `plugin.grants_change` (jede Änderung an Public-Path- oder SQL-Consent,
  `before`/`after` = gewährte Menge, `routes/runtimeGrants.ts`), `plugin.install`
  (Install-Wizard endet in `active`/`errored`) und `plugin.uninstall` (mit den Grants,
  die mit dem Plugin gehen, `routes/install.ts`).
- **Operator-Änderungen (#1752, #1764, #1951, #1740):** Routine-Zeilen
  unterscheiden den Operator vom Routine-Owner und halten bei Löschung Name,
  Cron und Kanal fest. Agent-, Provider-, Kanal- und MCP-Änderungen verwenden
  Zusammenfassungen der gespeicherten Felder. Der MCP-Filter liest
  `mcp_server.*`. Der OAuth-Callback übernimmt den Akteur aus dem gestarteten
  Flow (ADR-0246). `plugin.package_upload` hält Version und Quelle (`upload`
  oder `builder`) nach erfolgreichem Ingest fest. Manuelle Spec- und Slot-Edits
  stehen im eigenen Draft-Verlauf (ADR-0245).
- **Logzeilen:** `[auth] login failed (…)` pro Audit-Zeile,
  `[grants] <actor> changed consent for "<id>": …` pro Consent-Änderung,
  `[auth] setup: first admin created via the setup wizard (…)` beim Wizard (#1092),
  `[registry] ingested … — package registered, not yet installed` statt „installed“.

### Replay-Ledger: ein Verifier-Wiedereintritt führt keinen Write aus

`VerifierService` betritt in `enforce` einen Turn erneut — Borderline-Resample
(`chat()`), Correction-Retry (`chat()` und Stream, nicht bei Canvas-Turns).
Früher war jeder Wiedereintritt ein kompletter neuer Turn, der alle Tools des
Modells wieder ausführte; ein Write lief so zwei- bis dreimal pro Nachricht.
Jetzt erzeugt ein Wiedereintritt nur die Antwort neu:

- **Bindung.** `bindRequestLedger` (`verifierReentry.ts`) legt vor dem ersten
  Lauf einen `ToolReplayLedger` (`toolReplayLedger.ts`) an und bindet ihn per
  `Orchestrator.bindToolReplayLedger(input, ledger)` an das Input-Objekt
  (WeakMap, wie `markScreeningReentry`; Rückgabe ist die Freigabe am Ende der
  Anfrage). Trägt der Input schon einen anderen Ledger, wirft die Bindung
  (zwei Anfragen auf einem Input-Objekt spielten sonst gegenseitig ihre
  Ergebnisse ab); ein Resample bindet den eigenen Ledger erneut.
  `runTurnCore`/`chatStream` lesen ihn in der **ersten** Zeile, vor
  dem Umbinden von `input`, und legen ihn als `turnContext.toolReplayLedger`
  ab. Ohne Bindung bekommt jeder Turn einen turn-lokalen Ledger ohne
  Ergebnisse (nur für die Wiederholungssperre unten).
- **Nähte.** `dispatchToolDeadlined` (Orchestrator), `LocalSubAgent.dispatch`
  (`subagent:<name>`) und `ToolDispatchService.invoke` (`dispatch`, CLI-Sub-
  Agent über den Loopback-Snapshot) fragen `decide()` vor dem Handler: im
  ersten Lauf `execute` + `record()` (Rohergebnis nach der Deadline-Firewall
  oder die geworfene Exception), im Wiedereintritt `replay` über Cursor pro
  (Naht, Tool, kanonischer Input), die `beginReentry()` zurücksetzt — Resample
  und Retry spielen also beide Lauf 1 ab. Fehlt ein Call: nur Kernel-Lese-
  Tools (`replayClassOf`: KG-Abfrage, `query_dataset`, `read_attachment`,
  `find_free_slots`, Roster, Memory-`view`) laufen frisch, alles andere wird
  mit `replayMissNotice` verweigert und setzt `abortedTool`. Was ein Tool im
  ersten Lauf über seinen Attachment-Sink abgab (Diagramm, Office-Datei),
  hält der Ledger fest (`drainAttachments` → `recordAttachments`) und gibt es
  für im Wiedereintritt abgespielte Tools einmal pro Lauf zurück — bei einem
  Replay bleibt der Sink ja leer.
- **Abbruch.** Post-Batch-Check in beiden Tool-Loops und im `LocalSubAgent`,
  dazu der autoritative Check am Ende von `runTurnCore` bzw. am Terminal-Event
  im Stream (fängt gefaltete Sub-Agent-Antworten).
  `ToolReplayAbortError` → Resample behält die erste Antwort, Retry hält sie
  mit `failed` zurück. Wirft ein Wiedereintritt aus anderem Grund, loggt
  `reentryFailureLine` nur Run-ID, Fehlerklasse und `reentry_turn_failed`,
  nie die Fehlermeldung. MCP-Input-Card-Antworten und aufgezeichnete
  MRTR-Sentinels/Connect-Prompts sind nicht abspielbar → Abbruch.
- **Sub-Agent unter Privacy Shield.** Hat ein Domain-Tool-Dispatch Datasets
  gebrückt oder ein Bypass-Tool genutzt, wird der Sub-Agent im
  Wiedereintritt neu ausgeführt (`rerun`), seine inneren Calls werden
  abgespielt und im neuen Scope neu interniert; sonst wird das Ergebnis samt
  Sub-Agent-Events (Trace, Postconditions) abgespielt.
- **Eine Anfrage, ein Datensatz — der gelieferte.** Ein Wiedereintritt feuert
  keine Per-Call-Hooks (`onBeforeTurn`, `onAfterToolCall`), ingestiert kein
  MCP-Ergebnis erneut in den KG und bucht keinen Bypass erneut. Der Trace
  markiert abgespielte Calls mit `replayed` (plugin-api 1.21.0).
  Commit-on-Delivery (`requestTurnRecord.ts`): Solange ein Request-Ledger
  gebunden ist (`defersTurnRecord`), schreibt **kein** Lauf — auch nicht der
  erste — Session-Log/Fact-Extraction/Auto-Promotion oder feuert
  `onAfterTurn`; jeder Lauf bietet seine Zeile an (`TurnRecordWriter`,
  `turnRecordWriter.ts`: `recordRow` / `offerRow` →
  `ledger.turnRecord.offer(pass, …)`) und notiert seine Antwort
  (`Orchestrator.afterTurn` → `noteAnswer`). Der Verifier committet nach dem
  Urteil den gelieferten Lauf (bei Zurückhalten den, über den das Endurteil
  ging): `asRequestResult` / `finishRequestDone` →
  `turnRecord.commit(pass)`; `prepareReentry` liefert die Pass-Nummer. Die
  Zeile trägt die Entities aller Läufe, wird im Turn-Scope ihres Laufs
  geschrieben (`AsyncLocalStorage.snapshot()`, wegen Usage-Attribution),
  danach `onAfterTurn` im Hook-Kontext des ersten Laufs (der Plan-Runner
  hängt dort); `onVerifierBlocked` wartet auf den Commit
  (`afterRequestRecord`), damit er wie vorher nach `onAfterTurn` kommt.
  `done.turnId` nennt die committete Zeile. Ohne Lieferung committet das
  `finally` den ersten Lauf. Die Receipts aller Läufe sammelt
  `ledger.receipts` (`requestReceipts.ts`); geliefert wird das gemergte
  Receipt, und genau **eine** `turn_receipts`-Zeile wird nach dem letzten
  Lauf geschrieben (`receiptId` im Stream). Ein Lauf, der wirft oder dessen
  Stream vor `done` endet (`error`, Client weg — auch schon im Vorlauf, an
  den `onBeforeTurn`-Annotationen nach einem MCP-Input-Card-Replay),
  übergibt nichts; der Orchestrator schließt ihn selbst
  (`closeUndeliveredPass`, samt Auth-Kontext) und behält sein Receipt — in
  der Zeile der Anfrage oder ohne Request-Ledger als eigene Zeile. Vorher
  wurde es verworfen. Jeder Lauf mit Receipt bietet an, die Zeile zu
  besitzen; sie gehört dem frühesten (`BoundPass`: Pass-Nummer bei
  Laufbeginn, nicht Finalisierungs-Reihenfolge) — dem ersten Lauf, sobald er
  ein Receipt hat, sonst dem frühesten Wiedereintritt mit einem. Eine
  Anfrage, deren einziges Receipt von einem abgebrochenen, geworfenen oder
  verlassenen Wiedereintritt stammt, bekommt so trotzdem ihre Zeile.
- **Abgekoppelte Arbeit.** Der Runner eines langlaufenden Tasks
  (`<tool>_start`, `tasks/longRunningTool.ts`) startet unter
  `runDetachedFromRequestLedger` mit eigenem turn-lokalem Ledger: er läuft
  nach dem Turn weiter, auch während eines Wiedereintritts, und darf weder
  gegen den Replay-Modus der Anfrage laufen (Miss → Task `failed`,
  Wiedereintritt abgebrochen) noch deren Rohergebnisse am Leben halten.
- **Wiederholungssperre.** Unabhängig vom Verifier verweigert jede Naht die
  identische Wiederholung eines Write-Calls, dessen Ausgang unbekannt ist
  (geworfen oder Withheld-Notiz), für die ganze Anfrage — damit auch in den
  Eltern-Loops und beim CLI-Sub-Agent (offener Punkt aus der
  Tool-Fehler-Politik, §13).
- **Uploads einmal pro Anfrage.** `ingestAttachments` läuft vor dem Modell und
  außerhalb des Tool-Dispatch; ein CSV/XLSX wird dabei per
  `importTabularDataset` → `KnowledgeGraph.ingestDataset` als **neues**
  Dataset angelegt (kein Dedupe). Beide Pfade rufen deshalb
  `ingestAttachmentsForPass` → `ledger.ingestAttachmentsOnce`: Lauf 1
  ingestiert und hält das Ergebnis (Text/`[dataset-imported]`-Blöcke **vor**
  dem Masking, Bild-Blöcke), jeder Wiedereintritt bekommt genau das zurück
  und maskiert es über seine eigene Prompt-Map — gleiche `dataset_id` wie in
  den abgespielten Tool-Ergebnissen. Findet ein Wiedereintritt nichts,
  bricht er vor dem Modellaufruf ab (`REENTRY_ABANDONED.attachmentsNotRecorded`).
  Single-Flight: ein Lauf, der fragt, während der erste Import noch läuft,
  wartet auf diesen Import, statt einen zweiten zu starten.
- **Correction-Hint = Wire-Inhalt.** `wireExtraSystemHint` maskiert den
  `extraSystemHint` des Aufrufers über die Prompt-Map des Laufs wie die
  User-Nachricht (gleiche Surrogate, Spans im Receipt → `maskedContextSpans`
  im gemergten Request-Receipt, seit #1541: der Hint zitiert Claims der
  Antwort, nicht die Worte des Users); der Fresh-Check-Text des Kernels bleibt
  unmaskiert. `PromptMaskBlockedError` in einem Wiedereintritt bricht ihn ab
  (`REENTRY_ABANDONED.promptMaskBlocked`) statt die Privacy-Fehlerantwort zu
  liefern; der erste Lauf behält sein Verhalten. Hinter einem Shield schickt
  der Verifier einen Hint, den die Maskierung des widersprochenen Laufs
  verändern würde, gar nicht (`privacySafeCorrection` → Retry zurückgehalten,
  Badge `failed`); ein Hint, der durchgeht, wird genau einmal maskiert, vom
  Retry-Lauf selbst. `buildCorrectionPrompt`
  (`@idaria/verifier`) nennt nur noch die Claims (Wortlaut der Antwort),
  Call-IDs und feste Anweisungen — kein `truth`, kein `detail`, keine
  Postcondition-Issues: die Evidenz holt der Verifier mit eigenem Zugriff
  (KG mandantenweit, Odoo-Reader des Plugins), nicht mit den Grants des Users.
  Abbruchgründe ohne Tool tragen Namen (`REENTRY_ABANDONED`,
  `describeAbandonment`, `reentryAbandonment.ts`), die Log-Zeilen nennen sie.
- **Unterhalb des Ledgers.** Solange ein Request-Ledger gebunden ist, läuft
  der Handler jeder Naht über `runHandlerAtMostOnce` (`toolReplayLedger.ts`,
  auch der MCP-Input-Card-Replay): das Signal `sendsEachCallOnce`
  (`toolIdempotency.ts`, eigener AsyncLocalStorage — übersteht die Re-Scopes
  von Skill-Bindung und `ctx.mcp`) lässt `McpManager.callTool` nur einen
  Versuch machen, also keinen Transport-Retry nach einem transienten Fehler,
  der „ausgeführt, Antwort verloren“ nicht von „nie ausgeführt“
  unterscheiden kann. Turns ohne Request-Ledger behalten den einen Retry
  (#542; offener Punkt in §13). Wirft `internToolResultV4`, geben alle Nähte
  (Orchestrator-Dispatch, `LocalSubAgent`, `ToolDispatchService`,
  MCP-Input-Card-Replay) die Notiz `internFailedNotice`
  (`privacyInternPolicy.ts`) statt des Rohergebnisses ans Modell, im ersten
  Lauf wie im Wiedereintritt; `query_dataset` behält seinen eigenen Text.

Schalter: `verifier_resample_on_borderline` (§10). Sicherheitsbegründung,
Grenzen und Reviewer-Regeln: `docs/security-architecture.md` §7c und §11.
Tests: `test/toolReplayLedger.test.ts`, `test/toolReplaySeams.test.ts`,
`test/verifierServiceWriteSafety.test.ts`, `test/verifierStreamRetry.test.ts`,
`test/verifierReentryRecords.test.ts`, `test/verifierDeliveredTurnRecord.test.ts`,
`test/requestTurnRecord.test.ts`,
`test/verifierSubAgentReplay.test.ts`, `test/verifierResampleKillSwitch.test.ts`,
`test/longRunningTaskReplayLedger.test.ts`,
`test/orchestrator/parentLoopThrownCallRepeat.test.ts`,
`test/verifierReentryAttachments.test.ts`,
`test/verifierCorrectionHintPrivacy.test.ts`,
`test/correctionPromptEvidence.test.ts`, `test/mcpWriteIdempotency.test.ts`,
`test/orchestrator/internFailureFailsClosed.test.ts`,
`test/orchestratorPrivacyEgress.test.ts`.

### Plattform-Checks auf `/health` + Postgres-Wartezeit beim Boot (#1384–#1387, #1332)

**Boot (#1386).** `runCoreMigrations` (`platform/coreMigrations.ts`) ist der
erste Postgres-Kontakt im Boot. Transiente Verbindungsfehler
(`isTransientDbError` aus `@idaria/knowledge-graph-neon`, dieselbe Liste wie
`waitForPostgres`: `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `57P03`, …) werden
mit Backoff (0,5 s → max. 5 s) bis zu 60 s wiederholt, mit einer Logzeile
`waiting for Postgres (…)` pro Versuch. Danach endet der Prozess wie bisher.
Das Budget ist unabhängig vom 60-s-Budget für Lock-Contention, das erst mit
der ersten Contention startet. Jeder Verbindungsversuch ist auf 5 s begrenzt. Der
HTTP-Listener bindet erst am Ende von `main()`, während der Wartezeit gibt es
also kein `/health`. Compose (`start_period: 90s`) und Fly (Check startet
keine Maschine neu) vertragen das.

**`GET /health` → `checks.database`** (`health/platformHealth.ts`), additiv
zu `kg`, `disclosure`, `attachments`: `ok` / `unreachable` / `unknown` /
`none`, abgeleitet aus `kg.pool` und ob `DATABASE_URL` gesetzt ist. `status`
und HTTP-Code bleiben unverändert (503 nur bei totem Pool), weil
Updater-Health-Gate und Desktop-Supervisor darauf schauen. Die Herkunft der
Master-Keys steht bewusst **nicht** auf dem öffentlichen Endpoint
(siehe `docs/security-architecture.md` §8): der Dev-Key-Hinweis wird nur bei
laufender DB gezeigt und liest dann die authentifizierte Vault-Status-Route.

**`/api/v1/admin/vault-status`** liefert zusätzlich `keychain_key_source`.
`production_ready` ist nur noch `true`, wenn beide Keys aus env kommen.

**Web-UI.** `_lib/platformHealth.ts` liest `/health` serverseitig
(`MIDDLEWARE_URL`, 10-s-Timeout, Body auch bei 503) und leitet
`platformNotice()` ab: `databaseUnreachable` > `middlewareUnreachable` >
`devMasterKey` (letzteres aus `/api/v1/admin/vault-status`). `PlatformHealthBanner` zeigt das auf `/` und `/admin`.
`/system` rendert `PlatformHealthCard` neben der Vault-Karte. Ein 503
`auth.unavailable` (Session-Check braucht die DB) ist im geteilten Klassifizierer
`_lib/runtimeReadiness.ts` der Zustand `database_unavailable`. Dashboard-Karten
ohne Daten zeigen „Status nicht abrufbar“ statt ihres Leerzustands.

### Built-in-Plugins: Version, Deinstallation, kein automatisches Anhängen (#1505, #1481, #2054)

Built-ins liegen im Image (`middleware/packages/*`) und werden beim Boot von
`runLegacyBootstrap` (`plugins/bootstrap.ts`) in die Installed-Registry
gesät — die `bootstrap*FromEnv`-Funktionen für die vom Environment gewählten
Provider, danach `bootstrapBuiltInPackages` für alles ohne Pflicht-Secret.

**Version (#1505).** Die Seeder schreiben `installed_version` nur beim Anlegen.
`reconcileBuiltInVersions` läuft am Ende jedes `runLegacyBootstrap` und setzt
für jeden Registry-Eintrag, dessen Katalog-Eintrag aus dem Image stammt
(`origin: 'bundled'`), die ausgelieferte Version (`registry.updateVersion`,
Config bleibt). Auch ein Downgrade (älteres Image) wird übernommen — das Feld
sagt, was läuft. Ein hochgeladenes Paket, das eine Built-in-ID überschattet,
bleibt unberührt. Log: `[bootstrap] ⚐ built-in <id> installed_version a → b`
pro Änderung und immer eine Zeile `[bootstrap] built-in version reconcile: N
updated, M already current`. Damit pinnen Profil-Bundles wieder die laufende
Version, und der Store-Update-Check vergleicht gegen sie.

**Deinstallation (#1481).** `InstallService.uninstall` merkt sich ein
deinstalliertes Built-in in `plugins/builtInOptOuts.ts`
(`FileBuiltInOptOutStore`, Datei `builtin-uninstalls.json` neben
`installed.json`, im Vault-Backup enthalten). Eine unlesbare Datei stoppt den Boot nicht:
sie wird nach `.corrupt` verschoben, der Store startet leer. `bootstrapBuiltInPackages` und
die optionalen Env-Seeder (orchestrator-extras, verifier, diagrams, office)
überspringen gemerkte IDs (`… skipped — the operator uninstalled it`).
Installieren über Store oder Profil-Apply löscht die Markierung. Ausnahme sind
die Provider in `BOOT_MANAGED_BUILT_IN_IDS` (orchestrator, memory,
memory-postgres, embeddings, beide KG-Provider): der Host braucht sie, ihre
`bootstrap*FromEnv` installieren den gewählten wieder, und eine dann
überflüssige Markierung räumt `runLegacyBootstrap` ab. Der Store liefert dafür
`Plugin.built_in_uninstall` (`persistent` | `reinstalled_at_boot`, nur für
Image-Pakete); der Deinstallations-Dialog nennt das Ergebnis und bietet die
Checkbox „hochgeladene Paketdatei löschen“ nur für Nicht-Built-ins an.

**Kein automatisches Anhängen (#2054, Spec 2042 INV-8; ersetzt #1498/#1491).**
Bis #2054 hängten Erst-Boot und jeder Install-Weg (Hub, Upload,
Store-Reinstall, Profil-Apply, beim Boot gesäte Built-ins) jedes Plugin an den
Fallback-Agent; wer ihn erreichte, hielt alle verbundenen Systeme. Das ist
komplett entfernt: `attachAllPlugins`, `attachNewPluginsToFallbackAgent`,
`attachToDefaultOrchestrator`, die Queue `createPendingDefaultAttach` samt
`plugins/defaultOrchestratorAttach.ts` und die Route
`POST /api/v1/operator/agents/fallback/rehydrate` („Standard auf alle Plugins
zurücksetzen“, B3d) gibt es nicht mehr.
- Erst-Boot: `ensureFallbackAgent` legt den Seed weiter an (Routing, gehört
  S1), aber **ohne** Plugin. Seine Capabilities vergibt der Operator im
  Erststart-Flow (siehe „Operator-Agent-Routen“ unten).
- Install (Store-Install/-Reinstall/-Upload, Profil-Apply): der Kernel hängt
  nichts an. Die Web-UI bietet ein Capability-Plugin danach Agenten an, die der
  Operator auswählt, **keiner vorausgewählt** (`GrantToAgentsStep.tsx`, schreibt
  über `PATCH /:slug/plugins` inkl. Breite-Reichweite-Bestätigung). Was
  angeboten wird, entscheidet allein `isCapabilityPlugin`
  (`plugins/capabilityPlugins.ts`): Kinds `integration`, `tool`, `skill` (und
  ein noch installiertes `agent`-Paket). Channels, Models, Archetypen,
  System-Module, Templates, `@idaria/orchestrator` und Reference-only-Plugins
  werden nie angeboten.
- Bleibt: das Anhängen der Facilitation-Engine an Facilitator-Agenten
  (`platform/facilitatorEngineAttach.ts`, `attachFacilitationEngine` in
  `index.ts`). Deinstallation entfernt die Grants weiter bei allen Agenten; die
  Propagation lädt nur noch neu.
- Live: bestehende `agent_plugins`-Zeilen bleiben, wie sie sind; nur neue
  Installationen hängen nicht mehr an.

**Onboarding-Profile (#1484).** `middleware/profiles/*.yaml` listen keine
Memory-/KG-Provider mehr (die wählt der Boot aus `DATABASE_URL`) und keine
Channel-IDs (Hub-Plugins). `POST /profiles/:id/apply` überspringt ein Plugin,
dessen Capability ein aktives Plugin schon liefert
(`skipped[].reason: 'capability_provided'`). `test/builtInLifecycle.test.ts`
prüft die ausgelieferten Profile gegen den Built-in-Katalog und alle
Built-in-Manifeste gegen die `multi_instance`-Regel (#1499).

### Versions-Wechsel eines Plugin-Pakets: Richtung, Downgrade-Gate, Rollback-Kopie (#1455)

`PackageUploadService.ingest` ist der einzige Weg, auf dem ein Plugin-Paket auf
die Platte kommt (ZIP-Upload, Hub-Install, Builder-Install, Dependency-Chain,
Profile-Bundle). Bis #1455 hatte die Pipeline genau **eine** Versionsprüfung —
Gleichheit (`package.duplicate_version`) —, also lief eine ältere Version durch
denselben Pfad wie eine neuere: `onMigrate` lief, der `onPackageReady`-Hook
tauschte die laufende Instanz, und der Ordner der ersetzten Version wurde
gelöscht. Antwort und Log nannten keine Richtung.

**Richtung.** `plugins/versionDirection.ts` (`versionDirection(from, to)` →
`'upgrade' | 'downgrade' | null`) vergleicht über `update/semver.ts` —
derselbe Komparator wie der Self-Update-Pfad, kein dritter daneben. `null`
heißt „keine Richtung“: Erst-Upload oder gleiche Präzedenz (identischer String
oder Unterschied nur in Build-Metadaten, semver §10). Prerelease-Ordnung nach
§11: `1.0.0-rc.1 → 1.0.0` ist ein Upgrade, umgekehrt ein Downgrade.

**Gate.** Sortiert die neue Version **unter** der im Store stehenden, antwortet
der Ingest `package.downgrade_blocked` mit
`params: { pluginId, fromVersion, toVersion }`. Verglichen wird gegen den
**Store-Eintrag**, nicht gegen die Installed-Registry: der Store hält eine
Version pro Plugin, und genau dieses Paket würde der Ingest ersetzen und
löschen. Die Absage ist vollständig — Store-Index, Ordner und laufende Instanz
bleiben unberührt, es läuft keine Migration.

**Zustimmung.** `allowDowngrade` auf `IngestInput`:
`POST /api/v1/install/registry/:id?version=X&allow_downgrade=1` (Query) und
`POST /api/v1/install/packages/upload` mit Multipart-Feld `allow_downgrade`
(Query ebenfalls akzeptiert). Beide lesen über `http/requestFlags.ts`
(`isTruthyFlag`), damit die akzeptierten Schreibweisen nicht auseinanderlaufen.
Der Profile-Bundle-Import setzt die Zustimmung selbst (ein Bundle pinnt exakte
Versionen) und loggt den Tausch. Die Store-UI zeigt die Absage lokalisiert
(`store.upload.errors.downgradeBlocked`) und bietet „Ältere Version trotzdem
installieren“ an, das dasselbe ZIP mit `allow_downgrade=1` erneut schickt.

**HTTP-Status.** 409 auf beiden Routen — das Paket ist in Ordnung, der Zustand
dieses Hosts sagt nein (gleiche Klasse wie `duplicate_version`,
`id_conflict_bundled`, `incompatible_core`). Der Doc-Kommentar der Hub-Route
behauptet nicht länger, sie aktiviere nie: über `onPackageReady` tut sie das,
und genau daran war der Tausch unsichtbar.

**Richtung in Antwort und Log.** Beide Routen liefern bei einem Versionstausch
`direction`; das Ingest-Log trägt `[downgrade]`, das Migrations-Log
`v0.2.1 → v0.2.0 (downgrade)`. `onMigrate` läuft weiterhin bei jedem
Versions**wechsel**, bei einem bestätigten Downgrade also mit `fromVersion`
über `toVersion`.

**Rollback-Kopie.** Die ersetzte Version wird nicht mehr vor der Aktivierung
gelöscht, sondern nach `<packagesDir>/<id>/.retired-<version>/` verschoben
(`RETIRED_DIR_PREFIX`, `pruneRetiredPackageDirs` in `uploadedPackageStore.ts`)
und erst nach einem fehlerfreien `onPackageReady` entfernt — bzw. sofort, wenn
nichts aktiviert wurde (`index.ts` steigt früh aus, wenn die Registry das Plugin
nicht `active` führt): dann gab es keine laufende Instanz zu schützen. Scheitert
die Aktivierung (die Antwort trägt dann `activation_error`, #1452), bleibt der
Ordner liegen und das Log nennt den Pfad. Pro Plugin bleibt **eine** Kopie: die vorige
wird beim nächsten Tausch und bei `DELETE /packages/:id` gelöscht. Kein
Side-by-Side: der Store-Index zeigt weiter auf genau eine Version, und der
Katalog wird aus diesem Index gespeist (`index.ts` → `extraSources`), nicht aus
einem Verzeichnis-Scan — ein `.retired-*`-Ordner kann also kein Plugin
wiederbeleben.

**Dependency-Chain.** `dependencyChainResolver` zieht die *latest*-Version eines
Parents. Ist lokal eine neuere vorhanden, sagt der Ingest ab; der Resolver
behandelt das wie bisher (Katalog löst auf → „schon vorhanden“, sonst
`DependencyChainError` mit dem Ingest-Code). Ein Parent wird damit nicht unter
einem installierten Child zurückgerollt.

### Ein Fehlervertrag für Upload, Hub-Install und Builder (#1477, #1488, #1489)

Drei Routen füttern `PackageUploadService.ingest`: ZIP-Upload
(`routes/packages.ts`), Hub-Install (`routes/registryInstall.ts`) und
Builder-Install (`plugins/builder/installCommit.ts` → `routes/builderInstall.ts`).
Jede hatte ihre eigene Code→Status-Tabelle, und sie liefen auseinander (Hub 422
statt 409 ohne `params`/`details`, Builder 500 für `incompatible_core` und alle
`zip.*`). Status und Body kommen jetzt aus **`plugins/ingestErrorContract.ts`**:
`ingestFailureStatus(code)` → 409 (`INGEST_CONFLICT_CODES` +
`package.incompatible_core`), 413 (Größen-Caps), sonst **422** — auch für einen
Code, den noch niemand gemappt hat; `ingestFailureBody(failure)` → `{ code,
message, params?, details? }`. Der Builder leitet seine `reason` aus dem Status
ab (409 → `conflict`, 413 → `too_large`, 422 → `manifest_invalid`) und reicht
`params` durch. `DependencyChainError` trägt `params`/`details` des
abgelehnten Parents. Ein neuer Ingest-Code braucht damit nur noch einen Eintrag
in `store.upload.errors` + `UPLOAD_ERRORS` (`web-ui/app/_lib/packageErrorText.ts`).

**Archiv-Fehler (#1488).** yauzl prüft Entry-Namen selbst (`..`, absolute
Pfade) und meldet das als nacktes `Error` auf dem `error`-Event, *bevor* die
eigenen `zip.path_escape`-Checks laufen. `toZipExtractionError` in
`zipExtractor.ts` übersetzt jeden Fehler des Archiv-Lesers in einen
`ZipExtractionError` (`zip.path_escape` mit `params.entry`, sonst
`zip.invalid`); Dateisystemfehler (mit `syscall`) bleiben unverändert — die sind
ein Host-Problem. Backslashes normalisiert yauzl (ohne `strictFileNames`) zu
`/`, ein `..\x` landet also ebenfalls als `zip.path_escape`.

**Kein Mimetype-Gate (#1489).** Der `fileFilter` der Upload-Route las nur, was
der Client deklariert (Content-Type, Dateiname), und hielt nichts auf. Er ist
weg; ob es ein ZIP ist, entscheidet yauzl am Inhalt (`zip.invalid`, 422). Der
Multipart-Fallback-Code ist `multipart` (→ `upload.multipart`), nicht mehr
doppelt präfixiert.

### Plugin Builder: Manifest prüfen und bereitstellen (ADR-0237)

`GET /drafts/:id/install/manifest` zeigt dem Entwurfsinhaber das durch Codegen
erzeugte Manifest und das zur installierten Version passende Katalog-Manifest.
Der Install-POST prüft die Fingerabdrücke des betrachteten Entwurfs und
des Katalog-Manifests sowie die installierte Version. Der gemeinsame Ingest akzeptiert ein Downgrade mit
`allowDowngrade` und Bestätigung für genau die angezeigte Plugin-ID und das
Versionspaar. Eine fehlgeschlagene Reaktivierung antwortet mit
`422 builder.activation_failed`. Das Paket liegt im Store, der Entwurf behält
seinen Status. Bei Erfolg führt der Dialog auf die Store-Detailseite, wo der
Administrator installieren und anschließend explizite Freigaben vergeben kann.
Die Store-Detailantwort meldet den eigenen Quellentwurf getrennt von verfügbaren
Selbst-Erweiterungs-Templates.

### Install-Drawer und Store-Detailseite (#1494, #1495, #1490)

- **Validierungsfehler beenden den Job nicht mehr (#1494).**
  `InstallService.configure` setzt bei `install.validation_failed` den Job über
  `rejectInput` zurück auf `awaiting_config` (Feldfehler in `job.error`) statt
  `fail()`. Der nächste `configure` auf denselben Job räumt `error` und läuft
  normal. Andere Absagen (`install.template_invalid`, Aktivierung) bleiben
  terminal; der Drawer zeigt sie ohne erneut absendbares Formular.
- **Kein veralteter Store-Zustand (#1495).** `InstallButton.handleClose` ruft
  immer `router.refresh()` (vorher nur nach dem Permissions-Schritt). Die
  Hub-Route erkennt ein schon geholtes Paket (gleiche Version **und** gleicher
  sha256 im Upload-Store, neue Dep `store`) und antwortet 200
  `already_present: true` samt Chain, ohne Download/Ingest. Die Detail-Route
  gibt einem lokalen, nicht installierten Plugin `source`, wenn der Hub genau
  diese Version führt — sonst übersprang „Jetzt installieren“ nach einem Reload
  die Hub-Route und den Prerequisites-Wizard. Der Button fragt den Hub nach der
  angezeigten Version (`installFromRegistry(id, version)`).
- **Hochgeladenes, nicht installiertes Paket entfernen (#1490).** Die
  Store-Routen setzen `removable_package: true`, wenn das Paket im Upload-Store
  liegt und das Plugin nicht installiert ist (Dep `uploadedPackages`); die
  Detailseite zeigt dann `RemovePackageAction` (`DELETE /install/packages/:id`).
  Die Route loggt `[upload] package removed id=… version=… by=…`,
  `UploadedPackageStore.remove` loggt einen gescheiterten `rm` und entfernt den
  leeren `<id>/`- und `@scope/`-Ordner. Ein Upload, der eine andere Version
  ersetzt, liefert `replaced_version` (Dropzone: „Die zuvor hochgeladene Version
  … wurde ersetzt.“), das Ingest-Log trägt `replaced=<version>`.
- Der Drawer übersetzt Fehler über `useStoreErrorText` →
  `storeErrorText` (`packageErrorText.ts`): erst Ingest-Code + `params`, dann
  der Error-Help-Katalog (`install.*`), dann die Server-Message.

### Plugin-Routen: `auth: 'teams-sso'` (#1620)

`ctx.routes.register(prefix, router, { auth: 'teams-sso' })` lässt den Kernel
ein Teams-Tab-SSO-Token (`Authorization: Bearer`) prüfen — Signatur gegen
Entras JWKS (pro Tenant gecacht, Refetch gedrosselt), Tenant + App-ID eines
Bots der installierten, aktiven `@idaria/channel-teams`, Teams-/M365-Client,
delegiertes User-Token. Der Handler bekommt `req.teamsSsoUser`
(`{ oid, tenantId, appId, upn? }`). Wie `'public'`/`'custom'` braucht die Route
eine `permissions.public_paths`-Deklaration und die Operator-Freigabe; ein
Session-Cookie öffnet sie nicht. Dateien: `auth/teamsSsoVerifier.ts`,
`auth/teamsSsoGate.ts`, `platform/teamsSsoAudiences.ts`, Verdrahtung in
`index.ts` (`teamsSsoGateRef`). Builder-Codegen nutzt das für die Teams-Tabs
der `ui_routes` (`/p/<slug>/teams`, siehe `docs/security-architecture.md`
§5b-1).

### Plugin-Grenze, Modell-Gateway, Netz-Sandbox — Routen (Epic #2042 S3a)

Details im gleichnamigen Abschnitt am Ende dieses Dokuments. Neue Routen
(alle hinter der Admin-Session):

- `GET /api/v1/admin/model-work`, `POST /api/v1/admin/model-work/:id/cancel`:
  Operator-Jobs und Maintenance-Runs. Die Admin-Funktionen mit Modellaufrufen
  laufen über die Middleware `modelWork.middleware(kind)` als Job; sie
  antwortet `429 model_work.daily_budget_exhausted`, wenn das Tagesbudget
  verbraucht ist, und `503 model_work.unavailable`, wenn der Job nicht
  angelegt werden kann (die Route läuft dann nicht).
- `GET /api/v1/admin/model-gateway`: Aufrufe ohne Ausführungskontext und
  Fälle der Netz-Sandbox seit Boot (seit S3b: was verweigert wurde).
- `GET /api/v1/admin/agent-templates`, `GET /api/v1/admin/agent-templates/prefill`.
- Kernel-Service `maintenanceRun@1` (Embedding-Backfill als Maintenance-Run).
- Kernel-Services `operatorJobs@1` und `modelPassthrough@1`, nur für
  `system-module` (`src/platform/modelPassthrough.ts`): ein System-Modul mit
  eigener Modell-Schleife (dev-platform) öffnet einen Operator-Job und leitet
  Anthropic-Messages-Anfragen über den Kernel, der die Credentials hält.
- Kernel-Service `agentEnvelope@1` (S3b, nur für `system-module`,
  `src/platform/agentEnvelopeService.ts`): die Hülle genau eines Agenten per
  `agents.id`, ohne Modell; für `@idaria/ui-orchestrator`. Details im
  Abschnitt „S3b: Contract-Schritt“ am Ende.
- Kernel-Service `agentDirectory@1` (nur für `channel`-Plugins,
  `src/platform/agentDirectoryService.ts`): die Agenten, die eine Person in
  einem Kanal ansprechen darf, und was eine unadressierte Nachricht dort
  erreicht (Picker des Canvas-Channels). **Eine Quelle** mit
  `GET /api/v1/agents/directory`: beide rufen `buildAgentDirectory`. Der
  Service listet für das Principal, nach dem der Canvas-Channel die Turns
  routet (`user:<e-mail>`, sonst `user:custom:<subject>`). Er entscheidet nie,
  ob ein Turn läuft; das tut der `channelResolver` pro Turn.
- **Canvas-Turns mit Agent (`ChatTurnInput.agentId`).** Der Dispatcher
  (`orchestratorDispatcher.ts`, Stufe 0) löst `metadata.agentId` mit
  `resolveAgent` auf. Ist der Agent `bound` und deklariert der Kanal eine
  eigene `dispatch_service` (der Canvas-Präsentationshelfer), geht der Turn an
  diesen Service, mit `agentId` im Input (vom Dispatcher nach der Prüfung
  gesetzt, nie aus Metadaten gelesen) und `locale`; der Service arbeitet in der
  Hülle des Agenten (`agentEnvelope@1`). Eine Ablehnung und `/agent`-Befehle
  beantwortet weiter die Management-Schicht, ohne Helfer. Ein strukturierter
  Canvas-Turn (`canvasRefresh`, `action`, Canvas-Turn ohne Text) läuft nie als
  Modell-Turn beim Agenten: ohne Service endet er in `canvas_helper_unavailable`.

### Agent-eigene Trigger: Hooks, Wakeups, Routinen, Schedules, Batch-Jobs (#2082, Spec 2042 §5.12)

Ein Agent handelt ungefragt nur über einen Trigger; Frist, Limits und Budget
erzwingt der Harness, nicht der Prompt. Code unter `src/triggers/`, Verdrahtung
in `wiring.ts` (aus `index.ts` aufgerufen).

- **Kern:** `triggerStore.ts` (Migration 0093: `agent_triggers`, Occurrences
  mit Lease, Monats-Spend pro Agent und Instanz, Kontext-Aktivität, Audit),
  `triggerPolicy.ts` (Pflicht-`until`: einmalig 90 Tage, wiederkehrend/Hooks
  30 Tage; Mindestabstand 15 min, 1 min im Live-Meeting; Budget-Caps; Breaker
  nach 3 Fehlern bzw. 3 wirkungslosen Turns), `triggerEngine.ts` +
  `triggerChain.ts` (Kill-Switch aus 0073 auf Instanz-/Agent-Ebene, modellfreie
  Checks vor jedem Modell-Turn, Budget-Reservierung nur für Ketten mit Modell),
  `triggerWorker.ts` (Tick `TRIGGER_TICK_MS`, Claim mit
  `FOR UPDATE SKIP LOCKED`, nur Xact-Locks wegen Neon-Pooler).
- **Agenten-Tools** (`triggerTools.ts`): `on_event`, `wake_at`, `wake_every`,
  `list_triggers`, `cancel_trigger` — nur auf einem Turn mit Routines-Principal
  (`routineTurnContext`). Ein Trigger-Turn hat keinen, kann also keine Trigger
  setzen. `time`/`until` nehmen ISO-Zeitpunkte oder Dauern ab jetzt (`'3m'`,
  `'+2h'`, `'in 1d'`; Dauern bleiben der bevorzugte Weg, auch wenn der Turn seit
  ADR-0340/0350 Uhrzeit und Zone kennt).
  Ablehnungen folgen der Tool-Error-Konvention `Error: (code) …`, damit der
  Privacy Shield sie als Fehler durchreicht statt sie zu internieren.
  Trigger-Turns laufen über den `ChatAgent` des Agenten
  (`kernelExecutors.ts`) unter Modell-Call-Limit und Kosten-Meter;
  `[[nothing]]` sendet nichts.
- **Diskretion (S5, INV-9):** Ein Agent-Trigger speichert beim Anlegen
  Kontextschlüssel, Roster des Raums (eigenes Feld, nie aus dem Label-Set
  abgeleitet) und Label-Set des anlegenden Turns
  (`agent_triggers.labels` als `{ contextKey, readers, labels }`, `[]` = keine,
  beschädigt = unbekannte Leser). Der
  Turn eines Firings läuft darin geseedet (`runWithSeededDiscretion` aus
  `@idaria/orchestrator`) und wird wie der Turn einer Person geprüft. Eine
  zurückgehaltene Antwort wird nicht gesendet und zählt als Fehler. `post` und
  `deliver` prüft `refusedByDiscretion` gegen die gespeicherten Labels, schon
  beim Anlegen (`Error: (discretion)`). Routinen laufen in `runOnce` als Turn
  des ausführenden Agenten (Gateway-Kontext), auch bei „Jetzt ausführen“.
  Beim Senden liest `kernelExecutors.ts` die Leser des Raums frisch aus dem
  Kanal-Roster (`conversationReaders.ts`, Kriterium 24): für ein explizites
  Ziel immer (unbekannt = zurückgehalten), für den eigenen Raum des Triggers,
  wo der Kanal ihn vollständig kennt (sonst der Schnappschuss vom Anlegen).
  Der Roster wird mit dem geteilten Bot gelesen: ein Raum, den nur der eigene
  Bot eines Agenten sieht, ist unbekannt.
- **Explizite Ziele (Kriterium 24, Migration 0108):** Ein Operator gibt einem
  Agenten Zielkonversationen frei (`agent_recipient_grants`,
  `recipientGrants.ts`; `PUT/GET/DELETE /api/v1/operator/triggers/recipient-grants`,
  Body `{ agent_id, channel, conversation_id, delivery_ref?, label? }`,
  auditiert als `trigger.recipient_grant[_revoke]`). Ohne `delivery_ref` nimmt
  der Kernel für Teams die Referenz des geteilten Bots aus
  `teams_conversation_refs` (`bot_app_id = ''`), sonst `{ conversationId }`.
  Der Agent nennt ein Ziel nur per Grant-Id (`target` an `on_event`/`wake_at`/
  `wake_every`, Liste in `list_triggers` → `targets`); eine vom Modell gebaute
  Referenz wird abgelehnt. Der Grant wird beim Anlegen, vor jedem Firing und
  beim Senden geprüft; gesendet wird über seine aktuelle Referenz. Ruhezeiten
  und Rate-Limit gelten für das Ziel. `conversationIdOf` nimmt bei einer
  Bot-Framework-Referenz `conversation.id` vor `channelId` (`msteams`).
- **Proaktives Gate** (`proactiveGate.ts`, Migration 0094): Zustellung in den
  Kontext, in dem der Trigger entstand, oder an ein freigegebenes Ziel;
  Ruhezeiten und Rate-Limit pro Empfänger
  aus `proactive_recipient_profiles` oder `PROACTIVE_*`, Verschieben vor jedem
  Lauf. Live-Meetings sind ausgenommen, Routinen von den Ruhezeiten (nicht vom
  Rate-Limit).
- **Routinen** (`routineTriggers.ts`): Der Scheduler-Port des Routine-Runners
  ist durch Trigger ersetzt (ein Trigger pro Routine); der Runner selbst
  (`runTurn` auf dem rohen Orchestrator, Owner, Templates, Run-Historie) bleibt.
  Neu: Frist `routines.until` (Routines-Migration 0006), Rückfrage an den Owner
  drei Tage vorher, `manage_routine` `renew`, nach Ablauf pausiert.
- **Agent-Builder-Schedules** (`scheduleTriggers.ts`, Migration 0095): Der
  Minuten-Poller `src/scheduler/scheduleWorker.ts` ist entfernt. Jede aktive
  `agent_schedules`-Zeile hat genau einen headless Trigger (`headless.ts`:
  kein Empfänger, keine Ruhezeiten); Sync beim Boot, im stündlichen Sweep und
  direkt nach Builder-Create/Delete. Abgelaufene Schedules werden deaktiviert
  (`trigger.notice` im Audit), Verlängerung per
  `POST /api/v1/operator/agents/:slug/schedules/:id/renew`.
- **Batch-Jobs** (`batchJobs.ts`): Plugins registrieren über
  `batchJobRegistry@1`; der stündliche Sweep legt pro Job und Agent mit
  fälligen Einträgen einen Trigger an (`context_kind 'memory'`). Der
  Scratch-Promotion-Reaper (orchestrator-extras 0.2.0) hat kein eigenes
  Intervall mehr und promotet `visibility: 'private'`.
- **Plugin-Jobs** (`src/plugins/jobScheduler.ts`): nach 3 Fehlern in Folge nur
  noch Recovery-Probes, Fenster verdoppelt sich bis 1 h; kein Modell-Call.
- **Operator:** `/api/v1/operator/triggers` (`routes/operatorTriggers.ts`) und
  die Seite `/operator/triggers`. Abschalten: `TRIGGERS_ENABLED=false` oder der
  Kill-Switch unter `/api/v1/operator/execution`.
- **Seitenkanal (#2085, §5.13):** Das Kernel-Tool `deliver_data`
  (`deliverDataTool.ts`, `dataActions.ts`) ist nicht an `TRIGGERS_ENABLED`
  gebunden und steht auf jedem Orchestrator-Turn bereit; Details in §11
  „Daten-Seitenkanal“.

### System-Notices außerhalb eines Turns (Spec 2042 §5.10, Kriterium 37)

Geht ein Agent außer Dienst (deaktiviert, gelöscht, Archetyp-Plugin
deinstalliert), bekommt jede betroffene Home-Konversation genau eine
registrierte `system`-Notice (`agent_disabled`, `agent_deleted`,
`archetype_plugin_removed`), lokalisiert nach `ai_disclosure_locale`.
`platform/systemNoticeOutbox.ts` schreibt sie vor der Änderung in
`system_notice_outbox` (Migration 0109; Dedupe pro Agent, Art und Konversation
für 24 h unter einem Xact-Advisory-Lock) und sendet über
`conversationSendRegistry` mit dem geteilten Bot (nie als eigener Bot des
Agenten). Zustellung: Claim mit Lease (`FOR UPDATE SKIP LOCKED`), Abschluss nur
durch den Lease-Halter, verlorene Lease zählt als Versuch, nach 5 Versuchen
`failed`; ein Kanal, der noch nicht oben ist, verschiebt ohne Versuch. Der
Worker leert die Outbox beim Boot und jede Minute.

Operator-Jobs: die Routentabelle steht in `platform/operatorJobRoutes.ts`
(Agent-Builder-Skill-Verdict, Plugin-Builder-Turn/-Preview, Workflow-Designer,
Memory- und Issue-Tools).

### Slug-gebundener Zustand eines gelöschten Agenten (#1881, ADR-0218)

Memory, Graph-Scopes und Public-MCP-Key-Bindings hängen am Slug, der Delete gibt
den Slug frei. `platform/agentSlugState.ts` (Option `slugState` des
Operator-Agents-Routers, verdrahtet in `src/index.ts`):

- **`DELETE /api/v1/operator/agents/:slug`** verschiebt nach dem Registry-Reload
  `/memories/orchestrators/<slug>` und `/memories/contexts/<slug>` unter den
  Platzhalter-Slug des Tombstones (`deleted-<id>`, über `LabelledMemoryStore`,
  damit Discretion-Labels mitwandern) und löscht die `public_mcp_key_bindings`
  des Slugs. Antwort (`slug_state`) und Audit `agent.slug_state_moved` nennen,
  was passiert ist (`moved_to_slug`, `memory_moved`, `mcp_bindings_removed`,
  `failures`). Ein Fehler blockiert den Delete nicht.
- **Danach purgebar** über den Danger-Zone-Purge (ADR-0120), Achse `agent`,
  Selektor = Platzhalter-Slug.
- **`POST /api/v1/operator/agents`** und **`POST …/onboarding/first-agent`**
  lehnen einen Slug ab, unter dem noch Zustand liegt (Graph-Verlauf `<slug>::…`,
  `MemorableKnowledge` mit `origin_agent`, Memory-Baum, Binding):
  `409 slug_state_remains` mit `remaining`; Prüfung nicht möglich →
  `503 slug_state_unverifiable`. Der Graph wird nicht verschoben (externe IDs
  enthalten den Scope); Abhilfe ist der Purge des alten Slugs.
- Nicht abgedeckt (ADR-0218): Web-Chat-Tabs des alten Agenten, Quality-Guard
  `agent_overrides`, Routinen (#1745), slug-gebundene Tuning-Tabellen des
  Graph-Providers.

### Operator-Agent-Routen: Reichweite, Erststart, Template, Bestätigung (#2054, #2049, #2050, Epic #2042)

Router `routes/operatorAgents.ts` unter `/api/v1/operator/agents`, der
Agent-Builder-Router `routes/agentBuilder.ts` unter `/api/v1/operator`. Alle
hinter der Admin-Session. Sicherheitsseite: `docs/security-architecture.md` §5e.

**Neu**
- `GET /api/v1/operator/agents/:slug/reach` → `{ slug, systems[], connected_systems,
  covers_every_system, broad }`; je System `{ key: 'plugin:<id>'|'mcp:<id>', type:
  'plugin'|'mcp_server', ref, name, read, write, declared, via[] }`. Abgeleitet
  deterministisch in `agents/agentReach.ts` (Quellen: `agentReachSources.ts`):
  Plugin-Grants, MCP-Tool-Grants des Agenten und seiner Helfer,
  `plugin_mcp_grants` gehaltener Plugins. Read/Write aus Manifest-`side_effects`
  bzw. MCP-`readOnlyHint`; nichts deklariert = Read **und** Write,
  `declared: false`. `broad` = deckt jedes verbundene System ab und es gibt
  mindestens 2. Die Directory-Liste (`GET /api/v1/operator/agents`) trägt
  dasselbe Objekt als `reach` (`null`, wenn es nicht berechnet werden konnte).
- `GET /api/v1/operator/agents/onboarding` → `{ required, agent, capabilities[] }`.
  `required` solange es keinen Agenten aus Operator-Hand gibt (kein Agent, oder
  nur der unberührte Seed ohne Plugin-Zeile; `agents/firstAgentOnboarding.ts`).
  `capabilities` = installierte Capability-Plugins, nichts vorausgewählt.
- `POST /api/v1/operator/agents/onboarding/first-agent`, Body `{ name,
  description?, plugin_ids[], confirmBroadReach? }`: legt den ersten Agenten an
  (201) oder macht den unberührten Seed dazu (200). `plugin_ids` darf leer sein.
  `409 onboarding_not_required`, `400 not_a_capability_plugin` für IDs, die kein
  installiertes Capability-Plugin sind, plus die Breite-Reichweite-Prüfung.
- `GET /api/v1/operator/agents/:slug/template[?format=yaml]`: der Agent als
  **ein** `agent_templates`-Eintrag im Format des Manifest-Readers
  (`agents/agentTemplateExport.ts`, `agentTemplateManifest.ts`): Archetyp, Name,
  Beschreibungen, Instruktionen, Sprache, Persona, Quality, Antwortlänge
  (`verbosity`) und die IDs der aktivierten Capability-Grants. Nie
  Plugin-Config, Memory, Bindings, Verfügbarkeit oder Avatar. JSON default,
  `?format=yaml` als Download, `400 invalid_format`; ein Eintrag, den der
  Reader ablehnen würde, ist `409 template_export_invalid` statt einer kaputten
  Datei.
- `GET /api/v1/operator/agents/plugin-catalog`: jeder Eintrag trägt
  `capability: boolean` (`isCapabilityPlugin`); nur `true` wird Agenten
  angeboten.
- `GET /api/v1/operator/agents/:slug/graph` (Agent Builder): jeder Helfer-Knoten
  trägt `outOfService: { code, reason } | null`, Codes
  `helper_model_not_allowed` / `helper_name_conflict` (`helpersOutOfService`,
  dieselben Regeln wie die Laufzeit, #2050; siehe „Interne Helfer“ oben).

**Breite-Reichweite-Bestätigung** (`agents/broadReachGate.ts`,
`requireBroadReachConfirmation`). Fragt nur, wenn eine Änderung einen Agenten
breit macht (vorher nicht breit, nachher breit). Ohne `confirmBroadReach: true`
im Body: `409 broad_reach_confirmation_required` mit `{ message, change, slug,
reach }`. Gilt für `PUT|PATCH /api/v1/operator/agents/:slug/plugins`,
`PUT /api/v1/operator/mcp-grants`, Agent-Builder-Graph-Kanten `tool_grant`
(`POST /api/v1/operator/agents/:slug/graph/edges`),
`PUT /api/v1/operator/plugin-mcp-grants` (geprüft für jeden Agenten, der das
Plugin hält; die 409 nennt die Agenten) und den Erststart-Flow. Audit
`agent.broad_reach_grant` erst nach erfolgreichem Write; ein fehlgeschlagener
Audit-Write wird geloggt, der Grant nicht zurückgerollt. Dieselbe
Bestätigung gilt, wenn ein solcher Agent Default-Agent wird
(`PUT /api/v1/operator/default-agents` mit `confirmBroadReach`,
`change: 'default_agent'`, Audit `agent.broad_reach_default`).

**Nur Capability-Plugins.** Die Plugin-Grant-Routen (`PUT|PATCH
/:slug/plugins`) antworten auf einen **neuen** Grant eines Plugins, das kein
Capability-Plugin ist, mit `400 not_a_capability_plugin`. Bestehende Zeilen
bleiben und lassen sich weiter umschalten.

**Sitzungen lösen/löschen** (`POST /:slug/drain`, `POST /:slug/kill`, #1884).
Beide wirken auf die Web-Chats, die an den Agenten gebunden sind (`snapshot`,
ADR-0146): `drain` löst die Bindung und behält den Verlauf, `kill` löscht den Chat
auf dem Server. Unbekannter Slug → `404 not_found`; Antwort `{ ok, affected }`, die
Agenten-Seite zeigt die Zahl. Die Bindung ist server-eigen wie `resetAt`: ein
Client-`PUT /api/chat/sessions/:id` kann sie weder setzen noch entfernen
(`mergeServerProactiveMessages`); vorher ging sie mit dem ersten Client-PUT
verloren, und `drain`/`kill` fanden nie einen Chat. Grenze: ein Browser, der einen
gelöschten Chat noch lokal hat, legt ihn beim nächsten Laden wieder an (ohne
Bindung); der Bestätigungstext sagt das.

**Agent anlegen: Fehlercodes** (`POST /api/v1/operator/agents`, #1885). Ein
Slug, der nicht `AGENT_SLUG_RE` entspricht (exportiert von `@idaria/orchestrator`,
`configStore.ts`), ist `400 invalid_body` mit `issues[].path = 'slug'` statt
`409 config_validation`; ein vergebener Slug ist `409 slug_taken` (`slug`). Die
Agenten-Seite übersetzt diese Codes (`useAgentApiErrorText.ts`), behält die
Formularwerte bis zur Antwort, und das `pattern` der Slug-Felder kompiliert unter
dem `v`-Flag der Browser (`web-ui/app/_lib/agentSlug.ts`).

**Entfernt** (ohne Kompatibilitätsschicht)
- `POST /api/v1/operator/agents/fallback/rehydrate` („Standard auf alle Plugins
  zurücksetzen“, #2054).
- Plugin Builder (`/api/v1/builder`, #2049): `GET /drafts/:id/quality`,
  `PATCH /drafts/:id/persona`, `PATCH /drafts/:id/quality`,
  `POST /drafts/:id/preview-prompt` (samt `builderQuality.ts`,
  `builderPreviewPrompt.ts`) und die Builder-Tools `set_persona_config` /
  `set_quality_config`.

### Plugin Builder: nur Capability-Plugins, Preview als Draft-Agent (#2049, Spec 2042 §5.10)

**Output.** Der Plugin Builder (`/store/builder`, `plugins/builder/`) erzeugt
nur Capability-Plugins, Manifest-Kind `integration` oder `tool`. Optionales
`spec.kind`; fehlt es, wird es abgeleitet: `integration`, wenn das Plugin ein
externes System mit Credentials erreicht (`depends_on`, OAuth-Provider,
Secret-/OAuth-Setup-Feld), sonst `tool`. `template` wählt nur das Code-Layout
und bleibt bewusst getrennt. Boilerplates `middleware/assets/boilerplate/integration`
(Client + Toolkit) und `…/tool` (nur Toolkit); `plugin.ts` registriert jedes
Toolkit-Tool über `registerTools.ts` (`ctx.tools.register`, Schema aus
`z.toJSONSchema`) und gibt `{ close }` zurück. Keine Persona, kein `AGENT.md`,
kein `prompt_partial`-Skill, kein `llm.prefers`, keine Delegation über
`ctx.subAgent`: `permissions.subAgents` wird in der Builder-Spec abgelehnt (ein
Capability-Plugin konsultiert nie einen Agenten, §5.4). Alte Drafts laden
weiter (Persona-/Quality-/Skill-Keys werden beim Lesen entfernt, alte
Template-IDs `agent-integration`/`agent-pure-llm` als Alias gelesen); ein
Patch, der sie setzt, wird mit Verweis auf den Agent Builder abgelehnt.

**Preview-Draft-Agents** (`plugins/builder/previewDraftAgents.ts`,
`previewChatService.ts`, Migration 0085).
- Eine Preview ist ein Turn eines Draft-Agenten: `agents`-Zeile mit Status
  `draft`, Slug `builder-preview-<draft>`. Das Präfix ist reserviert: Create
  lehnt es ab, auf einem solchen Slug sind nur GET und DELETE erlaubt, und die
  Zeile erscheint nicht im Directory, im Erststart-Flow oder in einem
  Grant-Angebot. Die Registry baut nie einen Draft.
- Angelegt pro Builder-Draft beim ersten Preview-Turn (`ensure`); ohne Zeile
  läuft der Turn nicht (`builder.preview_draft_agent_unavailable`, nichts
  gespeichert).
- Entfernt, wenn die Preview endgültig schließt (`PreviewCache.onClosed`:
  Eviction, Draft verworfen, Logout, Shutdown), **nicht** beim Rebuild. Was ein
  Crash liegen lässt, räumt der Boot-Sweep ab; kam der Agent-Store erst nach
  dem Boot, läuft der Sweep lazy beim ersten Gebrauch. Entfernt wird nur, was
  Status `draft` hat.
- Der Turn selbst läuft die Model-Loop im Speicher, nur mit den Tools, die das
  Draft-Plugin registriert hat (auf dem Preview-Handle erfasst, nie in der
  Kernel-Registry), neutraler Prompt mit „Preview“-Markierung aus Identity,
  Kind und Playbook. Die Zeile ist Identität und Buchhaltung des Draft-Agenten;
  sie hält keine Grant-Zeile. Ausgabe nur im Builder-SSE hinter der
  Admin-Session.

**Workspace-Editoren.** Beschreibung und Einsatzbereich werden nach
einer Eingabepause oder beim Verlassen gespeichert. Bei Setup-Feldern sendet
die Web-UI den zuletzt gelesenen Stand als `expectedSetupFields` mit. Der
Spec-PATCH meldet `409 builder.setup_fields_changed`, wenn die Basis nicht
mehr aktuell ist. Der Client liest die Felder erneut und übernimmt Änderungen
an anderen Feldern. Wurde der bearbeitete Wert gleichzeitig geändert, zeigt er
den Konflikt an. Der Templatewechsel lädt Slotliste und Editor-Typen neu.
Der erfolgreiche Build-Status liefert die kanonische `templateId`, die der
Publish-Dialog mit der aktuellen Vorlage abgleicht (ADR-0230).
Leere neue Entwürfe beginnen mit `tool`. Für einen externen Client
wählt der Builder `integration`, bevor er Slots schreibt.

**Vorschau-Turns.** Die Modellnutzung trägt eine Turn-ID und die Session
`builder-preview:<draftId>`. Die Nutzungsseite fasst Vorschau und Builder
zusammen und zählt einen Entwurf einmal. Eine Modellablehnung markiert den
Nutzereintrag mit `status: declined`. Die UI rendert den Systemhinweis aus
`turn_declined` bzw. dem gespeicherten Status. Abgelehnte Nachrichten gehen
nicht in den Modellkontext späterer Vorschau-Turns (ADR-0236).

### Plugin Builder: Build-Status, Smoke, Drafts löschen (Welle 5, W20)

- **Build-Status** (ADR-0230): `plugins/builder/previewWarmBuild.ts` ist der
  einzige Emitter von `build_status` (Auto-Rebuild in `index.ts` und
  Preview-Routen). `building` nur bei echtem Build, jedes `failed` genau einmal
  mit `buildN` und stabilem Code; fehlende Test-Credentials bleiben `ok` mit
  `missingSetupKey`. `GET /drafts/:id/preview/status` meldet einen grünen
  letzten Build bei kaltem Cache als `ok` + `warm: false`;
  `PUT|DELETE /drafts/:id/preview/secrets` planen einen Rebuild.
- **Runtime-Smoke** (ADR-0232): eigene Stub-Aktivierung der frischen ZIP
  (`smokeMode`, Stub-Werte `'smoke-test'`, Verzeichnis `<draft>-<rev>-smoke`),
  nie der warme Preview-Handle; Tools mit `side_effects: 'write'` werden nicht
  aufgerufen; `validation_failed` ist ein Fehlschlag, `auth_rejected` nicht.
- **`DELETE /drafts/:id`** verwirft zusätzlich die Test-Credentials des Drafts
  (Vault-Namespace `core.builder-preview:<user>:<draft>`).
- **`DELETE /drafts/:id/permanent`** (nur Owner, nur bereits gelöschte Drafts,
  sonst `404`) entfernt einen Draft endgültig; UI: „Endgültig löschen“ in der
  Liste gelöschter Drafts.
- **Täglicher Purge** (`plugins/builder/draftPurge.ts`, gestartet in
  `index.ts`): gelöschte, veröffentlichte Drafts nach der Grace-Period samt
  Test-Credentials. Unveröffentlichte gelöschte Drafts bleiben bis zum
  endgültigen Löschen.
- **Profil-Snapshots/Bundles** tragen `knowledge/slots.json` (Slot-Code);
  Import stellt ihn wieder her (Draft-Quota vor jeder Plugin-Installation),
  Rollback schreibt Spec + Slots in den Draft (nur eigener Draft).

### Plugin Builder: ein Turn pro Draft, Stopp auf dem Server (#2214)

Seit #1899 läuft ein Builder-Turn nach einem Disconnect weiter. `DraftTurnLock`
(`plugins/builder/draftTurnLock.ts`, eine Instanz in `index.ts`, geteilt von
Chat-Route und AutoFix) lässt pro Draft genau einen laufenden Turn zu.

- **`POST /drafts/:id/turn`** auf einem belegten Draft antwortet
  `409 builder.turn_in_progress` mit `turnId` und `source` (`chat` |
  `auto_fix`). Die UI hängt sich über `GET …/turn/:turnId/resume` an den
  laufenden Turn und gibt die nicht gesendete Nachricht zurück ins Eingabefeld.
  Ablehnen statt Warten: eine wartende Nachricht liefe gegen eine Spec, die der
  Operator noch nicht gesehen hat, und der Request bliebe bis zum Turn-Timeout
  (15 min) offen. AutoFix überspringt einen Trigger auf einem belegten Draft,
  ohne einen Versuch zu verbrauchen.
- **`POST /drafts/:id/turn/:turnId/stop`** (nur Owner, `404` sonst) bricht den
  Turn ab und wartet bis 25 s auf sein Ende: `200 { status: 'stopped' |
  'stopping' | 'not_running' }`. Ein Stopp trifft nur die genannte `turnId`.
- **Ablauf eines Stopps.** `RunBuilderTurnOptions.signal` (das `AbortSignal`
  des Locks) beendet die Event-Loop von `runTurn` sofort. Tool-Aufrufe, die
  schon laufen, wartet der Turn ab (`STOP_TOOL_DRAIN_MS` = 20 s,
  `plugins/builder/turnStop.ts`), neue lehnt die Tool-Bridge ab; offene
  Choice-Karten des Drafts bricht `UserChoiceCoordinator.cancelForDraft` ab.
  Bereits gemeldete Patches und Tool-Ergebnisse gehen noch raus, dann
  `error builder.turn_stopped`. Ein gestoppter Turn schreibt keinen
  Assistant-Eintrag. Der Sub-Agent hält über `AskOptions.signal`
  (harness-orchestrator) an der nächsten Grenze an: `LocalSubAgent` vor jedem
  Model-Call und vor dem Tool-Dispatch, der CLI-Sub-Agent vor dem Re-Prompt.
  Ein laufender Model-Call läuft aus, kann den Draft aber nicht mehr ändern.
- **Timeout.** Chat- und AutoFix-Turns brechen nach dem Turn-Budget über
  denselben Abort ab (`error builder.turn_timeout`).
- **Detached-Turn.** Das `finally` des Turn-Tasks wirft nicht mehr:
  `finalize()` ist abgesichert, der Lock wird immer freigegeben.
- **Rückfragen.** Eine offene Frage bleibt im Chat. Die Choice-Karte bietet
  konkrete Optionen, eine freie Antwort und Schließen. Der vorhandene
  Owner-Endpunkt akzeptiert dazu `value`, `answer` oder `cancel: true`.
  Nach fünf Minuten läuft die Karte ab und verschwindet auch in anderen
  Tabs. Die freie Antwort zählt als Chat-Eingabe (ADR-0235).
- **Grenze.** Der Lock liegt im Speicher wie Ring-Buffer und Choice-Karten:
  ein Turn überlebt keinen Neustart, sein Lock auch nicht. Mehrere
  Middleware-Instanzen teilen ihn nicht.

Tests: `test/builder/draftTurnLock.test.ts`, `test/builder/builderAgentStop.test.ts`,
`test/builder/builderChatRoutes.test.ts` (§ #2214), Web-UI
`BuilderChatPane.stop.test.tsx`.

### Security-Fasttrack W00 (Welle 5, 2026-11-26; ADR 0175–0178)

- **MCP-OAuth-Callback (#1908, ADR-0175).** `completeAuthorization(state, code, iss,
  completingUserKeyFor)` speichert nur, wenn die abschließende Session auf den Starter des Flows
  abbildet; sonst `McpOAuthCompleterMismatchError` (403, nichts gespeichert). Der Callback bleibt
  Public Path; `createOptionalSession` (`auth/requireAuth.ts`) hängt eine gültige Session an, ohne
  selbst 401 zu antworten. Ausnahme nur Desktop-Kernel (`isDesktopLoopbackKernel` →
  `mcpOAuthSessionlessCallback`). Der Auth-Failure-Hook in `index.ts` startet keinen Flow mehr und
  schreibt keine Authorize-URL in den Modelltext.
- **Tool-Ausgaben pro Turn (#1961, ADR-0177).** `PerTurnBuffer` (`@idaria/diagrams`); Office
  und Diagrams legen Ausgaben unter der Turn-ID ab, der Sink (im Turn-Kontext aufgerufen) leert
  nur den eigenen Turn. Vertrag dokumentiert an `NativeToolAttachmentSink`. Seit #2303 leert
  auch ein CLI-Turn die Sinks (`CliChatAgentDeps.drainTurnAttachments` →
  `Orchestrator.drainCliTurnAttachments`, im erfassten Turn-Kontext) und liefert die Dateien am
  `done`-Event aus.
- **Signierte Links routengebunden (#1979, ADR-0176).** HMAC über `<route prefix><key>.<exp>`,
  Router prüfen ihr Key-Layout.
- **Abgelaufene Datei-Links erneuern (#1964, ADR-0266).** `POST /api/v1/files/renew`
  (`routes/fileLinkRenew.ts`, hinter `requireAuth`; Web-Chat über `/bot-api/v1/files/renew`),
  Body `{ url }` → `200 { url, expiresAt }`: neuer Link für denselben Key mit der normalen TTL
  des Plugins, ohne neu zu rendern. Regel: Session + Signatur gültig bei ignoriertem `exp` +
  ursprüngliches `exp` höchstens 30 Tage alt. Fehler `400 file_link.bad_request`,
  `401 file_link.session_required`, `403 file_link.invalid_signature`,
  `404 file_link.unknown_route`, `410 file_link.too_old`; Ablehnungen werden mit gehashter
  Key-ID geloggt (`[file-links] renew refused`), nie mit URL/Signatur. Kernel-Service
  `fileLinkRenewal@1` (`services/fileLinkRenewal.ts`, plugin-api 1.110.0): Office (`/documents/dl`)
  und Diagrams (`/diagrams/dl`) registrieren je einen Renewer (`linkRenewer.ts`). Web-Chat:
  `app/_components/chat/FileAttachments.tsx` + `app/_lib/fileLinkRenewal.ts` erneuern beim
  Rendern, bei `onError` des Bildes oder beim Klick nach Ablauf.
- **Attachments (#1960/#1962, ADR-0178).** `ChatTurnInput.storedAttachments`
  (`StoredTurnAttachment`, channel-sdk 0.3.16) ist die einzige Quelle für Storage-Keys; der
  `[attachments-info]`-Parser ist entfernt. Ingest bindet jeden Key an den Raum des Turns
  (`AttachmentReader.bindToCurrentConversation`), Lesen braucht eine Bindung an den aktuellen
  Raum. Store `attachmentBindings` immer publiziert (Postgres, sonst In-Memory). CLI-Agents
  tragen `sessionScope` in den Loopback-Scope und binden ebenso. Migration `0114` löscht
  Bindungen für Office-/Diagram-Keys. Teams setzt das Feld ab dem Release nach 0.45.1.

## 4. Migration Managed Agents → Lokal

### Warum migriert

Managed Agents sind Anthropic-gehostete Beta-Feature. Wir nutzen sie nur
als Skill-Wrapper (unser Memory liegt eh lokal, Session-State haben wir
selbst). Für Produktions-kritische Unternehmensintelligenz ist der
Vendor-Lock-in + Beta-Risiko nicht tragbar. Lokal läuft außerdem
`messages.create` direkt, d.h. 1:1 im eigenen Process, voll loggbar, voll
testbar.

### Was dabei wegfiel

- `services/odooAgent.ts` (Managed-Agent-Client) — gelöscht
- `routes/odooProxy.ts` (HTTP-Proxy für Managed Agents) — gelöscht
- `routes/internal.ts` (Confluence-HTTP-Proxy) — gelöscht
- `routes/internalShared.ts` (Agent-Token-Auth-Middleware) — gelöscht
- Env: `AGENT_PROXY_TOKEN`, `CLAUDE_*_AGENT_ID`, `CLAUDE_*_ENVIRONMENT_ID`
  (entfernt aus config.ts und .env.example)

### Was extrahiert wurde

Die Kernlogik (Whitelists, Red-Lines, Space-Scoping, EntityRef-Publish)
ist in `odooCore.ts` und `confluenceCore.ts` gewandert. Das sind
**Single-Source-of-Truth**-Module: sowohl die früheren HTTP-Proxy-Routes
als auch die heutigen Toolkits hängen dran. Falls HTTP-Proxies mal wieder
gebraucht werden (externe Consumer), reimplementierbar als dünne Wrapper.

### Skill-Integration

Die Skills (`skills/<name>/SKILL.md`) waren für die Managed-Agent-Runtime
geschrieben (Bash/curl/$env-Variablen). Statt alle drei zu rewriten, wird
der **Runtime-Override** beim Sub-Agent-Bootstrapping (in `index.ts`,
Funktion `buildSubAgentSystemPrompt`) vorangestellt: der Sub-Agent wird
explizit instruiert, die HTTP/curl-Abschnitte zu ignorieren und direkt die
Tools zu nutzen. Funktionierte on first try.

---

## 5. Memory-System

### Zwei Memory-Typen

1. **Orchestrator-Memory** — das Anthropic-eigene `memory_20250818`-Tool.
   Der Orchestrator nutzt ein **virtuelles `/memories`-Verzeichnis**,
   dessen Inhalt physisch auf der Middleware liegt (nicht bei Anthropic).
2. **Session-Transkript** — vom `SessionLogger` geschrieben, *nicht* vom
   Modell. Jeder abgeschlossene Turn wird an eine tagesweise `.md`-Datei
   unter `/memories/sessions/<scope>/YYYY-MM-DD.md` angehängt.

### MemoryStore als Port

```ts
interface MemoryStore {
  list / fileExists / directoryExists / readFile /
  createFile / writeFile / delete / rename
  appendFile?   // #1753, ADR-0322, plugin-api 1.113.0
}
```

**Anhängen (#1753, ADR-0322).** `appendFile` ist optional; Aufrufer gehen über
`appendToMemoryFile(store, path, text)` (plugin-api), das ohne `appendFile` auf Lesen + Schreiben
zurückfällt. Postgres hängt in einem Statement an (`content || $2`), In-Memory ebenso;
`LabelledMemoryStore` und `ScopedMemoryStore` reichen es mit ihren Schreib-Prüfungen durch
(andere Decorators nutzen den Rückfall). Nutzer: der `SessionLogger` (Tages-Transkript, nie mehr
zurückgelesen) und das **Zustell-Journal** des Web-Chats: eine Routine-Zustellung schreibt eine
Zeile `{ message, at }` nach `/memories/chat-sessions/<id>.deliveries.jsonl`, statt das
Chat-Dokument neu zu schreiben. `ChatSessionStore.get`/`list` lesen Dokument + Journal, der
nächste `save` (Client-PUT, Turn-Spiegel, Reset) schreibt das zusammengeführte Dokument und
löscht das Journal; `delete` nimmt es mit.

Heute: `FilesystemMemoryStore` (Pfad-Traversal-Schutz, Null-Byte-Schutz,
URL-encoded-`..`-Schutz). Austauschbar gegen Postgres/S3 ohne
Call-Site-Änderung. Diese Abstraktion kostet fast nichts und macht
spätere Migrationen trivial.

### Namespace-Konventionen (im Orchestrator-System-Prompt festgeschrieben)

- `/memories/_rules/` — **Gepflegte Regeln aus dem Repo.** Wird beim
  Startup aus `middleware/seed/memory/_rules/` kopiert. Modus `missing`
  bedeutet: neue Files werden angelegt, existierende nicht überschrieben
  (Runtime-Edits bleiben). Modus `overwrite` würde pinning erzwingen.
  Für Agents nur lesbar (#1827, Deny-Prefix in `ScopedMemoryStore`): jede
  Datei hier wirkt für alle Agents und Accounts, darum entstehen Regeln nur
  über den Repo-Seed. Der `DurableRulesMemoryStore`-Hook feuert damit aus dem
  Chat nicht mehr. Seit ADR-0185 (#1831) gleicht `runDurableRulesSync`
  (`src/services/durableRulesSync.ts`) die Regel-Einträge beim Boot und nach
  einem Purge `axis:'all'` mit den Dateien ab: exakter Pfad-Match, geänderte
  Datei → Text + Embedding aktualisiert, gelöschte Datei → Eintrag gelöscht
  (Audit-Actor Nil-UUID). `scripts/backfill-durable-rules.ts` bleibt für den
  manuellen Lauf.
- `/memories/customers/<name>.md` — stabile Fakten pro Kunde.
- `/memories/observations/YYYY-QX.md` — Zeitstempelbezogen.
- `/memories/sessions/<scope>/YYYY-MM-DD.md` — Transkripte, *geschrieben
  von der Middleware*, nicht vom Modell. Modell soll bei Rückbezug
  reinlesen, nicht standardmäßig.

### Session-Transkript-Format

Jeder Turn-Block:
```md
### HH:MM:SS.mmmZ

**User:**

<user-message>

**Assistant:**

<assistant-answer-as-markdown>

*Telemetrie: tools=N, iterations=N*

<!-- entities: [{"s":"odoo","m":"hr.employee","id":42,"n":"Müller"}, …] -->

---
```

Die Millisekunden-Präzision im Heading ist **kritisch** — ohne sie
kollidieren back-to-back-Turn-IDs bei der Graph-Ingestion.
`sessionTranscriptParser.ts` nutzt dieses Format rückwärts. Jede Änderung
am Renderer in `sessionLogger.ts` muss im Parser gespiegelt werden, sonst
verschluckt der Backfill stumm.

---

## 6. EntityRef-System (Turn-Korrelation)

### Problem, das gelöst wird

Wenn der Sub-Agent `odoo_execute` auf `hr.employee` mit `search_read`
aufruft, liefert Odoo Records mit IDs. Diese IDs gehen normalerweise
verloren, sobald der Agent eine Prose-Zusammenfassung zurückgibt. Für
den Knowledge-Graph brauchen wir die strukturierten IDs aber permanent.

### Pipeline

1. **Publish:** In `odooCore.executeOdoo` (bzw. `confluenceCore.*`) wird
   nach erfolgreichem Call `extractOdooEntityRefs(...)` gelaufen, und
   jede gefundene Ref wird auf `entityRefBus.publish(ref)` gesetzt.
2. **Tagging:** `bus.publish` liest `turnContext.current()` und emittiert
   `{ ref, turnId }`.
3. **Collect:** Der Orchestrator ruft `bus.beginCollection(turnId)` am
   Turn-Start — der resultierende Listener filtert hart auf genau dieses
   Turn-Id.
4. **Drain:** Am Turn-Ende (oder im `finally`) `collection.drain()`, und
   die Refs fließen in `sessionLogger.log({ ..., entityRefs })`.
5. **Persistieren:** Der SessionLogger hängt die Refs als HTML-Kommentar
   ans Markdown **und** feedet sie in `knowledgeGraph.ingestTurn`.

### TurnContext via AsyncLocalStorage

- **Datei:** `services/turnContext.ts`
- **Warum ALS:** die Alternative wäre, turnId durch alle Funktions-
  signaturen zu schleifen — unzumutbar bei 4–5 Hops.
- **`run(turnId, fn)`** — für `orchestrator.chat()` (normale async fn).
- **`enter(turnId)`** — für `orchestrator.chatStream()`. ALS.run ist
  inkompatibel mit Async-Generators (kann nicht um `yield` herum), daher
  `enterWith`. Scope endet mit dem HTTP-Request-Resource-Lifecycle.
- **Filter per turnId** schützt gegen Cross-Contamination bei parallelen
  Teams-Konversationen.

### Entity-Extraktoren

- **Odoo** (`odooEntityExtractor.ts`):
  - `search_read` / `read` → Record-Array mit `{id, name, display_name?}`
  - `search` → ID-Array
  - `search_count` / `read_group` / `fields_get` → []
- **Confluence** (`confluenceEntityExtractor.ts`):
  - `getPage` / `getPageByTitle` → single page with `{id, title}`
  - `search` / `getChildren` → `{ results: [...] }` mit optionalem
    `content`-Wrapper pro Eintrag

---

## 7. Knowledge Graph

### Aktueller Stand

`InMemoryKnowledgeGraph` in `services/inMemoryKnowledgeGraph.ts`. Lebt
im Prozess, verlorenbei Restart. **Disk bleibt Source-of-Truth** — der
Backfill beim Startup restored den Graph aus `/memories/sessions/**.md`.

### Schema

- **Node-Typen:** `Session`, `Turn`, `OdooEntity`, `ConfluencePage`.
- **Edge-Typen:** `IN_SESSION` (Turn → Session), `NEXT_TURN`
  (chronologische Chain pro Session), `CAPTURED` (Turn → Entity).
- **Node-IDs (stabil, deterministisch):**
  - `session:${scope}`
  - `turn:${scope}:${isoTimestamp}` — Millisekunden-Präzision nötig
  - `${system}:${model}:${externalId}` für Entities

### Ingest-Pfad

`SessionLogger.log()` schreibt zuerst Markdown, dann ruft
`graph.ingestTurn(...)`. Fehler beim Graph-Ingest sind geswallowed, damit
das Transkript auf Disk immer konsistent bleibt. Fehler beim Markdown-
Write unterdrücken den Graph-Ingest (keine halb-konsistenten Zustände).

### Backfill

`graphBackfill.ts`: walkt alle `<scope>/*.md`, parst jeden Turn-Block mit
`sessionTranscriptParser.ts`, ruft `graph.ingestTurn()` pro Turn. Wird in
`index.ts` direkt nach Graph-Erzeugung aufgerufen, bevor der HTTP-Server
startet. Logged `scopes=N files=N turns=N skipped=N`.

### Dev-Query-API (nur lokal)

- `GET /api/dev/graph/stats`
- `GET /api/dev/graph/sessions`
- `GET /api/dev/graph/session/:scope`
- `GET /api/dev/graph/neighbors?nodeId=...`

Alle hinter `DEV_ENDPOINTS_ENABLED=true` **und** der Operator-Session
(Issue #669 — vorher waren sie unauthentifiziert). Die Operator-Flächen
(KG-Lifecycle, KG-Priorities, Plugin-Domains) hängen nicht mehr an diesem
Flag, sondern liegen unter `/api/v1/admin/kg-*` bzw. `/api/admin/domains`.
Siehe `docs/security-architecture.md` §10.

### Agent-Query-Tool

`query_knowledge_graph` (in `tools/knowledgeGraphTool.ts`). Query-Typen:
- `stats`
- `list_sessions` (most-recent first, `limit` param)
- `find_entity` (`name_contains`, `model`, `limit`)
- `session_summary` (`scope`)

Wird vom Orchestrator aufgerufen, wenn der User auf prior art verweist.
End-to-End verifiziert: der Orchestrator nutzt das Tool von selbst, ohne
dass man ihn zwingt. `find_entity` (und das Sub-Agent-Tool `query_graph`)
bleiben bei `name_contains`, also einer Substring-Suche.

### Exakte Entity-Auflösung: `findEntities({ model, id })` (plugin-api 1.21.0)

`FindEntitiesOptions.id` adressiert genau einen Datensatz über seine Quell-ID
(`props.id`, Odoo-Record-ID oder Confluence-Page-ID). Beide Backends
vergleichen als String nach `trim()` (`7` ≡ `'7'`), eine fehlende oder leere
ID liefert `[]`, nie einen Nachbar-Datensatz; mit `nameContains` kombiniert
gelten beide Bedingungen. Die extras-Wrapper reichen `opts` unverändert durch.
`nameContains` bleibt Suche, keine Identität: `'7'` trifft 7, 17 und 70.

Der Verifier nutzt das an zwei Stellen: `GraphEvidenceFetcher` löst jedes
Entity-Handle mit ID (`odoo:hr.employee:7`, `hr.employee:7`) exakt auf und
prüft Modell/ID/System des Treffers nach; ein Claim mit so einem Handle
bekommt nur diese Datensätze (kein Modell-Sample, keine Namenssuche), fehlt
der Datensatz, bleibt der Claim `unverified`. `DeterministicChecker.checkGraph`
prüft `odooRecord.id` exakt; ein Miss ist dort ebenfalls `unverified` (der
Graph ist ein Teil-Spiegel, fehlend heißt nicht falsch). `EvidenceJudge`
stuft ein Verdikt, das einen anderen Datensatz eines gepinnten Modells zitiert,
auf `unverified` herab. Nur `OdooEntity`/`ConfluencePage` — Plugin-Namespaces
(`PluginEntity`) sind über `findEntities` nicht erreichbar. Begründung und
Grenzen: `docs/security-architecture.md` §7c.

### MemorableKnowledge-Lebenszyklus (ADR-0190, #1819/#1835/#1861/#1862/#1864)

- **Retired Turns.** `deleteMemory` (Löschen auf `/memories`, Verwerfen im Chat,
  aufgelöste Widerspruchs-/Duplikat-Paare, Auto-Merge) setzt auf jedem Quell-Turn
  `properties.promotionRetired = { at, reason }`. Live- und Bulk-Promotion überspringen
  solche Turns (`reason=retired`); ein manueller Save bleibt möglich.
- **Ein Promotion-Pfad.** `createBulkPromotionService` bekommt einen eigenen
  Excerpt-Extractor (Stored-Text-Privacy-Scope) und setzt `excerptRequired`,
  `originAgent` (aus `<agentSlug>::…` der Turn-Scope) und die Member-Owner wie der
  Live-Pfad. Turns ohne Personen-Owner (`key:<id>`, Public API) sind keine Kandidaten.
  Ergebnis `promotePhase.skipped` zählt bewusst ausgelassene Turns.
- **Diskretion im Bulk-Pfad (ADR-0263, #2294).** Der Kernel dekoriert `bulkPromotion@1`
  (`withBulkPromotionGate`, `discretion/bulkPromotionGate.ts`): jeder Kandidat wird gegen die
  gespeicherten Turn-Labels mit der Live-Flow-Regel geprüft (`mayPromote`, plugin-api 1.109.0);
  verweigert = `skipped` + Audit `target: bulk-promotion`, Fehler = verweigert.
- **Zurückholen (#2295).** `GET /api/v1/admin/bulk-promote/retired` listet ausgeschlossene
  Turns (ID, Grund, Zeit, Agent), `POST …/unretire { turnId }` entfernt `promotionRetired`
  (Admin-Audit `memory.promotion_unretire` vorab; Turns ohne Personen-Owner → 409). UI:
  Admin › Bulk Promotion. `deleteExcerpt` schließt offene Excerpt-Paare
  (`closed_reason: excerpt_deleted`).
- **Auto-Merge** (`kg_auto_merge_enabled`, Default an; `kg_auto_merge_threshold`
  Default 0.98, Flag-Floor 0.90): löst nur Paare mit gleichem Text (Kind/Summary/
  Rationale ohne Groß-/Kleinschreibung, Leerraum, Satzzeichen) und entfernt nur
  maschinell erzeugte, nicht von einer Person korrigierte Einträge (`created_by`
  `auto:`/`system:`/`scratch-reaper`, kein `corrected_at`). `KG_AUTO_MERGE_ENABLED`
  greift nur, wenn die Config das Feld nicht enthält (Installationen von vor dem Feld). Audit als `system:auto-merge` über
  `AclMutationOptions.systemActor` (nil-UUID + Label, `resolved_by: null`).
- **Paare.** Löschen schließt offene `Inconsistency`/`MergeCandidate`/
  `ExcerptMergeCandidate`-Paare (`closed_reason: memory_deleted`); eine Auflösung, die
  eine gelöschte Seite behalten würde, wirft `keeper_missing` (HTTP 409).
- **Widerspruchs-Judge:** `maxTokens` 500; verlorene Verdicts lassen
  `last_inconsistency_check_at` ungesetzt und zählen `inconsistency_lost_verdicts`
  hoch (`last_inconsistency_attempt_at`; Queue: nie versuchte Einträge zuerst). Nach
  3 verlorenen Läufen (`INCONSISTENCY_MAX_LOST_VERDICTS`) gilt der Eintrag als geprüft
  mit `inconsistency_check_outcome: 'verdict_lost'`.

### Structured Datasets — CSV Import (#430)

Separate Ablage neben dem eigentlichen Graph — bewusst KEINE Graph-Node-
Explosion pro Zeile (Node-Properties sind GIN-indexiert, siehe
`ingestEntities`-Doku). Relationale Sidecar-Tabellen `datasets` +
`dataset_rows` (Migration `packages/harness-knowledge-graph-neon/src/
migrations/0029_datasets.sql`); pro Dataset genau EIN `Dataset`-Graph-Node
(`PluginEntity`, `system='dataset'`) für Recall/Zitation.

- **Interface:** `KnowledgeGraph.{ingestDataset,listDatasets,getDataset,
  queryDatasetRows,deleteDataset}` plus das **optionale** `countDatasets`
  (`plugin-api/src/knowledgeGraph.ts`; `listDatasets` nimmt seit #532 auch
  `offset` — additiv, plugin-api 1.7.0), implementiert in
  `@idaria/knowledge-graph-neon` (echtes SQL) UND
  `@idaria/knowledge-graph-inmemory` (volle Parität, kein Stub). Die
  extras-Wrapper (captureFiltering/inconsistencyTriggering/mergeTriggering)
  reichen `countDatasets` nur durch, wenn der innere Graph es kann —
  keine fabrizierten Totals.
- **Import:** `POST /api/v1/datasets` (multipart CSV, `src/routes/
  datasets.ts`) sowie automatisch bei CSV-Chat-Attachments
  (`attachmentExtract.ts`'s `isCsvAttachment` branch in `orchestrator.ts`'s
  `ingestAttachments` — ersetzt den bisherigen 20.000-Zeichen-Text-Cutoff
  für CSVs).
- **Privacy:** jede importierte Zeile läuft vor dem Schreiben durch den
  bestehenden C0-Regex-Baseline-Detector (`@idaria/plugin-privacy-guard`'s
  `createBaselineDetector`/`maskPrompt`) — dieselbe Pipeline, die
  Freitext-User-Prompts schützt. Nur `string`/`date`-Spalten werden
  gescannt (Details + Kosten-Hinweis in `datasetImport.ts`'s Modul-Doc).
- **Query:** `query_dataset`-Tool (`tools/queryDatasetTool.ts`) — eine
  eingeschränkte Filter/Aggregat-DSL (nie rohes SQL vom Modell), immer
  server-seitig paginiert/aggregiert.
- **Admin-UI:** bewusst NICHT Teil dieser Änderung — siehe PR-Beschreibung
  von #430 für die Begründung; offener Folge-Task.

### `/api/v1/memory`: Paging und 404 für Nicht-Owner (#1853, 2026-11-26)

`middleware/src/routes/memory.ts` — der HTTP-Vertrag der Memorable-Knowledge-Routen:

- **Liste mit Cursor.** `GET /api/v1/memory?limit=&cursor=` liefert `{ …, nextCursor }`.
  `limit` 1–500 (Default 50), `cursor` ist opak (der `nextCursor` der vorigen Antwort).
  Nach einer vollen Seite fragt die Route eine Probe-Zeile ab; `nextCursor` ist `null`,
  wenn danach nichts mehr kommt — die letzte Seite bietet kein leeres „Mehr laden“.
  Die Seite `/memories` lädt nach. Getragen von `ListMemorableKnowledgeOptions.offset`
  (plugin-api 1.99.0), beide KG-Backends sortieren mit Tie-Break auf der Id.
- **Nicht-Owner bekommen 404.** Owner-Prüfungen (Owner hinzufügen/entfernen, Audit)
  antworten `404 { code: 'memory.not_found' }` statt früher `403 memory.not_an_owner` —
  dieselbe Antwort wie für eine unbekannte Id, damit die Route nicht verrät, dass ein
  Eintrag existiert (ADR-0019 Offenlegung „none“, ADR-0104 Fehler-Envelope). Kein neues ADR.
- **Audit-Aktion `delete_excerpt`** hat Label und Badge in der Web-UI
  (`web-ui/app/_lib/memoryAuditLabels.ts`).

---

## 8. Skills

### Was ein Skill ist

Ein Ordner `skills/<name>/` mit einer `SKILL.md`. Frontmatter enthält
`name` + `description`. Body ist Prose, wird als System-Prompt des
Sub-Agents geladen (mit Runtime-Override-Preamble davor).

### Aktuelle Skills

- `odoo-accounting/SKILL.md` — Rechnungen, Zahlungen, offene Posten,
  Kontenplan. Allowed Models: `account.move`, `account.move.line`,
  `account.payment`, `res.partner`, `account.account`, `account.journal`,
  `res.currency`.
- `odoo-hr/SKILL.md` — Mitarbeiter, Abteilungen, Verträge, Urlaub,
  Anwesenheit, Bewerbungen. Hard Red Lines (server-side enforced) in
  `odooCore.HR_RED_LINE_FIELDS` + `HR_CONTRACT_BLOCKED_ALWAYS`: wages,
  tax IDs, bank accounts, private addresses, private contact data,
  emergency contacts.
- `confluence-playbook/SKILL.md` — Lesezugriff auf Space HOME, CQL-
  basierte Suche, Seiten-Lookup. Kein Odoo-Overlap.

### Wichtig

Die Skills wurden **nicht umgeschrieben** nach der Managed→Lokal-
Migration. Statt dessen überschreibt der Preamble in
`index.ts:buildSubAgentSystemPrompt()` die HTTP/curl-Anweisungen:

> Ignoriere alle Abschnitte des Skills, die `curl`, `$odoo_proxy_*`-Env-
> Variablen oder Bash-Snippets referenzieren — diese beschreiben die
> alte Managed-Agent-Laufzeit.

Funktioniert in der Praxis. Falls ein Sub-Agent dennoch curl-Muster
produziert, Skill selbst anpassen.

### Cross-Referenz: `query_dataset` (#430) ist kein Skill

AGENTS.md's Doku-Regel ordnet "Neue Route / Tool / Sub-Agent" §3 **und**
§8 zu. #430's `query_dataset`-Tool ist ein natives Orchestrator-Tool ohne
eigenen `skills/<name>/SKILL.md`-Ordner — es gehört also inhaltlich nicht
in "Aktuelle Skills" oben. Referenz statt Duplikat: volle Doku in §3
("Dataset-Routen + `query_dataset`-Tool") und §7 (Knowledge-Graph-Schicht).

### Cross-Referenz: `get_chat_participants` (#1108) ist kein Skill

Ebenfalls ein natives Orchestrator-Tool ohne eigenen
`skills/<name>/SKILL.md`-Ordner. Volle Doku in §3
("`get_chat_participants` — per-Turn-Roster-Gating"): das Tool wird nur auf
Turns angeboten, die einen Roster-Provider führen, und liefert bei
Fehltreffern ein strukturiertes deutsches Ergebnis statt eines
`Error:`-Strings.

---

## 9. Tests (63 Stück, alle grün)

### Infrastruktur

Node's eingebauter Test-Runner + `tsx` als TS-Loader. Kein Vitest, kein
Jest.

```bash
npm test         # alles
```

### Test-Dateien unter `middleware/test/`

- `odooEntityExtractor.test.ts` — Record/Array-Varianten, Edge-Cases
- `confluenceEntityExtractor.test.ts` — Single + search-list + malformed
- `turnContext.test.ts` — ALS-Propagation, Concurrent-Isolation
- `entityRefBus.test.ts` — Turn-Filter, Isolation, Drain-Idempotence
- `odooCore.test.ts` — Whitelist, Red-Line-Blocks, Red-Line-Strip
- `skillLoader.test.ts` — Frontmatter-Parsing
- `inMemoryKnowledgeGraph.test.ts` — Ingest, Chain, Upsert, Neighbors
- `sessionLoggerGraph.test.ts` — Integration zwischen Logger und Graph
- `sessionTranscriptParser.test.ts` — Round-Trip mit Renderer
- `graphBackfill.test.ts` — End-to-End: Live-Log → Markdown → Rebuild
- `devGraphRouter.test.ts` — Express-Integration mit Fetch
- `knowledgeGraphTool.test.ts` — Tool-Queries

### Was **nicht** abgedeckt ist

- `LocalSubAgent.ask` (Tool-Loop) — würde Anthropic-Mock brauchen
- `Orchestrator.chat/chatStream` — selbes Thema
- `OdooClient` (JSON-RPC + Auth) — würde HTTP-Mock oder Vitest brauchen
- `ConfluenceClient` — selbes
- Teams-Route — botbuilder-Mock

Diese fehlen bewusst; Mocks für die SDKs wären der Aufwand-Peak. Sobald
echte Regressions-Bugs auftauchen, gezielt nachrüsten.

---

## 10. Konfiguration

### Credential-Broker (#2319)

Keine neue Variable. `CREDENTIAL_KEYCHAIN_KEY` (`.env.example`) verschlüsselt den Keychain und
ist seit #2319 auch der Schlüssel, mit dem der Broker das Secret für den Stempel entschlüsselt.
`PUBLIC_BASE_URL` bildet den Approve/Deny-Link der Ask-Notice; ungesetzt nennt die Notice den Ort
in der Admin-UI ohne Link.

### Admin-UI-Sitzung (#965)

| Variable | Wirkung |
|---|---|
| `AUTH_SESSION_MAX_LIFETIME_HOURS` | Absolute Obergrenze einer Verlängerungskette in Stunden, gemessen ab der **ursprünglichen** Anmeldung (`auth_time`), nicht ab der letzten Verlängerung. Default `12`, erlaubt `4`–`168` (zod-validiert beim Boot). Jeder Login und jede „Ich bin noch da“-Verlängerung gibt ein 4h-Fenster, geklemmt auf diese Grenze; danach antwortet `POST /api/v1/auth/renew` mit 401 `auth.renew_expired` und die UI verlangt einen neuen Login. Werte unter 4 wären sinnlos, weil schon das Login-Fenster 4h lang ist. |

Die Obergrenze bindet nur Sitzungen, die niemand beendet: Abmelden,
Admin-Passwort-Reset, Deaktivieren und Löschen beenden alle Sitzungen des
Users sofort (`users.session_version`, §3 „Serverseitiger Sitzungs-Widerruf“)
— ohne eigene Env-Variable.

### Audience-Floor standardmäßig an (#575, #2048, Epic #2042)

| Variable | Wirkung |
|---|---|
| `AUDIENCE_FLOOR_ENABLED` | Default **`true`** seit #2048 (Spec 2042 G15). Ein Raum darf einen Agenten nur tun lassen, was **jede** anwesende Person darf (Egress-, Recall- und Attachment-Guard in `audienceFloorGuard.ts`). Installiert auf beiden Turn-Pfaden (`runTurn` und `chatStream`; der Streaming-Pfad hatte vorher gar keinen Floor). Raumart aus `audienceRoomFor`: Web/Desktop/CLI/API und 1:1-Kanalturns = nur der Turn-Owner; Gruppen = Teilnehmerliste des Kanals (Agenten-Bots zählen nicht); Turns ohne Kanal und ohne Owner (Schedules, Conductor-Steps) = kein Floor. Fail-closed: Kanal ohne Teilnehmerliste in Gruppen (heute Slack, Discord, WhatsApp, iMessage) oder eine nicht auflösbare Person ⇒ jedes Tool wird mit Begründung verweigert. Facilitator-Turns (`agentTurn@2`) lesen die Teilnehmerliste der Konversation als eigene Identität des Agenten. `false` schaltet alle Guards ab; Rückfragen zwischen Agenten (#2047) brauchen den Floor. |
| `AUDIENCE_BASELINE_GRANTS` | `member` (Default): jede aufgelöste Person hält `tool:*` (jedes Tool, das der Agent selbst hat), `memory:recall`, `memory:recall:cross_scope`, `attachment:read`, `privacy:field:personal` (Feldrecht: maskierte Personendaten sehen; fehlt es einem Mitglied, bleibt im ganzen Raum maskiert, Spec 2042 Kriterien 3c/18) (`MemberBaselineGrantStore`); Verbote pro Person/Rolle über `/api/v1/admin/audience-grants/{direct,roles}/deny` schlagen die Basis. Läuft auch ohne Postgres (dann nur Basis). `none`: strikte #575-Lesart, nur explizite Grants; braucht Postgres, sonst Boot-Abbruch. |

### Request-Trust-Boundary (#1310, security-architecture §10o)

| Variable | Wirkung |
|---|---|
| `TRUSTED_PROXY_ADDRESSES` | Welche Hops für den Client sprechen dürfen. Wird Express' `trust proxy` und entscheidet damit, ob `req.secure` / `req.protocol` / `req.hostname` / `req.ip` den `X-Forwarded-*`-Headern des Requests glauben. Komma-Liste aus Adressen, `IP/bits`-Blöcken oder `loopback`/`linklocal`/`uniquelocal`; leer (Default) = `none`, kein Hop wird geglaubt. **Keine Hop-Zahl:** Express zählt vertrauenswürdige Hops vom Server aus **inklusive des unmittelbaren Peers**, `1` würde also einem direkt verbundenen Client seinen eigenen gefälschten Header glauben — eine nackte Zahl lehnt der Boot mit Begründung ab. Max. 16 Einträge. Vor #1310 stand hier `true`, und damit konnte der Absender eines Requests das `Secure`-Flag seiner eigenen Auth-Cookies wählen. Setze die Adresse des vorgeschalteten Proxys (web-ui-Container, Caddy/Traefik/nginx); `loopback` für Desktop-Installationen — Vorsicht, dann ist alles auf Loopback vertrauenswürdig. Ungültiger Wert → Config-Fehler beim Boot. |
| `PUBLIC_SCHEME` | Über welches Schema Clients dieses Deployment erreichen. Steuert **jede** schema-abhängige Entscheidung im Prozess: das `Secure`-Flag der Session-, Login-Device- und OIDC-PKCE-Cookies (`requestIsSecure` in `src/http/requestTrust.ts`) **und** die `https`/`wss`-URLs des Pairing-Descriptors. `auto` (Default) folgt der Verbindung über `req.secure`, das `X-Forwarded-Proto` nur von den oben genannten Hops anwendet. `https` für einen Reverse-Proxy, der TLS terminiert aber **kein** `X-Forwarded-Proto` setzt — `auto` kann das nicht von echtem Plain-HTTP unterscheiden, und dem Header von jedem Absender zu glauben war genau der Bug. `http` für ein absichtlich unverschlüsseltes Deployment. Ein Setting statt eines Cookie-Flags, weil ein Deployment, das für seine Cookies HTTPS erklärt, auch `wss://` ausliefern muss: ein `ws://` auf einer HTTPS-Seite blockt der Browser als Mixed Content. Fly und Render setzen `https` (Edge-Adressen sind nicht stabil benennbar). Ungültiger Wert → Config-Fehler beim Boot. |
| `WEB_UI_PUBLIC_SCHEME` | **Liest der web-ui-Prozess, nicht dieser.** Der `/bot-api`-Proxy setzt `X-Forwarded-Proto` selbst und verwirft den Wert des Browsers. Eine **Erklärung**, keine Ableitung: ein Next-Route-Handler kann seinen eigenen TLS-Zustand nicht beobachten — `NextRequest` hat keinen Socket, und `req.nextUrl.protocol` baut Next aus genau diesem Header, eine Ableitung würde den Browser-Wert also zurückschleusen. `http` (Default) oder `https` hinter einer TLS-terminierenden Edge (Fly, Render) — kein Relay-Modus, `https` deckt diesen Fall bereits ab. Derselbe Wert bestimmt auch das Schema des Pairing-Descriptors, den web-ui unter `/.well-known/idaria-ui` ausliefert. |

| Variable | Wirkung |
|---|---|
| `WS_SESSION_FRAME_RECHECK_MS` | Offene Channel-WebSockets (Canvas): ein Frame erreicht das Plugin nur, wenn die Prüfung der Sitzung höchstens so viele ms vor seiner Ankunft begann; sonst liest die Registry die `users`-Zeile erneut (ein Point-Read), während der Frame wartet. Bestimmt, wie schnell ein Widerruf auf einer anderen Replica einen aktiven Socket stoppt (ein schweigender Socket wird alle 60 s geprüft). Default `5000`, erlaubt `0`–`60000` (zod-validiert beim Boot, ein leerer Wert heißt Default); `0` prüft jeden Frame. Ist die Zeile nicht lesbar, werden Frames abgewiesen (Canvas: `turn_error`), der Socket bleibt offen. Siehe „Canvas WebSocket-Transport (idaria UI, PR-11)“. |
| `USAGE_FX_DISABLED` | `true` schaltet den Abruf des EZB-Tageskurses für die EUR-Ansicht des Kosten-Dashboards ab (`GET www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml`, ohne Credentials, höchstens alle 6 h). Default aus — für air-gapped oder egress-beschränkte Installationen. Ohne Kurs bleibt das Dashboard in USD. Siehe Abschnitt Usage-Telemetrie, Lesepfad. |

### Auto-Merge von Memory-Duplikaten (ADR-0190, #1835)

| Variable | Wirkung |
|---|---|
| `KG_AUTO_MERGE_ENABLED` | Fallback für den Manifest-Schalter `kg_auto_merge_enabled` der Agent Runtime Extras. Gelesen wird die Variable nur, wenn die gespeicherte Plugin-Config das Feld **nicht** enthält (Installationen von vor dem Feld); eine frische Installation bekommt den Manifest-Default `true` in die Config, danach entscheidet der Schalter in der Admin-UI. `false` = Duplikate werden nur gelistet (ab cosine 0.95), nie automatisch aufgelöst. Unset und Feld fehlt = an. |
### Env-Variablen, die Plugin-Settings seeden (#1858, ADR-0193)

| Variable | Wirkung |
|---|---|
| `GRAPH_EMBEDDING_BACKFILL_ENABLED`, `GRAPH_EMBEDDING_BACKFILL_INTERVAL_MINUTES`, `GRAPH_EMBEDDING_BACKFILL_BATCH_SIZE`, `GRAPH_EMBEDDING_BACKFILL_MAX_ATTEMPTS` | Seeden die gleichnamigen Settings (`graph_embedding_backfill_*`) von `@idaria/knowledge-graph-neon`. `bootstrapKnowledgeGraphFromEnv` schreibt nur **gesetzte** Variablen und merkt sich im versteckten Key `_env_seeded`, welche Werte vom Boot stammen (`src/plugins/envSeededConfig.ts`). Ein vom Boot geschriebener Wert folgt der Variable bei jedem Boot (geändert oder, wenn die Variable wegfällt, entfernt → Plugin-Default). Speichert ein Operator den Wert im Store, gewinnt er; eine gesetzte Variable, die er überdeckt, loggt der Boot als `⚠ … is ignored`. Alt-Installationen ohne Marker: Werte gleich dem eingebauten Default (`true`/`5`/`20`/`5`, vom alten Migrationspfad immer geschrieben) zählen als Boot-Werte. Validierung in `config.ts` bleibt (Wert außerhalb des Bereichs stoppt den Boot). |
| `MEMORY_SEED_DIR`, `MEMORY_SEED_MODE` | Seit #2299 nach derselben Regel (`memorySeedSeeds`, `seed_dir`/`seed_mode` von `@idaria/memory` bzw. `@idaria/memory-postgres`), bei jedem Boot. Ungesetztes `MEMORY_SEED_DIR` schreibt den Kernel-Default (aufgelöster Pfad `./seed/memory`) statt den Key zu löschen, weil der Plugin-Default (`memory-seed`) ein anderes Verzeichnis ist (`EnvSeed.fallback`, ADR-0264). |
| `OLLAMA_BASE_URL`, `OLLAMA_EMBEDDING_MODEL`, `GRAPH_EMBEDDING_MAX_CONCURRENT` | Seit #2299 nach derselben Regel für `@idaria/embeddings` (`ollama_base_url`, `ollama_model`, `max_concurrent`), bei jedem Boot statt des alten „Env gewinnt, wenn gesetzt“. Ungesetzte URL entfernt eine Boot-URL (kein Client); `max_concurrent` fällt auf den Kernel-Default `2` zurück (Plugin-Default wäre 4). Alt-Werte ohne Marker, die dem gesetzten Env-Wert entsprechen, zählen als Boot-Werte. |
| `TOPIC_CLASSIFIER_MODEL`, `TOPIC_UPPER_THRESHOLD`, `TOPIC_LOWER_THRESHOLD` | Seit #2299 nach derselben Regel für `@idaria/orchestrator-extras` (`fact_extractor_model`, `topic_classifier_model`, `topic_*_threshold`), bei jedem Boot statt nur bei der Erstinstallation. |
| `MEMORY_BACKEND` | Gilt nur, solange auf `/admin/memory-backend` keine Auswahl gespeichert ist. Die gespeicherte Auswahl (`memory_backend`) gewinnt bei **jedem** Boot und wird beim Provider-Wechsel auf den neu installierten Sibling übertragen (#1834, ADR-0192). |

### Self-Update und Release-Check (#432, #1381)

| Variable | Wirkung |
|---|---|
| `IDARIA_VERSION` | Build-Stempel, von `publish-images.yml` ins Image geschrieben. Middleware und web-ui melden ihn über `/health` (`version`, web-ui seit #1382), der Updater-Gate wartet darauf. Ungesetzt ⇒ `unknown`. In `docker-compose.yaml` bewusst nicht gesetzt (ein leerer Wert würde den Stempel überschreiben); im Projekt-`.env` pinnt er nur das Image-Tag. |
| `IDARIA_UPDATER_URL` / `IDARIA_UPDATER_TOKEN` | Updater-Sidecar aus `docker-compose.update.yaml`. Ungesetzt ⇒ Admin → Update ist notify-only. Token ≥ 16 Zeichen, Pflicht sobald die URL gesetzt ist. |
| `IDARIA_RELEASE_REPO` | `owner/repo` für den „neueres Release?“-Check, Default `byte5ai/idaria`. |
| `IDARIA_RELEASE_TOKEN` | Optionaler PAT für denselben Check. Unauthentifiziert erlaubt GitHub 60 Requests/h pro IP, geteilt hinter einem NAT. Ein fehlgeschlagener Check wird negativ gecacht (`update/releaseLookup.ts`): 1 min, verdoppelt bis 5 min, oder bis `retry-after` / `x-ratelimit-reset` bei 403/429; „Jetzt prüfen“ (`?refresh=true`) umgeht die Wartezeit. |

### Ersteinrichtung

Siehe §3 „Ersteinrichtung `POST /api/v1/auth/setup`“ und `docs/security-architecture.md` §10l.

| Variable | Wirkung |
|---|---|
| `ADMIN_SETUP_TOKEN` | Setup-Token, das der Wizard im Body-Feld `setup_token` verlangt. 16 bis 512 Zeichen (sonst bricht der Boot mit Config-Fehler ab), ein leerer Wert gilt als nicht gesetzt (`optionalNonEmpty`). Nicht gesetzt: Die Middleware generiert beim Start ein Token, speichert es in `platform_settings` (gleich auf allen Replicas und über Neustarts, bis der erste Admin existiert) und loggt es einmal pro Start (`setup token: …`). Ein gesetzter Wert wird nie geloggt. Wer den Wert vor dem ersten Start kennen will (etwa für ein Deploy-Skript), setzt ihn selbst (`openssl rand -base64 24`). |
| `IDARIA_DESKTOP_EMBEDDED` | `true`/`false`, Default `false`. Setzt **nur** der Supervisor der Desktop-App. Zusammen mit einer Loopback-`HOST` braucht der Wizard kein Token. Allein wirkt der Schalter nicht, und `HOST=127.0.0.1` ohne ihn auch nicht (Reverse-Proxy auf demselben Host). Nicht auf Servern setzen. |
| `HOST` | Bind-Adresse des Kernels, Default `::`. Für die Setup-Token-Ausnahme zählt nur eine literale Loopback-Adresse (`127.0.0.0/8`, `::1`, `::ffff:127.x`), kein `localhost`. |
| `ADMIN_BOOTSTRAP_EMAIL`, `ADMIN_BOOTSTRAP_PASSWORD`, `ADMIN_BOOTSTRAP_DISPLAY_NAME` | Deklarativer Seed statt Wizard: Ist die `users`-Tabelle beim Boot leer und sind E-Mail und Passwort (8 bis 1024 Zeichen) gesetzt, legt der Boot diesen Admin über `createFirstAdmin` an. Der Wizard bleibt dann zu. Ungültige Werte loggen den Grund und fallen auf den Wizard zurück. Ein Passwort über 1024 Zeichen stoppt dagegen den Boot, bevor ein Konto entsteht, weil die Anmeldung es ablehnen würde. |

### Anmelde-Rate-Limit

Siehe §3 „Passwort-Anmeldung mit Rate-Limit“ und `docs/security-architecture.md` §10m.
Die Schwellen der drei Schichten und die Reserve für Geräte-Cookies sind Konstanten in
`auth/loginRateLimiter.ts`, nur die drei Einsatz-Fakten sind konfigurierbar.

| Variable | Wirkung |
|---|---|
| `AUTH_LOGIN_CLIENT_ADDRESS` | Woher der Limiter die Client-Adresse nimmt. `socket` (Default): der TCP-Peer, nicht fälschbar, gilt als geteilter Key (keine Client-Bremse); hinter einem Proxy teilen sich alle Clients dessen Adresse, das Geräte-Cookie trennt wiederkehrende Operatoren. `xff:<n>` (1..8): der n-te `X-Forwarded-For`-Eintrag von **rechts**, n = Zahl der vertrauenswürdigen Proxies davor, die die Client-Adresse an den Header **anhängen**. Compose hinter Caddy oder Traefik (hängen standardmäßig an) oder nginx mit `$proxy_add_x_forwarded_for`: `xff:1`, sofern nichts an diesem Proxy vorbei zum web-ui kommt; einmal mit ausgedachtem `X-Forwarded-For` prüfen, die Logzeile `[auth] login refused` muss die echte Adresse zeigen. `header:<name>`: ein Header, den die Edge **setzt**, genau eine Adresse. **Fly.io: `header:Fly-Client-IP`** (setzt `fly/middleware.fly.toml`), nicht `xff:1`: Fly stellt laut Doku die eigene IP der App rechts in `X-Forwarded-For`, damit hätten alle Clients denselben Key. Hinter Cloudflare `header:CF-Connecting-IP`, nur wenn die App nicht an Cloudflare vorbei erreichbar ist. Nie der linke `X-Forwarded-For`-Eintrag, den schreibt der Client. Ohne vorgeschalteten Proxy im Compose-Stack beim Default bleiben: Der web-ui-Proxy reicht den Header des Browsers unverändert durch, Next.js füllt ihn nur, wenn er fehlt. Ungültiger Wert → Config-Fehler beim Boot, leerer Wert = Default. Dieselbe Adresse keyt die Bremse auf falsche `ADMIN_TOKEN`-Bearer (`/api/admin/*`, security-architecture §10zb); bei `socket` gibt es dort keine Bremse. |
| `AUTH_LOGIN_IPV6_PREFIX` | Wie viele führende Bit einer IPv6-Adresse einen Client ausmachen. Default `64`, erlaubt `32`–`64`. Ein /56 enthält 256 /64, ein /48 65.536, bei 64 jedes ein eigener Client-Key mit eigenem Burst. 56 oder 48 fasst so eine Zuteilung zu einem Key zusammen, aber auch fremde Clients, die sich eine teilen (Mobilfunk, Hoster). |
| `AUTH_LOGIN_MAX_INFLIGHT` | Gleichzeitige argon2-Läufe (Anmeldung und Setup-Hash), danach 503 `auth.busy`; einer davon bleibt Browsern mit Geräte-Cookie vorbehalten (bei `1` keiner). Default `4`, erlaubt `1`–`16`. Jeder Lauf braucht 19 MiB und einen Thread des libuv-Pools (`UV_THREADPOOL_SIZE`, Default 4); mehr Slots als Pool-Threads stehen nur Schlange. 16 × 19 MiB ≈ 300 MiB. |

### MCP-Server (#1341, #1342, security-architecture §10p)

| Variable | Wirkung |
|---|---|
| `MCP_STDIO_ENABLED` | `true`/`false`, Default `true` (Verhalten wie vor #1342). Ein stdio-MCP-Server startet seine Kommandozeile als Kindprozess der Middleware, mit deren OS-User, Dateisystem und Netz. `false` schaltet das ab: Anlegen wird mit 400 `mcp_stdio_disabled` / `code: stdio_disabled` abgelehnt, manuell (`POST /api/v1/operator/mcp-servers` mit `transport: stdio`) wie per Katalog-Import (`POST …/mcp-servers/from-registry`, der auf einen stdio-/`npx`-Eintrag auflöst). Bestehende stdio-Zeilen bleiben gespeichert, werden aber beim Verbinden abgewiesen (Discover → 502 `mcp_discover_failed` / `code: stdio_disabled`, Re-Scan aller Server, periodischer Re-Scan, Tool-Aufrufe zur Laufzeit); es wird kein Prozess gestartet. Der Compose-Stack setzt `false` (`middleware/compose.defaults.env`, ADR-0211, #1914): ein stdio-Kind läuft unter dem Middleware-User und kann `/proc/1/environ` (`VAULT_KEY`, `DATABASE_URL`) und `/data` lesen. Wieder einschalten mit `MCP_STDIO_ENABLED=true` in `middleware/.env`. |
| `MCP_STDIO_RUN_AS` | Optional, POSIX-Benutzername (#2306, ADR-0270). Jedes stdio-MCP-Kind startet über `sudo -n -E -H -u <user> --`; das Image setzt `idaria-mcp`, legt den System-User an und liefert die sudoers-Regel (`node ALL=(idaria-mcp) NOPASSWD:SETENV: ALL`, `!use_pty`, `runcwd=~`). Das Kind läuft unter eigener UID: kein Lesen von `/proc/1/environ` (`VAULT_KEY`, `DATABASE_URL`, Provider-Keys) und kein Zugriff auf `/data` (Entrypoint setzt `0700`). Gesetzt und der Wechsel klappt nicht (Probe `sudo … -- true`, Erfolg gecacht, Fehler 30 s): Connect wird mit `code: stdio_isolation_unavailable` abgewiesen (Discover → 502 `mcp_discover_failed`), kein Prozess, kein Fallback. Ungesetzt (from-source, Desktop): Kind läuft unter dem Middleware-User. Die Env des Kinds ist immer bereinigt: SDK-Basis + `LANG`/`LC_ALL`/`LC_CTYPE`/`TZ` + Config-Env der Zeile (`stdioLaunch`). Ein `/bin/sh`-Shim setzt `umask 077` und pro Server einen eigenen npm-Cache (`$HOME/.npm-cache/<sha256(id)[:16]>`); er ist zugleich Supervisor (#2329, ADR-0317): Server in eigener Prozessgruppe (`setsid`), bei SIGTERM oder totem sudo-Elternprozess TERM an die Gruppe, nach `MCP_STDIO_STOP_GRACE_S` (3 s) KILL — kein Waisenprozess unter `idaria-mcp`. Alle stdio-Server teilen den einen User und können gegenseitig ihre Config-Werte lesen (Restrisiko ADR-0270). Netz und CPU teilt das Kind weiter mit der Middleware. `GET /mcp-servers` meldet `stdioIsolationError`, wenn die Probe scheitert. |
| `REGISTRY_URLS` | JSON-Liste `[{name,url,token?}]` der Plugin-Registries (Hub-Quellen). Wird **nur beim ersten Boot** gelesen (#1483): `seedRegistriesOnFirstBoot` schreibt die Liste nach `platform_settings` → `registry.list`; danach verwaltet Admin · Registries sie, und eine geleerte Liste bleibt über Neustarts leer. Ungesetzt → `registry.idaria.ai` (ADR-0365; ältere Instanzen mit `hub.idaria.ai` laden dort weiter); `'[]'` → Instanz ohne Registry (ZIP-Upload geht weiter). DB-loser Boot seedet weiterhin bei jedem Start. |
| `REGISTRY_FETCH_TIMEOUT_MS` | Deadline für den Index-Abruf einer Registry, Body inklusive (#1458). Default `5000`, Werte über `8000` werden geklemmt, damit `GET /api/v1/store/plugins` unter dem 10-s-Budget der Web-UI (`RSC_FETCH_TIMEOUT_MS`) antwortet. Ergebnisse cacht `RegistryClient` pro Registry (5 min ok, 60 s Fehler), parallele Anfragen teilen einen Abruf, jede Admin-Änderung leert den Cache. Artefakt-Downloads haben eine eigene 120-s-Deadline. |
| `MCP_RESCAN_INTERVAL_MS` | Intervall des periodischen Re-Scans aller aktiven MCP-Server in ms (`src/index.ts`), Default 6 h, `0` schaltet ihn ab. Prüft bei jedem Lauf dieselbe Outbound-Regel und denselben stdio-Schalter wie ein manueller Discover. |

### Öffentlicher MCP-Endpunkt (#542, #1952, ADR-0142/0143)

| Variable | Wirkung |
|---|---|
| `PUBLIC_MCP_ENABLED` | `true`/`false`, Default `false`. Mountet `POST /api/v1/mcp` (auch mit einem abschließenden `/`). Aus: keine Route. `serverInfo.version` ist die Build-Version (`IDARIA_VERSION`, sonst `unknown`). Jede authentifizierte Anfrage landet im Usage-Log des Keys (`/admin/api-keys`, #1936). |
| `PUBLIC_MCP_ALLOW_WITHOUT_PRIVACY_MASKING` | `true`/`false`, Default `false`. Ohne Privacy-Provider lehnt `tools/call` sonst jeden Aufruf ab. Nur für Installationen, deren freigegebene Tools nachweislich keine Personendaten tragen. |

Die Outbound-Regel für operator-konfigurierte MCP-Ziele (Registry-URL, `http`-/`sse`-Endpoint) hat keine Env-Variable: Link-Local- und Cloud-Metadata-Ziele werden immer abgewiesen (400 bzw. 502 mit `code: blocked_host`), private und Loopback-Adressen bleiben erlaubt.

### Test-Schalter (nicht von der Middleware gelesen)

Vier Variablen steuern nur Testverhalten, stehen aber in `.env.example`, weil
AGENTS.md jede Env-Variable an einer Stelle dokumentiert haben will:

| Variable | Wirkung |
|---|---|
| `IDARIA_EXPECT_LOOPBACK=1` | Die Loopback-MCP-Tests **scheitern** statt sich selbst zu überspringen, wenn die Sandbox keinen 127.0.0.1-Listener erlaubt. Ohne das meldet ein Runner ohne Listener die ganze Datei grün, ohne etwas zu prüfen (#1017). CI setzt es. |
| `IDARIA_CLI_LIVE_PROBE=1` | Startet die Live-Probe: echte `claude`-CLI mit dem Produktions-argv, die einen Shell-Befehl ablehnen muss. Kostet Abo-Kontingent und braucht eine eingeloggte CLI, daher opt-in. |
| `IDARIA_CLI_NEGATIVE_CONTROL=1` | Ergänzt die Probe um die Gegenprobe mit dem argv von vor #991, das erwartungsgemäß ein Built-in-Tool erreicht. Lässt die CLI dabei bewusst einen Shell-Befehl auf dieser Maschine ausführen, deshalb ein eigener Schalter. |
| `IDARIA_EMBEDDED_PG_IT=require` | Wird nur vom Desktop-Test `desktop/test/embeddedDb.integration.test.mts` gelesen (läuft mit `npm test` in `desktop/`), nicht von der Desktop-App. Die Datei **scheitert** dann, statt sich zu überspringen, wenn `desktop/node_modules` keine `@embedded-postgres`-Engine für die Plattform enthält oder der Test als root läuft (initdb verweigert root), und statt ihre pgvector-Prüfungen wegzulassen, wenn in der Engine kein pgvector eingespielt ist. Ohne den Schalter meldet ein solcher Lauf die Datei grün, obwohl er weniger oder nichts geprüft hat. Nur der Wert `require` wirkt. Der Workflow `desktop-apps` setzt ihn unter macOS und Linux, nachdem er pgvector eingespielt hat; unter Windows läuft der Test dort nicht, weil die Runner als Administrator laufen und `postgres.exe` unter einem solchen Konto nicht startet. |

### Privacy-Shield-Klammer

Wird vom Dispatch-Hook des Orchestrators gelesen
(`resolveEffectivePrivacyMode()` in `@idaria/plugin-api`, `privacyMode.ts`),
nicht über `config.ts`. Seit 2026-10-01 auch in `.env.example` dokumentiert,
weil das README die Variable nennt.

| Variable | Wirkung |
|---|---|
| `IDARIA_PRIVACY_FORCE_GUARDED` | Genau `true` klemmt jedes Tool-Plugin auf `guarded`, egal was in seinem `_privacy_mode` steht (`bypass`/`per_tool` und der Privacy-Bypass eines MCP-Servers, `mcpPrivacyBypass.ts`, wirken dann für das Ergebnis, das das Modell bekommt, nicht). Jeder andere Wert ist wirkungslos. Erfasst ist auch die MCP→Knowledge-Graph-Ingestion (Epic #459, `Orchestrator.dispatchTool`): Jede Stelle, die das Bypass-Flag eines MCP-Servers liest, entscheidet über `isMcpServerBypassInForce` (Flag → `resolveEffectivePrivacyMode`), also speichert ein Server mit `kgIngest` und `privacyBypass` mit Klammer nur die wertfreie Form-Notiz (`mcpObservationDigest`) statt bis zu 8.000 Zeichen des Rohergebnisses. Ändert nur die Moduswahl: die Ausnahmen aus `docs/security-architecture.md` §6f (intern-exempte Tools, Control-Flow, Prompt-Text samt vom Channel wiederholtem Verlauf, Modellaufrufe außerhalb des Privacy-Handles) bleiben. Schaltet kein Prompt-Masking ein (`mask_user_prompt` bleibt eine Einstellung des Privacy-Guard-Plugins, Default aus). Fail-closed (#1535): Läuft kein `privacy.redact@1`-Provider, wird jeder Chat-Turn mit einer Absage beantwortet statt ungeschützt zu laufen (`PrivacyShieldRequiredError`); Turns auf dem Abo-CLI-Provider (`claude-cli`) laufen seit ADR-0195 mit eigenem Privacy-Handle und werden nur abgelehnt, wenn keins gebaut werden kann (kein Guard aktiv). Instanz, Admin-UI und Store laufen weiter, damit der Guard repariert werden kann. |

**Sichtbarkeit (#1508, #1507).** `GET /api/v1/admin/runtime/privacy-posture`
(hinter `requireAuth`, nicht in `/health`) liefert
`{ shield_active, force_guarded, provider_ids, name_detector }` aus
`middleware/src/plugins/privacyPosture.ts`. `force_guarded` vergleicht exakt
wie `resolveEffectivePrivacyMode`. Der Privacy-Picker im Store
(`web-ui/app/_components/store/PrivacyModePicker.tsx`) zeigt damit "Locked by
org policy" statt eines wirkungslosen Bypass; `shield_active: false` (kein
`privacy.redact@1`-Provider publiziert, jeder Turn läuft unmaskiert) zeigt
`PrivacyShieldBanner` auf Dashboard und `/admin`. Der Uninstall-Dialog eines
`privacy.redact@1`-Providers warnt, dass die Maskierung für alle Chats endet.
Die `per_tool`-Liste (`_privacy_bypass_scopes`) wird im selben Picker
gepflegt (#1510); `PATCH /installed/:id/config` validiert beide
Privacy-Keys (`checkPrivacyConfigValue`), speichert die Liste als
`string[]` (der Install-Pfad schreibt weiterhin den rohen String, den
`parseScopes` ebenso liest) und schreibt jede Änderung als
`plugin.privacy_change` ins Admin-Audit.

**Folgearbeiten #1507.** Mit `IDARIA_PRIVACY_FORCE_GUARDED=true` lehnt
`InstallService.uninstall` das Entfernen des letzten
`privacy.redact@1`-Providers mit `409 install.privacy_guard_required` ab
(`uninstallVoidsForceGuarded`); der Store blendet den Button dann aus. Turns
ohne Handle oder mit gebypasstem Tool (`PrivacyTurnHandle.hasBypassed()`)
landen als `unprotected` im KG (`maskedRowView` → `SessionLogEntry` →
`TurnIngest.unprotected`, plugin-api 1.38.0); unter einem Shield übergibt
`retrievePriorContext` `excludeUnprotected`, und Volltext-, Embedding- und
Entity-Recall lassen sie weg (beide Backends, Neon ohne Migration im
`properties`-JSONB); ebenso die Turn-Suche von `query_knowledge_graph` und
`ctx.knowledgeGraph` (`boundTurnSearch`). CLI-Turns sind immer `unprotected`,
eine Briefing-Zusammenfassung erbt das Flag, und es wird nur geschrieben, wenn
gesetzt (ein Backfill aus Transkripten löscht es nicht). Tail und
Session-Briefing derselben Session behalten sie. Der Bypass-Resolver steckt jetzt in `privacyBypassResolver.ts`: ein Tool
mit Eigentümer fällt nie auf den Sub-Agent-Owner durch.

**Restlecks S2-N15 (#1534, #1535, #1536).** Unter einem Shield (Provider läuft
oder `IDARIA_PRIVACY_FORCE_GUARDED`) verweigern beide Memory-Namespacer
`/memories/sessions/` (`SHIELDED_SEGMENTS`, Prädikat `shieldActive` aus
`buildOrchestrator` über `MemoryBinder`), weil die Transkripte echte Werte
tragen. `privacyPolicy.ts` (`isPrivacyForceGuarded`) liefert die Policy für
den Fail-Closed-Turn (`Orchestrator.shieldRequiredButMissing` vor dem
Screening-Gate in `runTurnCore`/`chatStream`, `CliChatAgent.refusedByPolicy`).
Abgeleitetes: `excludeUnprotected` auf MK-, Excerpt- und Plan-Suche
(plugin-api 1.39.0), in beiden Backends über Property-Stempel oder
`DERIVED_FROM`/`PLAN_OF` auf eine `unprotected`-Turn; Stempel setzen die
MCP-KG-Ingestion (gebypasstes Rohergebnis), der Durable-Rules-Hook und
`transcribe_recording` (Turns immer `unprotected`). Ein abgelehnter Turn feuert
keine Turn-Hooks und keinen MCP-Input-Replay; das Canvas-Skeleton nutzt dann
den statischen Fallback (`composeSkeleton({ skipModel })`), und
`createJobPrivacy` verweigert Memory-Jobs ohne Guard unter der Policy.

**Vorbestehende Lecks S2-N16 (#1540).** Canvas-Skeleton maskiert mit laufendem
Guard über `openStoredTextScope` (`idaria-ui-orchestrator/src/skeletonPrivacy.ts`,
Fallback-Skeleton, wenn das nicht geht). Der Significance-Scorer bekommt
`privacy: outsideTurnPrivacy` (Live-Capture, `bulkPromotion`, Scratch-Reaper);
ein verweigerter Lauf wirft. Notizen aus ungeschützten Turns tragen
`<!-- idaria:unprotected -->` (`noteProvenance.ts` in orchestrator-extras);
die Namespacer stempeln beim Schreiben und verweigern beim Lesen unter Shield,
wenn der Turn ein Privacy-Handle hat (`NoteProvenance`, Produktion:
`TURN_NOTE_PROVENANCE` aus `buildOrchestrator` über `MemoryBinder`; ohne
Injektion wird nichts gestempelt). `promoteRuleFileToDurable` und der
Scratch-Reaper übernehmen den Marker als `unprotected`-Stempel.
`ctx.knowledgeGraph.getNeighbors` filtert unter Handle
(`src/platform/shieldedNeighbors.ts`). Prozesse: Spalte `processes.unprotected`
(Migration 0035, plugin-api 1.40.0), gesetzt von den Prozess-Tools über
`turnProtection.ts`, gefiltert in Tools, Recall-Leg und Plan-Runner-Reuse.
Builder-Preview-Chat unter `IDARIA_PRIVACY_FORCE_GUARDED` verweigert
(`builder.privacy_shield_required`). Unter Shield verweigern die Namespacer
auch den physischen Plugin-Memory-Baum
`/memories/orchestrators/<slug>/plugins/` (`SHIELDED_PHYSICAL`); `delete`/`rename`
dieses Baums und eines gebundenen Roots (`/memories`, `~team`, `~agent`) verweigern
sie immer, auch ohne Shield (#1828). Offen:
Backfill für Altbestände ohne Flag (§13).

### Abo-CLI-Turn-Budget (OM-104, Beta-Runde 5)

Wird vom `@idaria/orchestrator`-Package gelesen (`resolveCliSpawnTimeoutMs()` in
`cliChatAgent.ts`), nicht über `config.ts`, weil das Package die Middleware-Config
nicht importieren kann.

| Variable | Wirkung |
|---|---|
| `IDARIA_CLI_SPAWN_TIMEOUT_MS` | Wanduhr-Budget **eines** CLI-geführten Chat-Turns (Shape 3) in Millisekunden, Default `600000`. Vorher fest 120 s ohne Override, während ein einzelner Aufruf des eigenen `query_seo_analyst`-Sub-Agenten 69–75 s dauert — zwei davon waren garantiert über dem Limit. Das Leerlauf-Limit (60 s ohne Ausgabe) bleibt getrennt bestehen. Nicht-numerische oder nicht-positive Werte werden ignoriert. Priorität: explizite `spawnTimeoutMs`-Dependency > ENV > Default. |

### Sandbox-Container-Limits (#576 `execute`, #581 `publish`)

Gelesen vom `@idaria/sandbox`-Package (`resolveSandboxResourceLimits()` in
`resourceLimits.ts`), nicht über `config.ts`. Gelten für jeden Docker-Container,
in dem Agent-Code läuft (Sandbox des `execute`-Tools und per `publish`
veröffentlichte Apps), also nur, wenn `sandbox_execute_enabled` bzw.
`sandbox_publish_enabled` an ist. Reihenfolge je Wert wie bei OM-104:
Orchestrator-Setup-Feld > ENV > Default. Die Setup-Felder sind Plugin-Konfiguration
(`manifest.yaml` des Orchestrators), keine Env-Variablen.

| Variable | Setup-Feld | Default | Wirkung |
|---|---|---|---|
| `IDARIA_SANDBOX_MEMORY_MB` | `sandbox_memory_mb` | `512` | `docker run --memory` **und** `--memory-swap` mit demselben Wert, in MiB, ganze Zahl von 6 bis 1048576 (1 TiB): der Container kann nicht über die Grenze hinaus auslagern. |
| `IDARIA_SANDBOX_CPUS` | `sandbox_cpus` | `1` | `--cpus` von 0.01 bis 1024, Bruchteile erlaubt (`0.5`). |
| `IDARIA_SANDBOX_PIDS_LIMIT` | `sandbox_pids_limit` | `256` | `--pids-limit`, ganze Zahl von 1 bis 4194304, Prozesse und Threads je Container. |

Leer, `0`, negativ, nicht numerisch oder außerhalb des Bereichs zählt als nicht
gesetzt; ein „unbegrenzt“ gibt es bewusst nicht. Docker liest nicht nur `0` als
„kein Limit“, sondern startet auch manche positiven Werte still ohne Limit
(`--cpus 0.000001` oder `1e64`, `--memory` ab 2^43 MiB oder als `1e+21m` auf
arm64); die Bereiche (`SANDBOX_RESOURCE_LIMIT_BOUNDS` in `resourceLimits.ts`)
schließen genau diese Werte aus. Neue Werte gelten für neu erstellte Container;
eine bestehende persistente Sandbox bekommt sie beim nächsten Wiederanhängen per
`docker update`. Danach (und nach jedem `docker run`) prüft das Backend per
`docker inspect`, ob alle Grenzen wirksam sind. Scheitert das Update, fehlt eine
Grenze oder ist sie lockerer als verlangt, läuft im Container nichts: die
Anfrage schlägt mit einem Fehler fehl, der Container und fehlende Grenzen nennt,
ein bestehender Container wird gestoppt und mit seinen Dateien behalten, ein
gerade erstellter entfernt. Container veröffentlichter Apps prüft das noch
nicht. Die wirksamen Werte stehen beim Boot in der
Log-Zeile `sandbox_execute_enabled=true` bzw. `sandbox_publish_enabled=true`.
Details: `docs/security-architecture.md` §3b.

### Web-UI: Frame-Freigabe (`UI_FRAME_ANCESTORS`)

Gelesen vom **web-ui**-Prozess, nicht von der Middleware:
`web-ui/proxy.ts` setzt die Operator-UI-Header pro Request aus
`web-ui/app/_lib/securityHeaders.ts`.

| Variable | Wirkung |
|---|---|
| `UI_FRAME_ANCESTORS` | CSP-`frame-ancestors`-Quellenliste für alle Operator-Seiten, z. B. `"'self' https://teams.microsoft.com"` (ganzen Wert in doppelte Anführungszeichen setzen). Ungesetzt: `frame-ancestors 'none'` plus `X-Frame-Options: DENY`. Gesetzt: ersetzt `'none'`, `X-Frame-Options` entfällt, weil es keine Freigabeliste kennt. Ungültige Werte (`;`, `,`, andere Schlüsselwörter, Steuerzeichen) werden mit Warnung im web-ui-Log ignoriert, der Default bleibt. `/p/*` und `/bot-api/*` behalten immer die Header der Middleware. Pro Request gelesen, wirkt also ohne Rebuild auf einem veröffentlichten Image. |

Details: `docs/security-architecture.md` §10h.

### Modell-Gateway, Netz-Sandbox, CLI-Profil (Epic #2042 S3a/S3b, Spec §5.10)

Siehe „Plugin-Grenze, Modell-Gateway, Netz-Sandbox“ am Ende dieses Dokuments
und `docs/security-architecture.md` §4.

Modell-Gateway und Netz-Sandbox setzen seit dem Contract-Schritt (S3b) immer
durch; `MODEL_GATEWAY_MODE` und `PLUGIN_EGRESS_MODE` werden nicht mehr
gelesen (aus `src/config.ts` und `.env.example` entfernt). Ein Modellaufruf
außerhalb jedes Ausführungskontexts, eine Plugin-Anfrage außerhalb der
Netzerlaubnis und ein roher Modell-Service für ein Nicht-`model`-Plugin
werden verweigert; was verweigert wurde, listet
`GET /api/v1/admin/model-gateway`.

| Variable | Wirkung |
|---|---|
| `OPERATOR_TOOLS_DAILY_MODEL_CALLS` | Tagesbudget (Modellaufrufe pro 24 h) aller Operator-Jobs zusammen. Default `20000`. |
| `MAINTENANCE_DAILY_MODEL_CALLS` | Tagesbudget aller Maintenance-Runs zusammen (nur `embed`). Default `200000`. |
| `IDARIA_CLI_PROFILE` | `auto` (Default), `isolated` oder `inherit`: Profil (`HOME` + `CLAUDE_CONFIG_DIR`) jedes Claude-CLI-Spawns. `auto` isoliert, wo der Login mitkommt (im Image ist `CLAUDE_CONFIG_DIR=/data/claude-cli` das Profil); bei einem macOS-Keychain-Login bleibt die Umgebung, der Boot sagt es (`[cli-profile] …`). Eine Instruktionsdatei (`CLAUDE.md`, `.claude/CLAUDE.md`) im Profil verweigert jeden Spawn. **Lokale Entwicklung:** läuft die Middleware in einer Shell, deren `CLAUDE_CONFIG_DIR` auf ein persönliches Claude-Verzeichnis mit `CLAUDE.md` zeigt (etwa aus einer Agent-Sitzung), `IDARIA_CLI_PROFILE=inherit` setzen oder `CLAUDE_CONFIG_DIR` leeren. **Vor dem Deploy:** prüfen, dass `/data/claude-cli` keine `CLAUDE.md` enthält. |

### Answer-Verifier (`VERIFIER_*`)

Die Variablen werden beim ersten Boot einmal in die Setup-Felder des Plugins
`@idaria/verifier` migriert (`bootstrap.ts`, `verifier_*`); danach gelten die
Setup-Felder, nicht mehr die Env.

| Variable / Setup-Feld | Wirkung |
|---|---|
| `VERIFIER_ENABLED` / `verifier_enabled` | `true` schaltet den Verifier-Wrapper ein. Default `false`. |
| `VERIFIER_MODE` / `verifier_mode` | `shadow` (Default): prüft und speichert nur, die Antwort geht unverändert raus. `enforce`: Auslieferungs-Gate auf Stream **und** `chat()` — eine Antwort geht bei `approved` und `skipped` (`no_trigger`/`no_claims`) raus, bei `approved_with_disclaimer` und `skipped` (`no_checkable_claims`/`incomplete_coverage`) mit lokalisiertem Hinweis „ließ sich nicht automatisch bestätigen“ (außer alle gelaufenen Checks scheiterten technisch: dann zurückgehalten); bei `blocked` oder `unavailable` statt ihrer eine Notiz (`answerSource: 'verifier-blocked'`); im Stream kommt bis zum Urteil kein Antworttext (§11, Security §7c). Eine von Privacy Shield gerenderte Antwort wird an ihrer Prosa geprüft; die Zellwerte sind Systemdaten und gehen nie an den Verifier. Ohne Prosa ist sie reine Systemdaten (`skipped` / `system_data`) und geht ohne Hinweis raus; die Web-UI markiert jede gerenderte Antwort als „Originaldaten aus dem System“. Ein gerenderter Fehler, ein Provider ohne `prose`-Feld und hinter dem Shield ein Lauf ohne Privacy-Sicht gehen nie an den Verifier und werden zurückgehalten (`privacy_shield`), außer an einem Turn mit Input-Karte: Die Karten-Ausnahme (`releasesWithoutVerification`) greift vorher und gibt ihn ungeprüft frei; `shadow` speichert für sie kein Verdict. Gilt nicht für den Abo-CLI-Runtime und nicht für Routinen. |
| `VERIFIER_MODEL` / `verifier_model` | Modell für Claim-Extraktion und Evidence-Judge. |
| `VERIFIER_MAX_CLAIMS` / `verifier_max_claims` | Höchstzahl geprüfter Claims pro Antwort, Default `20`. |
| `VERIFIER_AMOUNT_TOLERANCE` / `verifier_amount_tolerance` | Absolute Toleranz für Betrags- und Summenvergleiche in der Einheit des Felds (`0.01` = ein Cent bzw. 0,01 Urlaubstage, nicht 1 %), Default `0.01` (#1564). |
| `VERIFIER_MAX_RETRIES` / `verifier_max_retries` | Correction-Retry nach einem Widerspruch in `enforce`, auf `chat()` (`/api/chat`, Scheduler, Conductor) und im Stream (nicht bei Canvas-Turns); `0` schaltet ihn ab, und hinter dem Shield entfällt er, wenn die Maskierung den Correction-Hint verändern würde. Default `1`; jeder Wert ab `1` führt genau einen Retry aus (`2` wird angenommen, wirkt wie `1`, #1564). Der Retry führt keinen aufgezeichneten externen Call erneut aus, er spielt ihn aus dem Replay-Ledger zurück; nur ein Sub-Agent, der hinter dem Shield Daten interniert oder ein Bypass-Tool gelesen hat, läuft neu, seine eigenen Calls wieder aus dem Ledger (§3 und Security §7c). |
| `VERIFIER_RESAMPLE_ON_BORDERLINE` / `verifier_resample_on_borderline` | `false` schaltet in `enforce` die zweite Stichprobe für Grenzfall-Antworten ab (nur `chat()`); jeder andere Wert lässt sie an. Default `true`. Die Stichprobe führt, wie der Retry, keinen aufgezeichneten externen Call erneut aus. Wie alle `VERIFIER_*` nur beim ersten Boot übernommen. |

### `middleware/config.ts` — alle Env-Variablen mit zod-Schema

```
# Required
ANTHROPIC_API_KEY
# Core
ORCHESTRATOR_MODEL=claude-opus-4-7
ORCHESTRATOR_MAX_TOKENS=32000   # inkl. Thinking
MAX_TOOL_ITERATIONS=12
# Sub-agents
SUB_AGENT_MODEL=claude-opus-4-7     # kann auf haiku/sonnet runter
SUB_AGENT_MAX_TOKENS=16000
SUB_AGENT_MAX_ITERATIONS=16
SKILLS_DIR=../skills                # relativ zum middleware root
# Memory
MEMORY_DIR=./.memory
MEMORY_SEED_DIR=./seed/memory
MEMORY_SEED_MODE=missing            # missing | overwrite | skip
# Turn receipts (#757)
RECEIPT_RETENTION_DAYS=90           # bounded retention for turn_receipts
# Odoo
ODOO_URL, ODOO_DB, ODOO_LOGIN, ODOO_API_KEY
ODOO_PROXY_MAX_BYTES=500000
ODOO_INSECURE_TLS=false             # true nur lokal bei Private-CA
# Confluence
CONFLUENCE_EMAIL, CONFLUENCE_API_TOKEN, CONFLUENCE_BASE_URL
CONFLUENCE_SPACE_KEY=HOME
CONFLUENCE_PROXY_MAX_BYTES=200000
# Transcription (#584 — transcription@1 capability)
TRANSCRIPTION_REALTIME_EXPERIMENTAL=1   # opt-in: gpt-live-transcribe Realtime-Pfad
                                        # (transcribeStream); Batch (gpt-transcribe)
                                        # läuft ohne Gate, sobald der Adapter
                                        # @idaria/transcription-adapter-openai
                                        # installiert + mit API-Key versorgt ist
# Optional endpoints
ADMIN_TOKEN                         # mount /api/admin (mutating memory; read-only
                                    # counters: /security/screening #749, /run-trace #1082)
DEV_ENDPOINTS_ENABLED=false         # mount /api/dev/* (Session-gated seit #669; Dev-Scaffolding)
DEV_ENDPOINTS_LOOPBACK_ONLY=false   # optional: /api/dev nur über Loopback (#669); unter NODE_ENV=production immer an (#2275)
# Teams
MICROSOFT_APP_ID, MICROSOFT_APP_PASSWORD, MICROSOFT_APP_TYPE=MultiTenant,
MICROSOFT_APP_TENANT_ID
# Dataset-Link-Keys (`__k_*`-Spalten beim CSV/XLSX-Import, siehe §3 Dataset-Routen).
# Optional: leer ⇒ HKDF aus VAULT_KEY (Rotation von VAULT_KEY re-keyt dann auch
# die Link-Keys); gesetzt (>= 16 Zeichen) entkoppelt beides. Fehlt beides: keine Keys.
DATASET_LINK_KEY_SECRET                    # openssl rand -hex 32
# Diagram rendering (alle 7 müssen gesetzt sein, sonst wird Feature deaktiviert)
KROKI_BASE_URL=http://localhost:8765       # Kroki-Gateway (lokal aus compose.yml)
DIAGRAM_URL_SECRET                         # openssl rand -hex 32 — pro Env frisch; nur beim
                                           # ersten Auto-Install gelesen, danach Vault →
                                           # Rotation über das Setup-Feld des Plugins (#1975)
DIAGRAM_PUBLIC_BASE_URL=http://localhost:8080  # Base-URL für signierte URLs (Compose-Default)
DIAGRAM_SIGNED_URL_TTL_SEC=3600            # 1 h, wie Manifest-Default und ADR-0137 (#1975)
DIAGRAM_MAX_SOURCE_BYTES=1000000           # Quellcode-Cap
DIAGRAM_MAX_PNG_BYTES=900000               # <1 MB Teams-Limit (auch Manifest-Default)
# Object-storage (Tigris auf Fly, SeaweedFS lokal via docker-compose.storage.yaml — Fly auto-provisioniert via `fly storage create`)
BUCKET_NAME, AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
# Lokaler Attachment-Store ohne S3 (platform/attachmentStore.ts). Greift nur, wenn
# die vier S3-Werte NICHT alle gesetzt sind; wird als `tigrisStore` veröffentlicht.
# Die Desktop-App setzt ihn, wenn der Wizard-Schalter „Anhänge“ an ist.
# GET /health → attachments.store: 's3' | 'filesystem' | 'none' (nie Pfad/Bucket).
ATTACHMENT_STORE_DIR=/data/attachments     # Objekte unter sha256(key), 0700/0600, kein Ablauf
WEB_CHAT_UPLOADS_PER_ACCOUNT=200          # ADR-0333: Web-Chat-Uploads pro Account (429 chat_upload.account_limit)
# Conductor generic webhooks (issue #437) — Kill-Switch für POST /api/hooks/:endpointId.
# Aus heißt seit #1707 **503 webhook.inbound_disabled** (vorher 200 {"outcome":"disabled"},
# d.h. jeder Sender sah Erfolg); Zustand steht in der Boot-Log-Zeile und in
# GET /api/v1/operator/conductors/webhooks/posture.
CONDUCTOR_WEBHOOKS_ENABLED=true
CONDUCTOR_WEBHOOK_MAX_DELIVERIES_PER_MINUTE=60   # Rate-Limit pro Endpoint (rolling minute)
# Webhook-Hardening (#1707)
CONDUCTOR_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS=300  # Replay-Fenster für X-Webhook-Timestamp (beide Richtungen)
CONDUCTOR_WEBHOOK_REQUIRE_TIMESTAMP=false          # true = Legacy-Pfad (Signatur nur über den Body) zu
CONDUCTOR_WEBHOOK_SECRET_GRACE_SECONDS=3600        # alter Endpoint-Secret bleibt so lange gültig (0 = Sofort-Cutover)
CONDUCTOR_WEBHOOK_PAYLOAD_RETENTION_DAYS=30        # gespeicherte Delivery-Payload wird danach redigiert
CONDUCTOR_WEBHOOK_DELIVERY_RETENTION_DAYS=180      # terminale Delivery-Row wird danach gelöscht (min. Payload-Fenster, Floor 2d)
# Conductor ephemeral/JIT workflows (#330 Workstream A) — Guardrails für createEphemeralRun
CONDUCTOR_EPHEMERAL_DEFAULT_TTL_MS=86400000      # 24h Default-TTL
CONDUCTOR_EPHEMERAL_MAX_TTL_MS=604800000         # 7d Obergrenze (Requests werden geclampt)
CONDUCTOR_EPHEMERAL_MAX_ACTIVE_PER_AGENT=3       # concurrent ephemeral Runs pro Agent
CONDUCTOR_EPHEMERAL_MAX_CREATES_PER_HOUR=10      # Create-Rate pro Agent
CONDUCTOR_EPHEMERAL_REAPER_INTERVAL_MS=60000     # Reaper-Poll
# Tenant-Scope (auch für Diagramm-Cache-Keys genutzt)
GRAPH_TENANT_ID=byte5
# Prompt-PII C1-Detector (GLiNER-Sidecar, #361) — optional
PRIVACY_C1_DETECTOR_URL=http://pii-detector:8812   # unset ⇒ nur C0-Regex-Baseline
# Offene Channel-WebSockets (Tabelle „Admin-UI-Sitzung“ oben)
# Request-Trust-Boundary (#1310) — Adressen, NIE eine Hop-Zahl
TRUSTED_PROXY_ADDRESSES=             # leer = keinem Hop glauben
PUBLIC_SCHEME=auto                   # auto | https | http
WEB_UI_PUBLIC_SCHEME=http            # liest web-ui: http | https
WS_SESSION_FRAME_RECHECK_MS=5000    # 0..60000; 0 = jeder Frame wird geprüft
# Agent-eigene Trigger (#2082, §3 „Agent-eigene Trigger“) — Instanz-Caps, kein Prompt hebt sie auf
TRIGGERS_ENABLED=true               # false = nichts feuert (Live-Stopp: Kill-Switch /api/v1/operator/execution)
TRIGGER_TICK_MS=15000
TRIGGER_LEASE_MS=1200000
TRIGGER_ONE_SHOT_MAX_DAYS=90
TRIGGER_RECURRING_MAX_DAYS=30       # auch Routinen- und Schedule-Periode
TRIGGER_MIN_INTERVAL_MINUTES=15
TRIGGER_MIN_INTERVAL_LIVE_MINUTES=1
TRIGGER_MAX_ACTIVE_PER_AGENT=50
TRIGGER_MAX_USD_PER_FIRING=1
TRIGGER_MAX_USD_PER_TRIGGER=20
TRIGGER_MONTHLY_USD_PER_AGENT=25
TRIGGER_MONTHLY_USD_PER_INSTANCE=200
# Proaktive Nachrichten (#1035) — Instanz-Default; ein Empfängerprofil überschreibt
PROACTIVE_QUIET_HOURS=22:00-07:00   # HH:MM-HH:MM in PROACTIVE_TIMEZONE oder `off`
PROACTIVE_TIMEZONE=Europe/Berlin
PROACTIVE_MAX_PER_HOUR=6
# Runtime
PORT=3979
```

`.env.example` ist gepflegt. Leere Strings parsed zod als `""`, nicht
`undefined` — daher muss der Fallback `||` sein, nicht `??`.

### Package-lokale Env-Variablen (`IDARIA_*`, ohne zod-Schema)

Das `harness-orchestrator`-Package importiert `config.ts` **nicht**; seine
Optionen laufen als `IDARIA_*`-Env mit Modul-Konstante als Default und werden
pro Aufruf aufgelöst (Änderung greift ohne Restart):

```
IDARIA_TOOL_DISPATCH_TIMEOUT_MS=240000      # äußere Dispatch-Deadline (W3-A)
IDARIA_MCP_CALL_TIMEOUT_MS=60000            # Idle-Budget pro MCP-Request (W0-2)
IDARIA_MCP_CALL_MAX_TOTAL_TIMEOUT_MS=180000 # absolute Decke inkl. Retry (W0-2)
IDARIA_MCP_TOOLLIST_TTL_MS=60000            # Default-TTL Tool-List-Cache (#545,
                                            # ADR-0009); 0 = spec-strikt aus
```

`@idaria/embedding-adapter-local` (keyloser Embedder) liest ebenfalls ohne zod:

```
IDARIA_EMBEDDING_MODEL_DIR=/data/embedding-models   # Modellgewichte (~129 MB)
```

**Auflösungsreihenfolge (OM-97), explizitester zuerst:** das `model_dir`-Setup-
Feld des Plugins → `IDARIA_EMBEDDING_MODEL_DIR` → `PLATFORM_DATA_DIR/embedding-models`
→ legacy `var/embedding-models`.

**Warum es diese Variable gibt.** Der alte Default `var/embedding-models` ist
*relativ* und löst gegen das Arbeitsverzeichnis der Middleware auf — in der
Desktop-App ist das `<app bundle>/Resources/idaria/middleware`, also **innerhalb
der signierten Anwendung**. Der Download von ~129 MB dorthin gelingt und
invalidiert dabei die Code-Signatur; Gatekeeper verweigert dann den nächsten
Start, und die einzige Rettung ist eine Neuinstallation. Gewichte sind mutabler
Per-User-State und gehören zum Rest davon (Vault, eingebettete DB,
Plugin-Uploads), nie in die read-only Anwendung. Die Desktop-Shell setzt die
Variable auf Electrons `userData`; Docker/Fly kommen über `PLATFORM_DATA_DIR`
auf das gemountete Datenvolume. Nur der Legacy-Zweig kann im Bundle landen, und
er ist in jedem paketierten Deployment unerreichbar, weil dort mindestens eine
der beiden anderen Variablen gesetzt ist.

Ein älterer Build, der schon ins Bundle geladen hat, wird beim nächsten
`activate()` einmalig übernommen (`adoptLegacyModelDir`, async — die
Fallback-Kopie darf den 10-s-Deckel des Activate nicht blockieren). `npm run
fetch-model` benutzt dieselbe Auflösung, statt sie nachzubauen.

### Wichtige Gotchas

1. **`??` vs `||`** bei Env-Fallbacks — haben wir einmal gefangen, steht
   als Kommentar im Code. Zod macht leere `.env`-Werte zu leeren
   Strings, nicht zu `undefined`.
2. **tsx statt ts-node** für `npm run dev`. ts-node + ESM + NodeNext ist
   kaputt in aktueller Node-Version.
3. **`req.on('close')` feuert zu früh** in Express 5 (nach Body-Read,
   nicht nach Socket-Close). Auf `res.on('close')` mit
   `writableEnded`-Check wechseln. Siehe `routes/chat.ts`.
4. **`ODOO_INSECURE_TLS` ist scoped**: nur der `OdooClient` nutzt einen
   undici-Agent mit `rejectUnauthorized: false`. Global
   `NODE_TLS_REJECT_UNAUTHORIZED=0` **nicht** setzen — kompromittiert
   auch Anthropic-Verbindung.

### Prompt-PII-Masking (#361): C1-Transformer-Detector (GLiNER-Sidecar)

Das Privacy-Guard-Plugin (`middleware/packages/harness-plugin-privacy-guard`,
Manifest 0.4.0) maskiert bei aktiviertem Setup-Field `mask_user_prompt`
(default **off**) PII-Spans im freien User-Prompt durch Pseudonyme, bevor der
Text die LLM-Wire kreuzt; die Realwerte werden server-seitig in der finalen
Antwort restauriert. Zwei Detektor-Tiers:

- **C0** — deterministische Regex-Baseline (E-Mail, IBAN, Telefon, Adresse,
  Beträge, Daten), immer aktiv, wirft nie.
- **C1** — Transformer-Tier für Personennamen + Freiform-Adressen:
  `src/c1Detector.ts` (`createC1HttpDetector`, Detector-Id `c1-gliner`)
  spricht den GLiNER-Inference-Sidecar `middleware/sidecars/pii-detector/`
  über `POST /detect` an. Injection über den bestehenden
  `createPrivacyGuardService({c1Detector})`-Slot — **keine** Änderungen an
  `service.ts` / Orchestrator; `promptMask.ts` wurde nur durch den
  Overlap-Remainder-Fix (`6b42c6c`, siehe unten) angepasst.

Konfiguration (live pro Call aufgelöst, kein Restart nötig): Setup-Field
`c1_detector_url` zuerst, Env-Fallback `PRIVACY_C1_DETECTOR_URL` (leer =
unset). URL nicht gesetzt ⇒ C1 unkonfiguriert, es wird **kein** Call
versucht (kein Degrade-Audit-Noise). Docker: Overlay
`docker-compose.pii-detector.yaml` baut den Sidecar (keine published Ports —
er sieht rohe Kundendaten: Prompt-Text bei `mask_user_prompt=on` und,
unabhängig davon, Tool-Fehlertexte und jede Evidence-Judge-Anfrage des
Verifiers; niemals öffentlich exponieren) und setzt die URL.

Fail-closed-Verhalten des Clients: Response-Schema wird **positiv**
validiert (skillspector-Präzedenz); Non-200, `ok:false`, malformed Spans,
Non-JSON oder Timeout (default 1500 ms) ⇒ throw ⇒ der Service degradiert
auditiert auf C0 (`promptMaskDegraded`-Log-Zeile), niemals ein stiller
unmaskierter Pass-Through. Offset-Kontrakt: der Sidecar liefert
Unicode-**Code-Point**-Offsets (Python-Semantik), der Client konvertiert
exakt nach UTF-16 und asserted pro Span `text.slice(...) === span.text` —
Mismatch ⇒ throw (ein falsch verankerter Personen-Span wäre ein Leak).
Fehlermeldungen tragen nie Prompt-Text oder Span-Werte (sie landen im
Audit-Log).

Manuelles E2E (dev):

1. `docker compose -f docker-compose.yaml -f docker-compose.pii-detector.yaml up -d`,
   warten bis `pii-detector` healthy (Modell-Load ~1-2 min).
2. Im Plugin-Setup `c1_detector_url` (`http://pii-detector:8812`) und
   `mask_user_prompt: on` setzen.
3. Prompt senden: *"What should we pay Anna Schmidt (32, lives at
   Bahnhofstr. 5, 60311 Frankfurt) given her salary of €72,000?"* —
   Service-Log zeigt `promptMask ... spans=N` inkl. `person`-Span, der
   Wire-Text trägt einen Surrogat-Namen, die finale Antwort den echten.
4. Sidecar stoppen, erneut senden — Log zeigt `promptMaskDegraded`, der
   Turn läuft auf C0 weiter (E-Mail/IBAN etc. weiterhin maskiert).
5. `mask_user_prompt: off` ⇒ byte-identisches Legacy-Verhalten.

Tests: `middleware/test/privacyPromptC1Detector.test.ts` (Client-Kontrakt +
Service-Komposition), `privacyPromptMask.test.ts` (Seam/Degrade generisch,
inkl. Regression: Overlap-Verlierer-Spans behalten ihre unbedeckten Reste —
ein langer C1-Adress-Span wird nie mehr komplett verworfen, nur weil ein
kurzer C0-Treffer in ihm liegt).

Recorded Validation-Run (2026-07-10, alle drei Detector-Sets × 6 Locales):
`middleware/packages/harness-plugin-privacy-guard/src/validation/RESULTS.md`
— de/en/it bestehen ALLE Gates auf `c0+c1`; es/fr/nl scheitern an
dokumentierten C0-Locale-Lücken (Beträge/Daten/Telefonformate). Flag-Policy
unverändert: Tabellen müssen vor dem Flag-Flip pro Locale auf Issue #361
gepostet sein.

### 10.x Setup-Felder der KI-Kennzeichnung (Epic #642 / #644)

Plugin-Setup-Felder des Orchestrators, **keine** Env-Variablen — gelesen in
`resolveAiDisclosureSetup` (`packages/harness-orchestrator/src/plugin.ts`):

| Feld | Werte | Wirkung |
|---|---|---|
| `ai_disclosure_level` | `standard` \| `concise` \| `off` | globale Stufe |
| `ai_disclosure_level_overrides` | `"telegram=concise,web=off"` | pro `ChannelKind` |
| `ai_disclosure_locale` | z. B. `de`, `en` | Sprache der Kennzeichnung |
| `ai_disclosure_assistant_name` | Freitext | Name in der Standardformulierung |
| `ai_disclosure_operator_note` | Freitext | wörtlicher Zusatz **hinter** der Zeile |

Auslieferungszustand ohne jedes gesetzte Feld: `standard`, aktiv,
`source: 'default'`. Drei Eigenschaften sind load-bearing:

- **Sobald EIN Feld gesetzt ist, ist die gesamte Policy operator-sourced** — erst
  das macht ein `off` überhaupt gültig. Ein Turn kann sich nicht selbst
  stummschalten.
- **Unbekannte Kanal-Tokens und Stufen werden mit einer Warnung verworfen.** Ein
  stiller Drop läse sich als "Kennzeichnung konfiguriert", wenn sie es nicht ist.
- **Nur `teams`/`slack`/`telegram` liefern heute pro Turn einen `channelKind`.**
  Ein Override für `email` oder `web` parst und wird angezeigt, wirkt aber nicht.
  `/health` und das Operator-Dashboard weisen seit #648 darauf hin.

Die aufgelöste Haltung ist ablesbar: `GET /health` → `disclosure`, plus
Boot-Warnung und Dashboard-Hinweis **nur** bei Abweichung vom Auslieferungszustand.

### 10.x Antwortsprache (`answer_language`, #1992, ADR-0220)

Plugin-Setup-Feld des Orchestrators (enum `de`/`en`/`fr`/`es`/`it`/`nl`/`pl`,
Default `de`), gelesen in `plugin.ts` über `parseAnswerLanguage`
(`packages/harness-orchestrator/src/answerLanguage.ts`) und wie
`answer_verbosity` über `OrchestratorDeps.answerLanguage` an jeden Agenten
gereicht. Die Regel im System-Prompt (`buildAnswerLanguageRule`): Antwort in der
Sprache der letzten Nutzernachricht; lässt sie keine erkennen, die Sprache des
bisherigen Gesprächs; ohne Gespräch die Rückfallsprache dieses Felds.
`ChatTurnInput.locale` bleibt nur Hinweis für Kernel-Notices. Ein fester Text pro
Rückfallsprache, also ein Prompt-Cache-Key pro Installation.

### 10.x Antwortumfang (`answer_verbosity`)

Plugin-Setup-Feld des Orchestrators, gelesen in `plugin.ts` über
`parseAnswerVerbosity` (`packages/harness-orchestrator/src/answerVerbosity.ts`)
und über `OrchestratorDeps.answerVerbosity` an **jeden** per
`buildOrchestratorForAgent` gebauten Agenten gereicht (Haupt-Agent und
Registry-Agenten teilen den Installationswert).

| Wert | Vertrag im System-Prompt |
|---|---|
| `tldr` | 1–3 Sätze, nur das Ergebnis; Tabellen nur auf Wunsch, per `v4_top_n` auf ≤ 5 Zeilen |
| `brief` | Ergebnis zuerst, ≤ 5 Stichpunkte; Rankings per `v4_top_n` auf ≤ 10 Zeilen |
| `standard` | Auslieferungszustand — **kein** Block, System-Prompt byte-identisch |
| `detailed` | Ergebnis mit Begründung (Fach-Agent, Zeitraum, Filter, Annahmen) |
| `max` | alles: Zwischenschritte, Rohwerte, Unsicherheiten, offene Punkte |

Drei Eigenschaften sind load-bearing:

- **Prompt-Vertrag, kein Token-Limit.** `orchestrator_max_tokens` ist nach unten
  auf den Default begrenzt und würde ohnehin mitten im Satz abschneiden. Der
  Block sagt, was die Antwort enthält — und dass Fach-Agenten-Ergebnisse
  Rohmaterial sind, das verdichtet und nicht nacherzählt wird.
- **Die kurzen Stufen kürzen den Datensatz, nicht nur die Prosa.** Tabellen
  rendert der Privacy-Guard serverseitig (`MAX_CHAT_ROWS = 50`); eine reine
  Prosa-Regel ließe eine 50-Zeilen-Tabelle unter einem Ein-Satz-Text stehen.
- **Die Bitte des Users gewinnt pro Turn.** »kurz«, »nur die Zahl«, »alle
  Details« in der Nachricht übersteuern den Betreiber-Default für diesen Turn.

Unbekannte Werte parsen zu `undefined` → `standard`; ein Tippfehler in einer
Config wählt nie still eine Stufe. Die Persona-Achse `conciseness` bleibt
getrennt: sie steuert den Ton relativ zur Modell-Baseline, nicht den Umfang.

**Pro Agent (Phase 2, Migration `0063_agent_identity_verbosity.sql`):**
`agent_identities.verbosity` (gleiche fünf Werte, CHECK-Constraint, `NULL` =
installationsweite Einstellung übernehmen). Gepflegt im Identity-Tab der
Agenten-Seite (Profil → „Antwortumfang“), Route `PUT /:slug/identity` (seit #1889 /
ADR-0216 mit optionalem `expected_revision`: veraltete Revision → `409
identity_revision_conflict`, nichts geschrieben; die Web-UI sendet es immer) mit
zod-Enum, Store `agentIdentityStore.ts`. Der Registry-Join
(`AGENT_SELECT` → `identity_verbosity` → `AgentRow.answerVerbosity`) reicht ihn
als `AgentRuntimeConfig.answerVerbosity` an `buildOrchestratorForAgent`, wo er
`deps.answerVerbosity` **ersetzt** (Slot, kein Layer) — es landet immer genau
ein Block im Prompt. Ein Agent auf `standard` schaltet den Installationswert
für sich ab. Eine Änderung ist ein Rebuild-Grund (`identity_verbosity` in
`applyDiff.ts`) und löst in der Route `registry.reload()` aus, sonst wäre sie
gespeichert und nie gesprochen. Die Route ist — wie bei allen Identity-Feldern —
ein Voll-Ersatz: ein Client, der den Key weglässt, schreibt „übernehmen“
(`NULL`).

**Pro Turn (Phase 3):** `ChatTurnInput.answerVerbosity` (channel-sdk,
`AnswerVerbosityLevel`) ersetzt die konfigurierte Stufe für genau einen Turn.
Mechanik wie Fresh Check: der Block (`buildAnswerVerbosityTurnBlock`) landet im
**ungecachten** Pro-Turn-Hint (`composeExtraSystemHint`), sagt explizit, dass er
den Abschnitt »Antwortumfang« des stabilen Prompts ersetzt, und ist auch für
`standard` nie leer. Der stabile Prompt und sein Cache-Key bleiben unberührt.
Der Kernel parst den Wire-Wert (`parseAnswerVerbosity`); Unbekanntes ist ein
No-op. Jede Antwort trägt `ChatTurnResult.answerVerbosity: { effective,
source: 'turn' | 'configured' }` (→ `SemanticAnswer`), damit ein Kanal die
Nachbarstufen anbieten kann — Teams rendert daraus „🔽 Kürzer“ / „🔼 Mehr
Details“ (`idaria-channel-teams` ≥ 0.29.0, Payload `verbosity_step`). Der
Stream-`done`-Event trägt dasselbe Feld (Funnel `discloseDoneEvent`, auch auf
dem `withheldDone`-Pfad des Verifiers); `POST /api/chat[/stream]` nimmt
`answerVerbosity` im Body, und der Web-Debug-Chat zeigt unter der **letzten**
Antwort „🔽 Kürzer“ / „🔼 Mehr Details“ (`VerbosityStepButtons`, stellt die
zugehörige getippte User-Frage mit der Nachbarstufe neu — nicht unter
Verifier-Hinweis, Degraded-Karte, offener Choice-/MCP-Form oder der Antwort
auf einen Card-Klick, siehe `resizableQuestionFor`). Das Feld lebt nur auf
der gestreamten Nachricht, nicht im Session-Mirror: nach Reload sind die
Buttons bis zur nächsten Antwort weg.

---

## 11. Stream-Protokoll (`POST /api/chat/stream`)

NDJSON — eine vollständige JSON-Zeile pro Event. Event-Typen:

```ts
type ChatStreamEvent =
  | { type: 'iteration_start'; iteration: number }
  | { type: 'text_delta'; text: string }
  // #1500 — letzte `chars` Zeichen der Vorschau zurücknehmen (Präambel vor
  // einem datenholenden Tool-Call); textlos, unter Verifier-`enforce` nie gesendet.
  | { type: 'text_retract'; chars: number }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; output: string; durationMs: number; isError?: boolean }
  | { type: 'done'; answer: string; toolCalls: number; iterations: number }
  | { type: 'verifier'; summary: VerifierResultSummary } // nur mit aktivem Verifier, nach `done`
  | { type: 'error'; message: string }
```

Genau ein `done` oder `error` schließt den Turn; mit aktivem Verifier folgt auf
`done` noch genau ein `verifier`-Event (siehe unten). Header:
`Content-Type: application/x-ndjson; charset=utf-8`, `X-Accel-Buffering: no`
(nginx-buffer-off).

**Antwort-Verifier.** Ist `verifier@1` aktiv, folgt auf `done` noch genau ein
`{ type: 'verifier'; summary }` (Status/Badge der Prüfung, Werte siehe
unten). Läuft zusätzlich der Privacy Shield, hält der Wrapper
`done` zurück, bis der innere Stream gedrained und der Verifier fertig ist:
`done` trägt dann — sofern der Turn einen hat — den vollständigen Receipt
(`privacyReceipt` inkl. `verifierEgress`, `receiptId`), direkt danach kommt
`verifier`. Text-Deltas
laufen in `shadow` unverändert live, nur der Abschluss wartet (Heartbeats
laufen weiter); `enforce` hält ohnehin alles Inhaltliche bis zum Urteil
(Verifier-Gate, unten). Details: `docs/security-architecture.md` §6e.

**Verifier-Event (`verifier`).** `summary` ist ein `VerifierResultSummary`
(`@idaria/channel-sdk`). Die Werte sind an Evidenz gebunden:

- `status`: `approved` | `approved_with_disclaimer` | `blocked` — es wurden
  Claims geprüft; `skipped` — der Verifier lief, fand aber nichts Prüfbares;
  `unavailable` — der Verifier konnte nicht laufen (Extractor- oder
  Pipeline-Fehler). `approved` heißt: die Extraktion meldet keine Lücke (das
  Modell hat die ganze Antwort gesehen, seine Liste blieb unter dem
  Anfrage-Limit, alle `record_claims`-Calls wurden gelesen und jeder
  zurückgegebene Claim steht vollständig in der Antwort und ist kurz genug
  für einen Check), und jeder extrahierte Claim ist geprüft und `verified`,
  mindestens einer. Einen Claim, den das Modell unter
  dem Limit gar nicht auflistet, sieht keine Prüfung — `approved` heißt also
  „nichts bekannt Ungeprüftes“, nicht „die Antwort enthält sonst nichts“. Ein
  Claim, den kein Checker nimmt (Betrag, Datum, ID oder Summe mit
  Quelle weder Odoo noch Graph) oder der über dem Claim-Limit pro Antwort
  liegt (`VERIFIER_MAX_CLAIMS`, greift in der Pipeline), bleibt als
  `unverified` mit `cause: 'not_checked'` im Verdict — eine nur teilweise
  prüfbare Antwort ist damit `approved_with_disclaimer`, nie `approved`.
  Ebenso, was die Extraktion nicht erfasst hat: Der `ClaimExtractor` liest
  die ersten 6000 Zeichen der Antwort (`EXTRACTION_WINDOW_CHARS`) und bittet
  das Modell um höchstens `VERIFIER_MAX_CLAIMS + 1` Claims; Text jenseits des
  Fensters, eine bis zu diesem Limit gefüllte Liste (das Modell hat dann
  womöglich Claims ausgelassen) und Claims, die nicht in der Antwort stehen
  (`claims_not_in_answer`), meldet er in `ClaimExtraction.gaps`, und die
  Pipeline hält jede Lücke als `not_checked`-Eintrag (Claim-Typ
  `coverage_gap`) im Verdict. Extraktion, Verbatim-Guard und Trigger-Router
  lesen die Antwort **ohne `[ref:…]`-Marker** (`stripCitationMarkers` in
  `harness-verifier/src/citationMarkers.ts`, dieselbe Regex wie der
  Channel-Stripper): ein Marker mitten im Satz ließ ein treues Zitat am
  Guard scheitern (2026-10-08 gemessen: 8 statt 3 `not_in_answer`), und
  seine ID-Ziffern sind keine Angabe. Nur der Zitations-Check liest die
  Marker, auf der Rohantwort. Weil die Marker der einzige Ort waren, an dem
  die Extraktion Record-Handles (`odoo:res.partner:42`) sah, ergänzt
  `withCitedRecords` sie danach deterministisch: Ein Marker zitiert den Text
  vor ihm und zählt für die Claims seines Satzes, die vor ihm beginnen
  (Whitespace zwischen Text und Marker zählt nicht mit, ein Marker nach dem
  Punkt schließt den Satz davor, Listenzeilen sind Sätze); nur
  `odoo:`/`confluence:`-Record-Handles, nur für Claims ohne eigenes
  Record-Handle; Logfeld `cited_records=N`. Sie sagen dem Fetcher nur, wo er
  nachschlägt (`fetchPinned`), und sind nie selbst Evidenz. Der Verbatim-Guard
  vergleicht ohne Rücksicht
  auf Groß-/Kleinschreibung und lässt jede Whitespace-Folge auf jede andere
  passen (ein Zeilenumbruch, den das Modell als Leerzeichen schreibt, zählt
  als Zitat; der Claim trägt dann den Wortlaut der Antwort). Was dann noch
  nicht passt — eine Umschreibung oder ein aus einem anderen Satzteil
  hineingezogenes Subjekt — geht an keinen Checker, verschwindet aber nicht
  mehr spurlos, sondern ist die Lücke `claims_not_in_answer`. Der Guard
  vergleicht den ganzen Claim, nie ein gekürztes Präfix (früher wurde jeder
  Claim vor dem Abgleich auf 300 Zeichen gekürzt und nur sein Anfang
  geprüft). Ein Claim, der die Antwort zitiert, aber länger ist als
  `MAX_CLAIM_CHARS` (300 Zeichen; das Tool-Schema verlangt 1-200), wird
  nicht passend gekürzt, sondern ist die Lücke `claims_too_long`. Der
  Extractor liest jeden `record_claims`-Call einer Modellantwort, nicht nur
  den ersten.
  Fand die Extraktion im erfassten Teil nichts Prüfbares, ist das Verdict
  `skipped` mit `incomplete_coverage`. Der
  `ClaimExtractor` wirft, wenn der LLM-Call scheitert, die Antwort am
  Token-Limit abgeschnitten (`finishReason: 'max_tokens'`) oder verweigert
  (`refusal`) ist, sie keinen verwertbaren `record_claims`-Call trägt (keinen,
  oder einen ohne `claims`-Array) oder ein Eintrag das Schema verletzt, statt
  eine leere oder halbe Claim-Liste zu liefern: das landet in
  `unavailable` (`extractor_error`), nie in `skipped` (`no_claims`) oder
  `approved`. **`record_claims` ist ein Strict-Tool** (`strict: true`,
  `ToolSpec.strict`, vom Anthropic-Adapter nur für Modelle der Allowlist
  `supportsStrictTools` gesendet — Haiku 4.5, Opus 4.1/4.5/4.8, 5er-Serie;
  sonst weggelassen, weil ein unbekanntes Feld ein 400 wäre; andere Adapter
  ignorieren es): die API dekodiert schema-gebunden, `claims` kommt immer als
  Array (live 2026-10-08 kam es ohne Strict als ungültiger JSON-String). Das
  Schema ist dafür strict-tauglich (`additionalProperties: false` überall,
  `value` als `anyOf`); die clientseitigen Prüfungen bleiben. Das
  Ausgabe-Budget leitet sich aus `maxClaims` ab (`extractionTokenBudget`,
  256 + 110 × (maxClaims + 1), zwischen 1024 und 16000, Default 2566).
  **Vorher genau ein Reparaturversuch** (seit 2026-10-08,
  `extractionRepair.ts`): Ist die Antwort abgeschnitten, ohne Call, ohne
  `claims`-Array oder schemawidrig, folgt ein zweiter Call mit demselben
  Modell, Token-Budget, Tool und Wire-View plus einer festen Notiz, was
  falsch war. Abgeschnitten: kompakte Einträge (kürzeste Spanne, ohne
  `unit`), aber `value`, `odoo_record`, `related_entities` und `aggregation`
  bleiben — ohne `related_entities` summiert der Aggregat-Check über alle
  Mitarbeiter und meldet einen falschen Widerspruch. Der zweite Call wird wie
  der erste über `privacy.admitWireView()` zugelassen und im Receipt gezählt
  (`verifierEgress.requests`) und läuft über denselben Usage-getrackten
  Provider (`token_usage`). Kein Retry bei API-Fehler oder einer vom Adapter
  gemeldeten Refusal (`LlmResponse.refusal`, heute der Anthropic-Adapter;
  der OpenAI-Adapter liefert eine Refusal als Text, die dann als
  `no_tool_call` die eine Reparatur bekommt), kein dritter Call, keine
  fachlichen Tools (nur `record_claims`), kein neuer Agentenlauf. Eine
  Reparatur, die nichts oder weniger Einträge listet als die erste Antwort
  noch zeigte, gilt als gescheitert (die erste Antwort war nicht leer). Ein
  als JSON-String geschriebenes, nicht leeres `claims`-Array wird ohne
  zweiten Call dekodiert (`readToolClaims`), jeder Eintrag danach voll
  geprüft; `"[]"` als String ist keine Liste. Jede unbrauchbare Antwort loggt
  `[claim-extractor] diag attempt=N problem=…` mit Provider, Modell,
  Finish-Reason, Refusal, Anzahl Tool-Calls, Input-Typ, Feldnamen (nur
  Schema- und gängige Wrapper-Namen, sonst `<other:N>`), `claims`-Typ und
  Tokens — nie Prompt, Antwort oder Argumentwerte
  (`describeExtractionResponse`).
- `badge`: braucht einen Check, der einen Claim entschieden hat
  (`hasVerificationEvidence`): `verified` nur, wenn jeder Claim bestätigt ist;
  `partial` bei mindestens einem bestätigten und einem offenen Claim;
  `corrected` nach einem Retry, dessen eigene Prüfung jeden Claim bestätigt
  hat — bestätigt sie nur einen Teil, ist das Badge `partial` wie beim ersten
  Durchlauf; `failed` bei einem Widerspruch. Ohne bestätigten Claim ist das
  Badge `unverified` — auch bei `status` `approved_with_disclaimer`, wenn die
  Quellen schwiegen — bzw. `unavailable`, wenn jede gelaufene Prüfung
  scheiterte (Re-Query oder Judge-Call fehlgeschlagen,
  `cause: 'check_failed'`) oder der Verifier nicht lief.
- `reason`: nur bei `skipped` (`no_trigger` | `no_claims` |
  `no_checkable_claims` | `incomplete_coverage`) und `unavailable`
  (`extractor_error` | `pipeline_error`). Geschlossener Code-Satz, nie eine
  Fehlermeldung — die bleibt in der Logzeile, wo der Fehler gefangen wird.
- `uncheckedCount`: Claims, auf denen keine Prüfung lief (`not_checked`); in
  `unverifiedCount` mitgezählt. Davon `uncoveredCount`: Einträge für nicht
  erfasste Teile der Antwort (`coverage_gap`) — die Antwort wurde nicht ganz
  geprüft. Bestätigte Claims sind `claimCount - contradictionCount -
  unverifiedCount`.

Die Pipeline ist injiziert (`verifier@1`). `VerifierService.safeVerify` bindet
ihr Verdict deshalb an seine Claims (`bindVerdictToClaims`, `@idaria/verifier`),
bevor Retry, Resample, Persistenz oder Stream darauf aufsetzen; `summarise`
bindet beim Bau des Stream-Summaries noch einmal. Ein Status wird nie höher
gemeldet, als die Claims tragen (`approved` mit unbestätigtem Claim →
`approved_with_disclaimer`, mit widersprochenem → `blocked`), und nie
angehoben. `approved` / `approved_with_disclaimer` / `blocked` ohne Claim, ein
unbekannter Status, Einträge, die keine Claim-Verdicts sind, und ein `reason`
außerhalb der geschlossenen Codes werden `unavailable` / `pipeline_error`; der
Rohwert steht nur in der Server-Logzeile (`[verifier/service] pipeline verdict
not taken as returned: …`). Die eingebaute Pipeline ist davon nicht betroffen.
`verifier_verdicts.unverified_count` zählt die Claims selbst, nicht den Status.

**Zuordnung zum Turn (#1571).** `verifier_verdicts.run_id` und
`verifier_contradictions.run_id` tragen die Turn-ID des ersten Durchlaufs des
Requests — denselben Schlüssel wie `turn_receipts.turn_id` —, `agent` die
`agentId` des Orchestrators. Die Modell-Calls des Verifiers laufen in
`runWithUsageContext` (`@idaria/usage-telemetry`), ihre `token_usage`-Zeilen
(`source = 'verifier'`) tragen dieselbe `turn_id`. Die Server-Logzeilen
(`[verifier/service] … run=<uuid> turn=<turnId>`) nennen beide IDs. Die
Turn-ID reist neben dem Trace (`turnEvidenceOf`, WeakMap in
`runTraceCollector.ts`), nie im `done`-Event.

**Turn-Records als Anker (#1574/#1575/#1579).** Neben dem Trace liegen auch
die Odoo-Records, die die Tools des Turns gelesen haben (EntityRefBus,
`SharedEntityRefs` teilt die Collection zwischen Trace und Session-Log). Der
`DeterministicChecker` liest sie selbst neu aus Odoo (`CheckContext.turnRecords`)
und bestätigt damit Beträge, Daten und Namen, deren Antworttext keine
Record-ID nennt — hinter dem Privacy Shield der Normalfall. Ein Treffer
bestätigt nur; ein Fehlschlag bleibt `unverified`. Re-Entries spielen Tools
ab und lesen nichts selbst; der `VerifierJudge` behält die Records des ersten
Durchlaufs pro Request. Summen werden nur gegen ihren Scope verglichen: ein
Mitarbeiter bzw. Partner (aus dem Claim, sonst eindeutig aus den Turn-Records),
bei `hr.leave` nur genehmigte (`validate`) bzw. genehmigte plus offene
Anträge, und über die vom Turn gelesenen Records (deren Zeitraum). Ohne
eindeutigen Scope, oder bei einer Summe mit Zeitraum ohne Turn-Records, ist der
Claim `unverified`, nie `contradicted`. Eine Summe, die der Extraktor an
`hr.employee` hängt, wird als `hr.leave`-Summe dieses Mitarbeiters geprüft.

**`shadow`-Diagnose (#1576).** `shadow` schreibt pro geprüfter Antwort
`[verifier/service] shadow verdict run=… enforce=release|release_unconfirmed|withhold
status=… cause=… claims=<id>:<ergebnis>[/<cause>],…` — dieselbe Diagnose, die
`enforce` loggt, plus was `enforce` mit der Antwort getan hätte.

Das Event geht unverändert über `/api/chat/stream` und den Public-API-Key-Stream
(`chatRouter.ts`) raus. Ein Connector-Badge entsteht daraus nur über
`toSemanticAnswer` und nur, wenn die Zähler das Badge tragen
(`verifierSummaryHasEvidence`, `verified` und `corrected` nur bei lauter
bestätigten Claims) und zueinander passen: nichtnegative ganze Zahlen,
`uncoveredCount ≤ uncheckedCount ≤ unverifiedCount`,
`contradictionCount + unverifiedCount ≤ claimCount`; fehlende optionale
Zähler gelten als 0, fehlende Pflichtzähler nie. Der Web-Chip wendet dieselbe
Regel an (ein Summary mit widersprüchlichen Zählern bekommt einen neutralen
Chip); der Wire-Typ `SemanticAnswer.verifier` bleibt
`verified | partial | corrected | failed`, Turns ohne Evidenz ergeben dort
kein Badge. Der Web-Chat zeigt das Event als Footer-Chip (`VerifierBadge`,
Keys `chat.verifier.*`), grün nur für ein `verified` mit lauter bestätigten
Claims, `corrected` nur unter derselben Bedingung; der Tooltip nennt nicht
geprüfte Claims bzw. sagt, dass nicht die ganze Antwort geprüft wurde. Der
Borderline-Resample (#132) läuft nur, wenn ein Verdict Claims bestätigt und
ein geprüfter Claim offen bleibt — nicht bei `skipped` / `unavailable`, nicht
ohne bestätigten Claim und nicht, wenn nur `not_checked` (auch eine
Abdeckungslücke) offen ist. Der idaria-UI-Channel verwirft das Event weiterhin
(`idaria-ui-channel/src/protocol.ts`). Zustands-Tabelle und Regeln:
`docs/security-architecture.md` §7c.

**Stiller Turn (#1896).** Antwortet der Agent mit `NO_REPLY`, endet der Stream
mit `done { answer: '', silent: true }` (`suppressNoReplyStream`,
`@idaria/channel-sdk` 0.3.17, auf `/api/chat/stream` und der Public-API-Route).
Deltas werden zurückgehalten, solange der Text noch das Sentinel werden kann;
schon gezeigter Text (Form „Erklärung\nNO_REPLY“) wird per `text_retract`
zurückgenommen. Die Web-UI zeigt für einen stillen Turn keine Blase; der
Session-Mirror speichert ihn leer mit `silent: true`.

**Degradierter Turn (#1094).** Wirft ein Turn, *nachdem* mindestens ein
Tool-Call bereits committet hat, bleibt das terminale Event bewusst `done` —
ein `error` würde den committeten Seiteneffekt als gescheitert melden und den
nächsten Turn zum erneuten Aufruf verleiten (#506). Dieses `done` ist aber als
degradiert markiert und darf von keinem Consumer als Antwort gerendert werden:

- `degraded: true`, `committedTools: string[]` (deduplizierte Tool-**Namen** in
  Commit-Reihenfolge, **keine** Call-Anzahl) und `correlationId` — derselbe
  Token wie im `error`-Zweig (#641) und in der Logzeile
  `[orchestrator] turn failed (correlationId=…)`.
- `runTrace.status` ist `'error'`. `RunStatus` bleibt binär (`'success' |
  'error'`, doppelt deklariert in `@idaria/channel-sdk` und `@idaria/plugin-api`,
  persistiert am KG-Run-Node) — die Degradations-Nuance liegt am Event, nicht in
  einem dritten Status-Wert.
- **Persistiert** wird der sprachfreie Marker
  `<turn-incomplete tools="…" ref="…"></turn-incomplete>` (Konvention wie
  `<mcp-auth-required>`): Session-Log, KG-Turn-Node und damit der Kontext des
  Folge-Turns bleiben sprachneutral und tragen keinen fingierten Erfolg. Der
  System-Prompt erklärt den Marker (Block unter den Integritäts-Regeln), damit
  das Modell die genannten Tools als **ausgeführt** liest und sie nicht erneut
  aufruft (#506).
- **Ausgeliefert** wird stattdessen eine lokalisierte Notiz: `discloseDoneEvent`
  expandiert den Marker am Delivery-Boundary über
  `composeTurnIncompleteText(locale, tools, ref)` (`@idaria/channel-sdk`) —
  dieselbe Locale-Mechanik wie die KI-Kennzeichnung, Default `de`. Text-only-
  Channels (Teams, Telegram, Mail) rendern damit lesbaren Text statt eines
  Tags. Auch der Web-Chat zeigt diesen Text (also in der Operator-Locale, nicht
  der UI-Locale) und setzt aus den Event-Feldern nur eine UI-lokalisierte
  Warn-Überschrift darüber (`TurnIncompleteNotice`, `chat.turnIncomplete.*`).
  `web-ui/app/_lib/turnIncomplete.ts` parst den rohen Marker nur als Fallback;
  der serverseitige Chat-Mirror speichert die expandierte Notiz und verliert
  `degradedTurn` (zod-`MessageSchema`), ein Mirror-Restore zeigt also nur den
  Text ohne Warn-Überschrift.
- **Ausnahme Privacy Shield v4:** Hat `v4_render_answer` die Antwort schon
  serverseitig gerendert (`answerSource: 'privacy-render'`), bleibt diese
  Antwort stehen — die Notiz ersetzt sie nicht. `degraded`, `committedTools`
  und `correlationId` bleiben am Event.
- Ein degradierter Turn zählt **nicht** als „letzter Turn ok" im Operator-Health
  (`routes/chat.ts`), **nicht** als `ok` im Public-API-Key-Audit
  (`chatRouter.ts`), und der Verifier überspringt ihn im Stream ganz (kein
  `verifier`-Event, `VerifierService.chatStream`). Der nicht-streamende Pfad
  (`VerifierService.chat` → `runTurn`) sieht nie einen degradierten Turn: dort
  wirft der Turn weiter, bevor der Verifier läuft.

**Contract-Erweiterung — AI-Act-Kennzeichnung (Epic #642).** Der Ausgangs-Contract
trägt die KI-Kennzeichnung zusätzlich zum Antworttext:

- `SemanticAnswer.aiDisclosure` — strukturierter Marker (`text`, `level`, `locale`,
  `source`, optional `operatorNote`), liegt an **jedem** Turn an, solange der
  Betreiber die Kennzeichnung nicht auf `off` gesetzt hat. Auch am `done`-Event
  (`discloseDoneEvent`).
- `SemanticAnswer.text` — dieselbe Zeile wird beim **ersten** Turn eines Scopes in
  den Text gefaltet, damit sie auch Kanäle ohne Provenienz-Slot erreicht. `text`
  ist das einzige Feld, das jeder Connector rendern muss (`outgoing.ts:33`).
- Auf den beiden öffentlichen Egress-Pfaden zusätzlich maschinenlesbar: Header
  `X-AI-Generated: true` plus `provenance: { aiGenerated: true }` am `done`-Event
  (Public Chat API), `_meta["idaria.ai/provenance"]` am `tools/call`-Ergebnis
  (Public MCP). Der Header wird bei `flushHeaders()` gesetzt, also **vor** dem Turn
  — sonst fehlte er genau bei den Antworten, die mit einem Fehler enden.

Beide Felder sind additiv und optional im Sinne des Wire-Contracts: ein Client, der
sie nicht kennt, ignoriert sie, und NDJSON-Framing wie JSON-RPC-Envelope bleiben
rückwärtskompatibel. Vollständige Darstellung samt Grenzen:
[`ai-act-transparency.md`](ai-act-transparency.md).

Eine Fast-Lane-Antwort (#1876) trägt dieselbe Kennzeichnung wie jede andere
Antwort des Agenten (`Orchestrator.discloseCliAnswer`: gleiche Auflösung pro
Turn, gleiche Faltung beim ersten Turn); der gestreamte Delta bleibt ohne
Faltung, die Kennzeichnung kommt über `done.aiDisclosure` bzw.
`SemanticAnswer.aiDisclosure`.

**Contract-Erweiterung — Daten-Seitenkanal (#2085, Spec 2042 §5.13).** Zeilen,
die `deliver_data` während des Turns liefert, sammelt der `TurnDataCollector`
(`harness-orchestrator/src/turnDataCollector.ts`, einer pro verifier-gebundener
Anfrage, damit ein Wiedereintritt die Tabelle behält; höchstens 5 Tabellen pro
Antwort). Sie landen als `data` (`TableData`) auf `ChatTurnResult`, `done`
(`attachSideChannelData` in `discloseDoneEvent`) und `SemanticAnswer`. `text`
enthält zusätzlich eine Markdown-Darstellung (`sideChannelData.ts`, höchstens
50 Zeilen) **nach** der Prosa und **vor** der gefalteten KI-Kennzeichnung;
`textWithoutData` ist derselbe Text ohne sie, für Kanäle, die `data` selbst
rendern. Das Modell bekommt nur einen Status (Zeilenzahl, Spalten), der
Verifier prüft nur die Prosa, und eine zurückgehaltene Antwort
(`verifier-blocked`) trägt kein `data`. Ohne `data` bleibt `done`
byte-identisch.

**Tabellen-Render und `tool_result` (#1402).** Der `tool_result` von
`v4_render_answer` ist LLM-gebunden und enthält nur eine Form-Quittung
(Zeilenzahl, vom Modell gewählte Spaltennamen). Den `_pendingCanvasTree`-
Snapshot mit den echten Zellen liefert die Privacy-Guard als
`PrivacyV4ToolResult.canvasSentinel`; `dispatchToolDeadlined` reicht ihn an den
`canvasSentinelSink` des Turns (die Canvas-Synthese holt ihn per
`takeRawSentinel`), nie ans Modell. `splitV4ToolResult`
(`v4RenderSideChannel.ts`) fängt auch eine ältere Guard ab, die den Snapshot
noch in `resultText` packt. Wer neue `v4_*`-Ergebnisse baut: echte Werte nie
in `resultText`.

**Contract-Erweiterung — `answerSource` (#1105).** Wenn Privacy Shield v4 die
Antwort serverseitig rendert (`v4_render_answer`), tauscht der Orchestrator den
gerenderten Text kurz vor dem `done`-Event in `answer` — die zuvor als
`text_delta` gestreamten Modell-Tokens sind dann veraltet. Damit die beiden
dokumentierten Lesarten (Deltas konkatenieren vs. `done.answer`) nicht
widersprüchlich bleiben, trägt `done` (und für den gepufferten Pfad
`ChatTurnResult`/`SemanticAnswer`) ein optionales
`answerSource: 'model' | 'privacy-render'`. Gestempelt `'privacy-render'` an
**beiden** Swap-Stellen — Streaming (`chatStream`) und gepuffert
(`chatInContext`) — wenn `takeRenderedAnswerV4` einen Wert lieferte, sonst
weggelassen (bedeutet `'model'`). **`done.answer` ist autoritativ**; ein Client,
der die Antwort aus Deltas rekonstruiert, muss sie durch `done.answer` ersetzen,
sobald `answerSource` gesetzt und nicht `'model'` ist. Additiv/optional wie oben.
Dritter Wert seit dem Verifier-Gate: `'verifier-blocked'` (siehe unten).

**Kontrakt-Erweiterung — `answerIsError` (#1097).** Ein Server-Render kann auch
ein *Fehler* sein (das Modell hat den Shield gebeten, etwas zu rendern, das in
Wahrheit ein Tool-Fehler oder ein Auth-Prompt ist). Dann trägt `done` (bzw.
`ChatTurnResult`/`SemanticAnswer`) zusätzlich `answerIsError: true`, gesetzt aus
`PrivacyRenderedAnswer.isError`. Kanäle dürfen den Turn damit als Fehler
darstellen, statt den englischen Fehlertext als Ergebnis zu zeigen. Nur
zusammen mit `answerSource: 'privacy-render'` oder (immer) mit
`'verifier-blocked'`, nie `false`, additiv/optional.
Zweiter, unabhängiger Fix im selben Issue: ein Guarded-Tool, das einen prosaischen
`Error:`-String **zurückgibt** (die `Error:`-Konvention, aus der auch `is_error`
abgeleitet wird), wird an den Dispatch-Nähten nicht mehr als 1-Zeilen-Dataset
interniert, sondern als Text an das Modell gegeben — sonst sah das Modell den
Fehler nie und ein späteres Render materialisierte ihn als Daten. Nicht
interniert heißt seit dem Tool-Error-Fix nicht ungeprüft (siehe den Absatz
„Tool-Fehler an den Dispatch-Nähten“ unten).
#1105 schloss die beiden Nähte seiner Repros (`Orchestrator.dispatchTool`,
`ToolDispatchService.afterDispatch`), **#1097** die restlichen zwei:
`LocalSubAgent.dispatch` (Fehler eines Tools *innerhalb* eines Sub-Agents) und
`Orchestrator.guardReplayResult` (fehlgeschlagener MCP-Input-Replay — der
`McpManager` wirft nie, er liefert einen `Error: …`-String). Alle vier Guards
sitzen an derselben Stelle: nach Intern-Exemption-Allowlist und Operator-Bypass,
vor dem Internieren — und konsultieren **ein** Prädikat,
`isGuardedControlFlowResult` (`toolErrorRedaction.ts`).

Das Prädikat deckt zwei Träger ab, denn der `Error:`-Präfix allein war zu eng:
den **MCP-Auth-Prompt** (`🔒 The MCP server "…`, ggf. mit dem
`<mcp-auth-required>`-Block, aus dem die Chat-UI die Connect-Karte baut) liefert
`McpManager.handleFailure` statt eines rohen Fehlers, sobald ein Call
auth-förmig scheitert (Alltagsfall: abgelaufenes OAuth-Token auf einer
geparkten MCP-Input-Karte). Interniert ging die Connect-Karte verloren und das
Modell erzählte Erfolg über einem Digest. Erkannt wird der Prompt **per
Provenienz, nicht am Präfix**: jede Naht öffnet um genau einen Dispatch eine
`McpAuthPromptMint` (`mcp/mcpAuthPromptMint.ts`, eigener AsyncLocalStorage, weil
der Dispatcher ohne Turn läuft und Skill-Bindung wie `ctx.mcp` den Turn-Store
neu bauen), `handleFailure` trägt den zurückgegebenen Prompt dort ein, und nur
ein byte-gleiches Ergebnis zählt. Text, der bloß so anfängt (ein
Remote-Textblock, eine Datenzelle am Anfang eines Ergebnisses), ist Tool-Datum
und wird interniert. Das Prädikat prüft nie Teilstrings: ein Marker in einer
Datenzelle darf kein mehrzeiliges Ergebnis entmaskieren.
`isControlFlowToolResult` (`@idaria/plugin-api`) klassifiziert weiter nur am
Präfix; an den Nähten entscheidet es nichts mehr.

Ein **gerenderter Fehler** wird als solcher markiert —
`PrivacyRenderedAnswer.isError` (entschieden an der Quell-Zelle: ein Dataset
aus genau einer Control-Flow-Zelle), vom Orchestrator als
`answerIsError: true` auf beide Antwortpfade gelegt (siehe §11-Kontrakt). Der
**Shape-Classifier bleibt unverändert**: eine Ausnahme für 1×1-`Error:`-Skalare
wäre ein Klartext-Kanal, weil Verben abgeleitete Datasets neu klassifizieren
(`filter` + `select` verengen jede maskierte Spalte auf so einen Skalar).

**Tool-Fehler an den Dispatch-Nähten.** Weder eine geworfene Exception noch ein
zurückgegebener `Error:`-Text ist sanierter Text (ein ORM echot die Zeile, ein
Treiber die gebundenen Parameter, ein Remote-MCP-Server seinen Fehler-Body).
Deshalb laufen beide Träger an jeder Naht durch **einen** Helper,
`toolErrorRedaction.ts` (`@idaria/orchestrator`), und die Politik folgt der
Herkunft:
- **Geworfen** (`withholdThrownToolError`): das Modell bekommt nur die
  Withheld-Notice ``Error: tool `<name>` failed with <Klasse> (code <code>)
  [ref <ref>] …`` — Klassenname und bereinigter Code (`describeThrownError`,
  `@idaria/plugin-api`), nie die Message. `Orchestrator.dispatchTool` rejected
  dafür nie mehr (auch nicht bei `IDARIA_TOOL_DISPATCH_TIMEOUT_MS=0`); die
  Rejection-Zweige beider Loops sind nur noch Backstops mit derselben Notice.
  `ToolDispatchService.thrownResult` ersetzt das frühere `maskErrorText`
  (das die Message als Dataset internierte) durch dieselbe Notice
  (`origin: 'dispatcher'`), und `LocalSubAgent.dispatch` macht aus einem
  werfenden inneren Tool ein `is_error`-Tool-Result, statt den Sub-Agent
  abbrechen zu lassen. Der Aufruf kann vor der Exception schon gewirkt haben
  (Write committet, Antwort läuft in den Timeout): die Notice sagt dem
  Modell, dass der Ausgang unbekannt ist, und der Sub-Agent verweigert für den
  Rest des Laufs eine identische Wiederholung (gleiches Tool, gleicher
  kanonischer Input; `subAgentUnknownOutcome.ts`) — auch ohne
  Privacy-Provider und auch dann, wenn eine Tool-Bridge die Exception selbst
  gefangen und die Notice zurückgegeben hat (`isWithheldToolErrorNotice`,
  Erkennung an der Form; wer sie imitiert, blockiert nur die eigene
  Wiederholung). Anderer Input und ein Retry nach einem gewöhnlichen
  zurückgegebenen `Error:`-Hinweis laufen weiter.
- **Zurückgegeben** (`guardControlFlowResult`): der Text hinter `Error:` geht
  durch `redactToolErrorText` des Providers (C0-Identitätstypen ohne
  `date`/`amount`, Deny-List #760, C1; irreversibel `[masked:<typ>]`, die
  Surrogat-Map des Turns wird nicht erweitert). Zurückgehalten statt redigiert
  wird er, wenn er nach Exception aussieht (Zeilen-Echo als JSON, Python-Dict
  oder JS-Objekt/`Map`, wie `util.inspect`, `console.log` und `%o` es
  drucken; Datensatz mit Keyword-Feldern wie Dataclass, Kotlin/Lombok,
  Java-Record oder Java-`Map`, oder mit Gos `Key:value`-Feldern; Stacktrace;
  Postgres-`DETAIL:`-Zeile, `Failing row contains (…)` oder `Key (…)=(…)`,
  wie psycopg und Odoos JSON-RPC-Fehler sie tragen), länger als 4096 Zeichen
  ist oder der Provider ihn nicht prüfen kann.
- **MCP-Connect-Prompt**: byte-identisch durchgereicht (Connect-Karte muss
  überleben) und quittiert — aber nur der Text, den `McpManager` im selben
  Dispatch erzeugt hat; alles andere mit diesem Präfix wird interniert. Der
  Tool-Call eines Sub-Agents ist Teil des Eltern-Dispatches: sein Prompt wird
  in beiden Mints eingetragen, die Eltern-Naht reicht eine Sub-Agent-Antwort
  durch, die ihn byte-gleich wiederholt, und behandelt jede andere wie eine
  normale Sub-Agent-Antwort.
Die Kernel-eigenen Absagen aus `dispatchToolInner` (Tool nicht verfügbar /
nicht gegrantet / unbekannt) sind per Provenienz ausgenommen, nicht per Form.
Jeder behandelte Fehler schreibt einen PII-freien Eintrag in
`PrivacyReceipt.toolErrors` (`carrier`, `outcome`, Bytes, maskierte
Span-Typen); die volle Fehlermeldung samt Stack steht einmal im Server-Log
unter `ref=<ref>` — der Turn-Korrelations-Id (#641, dieselbe wie in
`<turn-incomplete ref="…">`), der Request-Id des Dispatcher-Callers oder einem
frischen `err_…`-Token. Das Log ist die einzige Stelle, an der ein Operator den
Treibertext noch findet. Die In-Tree-Wrapper, die `Error: ${err.message}`
lieferten (die drei Tool-Bridges über `bridgedToolError`, Web-Search,
Diagramme, Discussion, Transkription, `manage_routine`, `query_dataset`, die
Long-Running-Task-Handler, `createDomainTool`), geben nur noch selbst
formulierte Meldungen im Klartext zurück und sonst `toolErrorFromException`.
Ein typisierter Fehler zählt nur dann als selbst formuliert, wenn nichts
Fremdes in seiner Message steckt: Web-Search-Provider und Kroki-Client legen
die gefangene Transport-Exception auf `cause` und den Upstream-Body auf
`body`, und `web_search` / `render_diagram` bauen ihr Ergebnis nur aus
Provider-Id bzw. Diagramm-Art und HTTP-Status, nie aus der Message; der Rest
steht unter der Ref im Log.
**Absagen (`ToolRefusalError`, plugin-api 1.28.0, #1343)** sind die eine
Exception, deren Text das Modell liest: Ein Plugin-Tool wirft sie, wenn es den
Call NICHT ausgeführt hat und die Meldung selbst für das Modell formuliert hat
(gesperrter Host, Ziel nicht erreichbar, eine Vorbedingung, die der Operator
ändern muss). Erkannt wird sie am `name` (`'ToolRefusalError'`), nicht per
`instanceof`, damit ein Plugin sie ohne Import werfen kann; dazu zählen die
`ctx.http`-Sperren des Kernels (`HttpForbiddenError`,
`HttpBlockedAddressError`, `HttpRateLimitError`, nur mit der Kernel-Message
`plugin '<id>' is not permitted to reach …` / `… exceeded its …`).
`toolErrorFromException` und `withholdThrownToolError` machen daraus
`Error: tool \`<name>\` refused the call: <Meldung>` (Steuerzeichen raus,
höchstens 600 Zeichen; eine Meldung mit Zeilenumbruch bleibt zurückgehalten),
ohne den Satz „The outcome is unknown“ und ohne `outcomeUnknown`, denn es ist
nichts passiert. Eine `ctx.http`-Sperre, die das Tool nicht selbst fängt,
lautet `… was stopped by idaria: <Meldung>` und behält Hinweis und Marker
(`isUnknownOutcomeToolErrorNotice`), weil das Tool vorher schon geschrieben
haben kann. Der Text läuft danach wie jeder
zurückgegebene `Error:`-Text durch `guardControlFlowResult` (redigiert, bei
Exception-Form zurückgehalten). Jede andere Exception bleibt zurückgehalten.
Erster Nutzer: der SEO-Analyst (0.2.0, #1344) für gesperrte und nicht
erreichbare Ziel-URLs.
Auf dem **öffentlichen MCP-Endpunkt** läuft jeder Tool-Handler mit dem
Privacy-Handle des Dispatches als ambientem `turnContext.privacyHandle`
(`runHandlerInPrivacyScope`): der Sub-Agent eines Domain-Tools bekommt
die verschachtelte Gate-Variante (`PrivacyTurnHandle.forNestedCalls`),
interniert damit seine inneren Ergebnisse und sieht innere Fehler nur als
Withheld-Notice. Diese Maskierung zählt nicht für `masked()` des
Call-Ergebnisses, ein Fehlschlag darin verwirft den Call. Ohne Handle läuft
dort kein Handler (`requirePrivacyHandle`; ein Dispatcher ohne `withPrivacy`
wird vor dem Dispatch abgewiesen). Vorher fand der Sub-Agent dort keinen
Handle, und sein Provider bekam innere Daten und Fehlertexte im Klartext.
Ohne Privacy-Provider fließt der Text wie jedes andere Tool-Ergebnis roh —
Parität; intern-exempte Self-Tools bekommen diese Ausnahme nicht, ihre
Fehlertexte werden redigiert bzw. zurückgehalten. Auf dem Abo-CLI-Pfad gibt es keinen
Shield (#1087). Versions-Paarung: der gebündelte
`@idaria/plugin-privacy-guard` implementiert `redactToolErrorText` ab 0.6.0.
Ein Provider ohne die Methode lässt den Kernel zurückgegebene `Error:`-Texte
vollständig zurückhalten, und das Log meldet einmal pro Prozess
`does not implement redactToolErrorText`. Details, Residuen und Reviewer-Regel:
`docs/security-architecture.md` §6c und §11.

**Kontrakt-Erweiterung — Verifier-Gate im Stream (`VERIFIER_MODE=enforce`).**
`shadow` bleibt der unveränderte Pass-through: alle Events wie erzeugt, danach
ein `verifier`-Event. In `enforce` ist `VerifierService.chatStream` ein
Auslieferungs-Gate (`verifierDelivery.ts`, Regeln und Grenzen in
`docs/security-architecture.md` §7c):

- **Bis zum Urteil** gehen nur Lebenszeichen raus: `iteration_start`,
  `turn_routing`, `turn_working_mode`, `tool_progress`, `heartbeat`,
  `stream_token_chunk`, `iteration_usage`, `steer_applied` (geschlossene
  Allowlist `passesBeforeVerdict`). Alles andere — `text_delta`,
  `tool_use`/`tool_result`, `sub_*` (auch `sub_iteration`, damit es beim
  Freigeben unter seinem Tool-Call steht), `nudge`, `turn_annotation`,
  `surface_*`, `done`, jeder künftige Typ — wird gehalten. Der Observer der
  Route wird jetzt in jedem Modus durchgereicht (vorher verworfen), Token- und
  Usage-Zähler laufen also live weiter.
- **Freigabe** bei `approved`, `skipped` und — seit 2026-10-08 —
  `approved_with_disclaimer`: die gehaltenen Events in Originalreihenfolge, aber ohne die
  gestreamten `text_delta`s — der Text geht als **ein** `text_delta` mit
  `done.answer` (ohne gefalteten KI-Kennzeichnungsblock) direkt vor `done`
  raus, `done` mit `verifier` (dasselbe Summary wie das folgende
  `verifier`-Event): `…, text_delta(done.answer), done{verifier}, verifier`.
  Grund: der Orchestrator streamt jede Modellantwort live und verwirft sie
  ggf. danach (#332-L3-Eskalation, File-Retry: `textParts.length = 0`) — die
  verworfene Antwort steht in den Deltas, nicht in `done.answer`, und das
  Urteil gilt nur `done.answer`.
- **Freigabe mit Hinweis** (`verdictNeedsDisclaimer`) bei
  `approved_with_disclaimer` über mindestens einem unbestätigten Claim und
  bei `skipped` mit `no_checkable_claims` / `incomplete_coverage`: Claims,
  die die Prüfung nicht bestätigen, nicht prüfen oder nicht abdecken konnte,
  ein gescheiterter Check neben einem echten Urteil, und ein Widerspruch, den
  der Evidence-Judge meldete, aber nicht bestätigen konnte
  (`cause: 'contradiction_unconfirmed'`: auf Privacy-Shield-Platzhaltern
  geurteilt, im Recheck nicht reproduziert, ohne Evidenz-ID, mit einer
  Evidenz-ID, die der Request nie druckte, oder mit einem anderen Datensatz
  als dem, den der Claim pinnt) — unbestätigt ist nicht falsch. Vorher wurden sie
  zurückgehalten, live (2026-10-08) traf das die meisten echten Antworten
  (Claims, die kein Checker nimmt, und `[ref:…]`-bedingte
  `not_in_answer`-Lücken). `done.answer` bekommt einen lokalisierten Absatz
  (`composeVerifierDisclaimerText`, Locale wie die Notiz), der nur sagt, was
  die Zählung trägt — „bestätigen“, nicht „prüfen“, denn ein geprüfter, aber
  unbelegter Claim wurde geprüft: „Ein Teil der Angaben in dieser Antwort
  ließ sich nicht automatisch bestätigen“ nur, wenn alle Zählungen gültig
  sind und einen bestätigten neben einem unbestätigten Claim zeigen, sonst
  „Die Angaben in dieser Antwort ließen sich nicht automatisch bestätigen“;
  jeweils „Prüfe wichtige Angaben bei Bedarf im Quellsystem.“ Ein
  gefalteter KI-Kennzeichnungsblock bleibt der letzte Absatz
  (`withVerifierDisclaimer`); eine Antwort, die mit einer `NO_REPLY`-Zeile
  endet, bekommt den Hinweis davor, damit Teams/Telegram weiter schweigen.
  Das eine `text_delta` trägt Antwort und Hinweis. `chat()` hängt denselben
  Hinweis an `result.answer`, die Kennzeichnung faltet `toSemanticAnswer`
  danach. Ein `approved_with_disclaimer`, dessen Claims alle `verified` sind
  (schwächerer Status eines injizierten Pipelines), geht ohne Hinweis raus.
  Log, inhaltsfrei wie beim Zurückhalten (IDs/Codes außerhalb
  `[\w.:-]{1,64}` als `invalid`): `[verifier/service] answer released with
  disclaimer run=… status=… [reason=…] cause=…
  claims=<id>:<basis>|<id>:unverified/<cause>,…`. Kein Retry, kein
  `onVerifierBlocked` (der nicht-streamende Pfad kann bei Borderline
  trotzdem seine Stichprobe ziehen).
- **Zurückgehalten** (fail-closed) bei `blocked` (Widerspruch, fehlende oder
  erfundene Quelle, nicht gemachter Aufruf), `unavailable` (technische
  Störung, Privacy Shield) und bei einem `approved_with_disclaimer`, dessen
  sämtliche gelaufenen Checks technisch scheiterten — kein Claim bekam ein
  echtes Urteil (`withheldCause` `check_failed`, dieselbe Störungsnotiz wie
  bei einem Verifier- oder Extraktionsfehler; ein Judge-Recheck, der selbst scheitert, zählt als
  `check_failed`): genau ein `text_delta` mit der
  lokalisierten Notiz (`composeVerifierBlockedText`, Locale: Turn-Disclosure →
  `ai_disclosure_locale` → `de`), dann `done` mit dieser Notiz als `answer`,
  `answerSource: 'verifier-blocked'`, `answerIsError: true`, `verifier` und nur
  Identitäts-/Telemetriefeldern (Allowlist; Anhänge, Dateien, Follow-ups,
  `maskedValues`, Karten, Excerpts fallen weg), dann das
  `verifier`-Event: `text_delta(Notiz), done{verifier-blocked}, verifier`.
  Hatte der Turn die KI-Kennzeichnung in `done.answer` gefaltet (erster Turn
  des Scopes), trägt die Notiz in `done.answer` denselben Block — nie im
  Delta.
  **Die Notiz nennt die tatsächliche Ursache** (`summary.withheldCause`,
  abgeleitet aus den Claims in `withheldCauseOf`, nie aus dem Status):
  `contradicted` (eine Prüfung hat eine Angabe gegen die Quelle widerlegt —
  der einzige Fall, der „Widerspruch“ heißen darf), `tool_not_called`
  (Live-Daten, Fehler oder Zugriffsproblem behauptet, ohne dass der Turn den
  nötigen Aufruf gemacht hat. Eine **Selbstbeschreibung** passiert: „kein
  Zugriff auf X“, „X nicht erreichbar“, „kann X nicht lesen“, wenn der Satz
  (bis Satz- oder Listenende) ein bekanntes System nennt, für das der Agent
  kein Werkzeug hat (`KNOWN_SYSTEMS`: Mail, Kalender, Lohn, Rechner,
  Internet, Telefon, Bank, ERP/Odoo, HR, Wiki, Jira, CRM — gegen `VerifierInput.offeredToolNames` aus
  `Orchestrator.offeredToolNames()`), und keines, das er hat. Nennt er nichts,
  ein Pronomen oder ein gehaltenes System: weiter zurückgehalten.
  „konnte nicht laden“, Zugriffsereignisse, Absenz und Bitte um Wiederholung
  unverändert),
  `citation_missing` (Graph-Ergebnisse genutzt,
  keine Quelle genannt), `insufficient_evidence` (nicht belegt: unbestätigte
  Claims, erfundene `[ref:…]`, ein Zugriffsproblem ohne fehlgeschlagenen
  Aufruf), `check_failed` (technische Störung: Verifier, Prüfung oder
  ungültiges Tool-Ergebnis), `not_checked` (Privacy Shield, nie an den
  Verifier). Ein `contradicted`-Verdict trägt dafür `basis`
  (`ContradictionBasis`); `contradictionCount` und Badge `failed` zählen nur
  `basis: 'evidence'`, alle anderen Rückhalte zählen als `unverifiedCount`.
  Ob zurückgehalten wird, entscheidet `verdictReleasesAnswer` (oben); die
  Ursache bestimmt nur den Wortlaut der Notiz. Der Korrektur-Retry läuft nur
  bei `blocked`. Supportdiagnose: Logzeile `answer withheld … cause=…
  claims=<id>:<basis>` (`withheldLogLine`, nur Claim-IDs und Codes, nie
  Claim-Text); der Retry loggt `retry run=… contradictions=N
  claims=<id>:<basis>,…` (`retryLogLine`).
- **Ohne Urteil freigegeben:** `pendingUserChoice`, `pendingMcpInput`,
  `pendingSlotCard`, `pendingOAuthConsent`, `degraded` mit der
  Turn-Incomplete-Notiz, die Datenschutz-Absage (`PROMPT_MASK_BLOCKED_ANSWER`)
  und die Screening-Quarantäne (`SECURITY_QUARANTINE_NOTICE`) — beide ohne
  Modelllauf, erkannt auch mit gefaltetem KI-Kennzeichnungsblock — gehaltene
  Events wie bei der Freigabe (Text als ein Delta aus `done.answer`), kein
  `verifier`-Event. Sicher faktenfrei sind nur die Server-Notizen und
  `NO_REPLY`: eine Karte hängt an der Antwort ihres Turns.
  Auswahlkarte und MCP-Eingabeformular beenden den Turn am Tool-Call (Antwort
  = Text davor); `pendingSlotCard`, `pendingOAuthConsent` (turnweit, sobald
  ein Kalender-Tool `consent_required` meldete) und eine vom Card-Router
  (`maybeRouteCardsFromText`, Provider ohne Interleaving, Antwort ab 40
  Zeichen) angehängte Auswahlkarte reiten dagegen auf dem `done` einer
  vollständigen Antwort — die geht dann samt Tool-Output und Surfaces
  ungeprüft raus (offener Punkt in §13). Ein nacktes `NO_REPLY` (Sentinel als
  ganze Antwort) gibt nur sein `done` frei, nichts Gehaltenes. Geprüft wie
  jede Antwort wird eine Antwort, die nur mit `NO_REPLY` **endet**
  (`isNoReply` akzeptiert die Form, Stream-Clients verwerfen sie aber nicht).
  Endet der Turn mit `error`, geht nur der `error` raus, nichts Gehaltenes.
- **Nie an den Verifier: was er hinter dem Privacy Shield nicht sehen darf.**
  Eine Antwort mit `answerSource: 'privacy-render'` (auch ein `degraded`-Turn,
  dessen Antwort der Shield schon gerendert hatte) und — hinter einem Shield —
  ein Lauf ohne Privacy-Sicht (keine übergebene Continuation, etwa die
  Privacy-Ablehnung) gehen nie an `pipeline.verify` (`verifierGate`,
  `verifierPrivacyGate.ts`): die gerenderte Antwort hält echte Werte, die der
  Shield dem Modell vorenthalten hat. In `enforce` wird daraus das Verdict
  `unavailable` / `privacy_shield` → zurückgehalten, auf Stream und `chat()`,
  dort auch für Resample und Retry; `shadow` speichert kein Verdict. Ein
  zurückgehaltener `degraded`-Turn behält `degraded`, `committedTools` und
  `correlationId`.
- **Ein Correction-Retry im Stream** (seit dem Replay-Ledger, §3) — außer bei
  Canvas-Turns. Bei `blocked` betritt der Wrapper den Turn erneut mit
  Correction-Hint über den Tool-Ergebnissen des ersten Laufs (kein Tool des
  ersten Laufs läuft erneut), hält den Retry genauso und liefert nach dessen
  Urteil; nur seine
  Lebenszeichen (ein zweites `iteration_start`) gehen vorher raus. Ein
  abgebrochener oder gescheiterter Retry bleibt intern, dann gilt die Notiz
  zum ersten Lauf. `done.turnId` nennt die Session-Log-Zeile des gelieferten
  Laufs (Commit-on-Delivery, §3); `onAfterTurn`-Annotationen kommen mit der
  freigegebenen Antwort direkt vor ihr. `VerifierService.chat` (`/api/chat`,
  Scheduler, Conductor)
  hat Retry und Borderline-Resample und liefert bei einem nicht freigegebenen
  Endurteil dieselbe Notiz als `SemanticAnswer` (`answerSource`/
  `answerIsError` gesetzt, Anhänge und Karten entfernt).
- Ein zurückgehaltener Turn zählt als `ok` (Operator-Health in `routes/chat.ts`,
  API-Key-Audit in `chatRouter.ts`) — eine Policy-Entscheidung, kein Fehler;
  außer er ist zugleich `degraded`, dann bleibt er ein Fehler.
- **Canvas-Skeleton:** deklariert der Basis-Agent
  `ChatAgent.holdsContentUntilVerdict` (der `VerifierService` in `enforce`),
  hält der Canvas-Composer sein Skeleton zurück (`verdictHold.ts`): es geht
  direkt vor dem ersten `surface_*` bzw. dem freigebenden `done` raus, vor
  dem Antworttext, und nie mit einem zurückgehaltenen oder fehlgeschlagenen
  Turn. In `shadow` und ohne Verifier bleibt Skeleton-first unverändert.
- Der Web-Chat faltet `done.verifier` und `verifierBlocked` in die Nachricht
  (`chatStreamEvents.ts`) und setzt `VerifierBlockedNotice`
  (`chat.verifierBlocked.*`) über die Notiz; der Server-Mirror
  (`MessageSchema`) behält beide Felder.
- **Nicht abgedeckt:** der Abo-CLI-Runtime (`claude-cli`; `buildOrchestrator`
  gibt den `CliChatAgent` vor dem Verifier-Wrapper zurück) und Routinen (der
  Routine-Runner ruft `runTurn` auf dem rohen Orchestrator). Persistenz
  (Session-Log, KG-Turn, Auto-Promotion) passiert vor `done` — mit
  Request-Ledger erst nach dem Urteil, für den Lauf, über den es ging —, also
  auch für eine zurückgehaltene Antwort.

`orchestrator.chatStream` ist ein Async-Generator. Text-Deltas stammen
aus `anthropic.messages.stream` (nicht `.create`). Tool-Use-Deltas werden
nicht weitergeleitet — stattdessen emittiert das `tool_use`-Event einmal
den vollen Input, sobald der Content-Block schließt.

### 11.1 idaria UI — Canvas-Surface-Events (additiv)

Für die idaria-UI-Canvas-Fläche (Spec: `byte5ai/idaria-ui` `CONCEPT.md` v0.15 /
`docs/implementation-plan.md`) wurde die SDK-Typ-Fläche **rein additiv**
erweitert. Bestehende Channels sind unberührt — sie deklarieren die neue
`'canvas'`-Capability nie und ignorieren die `surface_*`-Arme per Default
(kein exhaustiver `assertNever`-Consumer in der middleware). Konkret:

- **`ChatStreamEvent`** (`harness-channel-sdk/src/chatAgent.ts`) bekommt die
  `surface_*`-Familie via `| SurfaceStreamEvent` (`surface.ts`):
  `surface_snapshot`, `surface_patch`, `surface_data_ref_created`,
  `surface_data_ref_invalidated`, `surface_action_result`,
  `surface_local_action`, `surface_error`, `surface_mutation_resolved`. Jedes
  trägt `{ canvasSessionId, surfaceSeq }`; Revisions sind ein **opakes,
  branded `RevisionId`** (nur Gleichheit, keine Arithmetik); Bulk-Daten via
  `DataRef`.
- **`IncomingTurn`** (`incoming.ts`): additive `tenantId?` /
  `target?: TargetRef` / `viewState?: CanvasViewState` / `viewStateTruncated?`.
- **`SemanticAnswer.surface?: OutgoingSurface`** (`outgoing.ts`) +
  `ChatTurnResult.surface?` (`chatAgent.ts`), durchgereicht in
  `toSemanticAnswer`.
- **`TargetRef`** (neuer Shared-Typ in `@idaria/plugin-api`, `targetRef.ts`) —
  die kanonische Ziel-Adressierung (10 Varianten, Stable-IDs statt Positionen).
- Channel-Manifest-Enum **`ChannelCapability`** (`admin-v1.ts` +
  `manifestLoader.ts` `CHANNEL_CAPABILITIES`) bekommt `'canvas'`.

Noch **nicht** in diesem Schritt: Boot-Dispatch (`channel.dispatchService`),
die Canvas-Sentinel-Extractoren (`_pendingCanvasTree` etc.), das
`structured?`/`writeCapabilities`-Tool-Manifest und die zwei neuen Plugins
(`idaria-ui-orchestrator`, `idaria-ui-channel`) — separate Folge-PRs.

---

## 12. Red-Line-Enforcement (HR)

**Defense in depth** — Skill sagt es, Core erzwingt es.

- `odooCore.HR_RED_LINE_FIELDS` — globaler Blacklist (auch wage, ssnid,
  bank_account_id, private_*, emergency_*, …).
- `odooCore.HR_CONTRACT_BLOCKED_ALWAYS` — zusätzlich für `hr.contract`
  (wage, hourly_wage, struct_id).
- **Request-Check:** `findRedLineFieldViolation` in kwargs.fields, inkl.
  dotted sub-selectors (`contract_id.wage`).
- **Response-Strip:** `stripRedLineFields` rekursiv — selbst wenn ein
  Feld nicht angefordert wurde (Odoo returned manchmal Defaults), geht
  es nicht raus.

Ein Request mit Red-Line-Feld wird server-side mit 403-equivalent
abgelehnt (Sub-Agent kriegt `Error: hr_red_line_field — field \`wage\``
— lesbar für das LLM, damit es alternative Strategien finden kann).

---

## 13. Offene Roadmap

- **Chat-Installationen delegiert (ADR-0392) — Reste:** Der Kernel hängt das delegierte Token
  des Mandanten-Sign-ins an jede Chat-Installation und -Entfernung
  (`platform/teamsDelegatedChatActor.ts`, eingespeist in `getTeamsProvisioner`); Connector
  >= 0.14.0. Offen: (1) Teams nennt dann immer die angemeldete Person, auch bei Installationen
  anderer Operatoren und beim Co-Invite — eine Anmeldung je Operator wäre das genaue Gegenstück
  (bewusst nicht gebaut, ADR-0392 Option D). (2) Operator-UI: `actor` und
  `delegatedFallbackReason` der Chat-Installation anzeigen und den Sign-in-Status
  `coversChatInstall` mit „neu anmelden“-Hinweis zeigen.

- **Team und Mit-Einladung (ADR-0384, ADR-0386) — Reste:** Der Kernel steht (Beziehung,
  Routen, `botChannelKey`, `registerCoInviteProvider`, Protokoll je Mitglied). Offen:
  (1) Kanal-Plugins: `botChannelKey` im `bot_added`-Ereignis und ein
  `ConversationCoInviteProvider` je Plugin — Teams braucht nur `botChannelKey` und `scopeId`
  (Team-Id) im Ereignis, den Provider stellt der Kernel; Slack
  (`conversations.join` als Mitglieds-App, sonst `conversations.invite`), Discord und Telegram
  (`needs_human` mit Einladungslink); bis dahin lädt kein Kanal mit. (2) Operator-UI in
  `idaria-admin`: Team-Kante im Organigramm, Mitglieder am Agenten pflegen, Protokoll der
  Mit-Einladungen mit Link bei `needs_human`. (3) Kein vom Operator ausgelöster zweiter Versuch
  für eine Unterhaltung, in der die Leitung schon ist; heute versucht es das nächste `bot_added`
  der Leitung erneut. (4) Verfügbarkeit wird gegen die einladende Person geprüft, nicht gegen
  alle Teilnehmer der Unterhaltung (bewusst, ADR-0386).
- **Raum-Zugriff durch Einladung (ADR-0389) — Reste:** (1) Schalter je Agent: „wird nicht per
  Einladung weitergegeben“ (Owner: später). (2) Kanal-Plugins: `MembersAddedEvent.addedBy` füllen
  (Teams: `conversationUpdate.from` bei `membersAdded`), sonst bleibt jede später hinzugefügte
  Person unabgedeckt. (3) Operator-UI in `idaria-admin`: Liste `GET …/room-access` auf der
  Agentenseite mit Zurücknehmen und Neu-Lesen. (4) Live-Mitschnitt von `from` bei einer
  Graph-Installation in Teams.
- **Prompt to Belegschaft, Folgeschritte (ADR-0385):** Entfernen und Umbenennen per Plan; `expected_revision` in den Schritten (ADR-0277); Team-Schritte an die Team-Route anschließen, sobald sie steht; Entwurfs-Karten direkt auf der Canvas-Zeichnung statt im eigenen Fenster.

- **Standard-Ansprechpartner nur mit Basis-Modulen (ADR-0366) — Reste:** Kernel und API stehen
  (Basis-Liste und `kernel:<capability>`-Grants in `kernelCapabilities.ts`, Live-Prüfung des
  Instanz-Standards, 409 `default_agent_base_only`, Migration 0128). Offen: Admin-UI in
  `idaria-admin` (Kernel-Capabilities im Agent-Editor und im First-Run-Picker, inaktive Grants
  des Standards anzeigen und auf einen benannten Agenten verschieben), Kernel-Capabilities in
  der Reach-Anzeige (`agentReach.ts`), auf `idaria.byte5.net` nach dem Deploy prüfen, welche
  Grants der Instanz-Standard verliert, und sie auf einen benannten Agenten legen.

- **Operator-UI im eigenen Repo (ADR 0364) — Reste:** Deploy-Key
  `IDARIA_ADMIN_DEPLOY_KEY` (read-only, auf `byte5ai/idaria-admin`) als Repo-Secret
  anlegen; die Required-Checks `web-ui (lint + typecheck + vitest)`,
  `audit (high+critical block) (web-ui)` und `web-ui (build, no push)` aus der
  Branch-Protection nehmen; vor dem Merge `admin-ui.json` auf einen Admin-Commit mit
  `Dockerfile` heben. Solange das Admin-Repo privat ist, kann ein Fork das UI nicht bauen.

- **Umbenennung zu idaria (ADR-0362) — Reste:** das Brand-Artwork ist ersetzt (README-Header,
  Project-Icon, Desktop-Icons, Marke im Web-UI, 2026-11-30); das Demo-GIF mit der alten Marke ist entfernt.
  Die Teams-App-Icons (`appPackage/{color,outline}.png`) liegen im Plugin-Repo
  `idaria-channel-teams`, nicht hier. Die einmalige Instanz-Migration gibt es
  (`scripts/rebrand/migrate-instance.mjs`, Runbook [`rebrand-instance-migration.md`](rebrand-instance-migration.md));
  offen sind die Läufe auf Fly und auf der Azure-VM, danach das Skript samt Tests und Allowlist-Einträgen
  löschen. Offen außerdem: Umbenennung der GitHub-Repos, ghcr-Images, Hub-Domain und Fly-Secrets. Der Gate `npm run check:old-brand` prüft
  keine Binärdateien und lässt jede Datei unter `migrations/` durch.

- **Zeitzone pro Person (#2379, ADR-0350) — Reste:** Telegram sendet fest `Europe/Berlin`,
  Discord/Slack/WhatsApp senden keine `userTimeZone` (dort gilt `TURN_TIME_ZONE`); eine
  gespeicherte Zone pro Person (ADR-0350 Option B) wäre der Weg für diese Kanäle. Die Fast Lane
  löst `{today}` weiter in `fast_path_timezone` auf, nicht in der Zone des Sprechers — kurz vor
  Mitternacht kann sie ein anderes „heute“ nennen als der Agent.
- **MCP Welle 6 — Reste (2026-11-27):** #2312 Per-User-OAuth-Connect für Kanal-Nutzer ohne
  idaria-Login — erledigt (ADR-0301, Teams-SSO-gebunden; andere Kanäle nur per Identitäts-Verknüpfung
  mit einer Verzeichnis-Person, Connect dann in Teams oder Web); MCP-Bilder
  auch für Sub-Agenten/CLI/Public MCP (ADR-0272); stdio-Kinder teilen einen OS-User (ADR-0270).
- **Kanal-Konto-Links (W35, ADR-0280) — Reste:** (#2324 erledigt, ADR-0302: Origin-Kanaltyp pro
  Plugin geprüft, Links auf deaktivierte Konten gelten nicht); Slack, Discord
  und WhatsApp sollten `CoreApi.channelIdentityLinks` statt reiner Allow-Listen nutzen;
  Cross-Channel-Memory (`docs/cross-channel-memory.md`) entscheidet, ob ein verknüpftes Konto die
  Memory-Tiers des Web-Kontos sieht.
- **Agent-Config-Revisionen, Rest (#2315, ADR-0277):** Dashboard-Editoren für Plugins/Bindings
  und die Verfügbarkeits-Sektion senden noch kein `expected_revision` (Server bereit; `GET
  /:slug/plugins` liefert `revision`); Agent-Anlage, Onboarding, Canvas und Templates bewegen die
  Zähler nicht.

- **Routinen Welle 5 — Reste (2026-11-26):** Abbruch eines Routine-Laufs auf dem
  Subscription-CLI-Pfad (CLI-Prozess beenden); Lauf-Sperre über Prozesse hinweg (heute nur
  pro Prozess); Zustellungs-Kontext für Kanal-Routinen von vor #2316 (ohne `origin_scope`);
  `/admin/usage`-Quelle „Routinen“ (ADR 0243 Option A, bewusst nicht gebaut);
  `triggerPolicy.ts` auf `zonedCron.ts` umstellen (doppelte Zeitzonen-/Gap-Prüfung).

- **Telegram-Plugin-Teile von #1993/#1998/#2001** (W19-27p): Multipart-Upload über
  `CoreApi.readAttachment` mit sichtbarer Fehlernotiz, `dm_policy` als Enum mit Fail-closed auf
  `pairing`, `ChannelKeyDirectory` für `/operator/channels`.
- **Kernel-Pool-Rest (#2240, ADR-0215).** Der OAuth-Fan-out
  (`fanOutProviderOAuthTokens`) und der Back-compat-Key-Seed von `/setup`
  (`anthropicKeyConsumers`) schreiben weiter Kopien in die Scopes von Verifier und
  extras; die Module lesen sie nicht, die API-Key-Kopien räumt der nächste Boot auf.
  Beide auf den Kernel-Scope verengen (OAuth: Hydration „newest wins“ über die
  Scopes vorher prüfen).

- **croner-`?`-Kompatibilität (`middleware/src/scheduler/cronerCompat.ts`).** Unter croner 11
  ist `?` ein Alias für `*`; der Kernel ersetzt es weiter wie croner 9.x durch den Feldwert zum
  Konstruktionszeitpunkt, damit gespeicherte Routinen, Agent-Schedules und Trigger ihren Takt
  behalten. Geprüft 2026-11-25: kein Plugin-Manifest nutzt `?`, die Live-Datenbanken sind
  nicht geprüft. Entfernen nur zusammen mit einer Migration, die gespeicherte `?`-Muster
  umschreibt oder ablehnt.

- **Memory-ACL automatisch prüfbar machen (Plan in 7 Schritten, ein PR pro Schritt).** Ziel:
  Jede Änderung, die einem Nutzer Memory zeigt, das ihm nicht zusteht, macht CI rot.
  Schritt 0 (#2179): Postgres-Beine der Memory-Suiten laufen in CI, Namens-Guard
  `test:pg:names`, `PG_TEST_FLOOR` auf 721. Die Schritte 1–6 sind gebaut (4 und 5: #2323,
  6: Mutationsnachweis, `docs/testing/memory-acl-mutation-record.md`):
  1. Zugriffsmatrix als Code (`middleware/test/memoryAccess/`): eine gesäte Welt mit Canary
     pro Item und einem handgeschriebenen Orakel für `off`/`enforce`/`enforce-strict`/`members`.
  2. ACL-Contract-Suite über In-Memory und Postgres. Heute prüft keine Postgres-Suite
     `sharedOnly`, `viewerAgentSlug`, `addOwner`/`removeOwner` oder
     `listMemorableKnowledgeFor`; `audienceOwners`, `members` und `enforce-strict` schon.
  3. Canary-Sweep über alle Einstiegspunkte (Recall, Memory-Tool, KG-Tools, Plugin-Accessoren,
     Memory-/Datasets-/Session-Routen, Admin, `/api/dev/*`), jeweils mit Positivkontrolle.
  4. Vollständigkeits-Guards: Inventar-Test, ESLint-Regel gegen viewer-lose Graph-Reads,
     Snapshot der Memory-Defaults, Matrix nach Migrationen.
  5. Lifecycle-Invarianten (Promotion, Reaper, Merge, GC, Purge, Owner-Entfernung) mit Fake-Clock
     und fast-check.
  6. Mutationsnachweis (Prädikate einzeln löschen, Stryker wöchentlich), Exfiltrations-Korpus.
  Offen: die als `todo` geführten Lecks #2333 (Plugin-`listPlansForScope` unter Shield) und
  #2334 (Plugin-`processMemory` `get`/`history`/`edit` unter Shield), dazu die Testlücken #2340
  (keine User- und Fact-Items in der Welt; kein Test markiert einen Turn erst nach der Promotion
  als ungeschützt).
  Bekannte Test-Infrastruktur-Bugs: #2185 (`roleChangeAudit775.pg` löscht `admin_audit`
  ohne Migrationszeile), #2186 (Orb-Setup scheitert am CUDA-Download von `onnxruntime-node`).

- **Pflege von Memory-Regeln (#1827-Folge).** `/memories/_rules/` ist für
  Agents nur lesbar; Regeln kommen nur aus dem Repo-Seed. Offen
  (Diskussion #2041): Admin-Seite für globale Regeln, persönliche bzw. Agent-Regeln
  aus dem Chat, und Aufräumen von Regeln ohne Owner, die vor dem Fix angelegt
  wurden (#1829, #1831).

- **#2090 Reply-Referenz in privaten Chats (ADR-0030):** Kernel und Facilitator binden
  private Antworten über `TurnOrigin.replyToMessageId` an die Erinnerung. Kein Kanal-Adapter
  füllt das Feld bisher (Teams: zitierte Antwort/`replyToId`, Slack `thread_ts`, Discord
  `message_reference`, Telegram `reply_to_message`); bis dahin greift die Rückfrage mit
  Buchstaben (`1a`/`1b`).

- **Agenten als virtuelle Mitarbeiter, kein Orchestrator (#2042), native
  Facilitators (#2043): Specs im Entwurf.** `specs/2042-agents-as-virtual-employees/`
  und `specs/2043-native-facilitators/` legen das Zielmodell fest: nur Agenten plus
  eine deterministische Verwaltungsebene, kein Orchestrator-Agent, keine versteckten
  Sub-Agents, kein Super-Agent ab Werk, Facilitator als eigene Agent-Art statt Plugin.
  Ohne Kompatibilitätsschicht, weil es noch keine Kundeninstallationen gibt. Die
  Abschnitte dieses Dokuments zu Sub-Agents, Persona-Skills und
  Fallback-Agent beschreiben den Stand vor dem Umbau. Stream S4 (Trigger,
  Seitenkanal, Fast Lane) beschreiben §3 „Agent-eigene Trigger“, §11
  „Daten-Seitenkanal“ und der Abschnitt „Fast Lane“. Offen daraus: proaktive
  Nachrichten in einen anderen Kontext als den Ursprung erst mit
  Diskretions-Labels (S5).
  - **S7 eigener Bot pro Agent: gebaut**, einschließlich Trigger- und
    Routine-Zustellungen über den eigenen Bot; siehe §3 „Eigener Bot pro Agent auf
    jedem Kanal“. Offen: Live-Test mit echten Bots (Telegram, Discord, Slack).
  - **S5 Rückfrage + Diskretion (#2047, #2079): Kernel gebaut**, siehe Abschnitt
    „Rückfrage statt Delegation + Diskretion“ am Ende; Residuen dort unter „Offen“
    (Existenz-Probe, Streaming-Ausgang, CLI-Pfad, MCP in Rückfragen,
    Offenlegungsstufen auf Capability-Grants, Operator-UI für Leserschaften).

- **Plugin-Grenze + Modell-Gateway (#2053, Epic #2042): Expand-Schritt S3a
  und Contract-Schritt S3b im Kernel (plugin-api 1.83.0).** S3b: `agent` und
  `extension` werden weder hochgeladen noch installiert noch aktualisiert
  (installierte laufen als Altbestand weiter), Modell-Gateway und Netz-Sandbox
  setzen immer durch (`MODEL_GATEWAY_MODE`/`PLUGIN_EGRESS_MODE` nicht mehr
  gelesen), rohe Modell-Services nur für `model`-Plugins und die eigenen
  System-Module des Kerns, Tools ohne Wirkungsdeklaration wie `write`
  geprüft. Siehe „S3b: Contract-Schritt“ am Ende. Vor dem Deploy muss
  `GET /api/v1/admin/model-gateway` auf der Live-Instanz leer sein, und der
  Plugin-Release-Train (Kinds, Templates, `side_effects`, kein roher
  Modellzugang; channel-teams ohne `anthropicClient@1`, dev-platform über
  `modelPassthrough@1`) muss auf dem Hub und auf Fly sein. Die
  Agent-Plugin-Laufzeit ist mit S3c gelöscht (siehe „S3c“ am Ende). **Offen:**
  Provider-Katalog-Registrierung nur für `model`. Offen
  außerdem: die Netz-Sandbox sieht
  `node:net`/`node:tls` und eigenes `undici` nicht; Inbound-Transkription
  wird dem Kanal statt dem adressierten Agenten zugerechnet, bis der Kanal
  vor dem Transkribieren routet.

- **Offen (S1, Spec 2042):** (Gruppen `role:<key>` in der Verfügbarkeit sind
  seit S5 verdrahtet, siehe „Rollen für die Verfügbarkeit“ am Ende);
  `chatAgent@1` bedient mit Registry nur noch Canvas-Turns (Instanz-Default),
  bis der Canvas pro Agent dispatcht (#2059); die Modellschicht des Guards auf
  `claude-cli` startet pro Prüfung einen CLI-Prozess (Timeout 8 s, fail-closed)
  — Latenz messen; UI für
  Verfügbarkeit und Default-Agent-Tabelle (S6/Agent Builder); Persona-Skills
  ersetzen pro Turn noch die Identität samt Identitätsregeln (Arbeitsmodi, S2).
- **Entfernt: Direct Line (#2052, Spec 2042 §5.2/§7).** Owner-Entscheidung:
  `#token`-Adressierung (`#strategist Frage`) und der Sticky-Modus sind ganz
  weg; die direkte Adressierung eines Agenten ersetzt sie. `#name Text` ist
  jetzt gewöhnlicher Text für den aktuellen Agenten — der Harness wertet
  keine Direktive mehr aus und dispatcht nichts selbst
  (`test/orchestrator/hashNameIsOrdinaryText.test.ts`). Entfernt:
  `directLine.ts`, `directLineSticky.ts`, `executeDirectLine()` samt
  Guarded-Note-Pass, die Orchestrator-Optionen `directLineMode` /
  `directLinePrefix` / `directLineSticky` / `directLineStickyStore`, die ENV
  `ORCHESTRATOR_DIRECT_LINE_STICKY` und das Setup-Feld
  `orchestrator_direct_line_sticky` (ein gesetzter Wert wird ignoriert), das
  persistierte `directLineSession` an Chat-Nachrichten (zod strippt es beim
  nächsten PUT). In `@idaria/channel-sdk` fallen `delegatedAnswer` und
  `directLineSession` an `SemanticAnswer`, `ChatTurnResult` und dem
  Stream-`done` weg, ebenso die Typen `DelegatedAnswer` und
  `DirectLineSessionState`; `SemanticAnswer.contributions[]` (#2047, Typen in
  `plugin-api/src/speaker.ts`) ersetzt `delegatedAnswer`. Web-UI: kein
  Sticky-Banner, keine `DelegatedAnswerCard`; der i18n-Namespace des
  Konsultiert-Footers heißt jetzt `agentsConsulted`. Geblieben:
  `agentsConsulted` / `AgentConsultation` samt Footer und die #332-Layer-3-
  Pflicht-Konsultation (`consultObligationState()`).

- **Teams-SSO für Plugin-Routen (#1620): Kernel-Modus erledigt.** Offen:
  channel-teams auf den Kernel-Verifier umstellen (eigene Kopie in
  `teamsTabAuth.ts`); Hydration interaktiver `react-ssr`-Seiten im Teams-Tab
  (die Komponente liegt hinter der Session-Route); Entra „Expose an API“
  (`access_as_user`, Teams-Clients vorautorisiert) muss pro Bot-App gesetzt
  sein, sonst schlägt `getAuthToken()` fehl.

- **Feldklassifizierung vorab (#1556-Folge): erledigt.** Odoo-Plugin 0.5.0
  liefert `odoo.schema@1`; der Recompute legt die `many2one`-Felder direkt nach
  der Aktivierung als Kandidaten an (siehe Abschnitt Feldklassifizierung).
  Offen: andere Quellen (MCP, Uploads) haben kein Schema vorab; geseedete
  Zeilen (`seenCount` 0, ohne Entscheidung) bleiben stehen, wenn ein Modell
  die Whitelist verlässt oder `odoo_query` abgeschaltet wird (kein Prune).

### Plan-Schritt-Zuordnung und Canvas-Vorschau (#1502, #1500)

- **Schritt-Zuordnung: live Heuristik, gespeichert Haiku (Option C, erledigt).**
  Während des Turns hakt die Karte weiter sequenziell ab (i-ter Arbeits-Call ≈
  i-ter Schritt). Nach dem Turn ordnet ein Haiku-Aufruf
  (`stepMapper.ts`, `remapPlanSteps`) die ganze Tool-Spur den Schritten zu und
  korrigiert den gespeicherten Plan, den Recall liest. Er läuft
  fire-and-forget nach dem letzten Snapshot, `done` wartet nicht. Schlägt er
  fehl oder ist die Antwort unbrauchbar, bleibt das Heuristik-Ergebnis. Er
  geht unmaskiert über `ctx.llm` und bekommt deshalb nur Schritt-Ziele,
  Tool-Namen in Aufrufreihenfolge und ob der Turn geantwortet hat, kein
  Tool-Ergebnis und keinen Antworttext. Ein Schritt, den ein späterer Turn
  inzwischen geändert hat, bleibt unberührt; `close()` wartet auf laufende
  Zuordnungen. Schalter `mapStepsAtTurnEnd` (Default `on`).
  Offen: die Live-Karte bleibt grob (Option B, Haiku pro Call, nicht gebaut).
- **Canvas sieht `text_retract` nicht.** `canvasConnection.ts` reicht nur
  `surface_*`, `text_delta` (als `agent_text_delta`) und `error` durch, und der
  Canvas bekommt auch `done.answer` nie — eine Tool-Call-Präambel bleibt dort im
  Prosa-Text stehen. Braucht einen eigenen Canvas-Protokoll-Frame.
- **Alte Pläne vor #1522** behalten ihre falschen `done`-Schritte im Graph;
  Recall/Resume lesen `isEvidencedPlanStepDone` und ignorieren sie (außer
  `sideEffecting`). Plan-Karten in bestehenden Transkripten zeigen weiter den
  alten Status.

### Plugin-UI-Host-Seite: Live-Appearance-Kanal (#1480)

Seit #1480 lädt `PluginUiFrame` ein Plugin-Bundle bei Theme-, Paletten- oder
Sprachwechsel nur noch neu, wenn das Bundle sich nicht mit
`{ type: 'idaria:plugin-ui:ready' }` per `postMessage` gemeldet hat. Gemeldete
Bundles bekommen `{ type: 'idaria:plugin-ui:appearance', theme, palette,
locale }` (Vertrag: `specs/470-dev-platform-plugin/plugin-ui-vocabulary.md`).
Offen: `@idaria/dev-platform` (`packages/ui/src/lib/appearance.ts`) meldet sich
noch nicht und wird daher weiter neu geladen, bis es den Kanal übernimmt.
Heading, Tab- und Frame-Titel nehmen seit #1479 das Nav-Label des Plugins.

### Plugin-UI-Host-Seite: Restrisiko nach dem Bundle-Gate (#1454)

`/plugin-ui/<pluginId>` prüft seit #1454 vor dem Rendern, ob überhaupt ein
UI-Bundle existiert: die Server-Komponente fragt
`HEAD /p/<pluginId>/ui/index.html` gegen `MIDDLEWARE_URL`
(`web-ui/app/_lib/pluginUiBundle.ts`, Pfad gemeinsam mit dem Frame über
`pluginUiEntryPath` in `web-ui/app/_lib/pluginId.ts`) und ruft bei einer
404-Antwort `notFound()` in der Page-Datei selbst auf — dadurch echte
HTTP-404 plus idaria-404-Seite statt Roh-JSON im Frame. Die Middleware
selbst wurde nicht geändert; `/p/<id>/ui/*` antwortet API-Aufrufern
weiterhin mit `{"error":"plugin_ui_not_found"}` als JSON. Der
HEAD-Vertrag, auf dem die Probe aufsetzt, ist in
`middleware/test/pluginUiStaticServing.test.ts` festgenagelt.

Bewusst offen geblieben:

- **Fail-open bei Middleware-Störung.** Nur eine eindeutige 404 gilt als
  „kein UI“. 5xx, Timeout und tote Verbindung rendern den Frame weiter,
  damit ein Ausfall nicht als „Plugin existiert nicht“ erscheint. Preis:
  während einer Störung kann der Frame das Roh-JSON wieder anzeigen — jetzt
  sporadisch statt deterministisch.
- **Rennen zwischen Probe und Frame-Load.** Wird das Plugin zwischen Prüfung
  und Iframe-Request deaktiviert oder deinstalliert, zeigt der Frame
  dasselbe JSON.
- **Sub-Ressourcen.** Eine fehlende `.../ui/app.js` liefert unverändert
  JSON in den Frame; das Gate deckt nur das Dokument ab.

Gegenmittel, falls das auffällt (im Triage von #1454 als Option 6 notiert,
höchstens eines davon): in `middleware/src/routes/pluginUiStatic.ts` bei
Dokument-Anfragen (`Sec-Fetch-Dest: iframe|document` bzw. `Accept: text/html`)
einen minimalen HTML-Body statt JSON ausliefern — JSON-Form für API-Aufrufer
bleibt —, oder `PluginUiFrame` einen lokalisierten „UI nicht verfügbar“-Zustand
geben (zwei neue Keys in allen `web-ui/messages/*.json`).

### Ephemere Runs: stiller TTL-Kill + Per-Caller-Service (nach 0012)

- **TTL-Ablauf ist ein stiller Kill.** Läuft `expires_at` ab, cancelt der Reaper
  den Run ohne Abschlussbericht an die Gruppe (Vorfall 2026-10-15: TTL 18h lag
  4,5h vor der genannten Abstimmungsfrist). Facilitator 0.6.0 verlängert die TTL
  bei angegebener Deadline; der Kernel sollte vor dem Kill einen
  `abort-report`-Pfad auslösen oder das Plugin benachrichtigen.
- **`createEphemeralRun`/`poke` vertrauen noch dem Caller.** Die owner-scoped
  Methoden sind seit 0012 per `perCallerService` gebunden; `createEphemeralRun`
  nimmt das `agentId` weiter vom Plugin (nur geloggt bei Abweichung), `poke`
  nimmt eine nackte Run-Id. Härtung: beide an den Caller binden, sobald kein
  Plugin mehr einen fremden Namen übergibt.

### Memory-Purge: offene Punkte nach #1333–#1336

- **Q&A-Transkripte unter `/memories/sessions`** (und `/memories/chat-sessions`) bleiben bei
  jedem Purge stehen; für eine vollständige Löschung pro Agent/User fehlt eine Zuordnung dieser
  Bäume zu Agent bzw. Person.
- **Team/Channel im KG**: keine Scope-Spalte, also kein KG-Purge für diese Achsen.
- **User-Achse, rohe Channel-Ids**: ein Turn mit roher Channel-Id in `user_id` (Telegram,
  Teams `29:` ohne AAD-Id) wird nur über die `BELONGS_TO`-Kante gefunden; fehlt der Run-Trace,
  bleibt er stehen.

### Public API keys: Rotation (#1328)

Expiry, Owner und Delete sind gebaut (#1328). Offen ist die Rotation: ein
`POST /api/public/v1/admin/keys/:id/rotate`, der einen Nachfolger mit
gleichem Label/Scopes/Rate-Limit mintet. Zu entscheiden: alter Key sofort
widerrufen oder Grace-Period (wie lang, und läuft der alte Key dann über
`expiresAt` aus?), und ob eine MCP-Key-Binding des alten Keys auf den
Nachfolger übergeht.

### Sitzungs-Widerruf: offene Verbindungen, gerätegenaues Abmelden, Cache

Der serverseitige Widerruf (`users.session_version`, §3) prüft bei jedem
Request und bei jedem WebSocket-Upgrade. Offen:

- **Canvas-Client nach verpasstem 4401.** `@idaria/canvas-core` hält nach
  4401/4403 an; erst das nächste `connect()` öffnet wieder, `switchCanvas()`
  nicht. Kommt der 4401 aber nie an (Gerät schläft über `exp` hinweg, Netz
  reißt genau dann ab), sieht der Client nur 1006 und verbindet im Backoff mit
  dem abgelaufenen Cookie neu. Das Upgrade scheitert mit 401, was im Browser
  wieder als 1006 ankommt: bis zu alle 30 s ein Versuch, bis der User sich neu
  anmeldet. Möglicher Fix: einen Close nach dem `sessionExpiresAt` des letzten
  Acks wie 4401 behandeln, mit Toleranz für Uhrabweichung.
- **Gerätegenaues Abmelden.** Abmelden gilt heute pro User (alle Geräte). Pro
  Gerät bräuchte eine Denylist auf `sid` samt Aufräumen nach `exp`.
- **Cache nur bei Bedarf.** Ein Point-Read pro authentifiziertem Request. Wenn
  der Lookup in Messungen sichtbar wird (Richtwert: > 5 ms im p95 der
  `/api`-Requests), ein kurzes TTL-Memo im Guard, das `announce` invalidiert;
  die TTL dann in Code und `docs/security-architecture.md` §10k nennen, weil
  „sofort“ danach „innerhalb der TTL“ heißt. Die TTL addiert sich auch auf
  `WS_SESSION_FRAME_RECHECK_MS`: ein WebSocket-Frame dürfte dann auf einem
  Urteil fahren, das TTL + 5 s alt ist. Deshalb die TTL klein halten (≤ 1 s)
  und auch in `docs/security-architecture.md` §10d nennen.
- **Upgrade-Prüfung ohne Deadline.** Der Re-Check offener Channel-Sockets
  gibt nach `WS_SESSION_CHECK_TIMEOUT_MS` (10 s) auf; die Prüfung beim
  Channel-Upgrade selbst (`authenticateBeforeHandshake` ohne `timeoutMs`)
  nicht. Hängt der `users`-Read, hängt auch der rohe Upgrade-Socket, bis die
  DB antwortet (danach 503 oder 101). Kein Autorisierungsloch, aber eine
  Ressourcenfrage: dieselbe Deadline an die Channel-Upgrade-Prüfung geben und
  `webSocketRegistryHardening.test.ts` um einen hängenden Channel-Lookup
  erweitern.
- **UI-Hinweise.** Der `SessionWatcher` zeigt bei `auth.revoked` dasselbe
  Ablauf-Overlay wie bei einer abgelaufenen Sitzung; ein eigener Text
  („An anderer Stelle abgemeldet“) wäre ehrlicher. Die Detailseite eines Users
  sollte sagen, dass ein Passwort-Reset alle seine Sitzungen beendet, auch die
  eigene.

### CI-Schulden aus dem Security-Review (2026-09-29)

- **`PG_TEST_FLOOR` nachziehen — erledigt (#2179, Floor 721 = gemessenes `ran=`).** Serverseitiger
  Sitzungs-Widerruf und die atomare Ersteinrichtung bringen neue Postgres-Suiten mit
  (`test/auth/userStoreSessionVersion.pg.test.ts`, `userStoreFirstAdmin.pg.test.ts`,
  `setupRouteConcurrency.pg.test.ts`). Der Floor in `.github/workflows/ci.yml` bleibt bis
  dahin auf dem Wert von `main` (`372`) und wird dann einmal auf den gemessenen `ran=`-Wert
  des `test:pg`-Schritts gezogen (lokal mit diesem Stand: `ran=396`, `skipped=0`).
- **`middleware/src/services/graph/migrations/` löschen** — 4 Dateien, byte-identisch mit
  KG-neon 0002/0004/0012/0013; kein Runner liest sie (die Graph-Migrationen laufen über die
  `harness-knowledge-graph-neon`-Serie; #875 hat die dort gestrandete 0009 gerettet). Seit
  2026-09-29 schlägt der `schema`-Job fehl, sobald dort etwas anderes liegt als diese vier
  Kopien (Schritt „Inert legacy graph migrations stay inert“). Löschen = Verzeichnis +
  Eintrag in `scripts/copy-build-assets.mjs` + dieser CI-Schritt + der Pfad in
  `test/mcpDelegationBackfillMigration.pg.test.ts` (liest das Verzeichnis und nennt es noch
  „live migration series“); das Dockerfile kopiert es nicht.
- **Desktop-Refresh (Electron 44.5.1, electron-builder 26.17.0) — erledigt (#1259).** `desktop` ist
  das dritte Bein der Audit-Matrix, `npm audit` dort bei 0. Weil jeder Push auf `main` über
  `auto-release.yml` sofort ein signiertes Release samt Update-Feeds baut, lief der Refresh vor dem
  Merge als Dispatch-Build mit Wegwerf-Tag und durch `desktop-upgrade-smoke.yml` (#1270). Der Smoke
  ersetzt die früher manuellen Schritte (2) und (2b): frische GitHub-Runner (macOS arm64, Windows x64
  mit Basic-User-Token, Linux-AppImage mit gnome-keyring), keine produktive Installation.
  (0a)/(0b) Brücken-Release v0.167.9 mit Hold-back-Hinweis und Secrets-Fix. (1) Der erste
  Dispatch-Build (36899325147) war in allen Targets grün und trotzdem nicht startfähig: electron-builder
  26 lässt das oberste `node_modules` jeder `extraResources`-Quelle weg (`app-builder-lib`
  `util/filter.js`), der Kernel starb mit `ERR_MODULE_NOT_FOUND`. Gefunden hat das der erste
  Smoke-Lauf (36981332723). Fix: eigene `extraResources`-Einträge für beide `node_modules`, Ausschluss
  in den Eltern-Einträgen, `afterPack` prüft das Paket auf jeder Plattform, und
  `scripts/check-packaged-runtime.test.mjs` lässt den Block durch electron-builders eigenen Kopiercode
  laufen. Finaler Build 36984867502 (Tag `v0.0.0-desktop-refresh.5`), alle vier Targets grün.
  (2)/(2b) Smoke-Lauf 36989068863: frische Installation und Upgrade über v0.167.14 auf allen drei
  Plattformen grün, `secrets.enc` byte-identisch, jedes gespeicherte Secret feldweise gleich,
  Recovery-Key unverändert, Provider-Key verifiziert. (2c) dieser Eintrag, CHANGELOG, `docs/upgrading.md`
  und §4a nennen v0.167.14 als letztes Release auf Electron 37. (3) Required Checks
  `audit (high+critical block) (desktop)` und `desktop (typecheck + test)` nach dem Merge.
  **Nächster Electron-Major:** Dispatch-Build mit Wegwerf-Tag, dann `desktop-upgrade-smoke.yml` mit
  dessen Run-ID (`desktop/README.md` § Install and upgrade smoke); nie auf einer produktiven
  Installation.
- **Beenden während des ersten UI-Ladens: erledigt.** `classifyBootFailure` meldet einen
  Abbruch durch Beenden als `interrupted`; `presentBootFailure` loggt ihn nur noch (INFO), ohne
  Fehlerdialog und ohne `[main] boot failed`. Vor `app.exit` wird das Desktop-Log geleert, damit
  Shutdown-Zeilen nicht verloren gehen.
- **Synchrones `safeStorage` endet mit Electron 46.** Electron 45 markiert
  `safeStorage.isEncryptionAvailable`/`encryptString`/`decryptString` als deprecated, Electron 46
  entfernt sie zusammen mit Chromiums synchronem OSCrypt-Backend (Electron
  `docs/breaking-changes.md`). `desktop/src/secrets.ts` nutzt genau diese drei. Vor dem Sprung
  auf 46 auf `isAsyncEncryptionAvailable`/`encryptStringAsync`/`decryptStringAsync` umstellen
  (laut Electron dieselben Key-Stores, alte `secrets.enc` bleibt lesbar) und den Upgrade-Lauf
  (2b) oben wiederholen. Dependabot ignoriert Electron-Majors nicht, der Bump-PR kommt also.
- **Datenverzeichnis-Dialog ohne `defaultPath`** (`desktop/src/ipc.ts`): seit Electron 43 öffnet
  `showOpenDialog` ohne `defaultPath` im Downloads-Ordner — für ein Postgres-Datenverzeichnis ein
  schlechter Startpunkt. `defaultPath` auf das Home- oder das aktuelle Datenverzeichnis setzen.
- **`test/graphBackfill.test.ts` ist zeitabhängig.** Zwei direkt nacheinander geloggte Turns
  bekommen dieselbe Turn-ID, wenn sie in dieselbe Millisekunde fallen (`SessionLogger`,
  millisekundengenaue Zeit); dann trägt der zweite rekonstruierte Turn die Entity des ersten. Im
  warmen Prozess passiert das auf Node 22 und 24 fast immer. Grün ist der Test nur, weil der
  kalte erste Aufruf meist über die Millisekunde hinaus dauert — unter Electron 44s Node 24 in
  rund 15–25 % der Läufe nicht. Test mit festen `time`-Werten schreiben oder die Turn-ID
  kollisionsfrei machen.
- **Zwei Node-Majors für denselben Kernel; auf Electrons Node läuft seine Test-Suite in keinem
  CI-Job.** Entscheidung mit dem Desktop-Refresh: Die Desktop-App startet Kernel und Web-UI mit
  Electrons eingebettetem Node (`ELECTRON_RUN_AS_NODE`, `desktop/src/supervisor.ts`), seit
  Electron 44 also Node 24.21.0 — keine Electron-Linie, die noch Sicherheitsfixes bekommt, hat
  Node 22. Server-Images, Entwicklung, CI und der Desktop-Release-Build, der den Kernel
  installiert und baut, bleiben auf Node 22 (`docs/security-architecture.md` §4a). `engines` in
  `middleware/package.json` bleibt deshalb `>=22.13.0 <23`: Mit `engine-strict`
  (`middleware/.npmrc`) ist es ein Install-Gate für genau diese Toolchain, wie
  `scripts/check-node-version.mjs` vor `npm install` und `npm test`. Die Desktop-Laufzeit geht
  durch keins von beiden; eine Node-24-Freigabe dort öffnete nur die Toolchain. Der Job
  `desktop (typecheck + test)` läuft auf Node 24, weil der Shell-Code im Electron-Hauptprozess
  läuft. Den Kernel prüfen unter Electrons Node bisher nur „Verify native modules load under the
  Electron ABI“ (`desktop-apps.yml`) und der Start einer gebauten App. **Offen:** ein CI-Bein,
  das wie der Release-Build unter Node 22 installiert und baut und dann die Unit-Suite mit
  Electrons Binary startet, an `npm test` und seinem `pretest`-Guard vorbei, aus `middleware/`:
  `ELECTRON_RUN_AS_NODE=1 ../desktop/node_modules/.bin/electron --import tsx --test …`
  (Electron lädt sein Binary beim ersten Aufruf herunter). Electrons Binary statt
  `setup-node@24`, weil Electrons Node gegen BoringSSL gebaut ist: `node:crypto` kennt dort 28
  Cipher, 9 Hashes und 4 Kurven (Node 24: 130/52/82), und fehlt dem Kernel oder einer
  Abhängigkeit davon etwas, fällt es nur dort auf. Die Primitive des Kernels selbst
  (sha1/sha256 als Hash und HMAC, `aes-256-gcm`, `hkdfSync`, `RSA-SHA256`, Ed25519) laufen
  unter Electron 44.5.1, und die Unit-Suite lief dort lokal mit diesem Aufruf durch
  (2026-10-01, macOS arm64): 10324 Tests, 2 rot — `cliSpawnGate` (liest die lokal installierte
  `claude`-CLI, unter Node 22 genauso rot; seit 2026-10-05 behoben, der Miner liest das
  Layout ab 2.1.286, siehe `docs/security-architecture.md`) und der `graphBackfill`-Flake. Required erst, wenn
  der Flake behoben ist.
- **Kleinkram aus dem Desktop-Refresh:** der Schritt „Allow git-https for git dependencies“ in
  `desktop-apps.yml` ist tot (kein Lockfile zieht mehr eine git-Abhängigkeit); das leere
  Root-`package-lock.json` ohne `package.json` kann weg; der Audit-Schritt installiert
  `npm@latest` ungepinnt.
- **Typecheck-Ratchet `test/` + `scripts/` (#573): 347 bekannte Fehler in 120 Dateien**
  (`middleware/test-typecheck-baseline.json`, Stand 2026-09-29). `npm run typecheck:test`
  blockt nur *neue* Fehler. Abbau: `npm run typecheck:test -- --report`, fixen,
  `-- --update` senkt die Baseline (nie erhöhen). Ziel: leere Baseline, dann den Ratchet
  durch ein hartes `tsc -p test/tsconfig.json` ersetzen, wie `desktop` es mit
  `typecheck:test` schon tut.
- **Prompt-PII C0, Locale `nl`: strukturierter Recall 88,2 % statt 0,97.** Der Floor in
  `packages/harness-plugin-privacy-guard/src/validation/ci-baseline.json` steht für `nl` auf
  0.84 (de/en/es/fr/it: 0.97). Ursachen: NL-Adressen (`straat`/`gracht`/`plein`, Postcode
  `1016 AZ`) ohne C0-Muster und bewusst ungepatterte BSN. Wege: NL-Adressmuster in C0, oder
  `nl` nur mit C1-Sidecar freigeben (`c0+c1` laut `validation/README.md` 89,0 % / 100 %).
  Floor anheben, sobald die Zahl steigt. `mask_user_prompt` ist ein globaler Schalter (kein
  Locale-Schalter); Betreibern mit überwiegend niederländischen Nutzern bis dahin C1 mit
  aktivieren oder die C0-Lücke bei Adressen bewusst in Kauf nehmen.
- **Wackelnder Web-UI-Test `QualityPanel.test.tsx` („Aktualisieren button refetches").**
  Der Test klickt den Refresh-Button, sobald der erste Fetch nur *aufgerufen* wurde; der
  Button ist aber `disabled={loading}`, bis dieser Fetch fertig ist. Landet der Klick im
  Ladezustand, kommt kein zweiter Fetch, und das `waitFor` läuft nach 1 s ab — am
  2026-10-01 einmal im vollen Suite-Lauf rot, isoliert dreimal grün. Fix: vor dem Klick
  warten, bis der Button wieder aktiv ist.

### Offene Punkte aus den Security-Härtungen (2026-09-30)

- **IdP-Logout-URL nicht allowlisted.** Die serverseitig gelieferte absolute End-Session-URL
  (`idpLogout.url`, `web-ui/app/_components/AuthBadge.tsx`) wird ungeprüft angesteuert. Eigene
  Vertrauensgrenze; Härtung z. B. per Allowlist der konfigurierten IdP-Hosts.
- **`/login/:id/start` ohne Längenlimit für `return`.** Der Web-UI-Helper begrenzt auf 2048
  Zeichen; ein direkter Link auf die Middleware-Route ist unbegrenzt (landet im OIDC-State-Cookie).

### Öffentliche Sicherheitsaussagen: was nach dem Abgleich offen ist (2026-10)

README, `docs/architecture.md`, `docs/security-architecture.md` und
`CITATION.cff` beschreiben seit 2026-10-01 nur noch, was der Code durchsetzt
(Wächter: `middleware/test/docsClaimsGuard.test.ts`, Checkliste §11). Die
Privacy-Shield-Aussagen sind seit 2026-10-02 so gebaut: erst, welche
Modellanfragen der Shield bei welcher Einstellung maskiert (die des Turns
selbst), dann ein Satz, dass jeder andere Modellaufruf seinen Text so
schickt, wie er ist, mit den bekannten Fällen (Inbound-Screener,
Signifikanz-Scorer und die übrigen Memory-Jobs, `ctx.llm`, Bilder,
Embeddings). Auch innerhalb des Turns nennen sie die Lücken: Tool-Fehler
werden nur für Tools redigiert oder zurückgehalten, die nicht per Bypass
freigegeben sind (ein geworfener Fehler bleibt auch unter
Bypass zurückgehalten), und Prompt-Masking blockiert eine Anfrage nur, wenn
C0 scheitert; ein ausgefallener C1-Detektor lässt den Rest des Turns auf C0
laufen. Ein neuer Modellaufruf außerhalb des Turns gehört in §6f. Offen:

- **Publisher-signierte Plugin-Pakete.** Heute gibt es nur SHA-256-Pinning
  (Registry-Index bzw. Hash beim Upload), keine Signatur und keinen Trust Root;
  `Plugin.signed` ist fest `false`. Für echte Signaturen: Signatur beim Publish,
  Prüfung in `RegistryClient` und `PackageUploadService`, `signed`/`signed_by`
  aus dem Prüfergebnis, Schlüsselverwaltung für Publisher. Danach README-Zeile
  „Hash-pinned plugins“, ADR-0001-Status und §4 nachziehen.
- **`http://`-Registries und Schema-Pinning.** `parseRegistries`
  (`src/config.ts`) nimmt jede URL an, `RegistryClient` erzwingt kein TLS.
  `assertHostPinned` vergleicht nur `URL.host` (Host und Port), nicht das
  Schema: Ein `https://`-Index kann eine `http://`-Download-URL auf demselben
  Host listen, die dann im Klartext geladen wird, mit dem Bearer-Token der
  Registry, falls eines konfiguriert ist. Die Integrität hält über den Hash im
  Index, Token und Transport nicht. Nicht-HTTPS außer Loopback ablehnen (mit
  ausdrücklichem Override für lokale Test-Registries) und im Pin die ganze
  Origin (Schema + Host + Port) vergleichen, mindestens `http://`-Artefakte
  einer `https://`-Registry ablehnen.
- **Builder-Build-Template aus npm.** `ensureBuildTemplate` installiert beim
  ersten Boot (und bei geänderter Liste) die Boilerplate-Abhängigkeiten plus
  `BUILD_TIME_ONLY_DEPS` per Semver-Range, ohne Lockfile. Eine Builder-Preview
  lädt den Entwurf in-process gegen genau diese `node_modules`
  (`src/plugins/builder/previewRuntime.ts`), und jeder Build ruft `npx tsc` aus
  dem Template auf (`scripts/build-zip.mjs` der Boilerplate). Versionen exakt
  pinnen oder das Template ins Image legen.
- **MCP-Server per `npx` ohne Version.** Der MCP-Katalog schreibt
  `npx -y -- <paket>`; jeder Connect kann eine neuere Paketversion ziehen. Die
  Version aus dem Registry-Eintrag mitschreiben oder den Operator beim Import
  darauf hinweisen.
- **Texte außerhalb dieses Repos.** Marketing-Site und Hub-Beschreibungen tragen
  die alten Aussagen (signierte Plugins, jede Antwort geprüft, nichts verlässt
  das Haus im Klartext) noch. Abgleich dort als eigener Schritt.
- **Verifier-Absätze im README.** Beschreiben seit dem Verifier-Design aus
  #1267 die ehrlichen Zustände (`skipped`, `unavailable`, nur teilweise
  geprüft), `shadow` als Default-Modus und `enforce` als Auslieferungs-Gate mit
  Retry und Resample über den Replay-Ledger, samt Grenzen (Input-Cards,
  Shield-gerenderte Antworten, Abo-CLI, Routinen, MCP-Transport-Retry ohne
  Ledger) und der Trigger-Muster, ohne deren Treffer `enforce` eine Antwort
  ungeprüft ausliefert. Ändern sich Verdikt-Zustände, Trigger-Muster oder das
  Enforce-Verhalten, README „Answer verification“, §7c und die
  Verifier-Prüfungen in `docsClaimsGuard.test.ts` im selben PR mitziehen.
- **`read_attachment` und tabellarische Uploads — erledigt.** Das Tool lehnt
  eine Tabelle (CSV, XLSX; `detectTabularFormat`, dieselbe Regel wie der
  Attachment-Ingest, der Storage-Key ersetzt einen fehlenden Dateinamen) mit
  einem `Error:` ab, der auf `query_dataset` verweist; die Beschreibung bietet
  `.csv` nicht mehr an. Der automatische Ingest der Nachricht schickte schon
  vorher keine Tabelle als `[attachment-content]`-Text: sie wird Dataset oder
  abgelehnt. Tests: `test/readAttachmentTabular.test.ts`,
  `test/orchestrator/tabularUploadPrivacy.test.ts`.
- **Receipt-Verluste sichtbar machen.** `persistFailures` zählt nur im Prozess
  (`turnReceiptCounters()` in `src/receipts/store.ts`), kein Endpunkt meldet
  ihn. Ein werfendes `finalize()` zählt gar nicht (ein Turn, der wirft oder
  vor `done` endet, wird seit #1267 über `closeUndeliveredPass` trotzdem
  finalisiert). Zähler auf einer Operator-Oberfläche ausgeben und den
  `finalize()`-Fall mitzählen; erst dann darf das README „gezählt“ sagen.
- **Channel-Verlauf und gerenderte Realwerte — erledigt.**
  `maskPriorTurnsForWire` maskiert jede wiederholte Assistant-Antwort über
  `maskReplayedAnswer` (`@idaria/plugin-api` 1.23.0, Privacy-Guard 0.7.0),
  unabhängig von `mask_user_prompt`: C0-Identitätsmuster, Deny-Liste, C1,
  über die Platzhalter-Map des Turns (Restore in der Antwort), als eigener
  Egress des Turns gebucht; `blocked` lässt den Turn scheitern. Wiederholte
  User-Nachrichten folgen weiter dem Flag. Offen: Ein Provider ohne
  `maskReplayedAnswer` maskiert über `maskUserPrompt` (nur bei Flag an). Der
  Abo-CLI-Replay (`CliChatAgent.maskHistory`) hat seit ADR-0195 ein Handle und
  maskiert Antworten über `maskReplayedAnswer` nach derselben Regel.
- **Plugin-Permissions sind keine Sandbox.** Die Manifest-`permissions`
  schalten nur die `PluginContext`-Accessoren frei. Ein Plugin läuft als
  vertrauenswürdiges JavaScript im Middleware-Prozess und erreicht globales
  `fetch`, `node:fs` und jede andere Node-API (`src/platform/pluginContext.ts`
  sagt das selbst). Für echte Durchsetzung: Isolation (Worker oder Prozess mit
  eingeschränkten Modulen) oder ein Import-Gate beim Upload.
- **Idempotenz am öffentlichen MCP-Endpunkt ist prozesslokal.**
  `ToolIdempotencyStore` (`toolIdempotency.ts`) hält Einträge 15 Minuten, mit
  1.000 Einträgen als Verdrängungsziel (`evictOverflow` überspringt Calls, die
  innerhalb ihres 15-Minuten-Fensters noch laufen, der Store kann also kurz
  mehr halten), nur im Speicher, und merkt sich keinen fehlgeschlagenen
  Aufruf. Neustart, zweite Instanz, abgelaufener oder verdrängter Eintrag
  führen den Write erneut aus. Abgelaufen ist auch der Eintrag eines Calls,
  der nach 15 Minuten noch läuft (`isLiveInFlight`), ein Retry mit demselben
  Schlüssel startet den Write dann ein zweites Mal. Für verteilte Idempotenz
  einen geteilten Store (Postgres) mit demselben Schlüssel einsetzen; die
  Schlüssel-Komposition ist dafür schon serialisierbar.
- **Modellaufrufe außerhalb des Privacy-Handles (eigene Code-Unit).** Der
  Shield wirkt nur in den Modellanfragen des Turns selbst. Ungemaskt, mit
  `mask_user_prompt` an oder aus, gehen: plugin-eigene `ctx.llm`-Anfragen (der
  Accessor `createLlmAccessor`, `src/platform/pluginContext.ts`, liest keinen
  Privacy-Handle), Planungs-Gate
  und Planer des Plan-Runners (`gate.ts`, `materializer.ts`, aus
  `onBeforeTurn` mit der Rohnachricht) und jedes Tool, das Daten holt und
  selbst ein Modell fragt; die Memory-Jobs von `@idaria/orchestrator-extras`
  über dessen eigenen Provider mit gespeicherten Realwerten
  (Recall-Relevance-Judge pro Turn, Session-Briefing, Inconsistency-Detector,
  Cluster-Benennung, Topic-Detector für Teams; Fakten- und Excerpt-Extraktion
  lesen dagegen schon den Wire-Text); dazu Bild-Anhänge als Base64-Blöcke an
  ein Modell mit Bild-Eingabe (`buildUserContent`) und, mit dem
  OpenAI-kompatiblen Embedding-Adapter, gespeicherte Turns und Memories im
  Klartext an dessen Endpunkt. Inbound-Screener und Signifikanz-Scorer haben
  einen eigenen Punkt (unten). Die Skelett-Komposition des Canvas maskiert
  bei laufendem Guard seit #1540 über `openStoredTextScope`
  (`skeletonPrivacy.ts`). Die Einzelpunkte zu
  `ctx.llm`, Canvas und Bildern stehen unter „Tool-Fehler-Politik“ und
  „Verifier-Wiedereintritt“; diese Unit fasst sie zusammen: `ctx.llm`- und
  Memory-Job-Anfragen über die Prompt-Maske des Turns bzw. eine Maske für
  gespeicherten Text führen (Handle aus `turnContext`, Maskierung nach dem
  Muster von `maskUserPrompt`, fail-closed), den Canvas-Composer bei aktivem
  Shield auf das deterministische Fallback-Skelett setzen und Bild-Anhänge
  unter aktivem Shield nur nach Policy zulassen. Danach README (Intro, Zeile
  „Privacy Shield“, Abschnitt „Trust & privacy“), §6f und
  `docsClaimsGuard.test.ts` nachziehen.
- **Inbound-Screener und Signifikanz-Scorer: erledigt.** Der Screener läuft in
  `runTurn` und `chatStream` erst nach `buildPrivacyHandle` und bekommt über
  `screeningBundleForWire` die Nachricht, die wiederholten Nutzernachrichten
  und die Anhangnamen durch die Prompt-Maske des Turns, dieselben Platzhalter
  wie das Modell; eine blockierte Maske endet geschlossen ohne Screener- und
  Modell-Aufruf. Der Capture-Filter bewertet `TurnIngest.maskedView`
  (`@idaria/plugin-api` 1.24.0), also den Turn so, wie das Modell ihn sah;
  der gespeicherte Turn behält die Realwerte. Seit #1540 maskiert der Scorer
  selbst über `createJobPrivacy`, also auch der vom Operator gestartete
  Backfill (`bulkPromotion.ts`) und der Scratch-Promotion-Reaper.
- **Provenienz-Backfill für Altbestände (#1540): erledigt, detektorbasiert.**
  `scripts/backfill-unprotected-provenance.ts --before <Deploy von #1587>`
  (`runProvenanceBackfill` in orchestrator-extras) markiert Notizen, Prozesse,
  Regel-Promotions und rohe MCP-Ergebnisse von vorher nur, wenn C0
  (Identitätsmuster) oder C1 (Personen, Adressen) anschlagen; der Rest bleibt
  lesbar. Dry-Run ohne `--apply`, Abbruch bei Detektorfehler. Offen: Turns von
  vor #1507 (keine Provenienz, bewusst nicht im Backfill).
- **Ausgefallener C1-Detektor: der Rest des Turns läuft still auf C0.**
  Wirft der konfigurierte C1-Detektor, sperrt `c1DetectorFor`
  (`harness-plugin-privacy-guard/src/service.ts`) C1 für den Rest des Turns.
  Prompt-Masking, Tool-Fehler-Redaktion und Verifier-Projektion laufen dann
  nur auf C0 und der Deny-Liste (`outcome: 'masked'` mit `degraded: true`,
  im Log `promptMaskDegraded`/`toolErrorRedactDegraded`), und
  `maskPromptForWire` blockiert nur bei `blocked`. Namen, die nur C1 findet,
  gehen ungemaskt ans Modell, und die `PrivacyReceipt` zeigt den Degrade
  nicht. Code-Unit: den Degrade in die Receipt schreiben und eine
  Operator-Einstellung anbieten, die bei konfiguriertem, aber ausgefallenem
  C1 die Anfrage blockiert, wie ein gescheitertes C0; Test mit einem
  werfenden Fake-Detektor. Danach Manifest-Hilfe (`mask_user_prompt`,
  `c1_detector_url`), `.env.example` und §6f nachziehen.
- **Verifier prüft nur, was ein Trigger-Muster trifft.** `shouldTriggerVerifier`
  (`harness-verifier/src/triggerRouter.ts`) kennt Euro-Beträge,
  Buchungsreferenzen, ISO- und `dd.mm.yyyy`-Daten, Prozente, deutsche
  Stunden-/Tagesangaben und Aggregat-Schlüsselwörter (überwiegend deutsch) mit
  einer mindestens dreistelligen Zahl. Andere Währungen, englische Datumsformate
  und kleine Zählungen lösen für sich nichts aus (steht irgendwo in derselben
  Antwort ein Aggregat-Schlüsselwort und eine mindestens dreistellige Zahl,
  greift das Aggregat-Muster, etwa bei `Total: $500`); die Antwort ist
  `skipped`/`no_trigger` und geht in `enforce` ungeprüft raus. Code-Unit:
  Muster um weitere Währungen sowie englische Datums- und Zahlformate
  erweitern, oder `enforce` eine
  Antwort mit Zahlen ohne Treffer zurückhalten lassen. Danach README, §7c und
  `docsClaimsGuard.test.ts` nachziehen.
- **`verifier_max_retries` über 1 wirkt nicht.** Schema (`VERIFIER_MAX_RETRIES`,
  `max(2)`) und `clampMaxRetries` erlauben 2, `VerifierService.chat` und
  `streamRetry` laufen aber höchstens einen Retry. Die Manifest-Hilfe sagt das
  seit #1564; offen bleibt, eine Retry-Schleife bis `maxRetries` zu bauen oder
  Schema und Clamp auf 1 zu setzen. Die Manifest-Hilfe zu `verifier_mode` („nichts
  Prüfbares fand“) dabei auf die Trigger-Muster präzisieren.

### Self-Update-Steuerungsebene: Vertrauensmodell und offene Härtung (#432 follow-up)

Vertrauensmodell (Details: `docs/security-architecture.md` §10f): Wer den
`docker-socket-proxy` erreicht, ist Host-Root. Seine Abschnitts-Flags filtern nur
nach URL-Präfix, und `CONTAINERS`+`POST` reichen allein schon für einen
privilegierten Container mit Host-Mounts. Die Grenze ist deshalb die
Erreichbarkeit: Der Proxy hängt nur am `internal`-Netz `idaria-control` (ohne
Bridge-Adresse auf dem Host, ohne IPv6), das außer ihm nur der `updater` betritt.
Der Updater ist per Design root-äquivalent, und die Middleware hält sein Token.
Jeder Code im Middleware-Prozess, In-Process-Plugins eingeschlossen, kann damit
ein Update auf ein beliebiges Release-Tag anstoßen. Offen:

- **Exakte Methoden-/Pfad-Allowlist und Loopback-Bind.** Eine eigene
  `haproxy.cfg` im tecnativa-Image ließe nur die acht Calls durch, die der
  Updater macht (Liste im Header von `docker-compose.update.yaml`), und könnte an
  `127.0.0.1:2375` binden. Dann liefe der Proxy mit
  `network_mode: service:updater` (`UPDATER_DOCKER_API=http://127.0.0.1:2375`,
  `depends_on` umgedreht), und die Isolation hinge nicht mehr an der
  Netzwerk-Implementierung der Runtime. Mit dem unveränderten Image 0.3.0 geht
  das nicht: `BIND_CONFIG` setzt `docker-entrypoint.sh` selbst, es ist kein
  Env-Schalter. Eine Quell-IP-ACL wäre kein Ersatz, denn OrbStack maskiert
  netzübergreifenden Verkehr als Gateway-Adresse des Zielnetzes.
- **Kein Downgrade über das Update-Token.** `POST /api/v1/admin/update`
  (`routes/adminUpdate.ts`) lehnt nur das laufende Release ab, der Sidecar
  (`config.mjs`, `TAG_RE`) prüft nur die Form des Tags. Ein
  „nicht älter als laufend“-Gate (mit ausdrücklichem Operator-Override für echte
  Rollbacks) fehlt. Für **Plugin-Pakete** existiert dieses Gate seit #1455
  (`package.downgrade_blocked` + `allow_downgrade`, siehe §3); der Host-Updater
  ist das offene Gegenstück und könnte `plugins/versionDirection.ts`
  weiterverwenden.
- **Control-Plane-Hostnamen im Plugin-Egress sperren.**
  `extractOutboundAllowlist` (`platform/pluginContext.ts`) nimmt jeden String als
  Host an, und die Static-Allow-List-Modi von `ctx.http` vertrauen benannten Hosts
  ohne SSRF-Guard. `docker-socket-proxy` löst aus der Middleware nicht mehr auf;
  `updater` bleibt erreichbar (Bearer-Token nötig). Ein hartes Deny für beide
  Namen im Host-Matcher wäre billige Defense in Depth.
- **Nicht geprüfte Runtimes.** Die Isolation des Control-Netzes ist auf
  Stock-dockerd 20.10, 24, 27 und 29 (iptables) und auf OrbStack 29.4 geprüft,
  nicht auf Rootless Docker, Podman oder Docker Desktop. Wer das Overlay dort
  betreibt, führt den Check aus `docs/upgrading.md` aus.

### Operator-UI-Header und Sandbox-Limits — bewusst offen gelassen (Security-Doku §3b, §10h)

- **Keine Script-Policy in der Operator-UI.** Die CSP enthält nur
  `frame-ancestors`, `object-src` und `base-uri`. Der nächste Schritt wäre eine
  Nonce pro Request aus `web-ui/proxy.ts` für `script-src`; das zwingt aber jede
  Seite in dynamisches Rendering und muss vorher gemessen werden. `style-src`
  bräuchte zusätzlich `'unsafe-inline'` wegen der `style`-Attribute.
- **Keine zentralen Antwort-Header in der Middleware.** Plugin-UIs
  (`pluginUiStatic.ts`, `withIframeSafeHeaders`) und die Builder-Preview setzen
  eigene; die übrigen `/api/*`-Antworten, die über `/bot-api/*` ankommen,
  tragen weder `nosniff` noch eine Frame-Policy. Die web-ui lässt `/bot-api/*`
  absichtlich unverändert (§10h), die Lücke gehört also in die Middleware.
- **Publish-Container von vor den Limits** laufen ohne Limits weiter, bis eine
  neue Version sie ersetzt: `DockerPublishRuntime.deploy()` fasst bestehende
  Versionen nie an (Unveränderlichkeit), und ein `docker update` dort würde
  diese Zusage aufweichen.

### Ersteinrichtung: was nach Setup-Token und atomarem Admin offen ist

- **Setup-Token-Fehlversuche pro Client zählen.** Der argon2-Hash von `/setup` läuft
  inzwischen im globalen Slot des Anmelde-Limiters (§10m), mehr als
  `AUTH_LOGIN_MAX_INFLIGHT` parallele Hashes gibt es also nicht. Falsche Tokens zählt
  der Limiter nicht: Ein generiertes Token hat 192 Bit, ein selbst gesetztes aber nur
  mindestens 16 Zeichen.
- **Token vorab erzeugen in `fly/deploy.sh` und `render.yaml`.** Heute holt der
  Operator das generierte Token aus `fly logs` bzw. dem Render-Log. Ein beim Deploy
  erzeugtes `ADMIN_SETUP_TOKEN`, wie schon `VAULT_KEY`, würde den Schritt sparen.

### Routine-Karten: identitätslose Klicks schon im Teams-Adapter ablehnen (#1029 follow-up)

Seit 2026-09-30 lehnt der Kernel `RoutinesIntegration.handleRoutineAction` ohne
verwendbaren `actor` ab (`RoutineActorRequiredError`, `routineCardActor.ts`) — kein
Rückfall mehr auf den Turn-Kontext oder auf `{ kind: 'operator' }`. channel-teams
schickt `actor` seit 0.26.1, lässt ihn aber ganz weg, wenn `tenantId` oder die
User-ID fehlt, und ruft den Kernel trotzdem. Dann sieht der Nutzer die generische
Kernel-Absage, und im Log steht eine `[security] REFUSED …`-Zeile, obwohl nur der
Adapter falsch konfiguriert ist. Offen:

- **channel-teams:** den Klick in diesem Fall selbst ablehnen, mit eigener Meldung,
  statt ohne `actor` weiterzureichen. Die Adapter-Tests, die das Weglassen von
  `actor` festschreiben, gehen mit. Release + Hub-Publish.
- **plugin-api 2.0:** `actor` im Typ zur Pflicht machen (heute nur zur Laufzeit,
  damit 1.x-Aufrufer kompilieren). Der Capability-Ref `routinesIntegration@1`
  bleibt davon unberührt.

### Anmelde-Rate-Limit: was offen ist

- **Verteilter Limiter (Redis oder Postgres), sobald die Middleware mit mehr als einer
  Replica läuft.** Heute zählt jeder Prozess für sich, N Replicas vervielfachen jede
  Grenze (§10m, wie beim API-Key-Limiter in §9).
- **Fly: `header:Fly-Client-IP` einmal Ende-zu-Ende gegen eine idaria-Installation
  prüfen.** `fly/middleware.fly.toml` setzt `AUTH_LOGIN_CLIENT_ADDRESS=header:Fly-Client-IP`,
  gestützt auf Fly's Doku: `Fly-Client-IP` ist die Client-Adresse aus Sicht des
  Fly-Proxys, und rechts in `X-Forwarded-For` steht die IP der App selbst (`xff:1`
  wäre deshalb falsch). Ob die Edge einen vom Client mitgeschickten `Fly-Client-IP`
  überschreibt, sagt die Doku nicht. Eine Probe am 2026-10-01 gegen `debug.fly.dev`
  (öffentliche Fly-App, die die empfangenen Header zurückgibt) zeigt es: Ein
  ausgedachter Wert (über HTTP/1.1 und HTTP/2, als Einzelwert, Liste, doppelte
  Zeile oder kleingeschrieben) kam nie bei der App an, sie bekam immer genau einen
  Header mit der echten Adresse (§10m). Offen ist dieselbe Probe gegen eine idaria-Installation,
  sobald diese Version auf Fly läuft: sechs falsche Anmeldungen mit einem
  ausgedachten Wert in dem Header, direkt und über web-ui; die Logzeile
  `[auth] login refused` muss die echte Adresse zeigen. Wäre der Header fälschbar,
  bliebe gegen Rateversuche auf ein Konto nur die globale Grenze: bis zu 300 Versuche
  pro Minute statt etwa 30 pro Stunde (§10m „A key the client can choose“).
  Voraussetzung bleibt, dass web-ui die Middleware über `.internal` erreicht
  (`MIDDLEWARE_URL` in `fly/deploy.sh`): Über `.flycast` säße der Fly-Proxy
  dazwischen und würde den Header vermutlich auf web-ui's eigene Adresse setzen.
  Bestehende Fly-Installationen, die über den Updater aktualisieren, bekommen den
  Wert nicht (der tauscht nur das Image), siehe `docs/upgrading.md`.
- **Render: Client-Header klären.** `render.yaml` lässt den Default `socket`, weil
  nicht geprüft ist, welchen Header Render's Edge setzt und ob er überschrieben wird.
  Bis dahin teilen sich dort alle Browser einen Key (siehe nächster Punkt).
- **Geteilte Paare ohne Geräte-Cookie.** Wer sich einen Client-Key teilt, teilt dessen
  Paare: Ein Absender, der alle 2 Minuten auf ein Konto falsch rät, hält es für jeden
  Browser ohne Geräte-Cookie auf demselben Key zu (§10m „What stays open“). Unter
  `socket` sind das alle Browser hinter web-ui. Eine echte Lösung braucht eine
  vertrauenswürdige Browser-Adresse durch web-ui hindurch; der Next.js-Proxy sieht die
  Socket-Adresse des Browsers nicht, sobald ein `X-Forwarded-For` mitkommt. Denkbar:
  ein eigener Server-Wrapper um Next, der die Socket-Adresse in einen internen Header
  schreibt, den die Middleware nur vom web-ui-Peer annimmt.
- **Session-Signing-Key rotieren: kein Werkzeug.** Der Notfall-Hebel, der alle
  Geräte-Cookies und alle Sessions auf einmal beendet, ist ein neuer
  `core:auth/session_signing_key` im Vault (fehlt der Eintrag, erzeugt die Middleware
  beim Start einen neuen). Der Vault ist eine verschlüsselte Datei; einen einzelnen
  Eintrag zu ersetzen oder zu löschen, geht heute nur mit eigenem Code. Ein
  Admin-Kommando dafür fehlt.
- **Setup-Seite: 503 `auth.busy` übersetzen.** `/setup` antwortet 503 `auth.busy`, wenn
  kein argon2-Slot frei ist. Die Login-Seite zeigt dafür „bitte N Sekunden warten“, die
  Setup-Seite (`web-ui/app/setup/page.tsx`) zeigt noch die rohe Fehlermeldung.

### Verifier hinter dem Privacy Shield — Folgearbeiten

Seit dem Privacy-Hand-over (Turn-Receipts, `security-architecture.md` §6e)
laufen die Verifier-Requests unter der Surrogat-Map des Turns. Offen:
- **Teams-Card:** `channel-teams` (eigenes Repo) rendert
  `PrivacyReceipt.verifierEgress` noch nicht — das Feld wird ignoriert, bis die
  Card eine "Antwortprüfung"-Zeile bekommt (Web-UI hat sie).
- **Judge-Widersprüche hinter dem Shield:** ein `contradicted` des Judges auf
  Platzhaltern wird bewusst zu `unverified` herabgestuft (Formatabweichungen
  zwischen Claim und Evidenz würden sonst korrekte Antworten blocken). Ein
  format-bewusster Vergleich (z. B. Datums-/Betrags-Normalisierung vor der
  Maskierung) könnte weiche Widersprüche wieder blockierend machen.
- **Ledger-Attribution:** die Verifier-Kostenzeilen können an
  `continuation.receiptId` anknüpfen (siehe Cost-Ledger "Offen").
- **Wertgleiche Platzhalter beim Minting:** `createPromptPseudonymMap`
  (`v4/pseudonym.ts`) prüft Kollisionen nur als String. Ein echtes Datum oder
  ein echter Betrag, dessen Wert einem Kandidaten entspricht, bekommt einen
  Platzhalter mit demselben Wert in anderer Schreibweise (echte „10.000 €“ →
  „€10000“, „1970-01-01“ → „01.01.1970“) — der Request trägt dann den echten
  Wert. Nebenwirkung: `countUnresolvedSurrogates` zählt den restaurierten
  echten Wert als ungelöst, ein Retry/Re-Sample wird in so einem Turn nie
  gezeigt (sichere Richtung). Fix: Kandidaten per `asValueLiteral` gegen die
  Werte der echten Spans und der Datums-/Betragsliterale im Prompt prüfen.
- **Grenzen der Wertprüfung:** ausgeschriebene Zahlen („zehntausend Euro“),
  Daten ohne Jahr („am 1. Januar“) und umgerechnete Werte (Monats- statt
  Jahresbetrag) erkennt `countUnresolvedSurrogates` nicht; ein so
  umgeschriebener Platzhalter bliebe in einer zweiten Antwort sichtbar.

### Tool-Fehler-Politik: offene Enden

Stand nach dem Fix „Tool-Fehler an den Dispatch-Nähten“ (§11,
`docs/security-architecture.md` §6c):

- **Channel-Renderer außerhalb dieses Repos** (Teams-/Telegram-Karten in
  `idaria-channel-teams` / `idaria-channel-telegram`) kennen
  `PrivacyReceipt.toolErrors` noch nicht. Das Feld ist additiv, sie ignorieren
  es — zeigen die Einträge aber auch nicht. Die Web-UI zeigt sie.
- **Laufzeit-Abhängigkeit der Tool-Plugins**: Web-Search, Diagramme und
  Discussion (je 0.2.0) importieren `toolErrorFromException` (Web-Search und
  Diagramme auch `newToolErrorRef`) zur Laufzeit aus `@idaria/plugin-api`
  ≥ 1.20.0. Gebündelt passt das immer. Ein Build für einen älteren Host lädt
  dort nicht, und `compat.core` erzwingt nichts. Ein Hub-ZIP gibt es nur für
  Web-Search, der Publish ist offen (siehe „Hub-Publish der
  In-Tree-Plugins“).
- **Office-Plugin** (`officeTool.ts`) liefert bei einer unerwarteten Exception
  weiter `Error: <message>`; die Naht redigiert oder hält zurück. Umstellung
  auf `toolErrorFromException` offen. Die eigenen Fehler des Plugins
  (`OfficeUnsafeFormulaError`, `OfficeRenderError`,
  `OfficePostconditionError`) sind selbst formuliert und müssen lesbar bleiben:
  ihre Absage nennt Zelle und Grund, damit das Modell die Formel korrigiert,
  und die Naht lässt sie heute unverändert durch. Ausnahme: Die Schema-Absage
  für ein Steuerzeichen (`… control character U+0001 …`) kommt als
  `U[masked:phone]` beim Modell an, weil C0 `+0001` als Telefonnummer liest.
- **Abo-CLI-Pfad** läuft seit ADR-0195 (#2239) mit eigenem Privacy-Handle; die
  Builder-/Preview-Sub-Agents laufen als Operator-Jobs außerhalb des Shields
  (ADR-0196).
- **Öffentlicher MCP-Endpunkt, Sub-Agent:** das Gate redigiert keine
  Tool-Fehler, also sieht der Sub-Agent eines Domain-Tools innere
  `Error:`-Texte nur als Withheld-Notice und kann sich nicht am Hinweis
  korrigieren. Redigierte Hinweise dort zuzulassen wäre eine eigene
  Entscheidung: C1-Kosten und Per-Turn-State im Provider für einen Request, der
  nie finalisiert wird. Außerdem fehlt dem öffentlichen Dispatcher die
  Sub-Agent-Dataset-Brücke (`subAgentResultV4`); die Antwort des Sub-Agents
  wird dort erneut als Datum interniert.
- **Plugin-eigene Modellaufrufe (`ctx.llm`)** laufen auf keinem Einstiegspfad
  durch den Privacy Shield, im Chat so wenig wie am öffentlichen Endpunkt: der
  Accessor (`createLlmAccessor`, `platform/pluginContext.ts`) liest keinen
  Privacy-Handle, ein Plugin-Tool, das Daten holt und selbst ein Modell fragt,
  schickt sie, wie es sie zusammengebaut hat. Über den Shield geht nur das
  Ergebnis des Tools. Eine Prompt-Maskierung für diese Aufrufe (nach dem
  Muster von `maskUserPrompt`) wäre eine eigene Entscheidung.
- **Connect-Prompt** wird per Provenienz erkannt (`McpAuthPromptMint`), nicht
  mehr am Präfix. Offen: paraphrasiert ein Sub-Agent den Prompt, statt ihn
  byte-gleich weiterzugeben, wird seine Antwort an der Eltern-Naht interniert
  (sofern er kein Dataset interniert hat) und die Connect-Karte fehlt in der
  Antwort. Ein typisiertes Control-Flow-Ergebnis statt Prosa wäre die
  dauerhafte Lösung.
- **Geworfener Text** wird ganz zurückgehalten, nicht C0-redigiert. Wer den
  Treiber-Hinweis zurück will, stellt in `withholdThrownToolError` auf
  `redactToolErrorText` um (eine Stelle) — um den Preis von Namen, die C0
  nicht erkennt.
- **Wiederholung nach einer Exception:** seit dem Replay-Ledger (§3)
  verweigern innerhalb derselben Anfrage auch die Eltern-Loops (gepuffert und
  Stream) und der Abo-CLI-Sub-Agent (über die `dispatch`-Naht seines
  Loopback-Snapshots) die identische Wiederholung eines Write-Calls, der mit
  einer Exception oder der Withheld-Notiz endete — nahtübergreifend,
  `LocalSubAgent` behält zusätzlich seine Sperre pro Lauf. Offen bleibt:
  (a) der **Haupt**-Abo-CLI-Agent (`CliChatAgent` als Chat-Agent) läuft ohne
  Orchestrator-Turn und hat keinen Ledger, dort sperrt nichts; (b) zwei
  identische Calls im **selben** parallelen Batch laufen beide, die Sperre
  greift erst für Calls, die nach dem Throw entschieden werden; (c) nach
  einem Dispatch-Deadline-Timeout oder einem zurückgegebenen Fehler mit
  ebenso unbekanntem Ausgang (MCP-Request-Timeout) wird nicht gesperrt;
  (d) eine Wiederholung mit anderem Input läuft. Ein Write genau einmal
  auszuführen braucht dafür Write-Metadaten plus Idempotenz-Key (wie
  `ToolDispatchService` sie für das MCP-`exactlyOnce` setzt).
- **Exception-Formen ohne C1:** positionale Datensatz-Dumps mit Typnamen und
  einem gequoteten Wert (`Partner(42, 'Jane Doe')`) und personenbezogene
  `key=value`-Paare außerhalb eines Datensatzes (`name=`, `email=`, `phone=`
  …) hält `looksExceptionShaped` zurück. Nicht erkannt werden positionale
  Dumps ohne gequoteten Wert oder ohne Typnamen (Gos `%v` wie
  `{42 Jane Doe}`, ein nacktes Tupel `(42, 'Jane Doe')`, das sich von einem
  Odoo-Domain-Term nicht unterscheiden lässt) und Paare mit anderen Schlüsseln;
  ein Name darin geht ohne C1 an das Modell. Jedes weitere Muster kostet
  Hinweise, die heute lesbar bleiben — vor einer Erweiterung die Negativliste
  in `toolErrorExceptionShape.test.ts` prüfen.

### Hub-Publish der In-Tree-Plugins (#1075)

Nur `@idaria/plugin-office` und `@idaria/plugin-web-search` gehen aus
`middleware/packages/` auch auf den Hub (`docs/creating-plugins.md` §8). Der
Hub serviert office 0.1.2 und web-search 0.1.0 (`registry/index.json`, Stand
2026-10-01). Das Repo steht bei office 0.1.4 (Formeln ohne gecachtes Ergebnis,
Formel-Policy) und web-search 0.2.0 (Tool-Fehler über
`toolErrorFromException`). Beide Publishes sind offen, und `docs/upgrading.md`
verspricht Hub-Installationen office 0.1.4 erst mit diesem Schritt.

- **Mindest-Host im Release-Text.** Web-Search 0.2.0 importiert zur Laufzeit
  aus `@idaria/plugin-api` ≥ 1.20.0. Das ZIP ist flach und löst die Plugin-API
  vom Host auf, ein älterer Host lädt es also nicht.
- **Vorher messen.** `latest_version` aus dem Index lesen, ein Plugin nach dem
  anderen publizieren, nie `?overwrite=true`, danach den Index pollen
  (`docs/creating-plugins.md` §8, dort auch Bundled-ID-Ablehnung und toter
  Update-Badge).
- **Nicht auf dem Hub:** Privacy Guard (0.6.0), Diagramme und Discussion (je
  0.2.0) laufen nur gebündelt. Ein ZIP mit ihrer ID lehnt der Upload ab
  (`package.id_conflict_bundled`), außer mit
  `PLUGIN_ALLOW_BUNDLED_ID_OVERRIDE=1`.

### Verifier-Wiedereintritt (Replay-Ledger): offene Enden

Stand nach „Wiedereintritte führen kein Tool erneut aus“ (§3,
`docs/security-architecture.md` §7c):

- **Erledigt: Session-Log hält die gelieferte Antwort.** Commit-on-Delivery
  (§3, `requestTurnRecord.ts`) schreibt die eine Zeile der Anfrage nach dem
  Urteil für den gelieferten Lauf. Offen bleibt nur, was der Commit für eine
  **zurückgehaltene** Antwort schreibt: die Antwort des Laufs, über den das
  Endurteil ging (Punkt „Zurückgehaltene Antwort wird trotzdem persistiert“
  unten) — der Commit kennt das Urteil jetzt, ein Marker statt der Antwort
  wäre dort einzuhängen. Eine Anfrage mit Request-Ledger, die nie committet
  wird (Aufrufer ohne `finally`), verliert ihre Zeile; beide bestehenden
  Binder committen auf jedem Pfad.
- **Kein positives Read-only im Plugin-Vertrag.** Auf einem Wiedereintritt
  dürfen nur Kernel-Lese-Tools neu laufen; jeder Plugin-, MCP-, Domain- und
  Sub-Agent-Call, den der erste Lauf nicht machte, bricht ab — auch reine
  Lesezugriffe. Eine `readOnly`-Deklaration auf `NativeToolRegistration`,
  `DomainTool` und `LocalSubAgentTool` (dort fehlt auch ein
  `writeCapabilities`-Träger) würde mehr Wiedereintritte zu Ende laufen
  lassen. Fehlendes `writeCapabilities` darf dafür NICHT reichen.
- **Correction-Retry auf Write-Turns bricht oft ab.** `traceMissingCallVerdict`
  blockiert jede harte Odoo-Aussage ohne `query_odoo_*`/`odoo_execute`-Call;
  nennt eine Antwort den gerade angelegten Datensatz, folgt der Retry, und
  ein neu formulierter Write-Payload bricht ihn ab (`failed`). Prüfen, ob
  write-fähige Plugin-Tools als Evidenz zählen sollen.
- **Exakter Input.** Ein Wiedereintritt trifft den aufgezeichneten Call nur
  bei identischem kanonischem Input (Schlüsselreihenfolge egal). Bewusst kein
  Fuzzy-Matching — das würde einen anderen Write ausführen.
- **Canvas-Turns ohne Stream-Retry.** Der Canvas-Composer ordnet
  Roh-Sentinels per Tool-Name (FIFO) zu; ein Retry, der Calls umsortiert,
  könnte eine Surface mit dem falschen Ergebnis bauen. Für Canvas-Turns
  bleibt es beim Zurückhalten ohne Retry, bis die Zuordnung per Call-ID läuft.
- **Abo-CLI-Sub-Agent: Obligation-Re-Prompt.** Der zweite CLI-Spawn bei
  fehlendem `expectedTurnToolUse` wird angewiesen, aber nicht daran gehindert,
  einen erfolgreichen Write zu wiederholen; der Ledger zeichnet im ersten
  Lauf nur auf. Ein „replay-or-execute“-Modus für diesen Spawn wäre der Fix.
- **Abgespielte Status-Abfragen.** Ein `_status` eines langlaufenden
  Sub-Agent-Tasks wird im Wiedereintritt mit dem Stand des ersten Laufs
  abgespielt — gewollt (gleiche Evidenz), aber kein Live-Stand. Der Runner
  selbst läuft seit `runDetachedFromRequestLedger` auf eigenem Ledger; er
  erbt aber weiterhin den übrigen Turn-Kontext des Dispatches (Privacy-Handle,
  Sinks — `describeDeferredPrivacyPosture`). Andere abgekoppelte Arbeit, die
  später Tool-Handler ruft, muss denselben Weg nehmen (Security §11).
- **Screening-Marker bleibt am Input.** `markScreeningReentry` setzt einen
  WeakSet-Eintrag auf das Input-Objekt, der nach der Anfrage bleibt (anders
  als der Ledger, der freigegeben wird). Ein Aufrufer, der dasselbe Objekt für
  eine neue Nachricht wiederverwendet, umginge das Inbound-Screening. Kein
  bekannter Aufrufer tut das; Freigabe analog zum Ledger wäre billig.
- **Verifier-Evidenz wird mandantenweit geholt.** `GraphEvidenceFetcher`
  (`findEntities` nach Modell, exakter ID und Name, inkl. der
  `res.partner`/`hr.employee`-Namensproben) und der deterministische
  Odoo-Re-Query laufen ohne User-Identität und Grants. Seit dem Fix verlässt
  ihr Inhalt den Verifier nicht mehr Richtung Turn (kein `truth`/`detail` im
  Correction-Hint, die Summary trägt nur Zähler); er geht aber an das
  Judge-Modell (hinter dem Shield projiziert, Security §6e, ohne Shield roh)
  und in `verifier_contradictions`. Offen: den Abruf auf den aufgelösten
  User und seine Grants beschränken und ohne beides fail-closed werten
  (keine Evidenz → `unverified`) — Voraussetzung, bevor Evidenz je wieder an
  ein Turn-Modell oder einen User geht.
- **Retry ohne Messwert.** Der Correction-Retry korrigiert nur noch aus den
  (abgespielten) Tool-Ergebnissen des Turns; einen Wert, den nur der
  Verifier kannte, kann er nicht übernehmen. Erwartung: weniger
  `corrected`, mehr zurückgehaltene Antworten — `corrected`-Rate vor/nach
  messen.
- **Hint-Texte passen nicht zum Replay.** Postcondition- und Replay-Abschnitt
  von `buildCorrectionPrompt` verlangen einen neuen Tool-Call; im
  Wiedereintritt wird jeder Call außerhalb des ersten Laufs (außer
  Kernel-Lesern) abgelehnt und der Retry abgebrochen. Texte an die
  Replay-Realität anpassen oder für diese Fälle keinen Retry starten.
- **Masking-Grenze des Hints.** Er wird mit denselben Detektoren geprüft und
  maskiert wie die Nachricht: hinter einem Shield geht ein Hint, den die
  Maskierung verändern würde, gar nicht raus (Retry zurückgehalten); was
  keiner erkennt (Namen ohne C1, freie Beträge ohne Währung …), geht wie in
  der Nachricht ans Modell; mit `mask_user_prompt` aus (Default) wird nichts
  maskiert. Die Claims sind Wortlaut der Antwort.
- **Nudge-State pro Lauf.** `applyNudgePipeline` läuft auch nach
  abgespielten Tool-Batches eines Wiedereintritts und kann
  `recordEmission` erneut schreiben (kein User-Write; Cooldown/Statistik).
  Prüfen, ob ein Wiedereintritt (`isReentryPass()`) die Emission
  überspringen soll.
- **Wiedereintritte überspringen das #579-Screening.** `prepareReentry`
  markiert den Input (`markScreeningReentry`), das Inbound-Gate läuft für
  Resample und Retry nicht erneut. Den Untrusted-Marker, den das Gate im
  ersten Lauf bei einem Screening-Ausfall (fail-open) an den
  `extraSystemHint` hängte, trägt ein Wiedereintritt nicht: der Retry-Input
  entsteht aus dem Input des Aufrufers, dessen `extraSystemHint` der
  Correction-Hint ersetzt, und ein Resample läuft mit dem Input vor dem Gate.
  Der Wiedereintritt sieht dieselben Anhänge und abgespielten
  Tool-Ergebnisse ohne den Hinweis, dass sie ungeprüft sind. Fix: die
  Gate-Entscheidung des ersten Laufs (samt Marker) an den Wiedereintritt
  weiterreichen, statt neu zu screenen oder sie zu verlieren.
- **Bild-Blöcke umgehen die Privacy-Grenze (#504/#505).** Bild-Anhänge gehen
  als Vision-Blöcke ungemaskt ans Modell — der Shield maskiert nur Text
  (`ingestedImages` läuft am Prompt-Masking vorbei). Der Ledger hält die
  Bild-Blöcke des ersten Laufs und gibt sie jedem Wiedereintritt mit, der
  sie erneut an den Provider schickt. Ein Bild mit personenbezogenen Daten
  (Scan, Screenshot) verlässt den Prozess damit unmaskiert, im ersten Lauf
  wie im Wiedereintritt. Offen: Bild-Anhänge unter aktivem Shield nur nach
  Policy zulassen (abschaltbar, oder OCR plus Maskierung statt Vision).
- **MCP-Transport-Retry in Turns ohne Request-Ledger.** Bei gebundenem
  Request-Ledger sendet jede Naht jeden Call nur einmal
  (`runHandlerAtMostOnce` → `sendsEachCallOnce`, §3). Turns ohne
  Request-Ledger — `shadow`, Verifier aus, `enforce` ohne erlaubten
  Wiedereintritt, Canvas-Stream — behalten den einen Retry
  (`MCP_CALL_MAX_ATTEMPTS = 2`, `mcp/mcpClient.ts`): dort kann
  ein MCP-Write, dessen Antwort verloren ging, zweimal laufen. Bewusst so
  gelassen (#542: der Retry fängt einen wackligen gehosteten Proxy ab, für
  Lesezugriffe harmlos). Fix: Write-Metadaten für MCP-Tools (Punkt „Kein
  positives Read-only im Plugin-Vertrag“) oder die Ein-Versuch-Regel für
  jeden Chat-Turn. Daneben: ein transienter MCP-Fehler kommt als
  `Error:`-Text zurück (`handleFailure` wirft nicht), markiert den Call also
  nicht als „Ausgang unbekannt“ — das Modell darf denselben Write erneut
  aufrufen.
- **Erledigt: Interning fail-closed.** Wirft `privacy.internToolResultV4`,
  bekommt das Modell an jeder Naht die Notiz `internFailedNotice` (Call lief,
  Ergebnis zurückgehalten, nicht erneut aufrufen) statt des Rohergebnisses —
  im ersten Lauf wie im Wiedereintritt; `query_dataset` behält seinen Text.
  Kostet Antworten, sobald der Privacy-Provider hakt (Log:
  `privacy.internToolResultV4 threw — result WITHHELD`). Ein Receipt-Eintrag
  für den zurückgehaltenen Inhalt fehlt noch — es ging nichts raus, aber der
  Turn-Receipt zeigt den Ausfall nicht.
- **`replayed` erreicht den Knowledge Graph nicht.** Liefert der Verifier
  einen Wiedereintritt, schreibt das Session-Log dessen Trace
  (Commit-on-Delivery); beide KG-Backends legen pro Trace-Eintrag einen
  `ToolCall`-/`AgentInvocation`-Knoten an und lassen `replayed` fallen
  (`neonKnowledgeGraph.ts`, `writeToolCall`). Abgespielte Calls stehen dort
  wie Ausführungen dieses Laufs, mit der Dauer des Replays; der Trace des
  ersten Laufs, in dem sie wirklich liefen, wird nicht geschrieben. Fix:
  `replayed` als Knoten-Property in beiden Backends mitschreiben (JSONB, keine
  SQL-Migration) — plugin-api 1.21.0 dokumentiert die Lücke.
- **Canvas-Skelett-Komposition: erledigt (#1540).** Bei laufendem Guard geht
  der Nutzertext über dessen Stored-Text-Scope (`skeletonPrivacy.ts`), das
  Skelett wird zurückgerechnet; kann der Scope nicht maskieren, kommt das
  statische Fallback-Skelett ohne Modellaufruf.
- **Kalibrierung vor `enforce`: verborgene Antworten haben keine Zeile.**
  `verifier_verdicts.reason` (KG-Migration 0034) macht `skipped`-Gründe
  abfragbar (`docs/upgrading.md`). `shadow` schreibt aber keine Zeile für eine
  Antwort, die der Verifier hinter dem Shield nicht sehen darf (Render) —
  `enforce` hält jede davon zurück. Gezählt werden kann
  nur über die Log-Zeile `verification skipped run=…`. Fix: in `shadow` eine
  `unavailable`/`privacy_shield`-Zeile schreiben, ohne zu prüfen.

### MRTR-Sentinel über Skill-Bindung und `ctx.mcp` (#570 follow-up)

Die skill-gebundenen MCP-Tools (`subAgentToolHydration.ts`, Domain-Tools des
Orchestrators) und der Plugin-Accessor `ctx.mcp.callTool` (`pluginContext.ts`)
rufen den `McpManager` in einem `turnContext.run(...)` mit **neu gebautem**
Store auf und reichen nur ausgewählte Felder weiter. `mcpInputSentinelMint`
gehört nicht dazu: parkt ein solcher Call eine `input_required`-Karte, schreibt
`parkInputRequired` keine Provenienz, und `dispatchToolDeadlined` interniert
den Sentinel bei aktivem Privacy Shield — die Karte erscheint nicht. Befund aus
der Code-Lektüre beim Connect-Prompt-Fix, nicht per Test reproduziert. Der
Connect-Prompt hat deshalb einen eigenen AsyncLocalStorage
(`McpAuthPromptMint`); für den Sentinel reicht dasselbe oder die Weitergabe des
Felds in beiden Re-Scopes.

### Graph-Tools: exakte ID-Abfrage auch für Agenten

Seit plugin-api 1.21.0 kann `findEntities` einen Datensatz über `id` exakt
adressieren (§7), der Verifier nutzt das. Die Agenten-Tools tun es noch nicht:
`query_graph` (`createGraphLookupTool`, `harness-verifier/src/graphLookupTool.ts`)
und `find_entity` in `query_knowledge_graph` kennen nur `name_contains`. Ein
Sub-Agent, der nach „Partner 42“ fragt, bekommt so auch 142, 420 oder
„Halle 42“. Offen: einen optionalen `id`-Input an beide Tools, Beschreibung und
§7 entsprechend anpassen.

### Finalize-Pass: offene Punkte aus #1211

- **`tool_use` trotz `tool_choice: none` ist nicht harmlos.** Der Finalize-Pass
  behält `tools` nur bei Providern mit `capabilities.toolChoiceNone === true`
  (bisher nur der Anthropic-Adapter) und unterdrückt dort Tool-Use per
  `tool_choice: { type: 'none' }`. Emittiert ein Modell trotzdem ein `tool_use`,
  wird es dispatcht (mit Seiteneffekten), und in der letzten Iteration endet der
  Turn im rohen „exceeded maxToolIterations“. Darum ist das Flag opt-in: nur
  setzen, wenn der Server das Feld nachweislich befolgt, nicht nur annimmt. Die
  Directive steht weiter im per-Turn-System-Hint (letzter `system`-Block, hinter
  allen Cache-Breakpoints) und wird pro Iteration neu gebaut, kann also nicht
  doppelt auftauchen.
- **Provider ohne `toolChoiceNone: true`: Cache-Verlust im Finalize-Pass.** Alle
  anderen Adapter (OpenAI, OpenAI-kompatibel wie Ollama oder Mistral, Responses,
  Claude-CLI) schicken im Finalize-Pass `tools: []` wie vor #1211 — die Garantie
  „Turn endet in Text“ bleibt, der Prompt-Cache dieses einen Calls ist futsch.
- **`forcedToolChoice` lügt unter dem `dropToolChoice`-Quirk (MiniMax).** `DEFAULT_CAPABILITIES` der
  OpenAI-Adapter meldet `forcedToolChoice: true`, obwohl der Quirk auch
  `{type:'required'|'tool'}` verschluckt — Card-Router und `#332`-Obligation
  glauben dort an ein Forcing, das nie auf der Leitung landet. #1211 hat nur
  `toolChoiceNone` ehrlich gemacht; die beiden anderen Pfade brauchen je eine
  eigene Entscheidung (Capability ehrlich melden **und** Fallback bauen), darum
  nicht mitgezogen.

### Credential-Broker: offen nach der Egress-Härtung (#778 S3a follow-up)

S3a härtet Anfrage- und Antwortseite von `CredentialBroker.request`
(`docs/security-architecture.md` §10n): auf der Anfrageseite die
Caller-Header-Allow-List samt undici-Wertprüfung, die Ablehnung von GET/HEAD
mit Body (`invalid-request`), den Abgleich der `pathPrefixes` mit dem
Wire-Pfad und die Prüfung des deklarierten Hosts; auf der Antwortseite
manuelle Redirects, Timeout und Byte-Cap, den Secret-Scrub und bereinigte
Upstream-Fehler. Die folgenden Punkte lässt der Slice
bewusst offen; sie müssen stehen, **bevor** das Agent-Tool (#778 S3b) den
Broker erreichbar macht, bzw. gehören in die Credential-Anlage (#778 S2):

> **Stand #2319 (2026-11-28):** das Agent-Tool steht (§3 „Credential-Broker als
> Kernel-Capability“). Erledigt davon: kurze Secrets werden bei der Nutzung abgelehnt
> (`secret-too-short`, vor dem `once`-Gate; die Ablehnung beim Anlegen bleibt S2), die grobe
> Capability ist der Agent-Grant (`agent_credential_grants`), `set-cookie` und alle übrigen
> Upstream-Header erreichen das Modell nicht, `upstream-*` heißt im Tool `outcome_unknown`. Offen
> bleiben ungesalzener Fingerprint, `allowedHeaders`, die Transformationen, `%2F` und der
> SSRF-Opt-in.

- **Kurze Secrets werden nicht gescrubbt (S2).** `brokerResponse.ts`
  scrubbt Secrets und `basic-password`-Passwortsegmente erst ab
  `MIN_SCRUBBABLE_SECRET_LENGTH` = 8 Zeichen; ein kürzeres Secret, das ein
  Upstream zurückspiegelt, geht unverändert an den Aufrufer. Reparatur:
  S2 lehnt solche Secrets (und bei `basic-password` ein zu kurzes
  Passwortsegment) schon beim Anlegen ab, damit die Untergrenze nie greift.
- **Die grobe Capability `credential:broker:use` wird nicht geprüft
  (S3b).** Der Header von `harness-channel-sdk/src/credentials.ts` beschreibt
  sie als Gate vor jeder Broker-Nutzung, aufgelöst über den normalen
  #575-`GrantStore`. `broker.ts` prüft heute nur den feinen
  `CredentialGrant`. S3b muss das Gate vor dem Tool-Aufruf durchsetzen,
  sonst reicht ein Credential-Grant allein.
- **`fingerprintSecret` ist ungesalzen (S2).** Der Log-Surrogat
  (`harness-channel-sdk/src/credentials.ts`, SHA-256 gekürzt auf 64 Bit)
  begründet seine Sicherheit damit, dass das Secret zufällig ist. Für
  menschlich gewählte Secrets (vor allem `basic-password`, `user:pass`)
  stimmt das nicht; ein Fingerprint in Audit-Events und Logs erlaubt dann
  einen Wörterbuchabgleich. Reparatur: HMAC mit einem Server-Schlüssel statt
  nacktem SHA-256, inklusive Umgang mit bestehenden `fingerprint`-Spalten.
- **Vendor-Header brauchen ein `allowedHeaders` pro Credential (S2/S3b).**
  Die Caller-Header-Allow-List in `brokerOutbound.ts` ist statisch;
  `Notion-Version` o. ä. wird verworfen (und nur als Name auditiert). Das ist
  eine Schema-Änderung am Credential.
- **Nicht gescrubbte Transformationen.** Der Scrub deckt roh, base64 (des
  ganzen Secrets), URL-kodiert (inkl. WHATWG-Form mit `%27`), JSON-escaped
  (`\"`, `\\`, `\n`), die PHP-`json_encode`-Form mit `\/` (für roh und
  base64) und jeweils die whitespace-getrimmte Wire-Form ab, nicht
  JSON-`\u`-Escapes, teilweise URL-Kodierung (`/` unkodiert), base64 des
  Passwortsegments allein oder Hashes des Secrets. Vor S3b entscheiden, ob
  das Agent-Tool dafür eine zweite Schicht braucht.
- **Upstream-`set-cookie` geht durch (S3b).** `sanitizeResponseHeaders`
  scrubbt nur Secret-Formen. Die Request-Seite verwirft `Cookie` als
  ambiente Autorität, aber ein Session-Cookie, das der Upstream ausstellt,
  erreicht den Aufrufer. S3b entscheidet, ob es verworfen wird.
- **`upstream-*` heißt „gesendet, Ausgang unbekannt“ (S3b).**
  `upstream-timeout` / `upstream-unreachable` werden als `BrokerDenialError`
  geworfen, nachdem das Secret raus ist (Audit: `allow`, dann `deny`). Das
  Agent-Tool darf das nicht als Ablehnung darstellen, sonst wird ein nicht
  idempotenter POST blind wiederholt. Eigene Fehlerklasse oder ein
  `dispatched`-Flag erwägen und ein sicheres `cause.code` (`ENOTFOUND`,
  `UND_ERR_*`) als Diagnose loggen.
- **`pathPrefixes` gegen serverseitiges `%2F`-Dekodieren (S3b).** Seit S3a
  prüft, auditiert und sendet der Broker den Pfad genau so, wie fetch ihn
  auflöst (`resolveWirePath`: `%2e%2e`, `\`, Tab/LF/CR sind zu). Ein
  Upstream oder Proxy, der `%2F` dekodiert und danach erneut normalisiert,
  lässt sich mit `..%2F` trotzdem aus einem Präfix führen; `%2F` pauschal
  abzulehnen würde GitLab-artige IDs brechen. S3b/S2: in der Anlage-UI
  darauf hinweisen, das engste Präfix zu deklarieren, und den deklarierten
  Host beim Anlegen validieren (heute erst beim Request als
  `invalid-broker-declaration`).
- **Standard-`fetch` ist nicht `guardedOutboundFetch`.** Bewusst: der Host
  ist vom Operator deklariert und muss exakt passen, Intranet-Ziele sind
  erlaubt. Mit S3b prüfen, ob ein per-Credential-Opt-in für den SSRF-Guard
  nötig ist.

### Web-Routine-Zustellung (#1071 follow-up)

Der Web-Sender (§ *Web-Sender (#1071)*) schreibt in einen Chat, den niemand besitzt.
Bewusst akzeptiert, Security-Eintrag in `docs/security-architecture.md` §3a:

- **Alt-Chats ohne Owner zuordnen (ADR-0184):** `POST /api/v1/admin/chats/assign-orphans`
  `{ userId: <users.id>, dryRun? }` stempelt allen besitzerlosen Chats die `providerUserId` des
  Kontos (= Session-`sub`); erst Dry-run, Audit-Zeile `chat.assign_orphans` vor der Änderung.
- ~~**Per-User-Ownership der Chat-Sessions.**~~ Erledigt mit #1762 (ADR-0180): der Server
  stempelt `ownerUserId` (Session-`sub`) beim ersten PUT, alle Routen unter
  `/api/chat/sessions` und Chat-Turns/Steer mit fremder `sessionId` antworten 404. Eine
  Routine entsteht damit nur im eigenen Chat und stellt nur dorthin zu. Alt-Chats ohne Owner
  gehören dem einzigen Konto der Instanz, sonst niemandem (versteckt, nicht gelöscht).
- **`validateConversationRef` prüft Existenz.** Heute nur die Syntax der `sessionId`
  (ein gelöschter Chat fällt erst beim ersten Fire auf — dann aber vor dem Agent-Turn,
  und die Routine wird pausiert).
- **`checkDeliverable` liest "Datei fehlt" als "Chat gelöscht"** und pausiert die Routine.
  Existiert der Chat nur im Browser (sein erster PUT scheiterte), wird eine gültige Routine
  pausiert. Gleiches nach jedem Neustart mit `MEMORY_BACKEND=inmemory` (oder persistierter
  Operator-Wahl `inmemory`): alle Chat-Sessions sind weg, der erste Fire vor einem Reload
  pausiert. Abhilfe: Tombstone beim `DELETE` oder nicht-pausierender Fehler bei bloßem Fehlen.
- **Konkurrierendes Umbenennen bei nicht synchronisiertem Titel.** Hält dieser Browser ein
  Umbenennen, dessen PUT scheiterte (`titleUnsynced`), und hat ein anderes Gerät den Chat
  inzwischen umbenannt, gewinnt der lokale Titel und wird per Catch-up-PUT über das andere
  Umbenennen geschrieben. Ohne Zeitstempel des Titels auf dem Server sind beide nicht
  gegeneinander abzuwägen.
- **Zustellungen sind nicht im Modellkontext** (bewusst, s. § *Web-Sender*). Eine Rückfrage
  wie "erklär Punkt 2 des Reports" hat nichts, woran sie anknüpft; Zustellungen könnten als
  separater Kontext mitgegeben werden.
- **Clock-Skew bei `resetAt`.** `clearedElsewhere` vergleicht den Server-Zeitstempel des
  Resets mit dem Browser-`updatedAt` — nur im Fall "anderes Gerät hat geleert" und nur,
  wenn der Browser den Reset nicht selbst ausgeführt hat.

### Teams-Provisioning: Legacy-Classifier für `last_error` entfernen (#897 follow-up)

`classifyTeamsProvisioningError()` (`services/teamsProvisioningJob.ts`) liest seit Migration
0060 nur noch Zeilen ohne vertrauenswürdigen `error_code`: solche von vor 0060 und solche,
deren `last_error` ein Build ohne die neuen Spalten überschrieben hat (Rollback über 0060).
Löschbar, sobald kein Build von vor #897 mehr gegen eine migrierte DB laufen kann **und**
keine Zeile ohne passendes Siegel mehr existiert:

```sql
SELECT count(*) FROM agent_teams_identities
 WHERE last_error IS NOT NULL
   AND (error_code IS NULL
        OR error_detail->>'sentenceSha256'
           IS DISTINCT FROM encode(sha256(convert_to(last_error, 'UTF8')), 'hex'));
-- muss 0 sein
```

Dann fallen auch der Präfix-Fallback im Config-Sync-Cleanup und die
Round-Trip-Tests in `test/teamsProvisioningLastError.test.ts` weg; die Satz-Präfixe dürfen
danach frei umformuliert werden.

### Keychain-Asks (Epic #778) — Rest nach S1

S1 bindet `/api/v1/admin/credential-asks` an die Session
(`req.session.idaria_user_id`), leitet den Owner eines Asks aus dem Owner des
Credentials ab und lässt nur diesen Owner approven/denyen (D2: kein
Operator-Break-Glass). Daraus folgt eine Vorgabe für alles, was künftig
Credentials anlegt (Create-Route, Admin-UI): der Owner eines
`personal`-Credentials **muss** als `user:<idaria_user_id>` gespeichert werden —
nicht als `sub`/E-Mail, nicht als `role:`. Sonst stimmt kein Session-Principal je
mit `ask.owner` überein, und niemand kann das Ask beantworten
(`role`-Owner lehnt `assertAskableCredential` deshalb schon als `not_askable`
ab). Offen im Epic: das agent-aufrufbare Broker-/Ask-Tool, die Benachrichtigung
des Owners (heute nur per `GET /pending` auffindbar) und die Admin-UIs (P4). Seit #2319: Tool und
Owner-Benachrichtigung stehen; offen sind die Admin-UIs (#2320) und die Einlösung eines
genehmigten `personal`-Grants (#2383, der Broker bedient nur `service`).

### Admin-Oberflächen für Keychain, Skills, Sandboxes und Publish (#2320)

Seit #2320 gibt es die Admin-UIs (P4 aus #778). Alle Routen hängen hinter
`requireAuth` in `src/index.ts`; `test/adminSurfaceMounts2320.wiring.test.ts`
prüft die Mounts im Quelltext der Composition Root.

| Seite | Route(n) | Regeln |
|---|---|---|
| `/admin/credentials` | `GET/POST /api/v1/admin/credentials` (`routes/adminCredentials.ts`) | nur Metadaten; `personal` widerruft nur der Owner (Session-`idaria_user_id`), `service` jede Admin-Session |
| `/admin/credentials/asks?ask=<id>` | bestehendes `/api/v1/admin/credential-asks` | Pfad ist das Linkziel der Owner-Notice aus #2319; `ask` hebt eine Zeile hervor |
| `/admin/skills` | `GET /api/v1/admin/skills`, `POST /:skillId/promote` | `promotable` = `published` und Owner gesetzt; Prüfung/Veröffentlichung hat weiter keine Route (ADR-0068) |
| `/admin/sandboxes` | `GET /api/v1/admin/sandboxes`, `POST /reap`, `POST /teardown` (`routes/adminSandboxes.ts`) | Registry kommt aus `sandbox_registry` (der Orchestrator-Plugin schreibt sie nur mit Graph-Pool); Sweep ist manuell, persistente Sandboxes nie; ohne Pool 503 |
| `/admin/published-apps` | `GET /api/v1/admin/publish/apps`, `/apps/:appId/versions` (`routes/adminPublish.ts`, `services/publishAppCatalog.ts`) | nur lesend, nur Postgres; Rollback bleibt beim Tool |
| `/operator/agents/:slug?tab=tools` (Abschnitt „Zugangsdaten“) | `GET/PUT/DELETE /api/v1/operator/agents/:slug/credential-grants[/:credentialId]` aus #2319 | benannte Credentials für `credentialBroker@1`; Angebot = aktive Keychain-Einträge ohne Grant; die Reach zeigt `credential_hosts` |

Entscheidungen: ADR-0360 (Keychain-Admin) und ADR-0361 (Sandbox-Registry, manueller
Sweep; löst ADR-0055 teilweise ab). Audit-Aktionen: `credential.revoke`, `credential.grant_revoke`, `skill.promote`,
`sandbox.teardown`, `sandbox.reap`. Offen: ein geplanter Reaper,
Prüfung/Veröffentlichung von Skills.

### Umgekehrte Richtung: extras allein neu gebaut, Orchestrator hält alte Instanzen (#1076 follow-up) — erledigt (#1394)

Der Orchestrator greift die Dienste von extras **und** Verifier eager in
`activate()` ab (`LlmPluginDesc.capturedBy`). `rebuildOrder`
(`src/platform/providerDependents.ts`) baut deshalb den abgreifenden Plugin
immer **nach** den abgegriffenen neu und ergänzt ihn, wenn er fehlt. Genutzt
von `reactivateAfterProviderWrite` (direkte Zuweisung an extras/Verifier →
danach Orchestrator), vom Settings-`PATCH` (Key landet seit ADR-0215 nur im
Kernel-Scope; jeder installierte LLM-Plugin wird neu gebaut → Verifier, extras,
Orchestrator) und vom OAuth-Fan-out
`fanOutProviderOAuthTokens`. Der Subscription-Hand-off verschiebt den Rebuild
(`deferCapturerRebuild`) und baut den Orchestrator nur dann einmal am Ende,
wenn dessen eigener Schritt übersprungen wurde.

### Weitere eager Abgriffe, die ein extras- oder Provider-Rebuild nicht erreicht

Dieselbe Klasse wie oben, außerhalb des Scopes von #1076:

- **Teams** greift den `topicDetector` von extras einmal in `activate()` ab
  (`idaria-channel-teams`, `src/plugin.ts`). Nach einer Neuzuweisung des
  Orchestrators kann `memoryFeatureStatus` den Detektor als aktiv auf dem neuen
  Provider melden, während Teams noch die alte (oder keine) Instanz hält.
- **Plan-Runner und Verifier** halten den KG-Wrapper von extras aus ihrem
  eigenen `activate()`.
- **Dynamische Sub-Agents** lösen `hostProviderId` einmal je Aktivierung auf
  (`src/index.ts`, `dynamicAgentRuntime.ts`).

### `ctx.llm` friert den geerbten Provider bei Kontext-Erzeugung ein

`resolveActiveProvider` (`src/platform/pluginContext.ts`) wird einmal in
`createPluginContext` ausgewertet. Für jedes Plugin ohne eigenes `llm_provider`
steht damit der geerbte Orchestrator-Provider bis zum nächsten Rebuild fest.
Ein lazy Getter würde das dort beheben; das „kein Lazy-Lookup“ aus #1076 gilt nur
für extras, dessen Instanzen der Orchestrator eager festhält.

Ebenso zählt der Aufrufzähler des Accessors (`callsUsed`) über die Lebenszeit
des Kontexts. Für ein Extension-Plugin ist `calls_per_invocation` damit ein
Budget seit der Aktivierung (das ui-orchestrator-Manifest setzt deshalb
1000000). Der Plan-Runner bekam mit `calls_per_invocation: 30` nach 30
Modellaufrufen `LlmBudgetExceededError`; `shouldPlan` fing ihn und plante bis
zur nächsten Aktivierung nichts mehr, ohne Meldung. Seit 0.2.0 (#1502
Option C) steht er aus demselben Grund auf 1000000. Ein Budget pro Turn
bleibt offen.

**Klassen-Refs veralten nach Discovery (#1083) — erledigt (#1359).**
Orchestrator, Verifier und extras lösen einen Klassen-Ref (`class:frontier` …)
**einmal bei der Aktivierung** auf; beim Boot also gegen den gebündelten Seed,
weil `modelCatalogSync.refreshAll()` fire-and-forget erst danach landet.
`createClassDefaultRebuilder` (`src/platform/classDefaultRebuild.ts`) stempelt
jede Aktivierung eines LLM-Plugins mit einer Katalog-Generation — beim
**Start** der Aktivierung (`ToolPluginRuntime`-Hook `onActivating`), damit ein
Discovery-Lauf, der während `activate()` landet, als neuer zählt;
`modelCatalogSync` meldet über `onDefaultsChanged`, wenn ein Lauf die
Klassen-Defaults eines Providers verschiebt. Dann werden genau die
installierten LLM-Plugins neu gebaut, die auf einer älteren Generation
aktiviert wurden, auf diesem Provider laufen und einem Klassen-Ref folgen
(Orchestrator-Default `class:frontier`; Verifier/extras haben konkrete
Defaults). Die drei Voraussetzungen aus #1083 sind erfüllt: (1) Re-Bind der
Domain-Tools bei jeder Orchestrator-Aktivierung (#1406, key-los inklusive);
(2) der Status wird nach jedem Rebuild gelesen (`errored` → geloggt, nicht als
Erfolg gezählt); (3) Reihenfolge nach `rebuildOrder`. Rebuilds warten auf
`bootWired` (gesetzt nach der Kernel-Verdrahtung in `src/index.ts`), ein Lauf
vor der Aktivierung löst nichts aus. Läufe werden serialisiert und prüfen
„veraltet?“ erst, wenn sie dran sind (ein schon neu gebautes Plugin wird
übersprungen). Gilt auch für den 6-Stunden-Timer und „Modelle aktualisieren“:
verschiebt der Anbieter die Klasse, wird unbeaufsichtigt reaktiviert — derselbe
Teardown wie beim Speichern eines Modells auf der LLM-Zugangsseite. Nicht
serialisiert gegen gleichzeitige Admin-Reaktivierungen (`InstallService.reactivate`
hat keinen Lock); ein globaler Reaktivierungs-Lock wäre ein eigener Schritt.

**Provider-Plugin auf einer gebündelten ID — Base-Layer im Katalog (#1451).**
Ein Hub-Plugin darf seinen Provider unter einer **built-in** ID registrieren
(`@idaria/plugin-llm-anthropic` liefert `id: anthropic`) und ersetzt damit den
gebündelten Deskriptor komplett: baseURL, Wire-Format und Modelle bedienen diese
ID, solange das Plugin installiert ist — der Operator-Key bleibt im Vault unter
der Provider-ID. Die Registrierung loggt das jetzt als WARNING (vorher
lautlos). `LlmProviderCatalog` hält die gebündelten Deskriptoren als
**Base-Layer**: `registerBase` (von `registerBuiltinLlmProviders` benutzt) merkt
sie, `unregister` registriert den gebündelten wieder, statt die ID leer zu
lassen, `isBundled(id)` sagt, ob eine ID gebündelt ist, `clear()` leert beide
Ebenen. Vorher war die ID nach dem Uninstall bis zum nächsten Neustart **gar
nicht** belegt: `/api/v1/admin/providers` ohne `anthropic`, `verify` mit
`providers.unknown_provider`, kein Anthropic-Modell in der Registry — und der
nächste Orchestrator-Rebuild veröffentlichte den rohen Klassen-Ref
`class:balanced`, was jeden Turn mit einem Anthropic-404 beendete.
`unregisterProviderFromPlugin` (`src/index.ts`) heilt die Konsumenten
symmetrisch zum Install-Pfad: Discovery-Refresh für den restaurierten Built-in
plus `classDefaultRebuilder.onDefaultsChanged(id)`. Zusätzlich kann seitdem kein
Klassen-Ref mehr auf die Leitung: das Orchestrator-Plugin behält seine zwei
Auflösungsstufen, lässt aber den rohen `?? configuredModelRef`-Schwanz weg und
**scheitert** bei einem Provider ohne jedes Modell mit Nennung des Settings
(Plugin-Status `errored`); `buildForAgent` wirft `UnresolvedModelRefError` mit
Agent-Slug statt `DEFAULT_ORCHESTRATOR_MODEL` (selbst ein Klassen-Ref) als
letzte Stufe durchzulassen. Registry-**unbekannte** konkrete IDs (eigene Vendor-IDs, nackte
CLI-Aliase) gehen unverändert roh durch — genau deshalb bleibt der Zustand
„Provider ohne Modelle" erreichbar, und `buildSubAgentDomainTools`
**überspringt** einen Sub-Agenten, dessen Modell-Ref zu nichts auflöst (geloggt
wie ein nicht auflösbarer Tool-Grant), statt `class:balanced` an `LocalSubAgent`
zu geben.

### Dynamische Sub-Agenten übernehmen Key-Änderungen erst nach Rebuild (#1080 follow-up)

- `src/plugins/dynamicAgentRuntime.ts` (`activate()`, ~Z. 498-534) löst den
  Provider **einmal** auf: `liveAnthropicProvider()` bzw.
  `providerPool.get(hostProviderId)`. Die Pool-Invalidierung aus #1080 erreicht
  bereits gebaute Sub-Agenten deshalb nicht. Nach einem Boot ohne Key bleiben
  Anthropic-Sub-Agenten auch nach dem Speichern eines Keys auf dem
  unauthentifizierten `''`-Client, bis sie neu gebaut werden (Neustart oder
  Rebuild). Nicht-Anthropic-Agenten, deren Aktivierung mangels Key
  fehlgeschlagen ist, werden nie erneut aktiviert. Umgekehrt nutzen gebaute
  Sub-Agenten einen gelöschten Key weiter. Der Chat-Pfad ist zu, weil der
  Orchestrator ohne Key `chatAgent@1` nicht mehr published; Plugins mit
  `permissions.subAgents.calls`-Grant erreichen sie aber weiterhin über
  `ctx.subAgent.ask` (`src/platform/pluginContext.ts`, Service
  `subAgent:<id>`). Das begrenzt den Schaden, behebt ihn aber nicht.
  Reparatur: Provider pro Aufruf spät auflösen oder die dynamischen Agenten
  bei einem Credential-Write neu bauen.
- Auf env-geseedeten Installationen nutzen Host-Consumer nach dem Löschen des
  Vault-Keys weiter `ANTHROPIC_API_KEY` (derselbe Key). Der Refresher sollte das
  zumindest als Warnung loggen.

### Desktop-Shell: restliche Flächen folgen nicht der UI-Sprache (#1074 follow-up)

#1074 hat die Shell-Dialoge (Updater, Boot-Fehler, Recovery-Key) und die
Menü-Überschriften auf die UI-Sprache umgestellt: Die Web-UI pusht ihre Sprache
über `idaria:uiLocale`, `desktop/src/shellLocale.ts` hält und persistiert sie in
`userData/ui-locale.json`. Offen sind:

- **Tray-Menü** (`desktop/src/tray.ts`) — Labels fest auf Englisch.
- **Datenordner-Auswahl und Cloud-Sync-Warnung** (`desktop/src/ipc.ts`,
  `chooseDataDirWithSyncWarning`) — Titel, Buttons und Text fest auf Englisch.
- **Lade- und Setup-Wizard-Seiten** (`desktop/src/renderer/wizard-i18n.js`) —
  richten sich nach `navigator.language`, also nach der OS-Sprache. Seit #1074
  sichtbar inkonsistent: ein Boot-Fehler- oder Recovery-Dialog spricht die
  persistierte UI-Sprache, die Ladeseite dahinter die OS-Sprache. Die Reparatur
  wäre, der Seite den Wert aus `shellLocale` mitzugeben, statt
  `navigator.language` zu lesen.
- **Electrons eigene `role:`-Menüeinträge** folgen der OS-Sprache; außerhalb
  unserer Reichweite, nur zu benennen.

### Desktop: Schlüsseldatei `secrets.enc` — offene Punkte

Die Desktop-App erzeugt neue Schlüssel nur noch, wenn `secrets.enc` fehlt
(ENOENT). Jede andere Lesestörung stoppt den Boot mit einem
Wiederherstellungsdialog, und jedes Neuschreiben läuft über `.bak`, Temp-Datei
und Rename (`desktop/src/secretsBlob.ts`, `secretsStore.ts`,
security-architecture §8a). Bewusst offen:

- **`platform-data/` im Pre-Update-Snapshot.** Der Snapshot enthält `pgdata/`
  und `<snapshot>.secrets.enc`, aber nicht den Kernel-Tresor
  `platform-data/vault.enc.json` und nicht `installed.json`. Ein Restore bringt
  Datenbank und Schlüssel zurück, nicht den Tresorstand zum Snapshot-Zeitpunkt.
- **Recovery-Key wieder einspielen.** `exportRecoveryKey` ist reine Anzeige. Es
  gibt keinen Weg, einen gesicherten Schlüssel zu importieren, etwa nach
  Verlust des Keychain-Eintrags oder beim Rechnerumzug. `.bak` und
  Snapshot-Kopie sind mit demselben Keychain-Eintrag verschlüsselt und helfen
  dort nicht.
- **Bestätigter Neuanfang mit neuen Schlüsseln.** Der Fehlerdialog bietet
  absichtlich keinen solchen Button, weil er auch bei einer bloß verweigerten
  Keychain-Abfrage erscheint. Heute ist der Neuanfang ein manueller Schritt
  (Datenordner beiseite verschieben). Ein eigener, bestätigter Weg außerhalb
  dieses Dialogs wäre die Ergänzung, sinnvollerweise zusammen mit dem Import.
- **Recovery-Key im Wizard erst nach der Ordnerwahl zeigen.** Der
  Reveal-Button liest den Schlüssel aus `userData`, bevor `complete` den
  gewählten Datenordner setzt (`ipc.ts`). Liegt dort schon eine `secrets.enc`,
  gilt deren Schlüssel und nicht der angezeigte. Die Reparatur: den Override
  zuerst anwenden oder den Schlüssel erst danach anzeigen.
- **Verwaiste `.secrets.enc`-Kopien.** Das Pruning entfernt die Kopie zusammen
  mit ihrem Snapshot-Ordner. Wer Snapshot-Ordner von Hand löscht, lässt die
  Kopie daneben liegen.

### Desktop: Passwörter für die eingebettete Postgres — offene Punkte

Die eingebettete PostgreSQL verlangt für jede Verbindung ein SCRAM-Passwort,
der Kernel verbindet sich als `idaria_kernel` ohne Superuser-Rechte
(`desktop/src/embeddedDbAuth.ts`, security-architecture §8b). Weil
`idaria_kernel` seine Datenbank besitzt, behandelt die Shell diese Datenbank
als nicht vertrauenswürdig: Jede Wartungsverbindung pinnt einen festen
`search_path` (Systemkataloge zuerst, überstimmt `ALTER DATABASE/ROLE ... SET`),
der Ownership-Transfer schema-qualifiziert seine Aufrufe (`pg_catalog.format`)
und pinnt den `search_path` zusätzlich selbst
(`desktop/src/embeddedDbOwnership.ts`). Die Verifikation lehnt die Kernel-Rolle
außerdem ab, wenn sie Mitglied irgendeiner Rolle ist.

Unter macOS und Linux lauscht der Server nur auf einem Unix-Socket in
`<userData>/pg-socket` (0700, Eigentümer geprüft; bei zu langem Pfad ein
privates Temp-Verzeichnis pro Start), ohne TCP; die `DATABASE_URL` des Kernels
nennt das Socket-Verzeichnis als Host (`desktop/src/embeddedDbEndpoint.ts`).
Die Shell verbindet sich nur per SCRAM (`desktop/src/scramOnlyConnect.ts`:
Klartext-, MD5- oder Login ohne SCRAM-Austausch wird abgelehnt, bevor ein
Passwort rausgeht). "Bereit" heißt: `postmaster.pid` nennt den gestarteten
Prozess mit Status `ready`, ohne Zugangsdaten; danach muss der erste
Superuser-Login das eigene `data_directory` melden, bevor das Kernel-Passwort
irgendwohin geht. Bewusst offen:

- **Windows: Kernel-Pools sind inzwischen SCRAM-only.** Windows bleibt auf
  `127.0.0.1`. Die Shell startet den Kernel mit `IDARIA_DB_REQUIRE_SCRAM=1`,
  und die Pools des Kernels (`createNeonPool`, `coreMigrations`) nutzen dann
  `ScramOnlyClient` (`new Pool({ Client })`): Klartext, MD5 oder ein Login
  bzw. ReadyForQuery ohne von pg verifizierten SCRAM-Austausch scheitern, bevor
  Passwort oder Query rausgehen. Stirbt der Server, stoppt die Shell zuerst den
  Kernel und startet danach Datenbank und Kernel neu (`desktop/src/supervisor.ts`).
  Überlebt der Kernel auch SIGKILL, startet nichts automatisch neu, und das
  Tray zeigt den Fehler. Weiter möglich: auch unter
  Windows ein Unix-Socket (PostgreSQL ab 13 kann AF_UNIX unter Windows 10
  1803+) in einem Verzeichnis mit Nutzer-ACL, das nähme den freien Port ganz
  weg.
- **Windows: Port-Besetzung bricht den Start ab.** Zwischen Portwahl und
  Serverstart sowie während einer Single-User-Reparatur ist der Port frei;
  ein anderer lokaler Nutzer, der ihn dann bindet, bekommt kein Passwort, lässt
  aber den Boot scheitern (der nächste Start wählt einen freien Port). Ein
  automatischer Neuversuch mit neuem Port wäre die Ergänzung.
- **Mitgliedschaft schlägt fehl statt sich zu reparieren.** Erhält
  `idaria_kernel` je eine Rollen-Mitgliedschaft (heute nur über die geschlossene
  Umleitung erreichbar, oder ein künftiges Feature, das bewusst eine vergibt),
  bricht der Start ab statt sie zu entziehen; der Rückweg ist der
  Pre-Update-Snapshot (security-architecture §8a). Ein `REVOKE` aller
  Mitgliedschaften im Provisioning wäre die selbstheilende Alternative, falls
  das je nötig wird.
- **Kernel-Passwort im Kindprozess-Environment.** Es steckt in `DATABASE_URL`
  und ist damit für Prozesse desselben OS-Nutzers lesbar (`ps eww`), dieselbe
  Grenze wie bei `VAULT_KEY`. Die Härtung wäre die Übergabe per stdin/fd.
- **Kein externer Zugriff auf die eingebettete Datenbank.** Beide Passwörter
  bleiben verschlüsselt in `secrets.enc`, und kein unterstützter Weg gibt sie
  heraus; ein lokales Werkzeug (psql, ein GUI-Client) kommt nicht mehr an die
  Daten. Wird das gebraucht, wäre ein Operator-Export des Kernel-DSN hinter
  einer Bestätigung im Hilfe-Menü die Ergänzung.
- **Migration und Laufzeit teilen sich eine Rolle.** `idaria_kernel` besitzt
  die Datenbank und führt Kern- und Plugin-Migrationen aus, beim Boot und bei
  jeder Plugin-Aktivierung. Eine reine DML-Rolle für die Laufzeit bräuchte im
  Kernel eine zweite DSN für Migrationen.
- **pgvector-Updates.** Die Extension gehört dem Superuser. Ein
  `ALTER EXTENSION vector UPDATE` nach einem Engine-Update mit neuerer
  pgvector-Version kann nur die Shell ausführen; heute führt es niemand aus.
- **Windows-Stop vor der Passwort-Reparatur.** Die Reparatur im Single-User-Modus
  braucht einen gestoppten Server; `postgres.exe` wird dafür hart beendet (wie
  jeder Stop dort), der Single-User-Lauf macht danach eine Crash-Recovery.

### Desktop-Shell: Trust-Boundary Renderer → Main

Wizard, Ladeseite, Web-UI und bei In-Window-OIDC auch IdP-Seiten laufen im
selben Fenster mit demselben Preload. Seit 2026-09-30 gilt, Begründung und
Details in [`security-architecture.md` §10i](security-architecture.md):

- **IPC:** Jeder Kanal wird in `desktop/src/ipc.ts` über
  `guardedHandle`/`guardedOn` mit genau einer Surface registriert, nie direkt
  über `ipcMain`. `desktop/src/ipcSender.ts` entscheidet pro Aufruf anhand von
  `event.senderFrame`. Setup-Kanäle antworten nur dem gebündelten
  `wizard.html` im Main-Frame (Pfadvergleich gegen die Installation), und nur
  solange der Navigator `wizard` zeigt. UI-Pings antworten nur dem Origin der
  laufenden Web-UI. `getState` ist entfernt.
- **Preload:** `desktop/src/bridgeSurface.ts` gibt der Web-UI nur
  `uiReady`/`setUiLocale`, fremden Seiten gar nichts. Plugin-iframes erreichen
  die Bridge der Web-UI über `window.parent.idaria`. Deshalb darf die
  `app`-Surface nie eine Methode bekommen, die ein Geheimnis liefert oder
  schreibt.
- **Navigation:** `desktop/src/navigationGuards.ts` hängt an jedem
  webContents und dessen Session. Fremde Links und Popups gehen in den
  Systembrowser. `file:`, `javascript:`, `data:` und `about:blank` werden
  abgelehnt. Same-App-Popups öffnen sandboxed und ohne Preload. Subframes
  dürfen Webseiten und `about:`/`data:`/`blob:` laden, sonst nichts.
  Web-Redirects bleiben bewusst offen, damit der In-Window-Login per
  OIDC/Entra funktioniert; ein Redirect auf ein anderes Schema bricht die
  Navigation ab.
- **OS-Protokoll-Handler:** Die Session verweigert Electrons
  `openExternal`-Permission, die Electron ohne Handler jeder Seite gewährt.
  Damit startet keine Seite, kein Plugin-iframe und kein Redirect ein
  Programm über ein eigenes Schema (`ms-settings:`, `search-ms:`, …). Web-Links
  öffnet die Shell selbst, geprüft, über `shell.openExternal`.

Offen:

- **Prüfung auf paketierten Builds (macOS und Windows)** vor dem nächsten
  Desktop-Release. Automatisch im Install-Smoke (`desktop-upgrade-smoke.yml`):
  der Wizard komplett (Reveal zeigt den Key, Finish bootet), keine
  `[ipc] … refused`-Zeile im Log (sonst stimmt der Pfadvergleich nicht:
  asar-Pfad, Laufwerksbuchstabe), `Object.keys(window.idaria)` in der Web-UI
  genau `uiReady` und `setUiLocale`, der Anhänge-Schalter (`/health` →
  `attachments.store: filesystem`, Boot-Zeile, Ordner 0700 auf macOS/Linux).
  Für Electron 44 belegt Lauf 36989068863 keine `[ipc]`-Zeile und die
  Anhänge-Boot-Zeile auf allen drei Plattformen. Von Hand bleiben:
  Plugin-Autor-Link, GitHub-Hilfe-Link und ein Link in einer Chat-Antwort
  öffnen im Systembrowser; ein Same-App-Popup hat kein `window.idaria`; ein
  Link mit eigenem Schema in einer Plugin-UI startet kein Programm (Log:
  `[nav] blocked a subframe navigation`); der Entra-Login-Rundlauf klappt
  inklusive Passwort-POST.
- **Abmelden einer OIDC-Sitzung:** Die IdP-End-Session-URL öffnet jetzt im
  Systembrowser, der einen eigenen Cookie-Speicher hat. Die IdP-Sitzung im
  App-Fenster bleibt also bestehen. Folgepunkt für die Web-UI: in
  `web-ui/app/_components/AuthBadge.tsx` bei vorhandener Desktop-Bridge direkt
  auf `/login` gehen statt den IdP-Hop zu versuchen.
- **Web-Redirects auf fremde Seiten** werden nicht blockiert. Das ist die
  akzeptierte Rest-Ausnahme aus §10i: Solche Seiten bekommen keine Bridge,
  jeder Handler lehnt sie ab, und auch sie erreichen keinen
  OS-Protokoll-Handler.
- **Übrige Session-Permissions: erledigt (deny-by-default mit Allowlist).** Request- und
  Check-Handler teilen eine Regel (`canGrantPermission` in `desktop/src/navigationPolicy.ts`):
  gewährt wird nur, was in `GRANTABLE_PERMISSIONS` steht, und nur dem Main-Frame eines eigenen
  Dokuments der App (Origin von Kernel oder Web-UI laut `decideNavigation`, oder der gebündelte
  Wizard per Dateipfad). Heute steht dort nur `clipboard-sanitized-write` für die Kopier-Knöpfe in
  Web-UI und Wizard. Subframes bekommen nichts, auch nicht auf dem Origin der Web-UI, wo
  Plugin-UIs und die Builder-Vorschau laufen; ob Plugin-UIs kopieren dürfen, bleibt eine
  Produktentscheidung. Eine neue Funktion mit berechtigungspflichtiger Web-API trägt ihre
  Permission samt Aufrufstellen in die Liste ein.

### Desktop-Shell: Wizard-Schalter — Folgepunkte

Seit 2026-09-30 gilt [`security-architecture.md` §10j](security-architecture.md):
Ein Wizard-Schalter ändert die Kernel-Env oder existiert nicht. Übrig ist
**Anhänge** (`ATTACHMENT_STORE_DIR` → lokaler `tigrisStore`, Readiness über
`/health` → `attachments.store`, geprüft von `Supervisor.confirmCapabilities`).
Semantisches Gedächtnis und Diagramme wurden aus dem Wizard entfernt, weil die
Shell sie nicht einschalten kann. Offen:

- **Semantisches Gedächtnis als echter Opt-in.** Darf nur mit Verdrahtung
  zurück in den Wizard: Gewichte-Download aus der Shell heraus (heute nur über
  die Admin-Route `POST /api/v1/admin/embedding-provider/local-model/fetch`,
  also mit Operator-Session), danach Selbst-Reaktivierung des Adapters,
  Neubewertung des Embedding-Gates und ein Readiness-Signal auf `/health`, das
  die Shell prüft — plus ein `supervisorKernelEnv`-Test, der das pinnt.
- **Diagramme** brauchen eine Owner-Entscheidung: gehosteter Renderer (ein
  neuer Datenabfluss der Diagramm-Quellen an einen Dienst außerhalb des
  Rechners) oder ein mitgelieferter Renderer (Kroki ist JVM-basiert und lässt
  sich nicht bündeln). Selbst dann fehlt Speicher: `@idaria/diagrams` baut
  einen eigenen S3-Client und nutzt den Kernel-Store nicht.
- **Office- und Diagramm-Plugin auf den Kernel-Store umstellen.** Beide bauen
  eigene S3-Clients aus ihrer Plugin-Config; mit dem Kernel-`tigrisStore`
  liefen `create_xlsx`/`create_docx` auch auf dem Desktop.
- **Ablauf für den lokalen Store.** S3-Buckets bekommen eine 90-Tage-Lifecycle-
  Regel, `filesystemObjectStore.ts` löscht nichts.
- **Schalter nach dem Setup ändern.** Es gibt keinen Einstellungs-Pfad; heute
  nur „Setup erneut ausführen“ nach einem Boot-Fehler.
- **Readiness sichtbar machen.** Die Prüfung schreibt heute nur eine Log-Zeile
  (`[boot] attachments: …`, im Boot-Log des Wizards sichtbar). Eine Warnung
  könnte zusätzlich in Tray oder Web-UI erscheinen.
- **Wer schreibt in den Store?** Der Web-Chat hat keinen Datei-Upload. Heute
  landen dort nur Dateien von Kanälen, die über den Kernel-Store persistieren
  (Teams mit `TEAMS_ATTACHMENT_STORAGE_ENABLED=true`).
- **Manuelle Prüfung auf paketierten Builds:** Wizard zeigt einen Schalter
  plus Hinweis; `setup.json` enthält `capabilities: { attachments }`; das Log
  zeigt `[boot] attachments: on, kept in the data folder on this computer`;
  `GET http://127.0.0.1:8769/health` liefert `attachments.store: filesystem`;
  `<Datenordner>/attachments` existiert mit 0700.

### Formeln in `create_xlsx` server-seitig auswerten (Option A, zurückgestellt)

Seit `@idaria/plugin-office` 0.1.4 schreibt `create_xlsx` Formeln ohne
gecachten Wert und setzt `fullCalcOnLoad`. Die Zahlen rechnet die Anwendung,
die die Datei öffnet (`security-architecture.md` §5a). Vorschauen ohne
Rechenwerk (Quick Look, Teams/Outlook, Excels Protected View) zeigen
Formelzellen deshalb leer, und ein ungespeichert hochgeladener Export landet
mit leeren Formelzellen im Dataset-Import. Option A wäre eine echte
server-seitige Auswertung, die den `<v>`-Wert selbst schreibt. Aufwand L,
bewusst zurückgestellt:

- **Engine nur MIT-lizenziert.** Geprüft (Stand 2026-09): `fast-formula-parser`
  (Sheet-Referenzen über `onCell`/`onRange`, rund 280 Funktionen, seit 2021
  ohne Pflege), `xlsx-calc` (braucht ein SheetJS-Workbook, Teilmenge der
  Funktionen), `@formulajs/formulajs` (nur Funktionen, kein Parser).
  `hot-formula-parser` kennt keine Sheets und scheidet für die
  Cross-Sheet-Pivots aus. **HyperFormula ist GPL/kommerziell und kommt nicht
  in Frage.**
- **Adapter exceljs → Engine**: Spaltenbuchstaben, Datums-Serials,
  `{row}`-Vorlagen und eine Regel für nicht unterstützte Funktionen (dann
  keinen `<v>` schreiben, sondern wie heute die Anwendung rechnen lassen).
- **Semantik-Treue**: Jede Abweichung zwischen Engine und Excel schriebe einen
  falschen `<v>` unter idarias Namen, also genau den Fehler, den 0.1.4
  beseitigt hat. Ohne Differenztests gegen echtes Excel nicht ausrollen.
- **Formel-Policy bleibt**: `formulaPolicy.ts` (nur Excels eigene Funktionen
  aus `formulaFunctions.ts`; kein `WEBSERVICE`, `IMPORTTEXT`/`IMPORTCSV`,
  `HYPERLINK`, DDE, keine Verweise auf andere Dateien) gilt unabhängig davon,
  wer rechnet.

**Funktionskatalog pflegen.** `formulaFunctions.ts` ist Microsofts Liste
„Excel functions (alphabetical)“ vom 2026-09-30, wörtlich übernommen. Was
Excel danach dazubekommt, lehnt `create_xlsx` ab, bis es jemand aufnimmt
(Fail-closed, so fielen `IMPORTTEXT`/`IMPORTCSV` auf). Vor dem Aufnehmen
prüfen, ob die Funktion nur über Zellen der Arbeitsmappe rechnet; greift sie
auf Netz, Dateien, Dienste oder andere Programme zu, gehört sie stattdessen
nach `EXTERNAL_FUNCTIONS`. Offen: Nackte, nicht aufgerufene Namen (LET-Namen
oder eine Funktion als Wert ohne `_xleta.`) prüft die Policy nur gegen die
Sperrliste. Sie ganz zu schließen bräuchte einen echten Formel-Parser mit
LET/LAMBDA-Gültigkeitsbereichen. Damit ließen sich auch Aufrufe über LET-Namen
(`f(A1)`) wieder erlauben, die heute abgelehnt werden.

**exceljs-Upgrade: Zeichenliste nachziehen.** `formulaText.ts` lehnt genau die
Zeichen ab, die exceljs 4.4 beim Schreiben verwirft (`utils.xmlEncode`:
C0-Steuerzeichen außer Tab/LF/CR, dazu DEL) oder die XML nicht trägt. Ändert
ein exceljs-Update den Encoder, muss die Liste mitziehen, sonst prüft die
Policy wieder einen anderen Text, als in der Datei landet. Der Test „stores
every formula it accepts exactly as it was checked“ in
`office-formulas.test.ts` fällt dann auf, aber nur für die Zeichen, die er
durchprobiert (alle C0-Zeichen, DEL, U+0085, ein Surrogat, U+FFFE).
Ebenso die Wert-Erkennung (`Value.getType` in `lib/doc/cell.js`): exceljs
liest jedes Objekt nach seiner Form (`formula`/`sharedFormula` → Formel samt
`result` als Cache, `{ text, hyperlink }` → Link), deshalb reicht
`renderXlsx` nur Text, Zahlen, Booleans, `null`, selbst erzeugte Dates und
neu gebaute `{ formula }` durch (`cellValueOf`, Header nur als Text). Liest
ein Update einen dieser Werte anders, etwa Text mit führendem `=` als Formel,
umgeht er die Policy. `office-cell-values.test.ts` prüft die abgelehnten
Objektformen und dass solcher Text Text bleibt.

### Answer-Verifier: offene Punkte nach den evidenzgebundenen Verdicts (2026-09-30)

- **Connector-Chip für `skipped` / `unavailable` — Produktentscheidung.** Teams
  und Telegram bekommen für diese Turns bewusst **kein** Badge; der Wire-Typ
  `SemanticAnswer.verifier` blieb unverändert, damit die Connector-Repos kein
  Release brauchen. Ein expliziter „nicht geprüft"- / „Prüfung nicht
  verfügbar"-Chip hieße: Union in `outgoing.ts` erweitern, `teamsCard.ts`
  (`verifierChip`) nachziehen, beide Connector-Repos releasen — und ein
  neutrales Badge auf jedem Small-Talk-Turn. Der Web-Chat zeigt beide Zustände
  bereits (`VerifierBadge`).
- **`CHECK`-Constraint auf `verifier_verdicts.status`.** Das Vokabular ist
  jetzt geschlossen (`approved`, `approved_with_disclaimer`, `blocked`,
  `skipped`, `unavailable`); eine Migration in der KG-neon-Serie könnte es
  festschreiben. Heute freie `TEXT`-Spalte ohne Leser im Repo.
- **Golden-Eval einmal beaufsichtigt laufen lassen.** `skipped.jsonl` (vorher
  `approve.jsonl`) erwartet jetzt `skipped`. Ein Sample, dessen Extraktion leer
  bleibt, landet nun in `skipped` statt still in `approved`; extrahiert das
  Modell neben einem geprüften Claim einen, den kein Checker nimmt, oder einen,
  der nicht wörtlich in der Antwort steht (Umschreibung, hineingezogenes
  Subjekt — `claims_not_in_answer`), landet ein `approved`-Eintrag jetzt in
  `approved_with_disclaimer`; eine am Token-Limit abgeschnittene oder
  schemawidrige Extraktion in `unavailable` — ein erster roter Lauf von
  `npm run eval:golden` ist zu untersuchen, nicht wegzuwinken.
- **Nicht gelistete Claims bleiben unsichtbar.** Der Verifier prüft, was das
  Extraktionsmodell auflistet. Lässt es unter dem Anfrage-Limit einen Claim
  weg, hinterlässt das keine Spur; `approved` heißt deshalb „keine bekannte
  Lücke", nicht „die Antwort enthält sonst nichts" (so auch in
  `docs/security-architecture.md` §7c). Denkbar: die starken Signale des
  Trigger-Routers (Beträge, Daten, Referenzen) deterministisch gegen die
  extrahierten Claims abgleichen und ein Signal ohne Claim als Lücke melden,
  oder ein Pflichtfeld im `record_claims`-Schema, in dem das Modell
  Vollständigkeit bestätigt. Heute beobachtet nur die Golden-Eval, ob das
  Modell die entscheidenden Claims findet.
- **Verifier-Aufzählung in der README-Feature-Tabelle.** Die Zeile
  „Answer verification" nennt nur `approved` / `approved_with_disclaimer` und
  „each answer"; beim nächsten Abgleich der README-Aussagen mit dem erzwungenen
  Verhalten auf `skipped` / `unavailable` erweitern — und sagen, dass nur
  `enforce` blockiert (auch im Stream), `shadow` nur beobachtet, und dass der
  Abo-CLI-Runtime und Routinen nicht verifiziert werden.
- **Verdict-Zustand im Server-Mirror — erledigt.** Der Chat-Mirror
  (`MessageSchema`, `routes/chatSessions.ts`) behält `Message.verifier` (ein
  Summary, das nicht ins Schema passt, fällt einzeln weg) und
  `verifierBlocked`.
- **Abdeckung nur im Log, nicht in `verifier_verdicts`.** Die Tabelle hat keine
  Spalte für nicht geprüfte (`not_checked`) oder gescheiterte
  (`check_failed`) Claims; beide zählen dort in `unverified_count`. Eine
  Kalibrierungs-Abfrage trennt „nicht geprüft" und „Check gescheitert" von
  „geprüft, nicht bestätigt" heute nur über die Logzeilen
  (`[verifier/pipeline] … not checked`, `[verifier/deterministic] FAIL`,
  `[verifier/judge] API FAIL`). Eine Migration mit eigenen Zählern wäre der
  saubere Weg; der Stream (`uncheckedCount`) hat die Zahl bereits.
- **Konfigurationslücken zählen als „geprüft, nicht bestätigt".** Ein Claim,
  den der `DeterministicChecker` mangels Odoo-/Graph-Reader oder bekanntem
  Feld nicht prüfen kann („no odoo reader configured", „no amount field for
  …"), trägt keine `cause`. Das Badge bleibt ehrlich (ohne bestätigten Claim
  `unverified`, nie grün), der Tooltip sagt aber „geprüft, keine bestätigt"
  statt „nicht geprüft", und neben einem bestätigten Claim stößt so ein Claim
  den Borderline-Resample an. Offen: solche Fälle als `not_checked` markieren.
- **Schemawidriger Eintrag kippt die ganze Extraktion.** Ein `record_claims`-
  Eintrag ohne Text, mit unbekanntem Typ oder unbekannter Quelle macht die
  Extraktion zu `unavailable`, auch wenn die übrigen Einträge lesbar wären —
  konservativ, weil sich ein unlesbarer Eintrag nicht als Claim im Verdict
  halten lässt. Häufen sich im Shadow-Betrieb die Logzeilen „… entries do not
  match the schema", die lesbaren Einträge prüfen und die unlesbaren als
  Abdeckungslücke zählen.
- **Resample bei gescheitertem Check neben bestätigtem Claim.** Ein Verdict mit
  einem bestätigten und einem `check_failed`-Claim gilt weiter als
  Borderline und kauft einen zweiten Orchestrator-Turn (#132), weil ein
  transienter Fehler beim zweiten Sample verschwinden kann. Seit dem
  Replay-Ledger führt ein Resample kein Tool erneut aus; bleibt die Abwägung
  gegen die Kosten des zweiten Turns.
- **Lange Antworten fensterweise extrahieren.** Der `ClaimExtractor` liest nur
  die ersten 6000 Zeichen (`EXTRACTION_WINDOW_CHARS`); jede längere Antwort
  trägt deshalb eine `coverage_gap` und ist höchstens `partial`, auch wenn
  jeder Claim im gelesenen Teil stimmt. ERP-Listen überschreiten das leicht.
  Fensterweise Extraktion (überlappende Fenster, Dubletten zusammenführen, ein
  LLM-Call je Fenster, bis die Claim-Liste voll ist) würde sie voll prüfbar
  machen; die Lücke bliebe nur für Text jenseits des letzten Fensters.
- **Verbatim-Guard und Markdown.** Der Guard (`verbatimSpan.ts`) toleriert
  Groß-/Kleinschreibung und Whitespace, aber keine Auszeichnung: zitiert das
  Modell „Die Gutschrift beträgt 2.000,00 €" aus einer Antwort mit
  `**2.000,00 €**`, ist das die Lücke `claims_not_in_answer` und die Antwort
  höchstens `partial` — ehrlich, aber womöglich häufig. Im Shadow-Betrieb die
  Logzeilen `[claim-extractor] … not_in_answer=` beobachten; ist Markdown die
  Hauptursache, Emphasis-Zeichen (`*`, `_`, Backtick) zwischen den Wörtern
  gezielt überspringen, statt den Guard allgemein zu lockern.
- ~~**Token-Budget der Extraktion an das Claim-Limit koppeln.**~~ Erledigt
  2026-10-08: `extractionTokenBudget(maxClaims)` = max(1024, 256 + 110 ×
  (maxClaims + 1)), Default 2566 bei `VERIFIER_MAX_CLAIMS` 20. Anlass: live
  riss ein Extraktions-Call bei ~10 Claims an den festen 1024 Tokens;
  gemessen (Haiku 4.5, strict, synthetisch) braucht eine Antwort mit ~20
  Claims 1063–1403 Ausgabe-Tokens. Kostet nur, wenn die Liste es braucht;
  dann einige Sekunden mehr Prüfzeit.
- **Claim-Wert nicht an den Claim-Text gebunden (älteres Limit).** Der
  `DeterministicChecker` vergleicht bei Beträgen und Summen den vom Modell
  gelieferten `claim.value` mit dem Odoo-Feld (`checkOdooAmount` ab
  `deterministicChecker.ts:194`, `checkOdooAggregate` ab :234; bei Daten
  `claim.value ?? claim.text`, :278), nie den Wert, den der zitierte Text
  nennt. Der Text ist dank Verbatim-Guard ein Stück der Antwort, der Wert
  aber die eigene Lesart des Modells: liest es „1.234,56 €" als 1000 und hält
  der Beleg 1000, ist der Claim `verified`, obwohl die Antwort etwas anderes
  sagt; umgekehrt kann ein Lesefehler einen richtigen Claim widerlegen.
  Zudem kürzt der Extractor einen String-Wert auf 200 Zeichen. Offen: Betrag
  und Datum deterministisch aus dem zitierten Text lesen und bei Abweichung
  vom Modellwert `not_checked` melden, statt dem Modellwert zu folgen.
- **Judge-Antwort wird großzügig gelesen (älteres Limit).** `parseVerdict`
  (`evidenceJudge.ts`) liest nur den ersten `record_verdict`-Call; ein
  zweiter mit anderem Urteil wird ignoriert. Eine am Token-Limit
  abgeschnittene Judge-Antwort (`finishReason: 'max_tokens'`) wird nicht
  verworfen, anders als beim Extractor. Erledigt ist die Zitatprüfung: die
  zitierte `evidence_node_id` muss eine Kennung sein, die der Request
  gedruckt hat (Security §7c). Offen: alle Calls lesen (widersprüchliche
  Urteile → `check_failed`) und eine abgeschnittene Antwort als
  `check_failed` werten.
- **Überlange Claims beobachten.** Ein Claim über `MAX_CLAIM_CHARS` (300
  Zeichen) wird nicht mehr gekürzt geprüft, sondern ist die Lücke
  `claims_too_long` — die Antwort ist dann höchstens `partial`. Das
  Tool-Schema verlangt 1-200 Zeichen, erzwungen wird es im Prompt nicht. Im
  Shadow-Betrieb die Logzeilen `[claim-extractor] … too_long=` beobachten;
  sind sie häufig, das Modell im System-Prompt ausdrücklich lange Aussagen in
  mehrere Claims teilen lassen, statt die Grenze anzuheben.
- **`verifierService.ts` über der 500-Zeilen-Grenze — erledigt.** Die reinen
  Helfer liegen jetzt in eigenen Modulen: Summary, Badge und Merge
  (`summarise`, `badgeFor`, `mergeBadges`, `mergeBorderlineVerdicts`,
  `withVerifier`) in `verifierVerdicts.ts`, die Trace-Extraktion
  (`extractToolsCalled` u. a.) in `verifierTraceEvidence.ts`.
  `verifierService.ts` exportiert `badgeFor`, `mergeBadges` und
  `mergeBorderlineVerdicts` weiter, weil Tests sie von dort importieren.

### Answer-Verifier: offene Punkte zum `enforce`-Gate (2026-10-01)

- **Correction-Retry im Stream — erledigt** (Replay-Ledger, §3), außer bei
  Canvas-Turns (Punkt „Canvas-Turns ohne Stream-Retry“ oben).
- **Zurückgehaltene Antwort wird trotzdem persistiert.** Der Orchestrator
  schreibt Session-Log, KG-Turn und ggf. die Auto-Promotion vor `done`; die
  zurückgehaltene Antwort landet so im Kontext späterer Turns, und ihre
  `autoPromotedMkId` wird nicht ausgeliefert (der Web-Chat bietet kein
  Verwerfen an). Mit Request-Ledger (Retry oder Resample möglich) ist die
  Persistenz schon bis nach dem Urteil zurückgestellt (Commit-on-Delivery,
  §3); dort nach dem #1094-Muster einen Marker statt der Antwort committen
  und die Promotion auslassen. Ohne Ledger (`VERIFIER_MAX_RETRIES=0` ohne
  Resample, Canvas-Stream) schreibt der Turn weiterhin vor dem Urteil.
- **Zurückgehaltener Turn zeigt nicht, welche Tools liefen.** Tool-Trace und
  Tool-Ergebnisse fallen mit der Antwort weg; der Web-Chat zeigt nur die
  Anzahl (`tools=N`). Hat ein Schreib-Tool committet, sollte die Notiz es nennen
  wie die Turn-Incomplete-Notiz (#1094) — `done.runTrace` trägt die Namen.
- **Keepalive für Public-API- und Canvas-Stream.** Bis zum Urteil gehen nur
  Lebenszeichen raus; `heartbeat` erzeugt nur die Kernel-Route. Ein Turn ohne
  Tool-Calls ist auf dem API-Key-Stream bis zum Urteil still — Integratoren mit
  kurzen Lese-Timeouts brechen ab. Ein Wrapper-Heartbeat während des Haltens
  wäre die Lösung (die README nennt das Verhalten).
- **Canvas: erster Paint erst nach dem Urteil.** In `enforce` hält der
  Composer das Skeleton bis zum Urteil (es ist Modell-Output); der Canvas
  bleibt bis dahin leer. Ein Platzhalter ohne Modelltext (etwa das
  deterministische Fallback-Skeleton) könnte live rausgehen, braucht aber
  eine eigene Revisionsfolge (Modell-Skeleton als Revision 1, Patches darauf)
  und einen lokalisierten „zurückgehalten“-Status für einen zurückgehaltenen
  Turn.
- **Mitausgelieferte Inhalte ungeprüft.** Das Urteil gilt `done.answer`;
  Tool-Output, Sub-Agent-Antworten, Surfaces und der Skeleton-Text gehen mit
  einem freigegebenen Turn raus, ohne selbst geprüft zu sein. Erfindet der
  Composer Zahlen im Skeleton, wäre ein Skeleton ohne Freitext in `enforce`
  (oder eine Prüfung seines Texts) der nächste Schritt.
- **Nachgestelltes `NO_REPLY` in Teams/Telegram.** Eine Antwort, die nur mit
  `NO_REPLY` endet, wird in `enforce` geprüft; hält der Verifier sie zurück,
  postet der Channel die Notiz statt zu schweigen. Falls das stört: die Form
  vor dem Verifier auf das strikte `NO_REPLY` normalisieren (Prosa verwerfen)
  — Produktentscheidung.
- **`onVerifierBlocked` nur bei Widerspruch.** Der Plan-Hook feuert für
  `blocked`; eine wegen `unavailable` zurückgehaltene Antwort erscheint im
  Plan nicht als abgelehnt.
- **Lange Antworten gehen nur mit Hinweis raus.** Eine Antwort über 6000
  Zeichen ist nie `approved` (Abdeckungslücke) und geht in `enforce` seit
  2026-10-08 mit dem Hinweis „ließ sich nicht automatisch bestätigen“ raus
  (vorher: zurückgehalten), ebenso jede mit einem Claim, den kein Checker
  nimmt. Die fensterweise Extraktion (Punkt oben) bleibt Voraussetzung für
  ein `approved` bei ERP-Listen.
- **Borderline-Resample in `enforce chat()`.** Ein Borderline-Verdict ist
  `approved_with_disclaimer` und geht mit Hinweis raus; der bezahlte Resample
  ändert daran nur etwas, wenn er auf `blocked` eskaliert (dann Retry oder
  Notiz). Kosten gegen Nutzen neu abwägen. Seit dem Replay-Ledger führt er
  kein Tool mehr erneut aus, und `verifier_resample_on_borderline=false`
  schaltet ihn ab.
- **Abo-CLI-Runtime und Routinen ohne Verifier.** `VERIFIER_MODE` wirkt weder
  auf `claude-cli`-Agenten (der `CliChatAgent` wird vor dem Wrapper
  zurückgegeben) noch auf Routinen (`runTurn` auf dem rohen Orchestrator).
- **Connector-Badge auf der Notiz.** Teams/Telegram zeigen an einer
  zurückgehaltenen Antwort das Badge ihres Verdicts (`failed`, `partial`) neben
  der Notiz. Produktentscheidung, ob es dort entfallen soll.
- **Karten-Ausnahme lässt Faktenantworten ungeprüft durch.**
  `releasesWithoutVerification` gibt jeden Turn mit `pendingUserChoice`,
  `pendingMcpInput`, `pendingSlotCard` oder `pendingOAuthConsent` ohne Urteil
  frei — auch die vollständige Antwort, an der ein Slot-Picker, ein
  Consent-Prompt (turnweit) oder eine Card-Router-Auswahlkarte hängt, samt
  Tool-Output, Surfaces und Canvas-Skeleton, ohne Badge. Die Ausnahme greift
  vor dem Privacy-Gate (`verifierGate`, in `VerifierService.chat` wie in
  `enforcedVerifiedStream`), also geht an einem solchen Turn auch eine von
  Privacy Shield gerenderte Antwort ungeprüft raus. Engere Regel zur
  Entscheidung: den Antworttext solcher Turns prüfen und die Karte nur
  mitliefern, wenn das Urteil die Antwort freigibt — oder nur Turns
  ausnehmen, die nichts als die Karte sind; eine gerenderte Antwort dabei
  zurückhalten wie ohne Karte. Die vier Ausnahmen sind derzeit
  so gesetzt; Security §7c beschreibt die Lücke.
- **`enforce` mit Privacy Shield v4 — Prosa geprüft, Werte als Systemdaten
  (erledigt 2026-10-15).** Der Verifier prüft die Prosa einer gerenderten
  Antwort über die Privacy-Sicht des Turns; die Zellwerte sind Systemdaten
  und gehen nie an ihn, ohne Prosa wird die Antwort als `system_data`
  freigegeben (Security §7c). Weiter zurückgehalten: ein gerenderter
  Tool-Fehler oder Anmelde-Prompt (`answerIsError`) und ein Provider ohne
  `prose`-Feld. Offen: Spaltenlabels und Rang-Header schreibt das Modell
  als Freitext in die Tabelle, ungeprüft; sie könnten maskiert mit der Prosa
  in die Wire-View. Ein Hinweis zu unbestätigter Prosa steht hinter der
  Tabelle, obwohl er nur die Prosa meint.
- **Zusammenführen mit der Privacy-Bindung der Verifier-Requests — erledigt.**
  `verifierGate` entscheidet für beide Modi und jeden Lauf: „nicht prüfen“
  wird in `enforce` zu `unavailable` / `privacy_shield` (zurückgehalten), nie
  zu einer Auslieferung ohne Urteil, und in `shadow` zu keinem Verdict;
  `mayVerifyAnswer` entfällt, `shadow` schickt keine gerenderte Antwort mehr
  an den Extraktor. Datenschutz-Absage und Screening-Quarantäne gehen in
  `enforce` als Server-Notizen ohne Urteil raus.

### KI-Kennzeichnung / Provenienz — offene Punkte (Epic #642)

Alles hier ist **nicht** umgesetzt. Vollständige Darstellung samt Codestellen:
[`ai-act-transparency.md`](ai-act-transparency.md).

- **C2PA für Bilder.** Im Baum existiert keine C2PA-Implementierung. Für
  gerenderte Diagramme wäre das der naheliegende nächste Schritt; heute trägt das
  PNG einen eigenen `iTXt`-Chunk, keinen C2PA-Manifest.
- **`.xlsx` gröber als `.docx`.** exceljs bietet keine verlässlichen
  benutzerdefinierten OOXML-Properties, deshalb fehlt der strukturierte
  `AIGenerated`-Flag. Ein Parser muss dort den Freitext der `category` auswerten.
  Behebbar nur durch Wechsel des Renderers oder Nachbearbeitung des ZIP.
- **Zwei Provenienz-Vokabulare.** Office und PNG benutzen `AIGenerated` /
  `Generator` / `ProvenanceStandard`, der API-/MCP-Envelope `aiGenerated`. Beide
  dokumentiert, aber ein Konsument muss beide kennen.
- **Per-Kanal-Overrides greifen nur auf `teams`/`slack`/`telegram`.** `email`,
  `web` und die kind-losen Kanäle tragen keinen `channelKind` in den Turn. Die
  Lücke ist gemeldet (#648), aber nicht geschlossen — dafür müsste
  `orchestratorDispatcher.toChannelKind` mehr Kanäle auflösen.
- **Fließtext-Kanäle bleiben ohne maschinenlesbare Markierung.** Teams, Slack,
  Telegram, WhatsApp bieten keinen Slot, und für reinen Text existiert kein
  Standard, den ein Empfänger auswerten würde. Kein offener Task, sondern eine
  Grenze, die benannt bleiben muss.

### Phase 5 — Business-Entity-Sync (nächster sinnvoller Task)

Aktuell landen Entities nur im Graph, wenn sie in einem Turn auftauchen.
Für proaktive Cross-Domain-Queries fehlen stabile Stammdaten.

**Scope:**
- `services/odooSync.ts` — periodischer Scan (setInterval mit Jitter)
  für `hr.employee` (ohne Red-Lines), `hr.department`, `res.partner`,
  `account.journal`, ggf. `project.project`
- `services/confluenceSync.ts` — Space-Crawl der Top-Level-Seiten +
  Ancestors-Graph
- Neue Edge-Typen: `BELONGS_TO` (employee → department), `RELATED_TO`
  (page → page via parent)
- `knowledgeGraphTool` erweitern um `traverse` / `path` Queries

### Phase 7 — Graph-Persistenz (optional, wenn Restarts oft)

In-Memory funktioniert solange Backfill aus Disk schnell bleibt (aktuell
<1s für 15 Turns). Ab ~10k Turns wird das nerven. Optionen:

- **Kùzu embedded** — Single-File Graph-DB, Node-Binding, Cypher-ähnlich,
  passt zu Fly-Volumes. Kein Sidecar.
- **FalkorDB** — Redis-basiert, separater Fly-Container. Wenn Graphiti
  irgendwann kommt.
- **Graphiti-Sidecar (Python)** — wenn LLM-basierte Entity-Extraction
  gewollt. Temporal-Graph-Modell, aber zusätzlicher Service.

Interface (`KnowledgeGraph`) ist bereits so geschnitten, dass ein
Swap-Out trivial ist. `InMemoryKnowledgeGraph` implementiert es, jede
Alternative muss dieselben Methoden erfüllen.

### Phase 8 — Eval-Harness

Ziel: Regression-Schutz für Agent-Qualität (nicht nur Code). Fixe
Test-Prompts, Golden-Antworten pro Domain, Diff-Report. Könnte als
`scripts/eval.ts` starten. Ohne das kann man kein Skill-Tuning
verteidigen.

### Phase 9 — Proper Auth für Dev-Endpoints — ✅ erledigt (#669, #1350)

Erledigt durch #669: Statt eines `DEV_TOKEN` laufen alle `/api/dev/*`-Routen
hinter dem `/api`-Session-Gate (Operator-Login). `DEV_ENDPOINTS_LOOPBACK_ONLY=true`
bindet seit #1350 das ganze `/api/dev`-Präfix an Loopback, auch die
Plugin-Route `/api/dev/memory`. Die Flag bleibt Dev-Scaffolding und auf
deployten Umgebungen aus. Unter `NODE_ENV=production` ist das Präfix seit
#2275 (ADR-0260) immer Loopback-only. Siehe `docs/security-architecture.md`.

### Phase 10 — Ollama-basierte Entity-Extraction aus Prose

Aktuell erfassen wir nur IDs aus Tool-Responses. "Wie geht's Müller?"
ohne Tool-Call hat keine ID → keine Graph-Verknüpfung. Lösung: nach
jedem Turn ein lokales LLM (Ollama) den Assistant-Answer parsen lassen
auf Entity-Mentions und gegen den bestehenden Graph matchen. Low-
confidence-Kanten mit Flag speichern, UI zeigt sie anders an.

### Phase 11 — Diagramm-Rendering auf Fly deployen

Feature ist lokal fertig (2026-04-19, siehe CHANGELOG für Architektur-Zusammenfassung). Offen:

Platzhalter unten: `<middleware-app>`, `<kroki-app>`, `<kroki-mermaid-app>` sind die
Fly-App-Namen der eigenen Installation — vor dem Ausführen durch die echten
Werte ersetzen.

1. Zwei Fly-Apps `<kroki-app>` + `<kroki-mermaid-app>` mit flycast-only Services (keine öffentlichen IPs). Dockerfile/fly-toml vorbereiten, z.B. unter `kroki/`.
2. Tigris-Bucket über `fly storage create -a <middleware-app>`, dann einmalig `PutBucketLifecycleConfigurationCommand` mit 90-Tage-Expiration.
3. Fly-Secrets setzen: `DIAGRAM_URL_SECRET`, `KROKI_BASE_URL=http://<kroki-app>.flycast:8000`, `DIAGRAM_PUBLIC_BASE_URL=https://<middleware-app>.fly.dev`.
4. Smoke-Probe in Teams: "Flow A→B→C als Mermaid" → Card mit PNG.

Lokale Reproduktion via `docker compose` mit Storage- und Diagrams-Overlay, dann im Chat ein Diagramm anfordern (die früheren `smoke:*`-Skripte sind gitignored und wurden mit #1988 aus `package.json` entfernt).

### Phase 12 — tenantId im TurnContext

Diagramm-Cache-Keys nutzen aktuell `config.GRAPH_TENANT_ID` (statisch `byte5`).
Sobald wir mehrere Teams-Tenants bedienen, muss `tenantId` aus der Teams-Activity
in `TurnContextValue` fließen — analog `turnId`. `DiagramService` liest dann
`turnContext.currentTenantId()` statt `config.GRAPH_TENANT_ID`.

### Phase 13 — Cross-Channel Conversation Memory

Durable, user-scoped Conversation-Memory über Channel-Grenzen hinweg.
Treiber: idaria-ui-Orchestrator deklariert `requires:
crossChannelConversationMemory@1`. Use-Case ist die "S-Bahn → Büro"-
Continuity (Telegram unterwegs → Desktop-App im Büro nahtlos weiter).

Spec liegt als RFC unter [docs/cross-channel-memory.md](cross-channel-memory.md).
Kurzfassung:

- Zwei neue Capabilities: `platformIdentity@1` (ChannelUserRef → stabile
  userId) und `crossChannelConversationMemory@1` (append-only durable
  Conversation-Log pro userId, channel-agnostisch). Service-Registry-Keys
  sind bare names (`platformIdentity`, `crossChannelConversationMemory`),
  Capability-Refs mit `@major` nur im Manifest.
- Vier Plugins als Provider, je Neon + Inmemory-Sibling pro Capability;
  Mutual-Exclusion pro Capability — Operator wählt Neon für Prod,
  Inmemory für CI / Smoke / Local-Dev. Pattern analog
  `harness-knowledge-graph-neon` / `-inmemory`. Inmemory-Sibling ist
  explizit nur Single-Process; Multi-Pod-Setups erfordern Neon.
- Identity-Modell v1: Auto-Merge bei E-Mail-Gleichheit ist **opt-in pro
  Tenant** (`pi_auto_merge_on_email`, default `false`) und greift nur
  bei `email_verified=true`. Race-Sicherheit per `UNIQUE`-Index +
  `INSERT ... ON CONFLICT`. Shared-Mailbox, Recycled-Email und
  Email-Rename sind als Edge-Cases im RFC dokumentiert.
- Backward-compat: `ConversationHistoryStore` aus `harness-channel-sdk`
  bleibt unverändert. Neuer `DurableConversationHistoryStore`-Adapter
  fungiert als Bridge zur Capability; Channel-Plugins opten pro PR ein.
  Fehlt die Capability (CI / Dev), fällt der Adapter auf das bisherige
  `InMemoryConversationHistoryStore`-Verhalten zurück. Type-Bridge
  zwischen den zwei `ConversationTurn`-Shapes im SDK ist in §7.2 des
  RFC spezifiziert.
- `TurnContextValue` bekommt drei additive optionale Felder
  (`tenantId?`, `originatorUserRef?`, `originatorUserId?`) — landet in
  PR 4 zusammen mit dem Adapter und absorbiert die `tenantId`-Arbeit
  aus Phase 12.
- Persistenz raw, Egress-Redaction unverändert; optionaler
  Pre-Persist-Redaction-Hook pro Tenant (`ccm_redact_on_persist`).
  Lese-Default schließt Rows mit `redaction_state='pending'` aus.
  Privileged-Reads (`includeRaw=true`) sind admin-only und werden in
  einer eigenen `ccm_audit_events`-Tabelle persistiert — nicht über
  `ctx.notifications` (Cross-Channel-User-Fan-out, falsche Surface).
- Capacity: TTL 90 Tage (konfigurierbar), Per-User-Count-Cap 10000
  Turns, zusätzlich Per-User-Byte-Cap (~50 MB), `ccm-gc`-Cron mit drei
  Passes (TTL → count → bytes). Outbox-Tabelle plus separater
  `ccm-outbox`-Job für Late-Delivery bei transienten Schreibfehlern.
  Kein Score-Decay / Tier-Rotation — chronologisch, v2-Pfad offen.
- Observability: PluginContext hat heute kein Metrics-API; CCM betreibt
  einen plugin-internen Counter-Registry und exponiert `/ccm/metrics`.
  Wenn `ctx.metrics` kommt, migriert die Surface.

PR-Sequenz (additiv gegen `main`, **source-mergeable**; Deployment
gekettet, weil `requires` beim Boot enforced wird): docs-RFC (diese PR)
→ `platformIdentity@1`-Provider → `ccm@1`-Provider → Adapter im SDK
(plus `TurnContextValue`-Extension) → vier Per-Channel-Opt-in-PRs →
idaria-ui-Orchestrator-Consumer. Details + per-PR-Doc-Pflichten in §15
des RFC.

### Phase 14 — Admin-UI für Dataset-Upload/Schema/Delete (#430 Follow-up) — **erledigt (#532)**

Der #430-Scope (CSV-Import + `query_dataset`-Tool, siehe §3 und §7) deckte
absichtlich **keine** Admin-UI ab — Upload/Schema-Browse/Delete blieb
API-only (`POST/GET/DELETE /api/v1/datasets*`, siehe §3). #430's eigene
Triage-Acceptance-Criteria verlangen aber genau diese UI; das
Folge-Issue #532 hat sie nachgezogen.

Geliefert, überwiegend `web-ui`-seitig; an der REST-Surface aus §3 gab es
EINE additive Änderung: `GET /api/v1/datasets` paginiert jetzt
(`limit`/`offset`, Response `{ items, totalMatched }`, getragen von
`listDatasets.offset` + optionalem `countDatasets` im plugin-api-Interface,
Minor-Bump auf 1.7.0) — ohne sie waren Datasets jenseits des 50er-Caps im
Admin-UI unsichtbar UND unlöschbar:

- `web-ui/app/admin/datasets/page.tsx` — Upload (Datei + optionaler Name),
  Liste, aufklappbares Detail mit Schema-Tabelle und Zeilen-Vorschau,
  Delete mit Bestätigung.
- Der Client (`web-ui/app/_lib/api.ts`) spiegelt `DatasetSummary` /
  `DatasetColumnSchema` / den unaggregierten Zweig von
  `DatasetQueryResult`, weil `web-ui` nicht gegen den
  middleware-Workspace baut.
- Die Zeilen-Vorschau paginiert **server-seitig** über `limit`/`offset`
  (25 pro Seite, Server clamped auf [1, 200]). Ein Datensatz fasst bis zu
  `MAX_DATASET_ROWS` (50 000) Zeilen — genau der Fall, gegen den
  `queryDatasetRows` existiert.
- Nach einem Import werden `privacyScan.scannedCells` /
  `maskedCells` und eine etwaige Zell-Truncation angezeigt: der Scan läuft
  auf diesem Pfad genauso wie beim Chat-Attachment-Auto-Ingest, und das
  soll sichtbar sein statt geglaubt werden zu müssen.
- ACL unverändert owner-only: die Seite zeigt ausschließlich Datensätze
  des eingeloggten Kontos, nicht die der Instanz.

### Offen — Was `agents.privacy_profile = 'strict'` bedeuten soll (#978-Follow-up)

Stand #978: Die Spalte ist **reserviert, nicht wirksam**. Sie wird
persistiert, von der Operator-API gemeldet und im UI angezeigt, aber kein
Runtime-Pfad liest sie. `AgentRuntimeConfig` hat kein Posture-Feld, und nichts
verzweigt auf `'strict'`. Eine Änderung ist seit #978 ein Metadaten-`update` in
`applyDiff.ts` und kein `rebuild` mehr. Die Migration `0061` schreibt den
Status als Kommentar an die Spalte. Im UI gibt es keinen Toggle mehr, der Wert
steht mit „(nicht wirksam)“ in der Zusammenfassung.

Bevor `strict` etwas erzwingt, muss eine Produktentscheidung fallen. Die
Optionen aus dem Issue:

- **Privacy Guard erzwingen**, unabhängig von der installationsweiten
  Einstellung. Heute ist `deps.privacyGuard` ein spät gebundener
  `privacy.redact@1`-Lookup und plattformweit.
- **Strengere Intern-Policy** (`packages/harness-orchestrator/src/privacyInternPolicy.ts`),
  heute ebenfalls plattformweit.
- **Engerer Memory-Scope** für das Agent.

Randbedingungen für jede Variante:

- Sub-Agent-Aufrufe reichen das Handle über `turnContext.privacyHandle` weiter
  (`localSubAgent.ts`, `toolDispatchService.ts`). Eine Posture pro Agent muss
  diese Grenze überleben, sonst gilt `strict` nur für den äußersten Turn.
- Der Onboarding-Seed legt den Fallback-Agent mit `'strict'` an
  (`registry/onboarding.ts`). Sobald `strict` etwas erzwingt, ist Masking für
  den produktiven Fallback-Agent **ohne Operator-Aktion** an. Das braucht
  entweder einen Daten-Backfill oder eine bewusste Release-Notiz.
- Wird `strict` wirksam, muss `privacy_profile` in `runtimeChangeReasons`
  zurück (sonst greift die Änderung erst nach dem nächsten Neustart), und die
  UI bekommt ihren Toggle wieder.

### Pairing: `auth.mode: 'none'` bei leerer Provider-Liste (#293 follow-up)

`PairingAuth` (`middleware/src/pairing/discovery.ts`) definiert `none` als
„Host nimmt unauthentifizierte Verbindungen an". Das trifft auf keinen Host zu:
der Canvas-WebSocket authentifiziert jedes Upgrade (security-architecture §10d).
Trotzdem melden der Middleware-Deskriptor (`buildPairingDescriptor`), die
mDNS-Ankündigung und `web-ui/app/pairing-discovery/route.ts` `none`, sobald die
Provider-Liste leer ist — die Middleware auch ohne Postgres, wo `/api/v1/auth/*`
mit 503 antwortet. Die web-ui-Route tut das seit dem 503-Fix nur noch für eine
tatsächlich leer gelieferte Liste; eine unlesbare beantwortet sie mit 503. Kein
Auth-Bypass, aber der Client versucht es ohne Login und scheitert am 401.
Offen: mit dem Canvas-Client festlegen, wie „kein Login möglich" gemeldet wird,
und dann alle drei Erzeuger gemeinsam umstellen, damit jeder Weg dieselbe
Antwort gibt.

---

- **W00-Folgepunkte (2026-11-26):** (1) ~~CLI-Agents leeren keine Attachment-Sinks~~ — erledigt
  mit #2303 (2026-11-27). (2) Per-User-MCP-Connect
  für Kanal-User ohne idaria-Login braucht einen kanalseitigen Flow (ADR-0175). (3) ~~Teams: Uploads
  einer Nachricht, die die Themenwechsel-Karte auslöst~~ — erledigt mit #2304
  (`PendingTopicDecision.storedAttachments`, idaria-channel-teams Unreleased).

## 14. Commands (vom `middleware/`-Dir aus)

```bash
npm install                   # einmalig
npm run dev                   # tsx watch src/index.ts
npm run typecheck             # tsc --noEmit
npm run lint                  # eslint src/
npm run lint:fix              # eslint --fix
npm run format                # prettier --write
npm test                      # Node --test mit tsx-Loader
npm run plugin-ui:css         # Plugin-UI-Stylesheet neu erzeugen (ADR 0066)
npm run plugin-ui:css:check   # Drift-Check, läuft im middleware-CI-Job
```

`npm run build` baut zuerst die Workspace-Pakete in Abhängigkeitsreihenfolge,
dann den Kernel und seine Non-TS-Assets (wie im `middleware`-CI-Job).
Ein frischer Checkout braucht diese `dist/`-Exports auch für Tests.

### Amp-Orbs (2026-11-10)

`.agents/setup` bereitet den Snapshot vor: Node aus der Root-`.nvmrc` für
den Kernel, Node 24.22.2 für Desktop-Checks, npm-Abhängigkeiten beider
Lockfiles (das Operator-UI liegt seit ADR 0364 in `byte5ai/idaria-admin`) mit Dev-/Optional-Paketen, den vollständigen Middleware-/Workspace-Build,
native SQLite-/Sharp-Probes sowie Docker Compose und Buildx. Installationen
nutzen auf beiden Node-Versionen das mit Node 22 gelieferte npm, damit Desktop-
Install-Skripte nicht von neueren npm-Approval-Defaults übersprungen werden.
Downloads der Node-Archive werden per SHA-256
geprüft. Fehlende ENV-Dateien werden aus den Vorlagen kopiert; existierende
Dateien bleiben unverändert. Keine Logins oder produktiven Secrets im Setup.
Modelle und optionale Python-/GPU-Sidecars werden nicht vorab heruntergeladen.

Der systemd-eigene Docker-Daemon läuft automatisch. Der Container
`idaria-orb-postgres` (`pgvector/pgvector:pg16`) veröffentlicht Port 5432
**nur an `127.0.0.1`**. `idaria` ist die App-Datenbank, `idaria_test` die
Wegwerf-Testdatenbank; beide haben die `vector`-Extension. Benutzer und
Passwort sind die öffentlichen lokalen Vorlagenwerte `idaria` — niemals für
Produktion verwenden. `fsync`, `synchronous_commit` und `full_page_writes`
sind für Wegwerfdaten abgeschaltet. `.agents/resume` startet Docker und
den vorhandenen Container, prüft seine Bereitschaft und stellt die Shell-
Aktivierung wieder her, ohne Installationen.

**Snapshot-Grenze:** Amp verwirft Setup-Änderungen an Shell-Profilen und behält
nur hinzugefügte PATH-Verzeichnisse. `.agents/setup` deklariert deshalb Node 22
als direkten PATH-Eintrag für den Snapshot. Den Hook für den vorbereiteten
Selektor `~/.config/idaria/orb-env.sh` registriert erst `.agents/resume` nach
Aktivierung und bei jedem Wake erneut (idempotent). Nur während Setup einen
`source`-Eintrag anzulegen reicht nicht: Dann startete ein frischer Orb trotz
installierter Node-22-/24-Binaries mit Node 26. `.agents/resume.test.mjs`
prüft die durch Profile-Reset und Resume laufende Aktivierung im CI-Job
`middleware`, inklusive Wiederholung und erhaltener Profileinträge.

Der Hook in `~/.bash_profile` wählt in neuen Login-Shells die
Toolchain anhand des Git-Roots (auch in verlinkten Worktrees): unter
`desktop/` Node 24, sonst Node 22. Wer aus dem Root `npm --prefix desktop`
aufruft, muss Node 24 explizit im PATH setzen; die Auswahl erfolgt beim
Shell-Start, nicht nach jedem Verzeichniswechsel.

Die Test-DSNs **nicht global exportieren** und `DATABASE_URL` nicht auf die
Testdatenbank setzen: `npm test` würde PG-Suites parallel aktivieren, während
die CI sie bewusst seriell und getrennt ausführt. Für den PG-Lauf aus
`middleware/`:

```bash
GRAPH_PG_TEST_URL=postgresql://idaria:idaria@127.0.0.1:5432/idaria_test \
MEMORY_PG_TEST_URL=postgresql://idaria:idaria@127.0.0.1:5432/idaria_test \
npm run test:pg
```

`test:pg` ist der einzige CI-Schritt mit Test-DSN und läuft nur über
`test/**/*.pg.test.ts`. Ein Postgres-Fall in einer Datei ohne `.pg` läuft deshalb
nirgends (in `npm test` überspringt er sich). `npm run test:pg:names` (CI-Schritt,
#2179) bricht ab, wenn eine Testdatei `test/_helpers/pgTestDb.ts` direkt oder über
einen Helfer erreicht, ohne `.pg.test.ts` zu heißen. Gemischte Suiten werden
geteilt (`foo.test.ts` + `foo.pg.test.ts`, gemeinsamer Code in einem Nicht-Test-Modul).
Neue Postgres-Tests heben `PG_TEST_FLOOR` in `.github/workflows/ci.yml` auf den
gemessenen `ran=`-Wert, den der Job `middleware` als Summe der Postgres-Shards ausgibt
(ADR 0375). Regel: `middleware/test/README.md`.

App-Server werden nicht automatisch gestartet. Bei Bedarf über
`amp orb service start … --portal` betreiben, nicht per `nohup`/`&`.
Portal-Manifeste unter `.amp/portals/` sind ignoriert.
Neue Orbs nutzen dieses Setup erst nach Aufnahme auf den Projekt-Base-Branch;
ein lokaler Feature-Commit allein aktualisiert keinen Snapshot.

### Aktuell laufende Background-Tasks

- `bmp0cq4cz` — Middleware-Dev (`tsx watch src/index.ts`)
- `b837rubug` — Next.js-Dev-UI

Beide überleben den Session-Clear nicht automatisch. Bei neuem Chat ggf.
neu starten.

---

## 15. Git-Status (Repo ist **keine** Git-Repo!)

`/Users/johndoe/sources/odoo-bot/` ist laut CLAUDE-Env-Info **kein
Git-Repository**. Keine Commits, kein Branch-Management nötig. Änderungen
werden direkt auf Files gemacht. Das ist bewusst und für die gesamte
Session so — nicht versuchen zu committen.

---

## 16. byte5s eigene Instanz (Azure)

byte5s eigene Instanz ist `idaria.byte5.net` auf Azure (API `api.idaria.byte5.net`). Sie
läuft mit den veröffentlichten Release-Images und wird über Admin → Update aktualisiert
([ADR-0363](adr/0363-byte5s-own-instance-runs-released-images-on-azure.md)). Die frühere
Fly-Instanz (`odoo-bot-*`) ist seit dem 2026-11-30 abgeschaltet; ihr Deploy-Skript
`scripts/fly-deploy.sh` wurde entfernt. Fly als Deploy-Ziel des Produkts (`fly/deploy.sh`,
Fly-Engine des Updaters) ist davon nicht betroffen, siehe [`deployment.md`](deployment.md).

---

## 17. Für den ersten Prompt im neuen Chat

Gute Einstiegs-Prompts, geordnet nach erwartetem Gewinn:

**Klein & konkret:**
- "Schau dir `services/localSubAgent.ts` an und schreib einen Mock-SDK-
  Test, der den Tool-Loop auf Happy-Path + Error-Path abdeckt."
- "Füge dem `knowledgeGraphTool` einen Query-Typ `entity_neighbors` hinzu,
  der alle Turns + benachbarten Entities eines Entity-IDs zurückgibt."
- "Das HR-Skill hat im 'Query Pattern'-Abschnitt noch bash/curl-Beispiele.
  Schreib den Abschnitt so um, dass er das `odoo_execute`-Tool direkt
  referenziert statt HTTP."

**Mittel:**
- "Beginn Phase 5: implementier `services/odooSync.ts`, das alle 30min
  `hr.employee` und `hr.department` in den Graph syncet. Füge einen
  Test dazu und verdrahte in `index.ts`."
- "Baue ein `scripts/eval.ts`, das eine Liste fixer Prompts gegen die
  laufende Middleware fährt und Antworten + Tool-Counts + Dauer
  protokolliert. Erstmal nur aufzeichnen, kein Diff noch."

**Groß:**
- "Evaluiere, ob wir `InMemoryKnowledgeGraph` auf Kùzu-embedded migrieren
  sollten. Schau die aktuelle Interface-Surface in `knowledgeGraph.ts`
  an, recherchier den Kùzu-Node-Client, schreib einen Prototyp-Adapter.
  Tests sollen identisch grün bleiben."

### Grundsätzliche Arbeitsweise

- User ist Senior-Dev, architektur-first, knappe Tech-Sprache bevorzugt.
- Tools vor Prosa: `lint:fix` + `typecheck` + `test` nach jeder Änderung.
- Keine Auto-Deploys, keine Eingriffe an der Hauptinstanz ohne explizite Ansage.
- Memory-System ist Projekt-kritisch — Änderungen am Session-Transkript-
  Format brauchen Parser-Update im selben Commit.
- Red-Lines sind heilig — nie abschwächen, nur durch explizite User-
  Entscheidung.

### Wenn du unsicher bist

- `.env.example` ist aktuell, liest sich wie Spec.
- `package.json`-Scripts zeigen alles was supported ist.
- Alle 63 Tests in einem Lauf geben eine schnelle "funktioniert noch
  alles"-Antwort.
- Die Dev-UI unter `http://localhost:3000` ist der schnellste Weg, Agent-
  Verhalten interaktiv zu testen — sie streamt Tool-Calls live.

## Channel-Directory: aufgelöste Namen + Mitglieder (2026-08-24)

Der Channel-Directory-Contract (`@idaria/channel-sdk` 0.2.0,
`ChannelKeyEntry`) trägt zwei optionale Felder: `members` (gecappte
Display-Namen, vom Channel-Plugin aufgelöst — Teams macht das via
Microsoft Graph) und `memberCount` (ungecappte Gesamtzahl). Der Kernel
reicht beide durch `ChannelDirectoryRegistry.listAll()` →
`GET /api/v1/operator/channels` (`members` / `member_count`) und cappt
dabei hart (max. 16 Namen à 120 Zeichen, negative Counts verworfen) —
Plugins sind untrusted. Das Channels-Dashboard (web-ui, auch eingebettet
in `/operator/agents`) rendert daraus eine "Mitglieder: …"-Zeile
(i18n-Keys `operatorChannels.membersLine` / `membersMore`).

Die eigentliche Graph-Auflösung (Group-Chat-Topic, Chat-/Team-Members,
Org-Name für den Catch-all) lebt im Plugin-Repo
`byte5ai/idaria-channel-teams` (`teamsGraphResolver.ts`) — nie awaited
im Render-Pfad, stale-while-revalidate ab `observe()`, degradiert ohne
Graph-App-Permissions lautlos auf die Bot-Framework-Labels. Benötigte
Application-Permissions (Admin-Consent im Tenant): `Chat.Read.All`,
`ChatMember.Read.All`, `TeamMember.Read.All`, `Organization.Read.All`.


## Agent Factory: Teams-Identity-Provisioning (W1a, 2026-08-26)

Epic #860, Wave W1a. Ein Agent bekommt per Operator-API eine eigene Microsoft-Teams-
Identität — Entra-App-Registration → Azure Bot → Teams-App-Package → Tenant-Katalog →
Team-Install — ohne dass die Middleware selbst je Graph/ARM spricht.

**Architektur (ein Choke-Point, ein Writer, eine State-Quelle):**

| Baustein | Datei | Rolle |
|---|---|---|
| Migration | `middleware/migrations/0049_agent_teams_identities.sql` | 1 Identity/Agent (PK `agent_id`), global unique `bot_slug`, State-CHECK (7 Werte), Evidence-Spalten, `team_id` als Resume-Ziel. KEINE Secret-Spalte. |
| Store | `middleware/src/platform/agentTeamsIdentityStore.ts` | Einziger Writer von `state`/`last_error`; exportiert DIE State-Union (`TEAMS_PROVISIONING_STATES`), die Runner+Router importieren. Query-Fehler surfacen (kein stilles `pending`). |
| Accessor | `middleware/src/platform/teamsProvisionerService.ts` | Einzige `serviceRegistry.get('teamsProvisioner')`-Stelle (KERNEL_SERVICE_CALLER), gespiegelter Connector-Contract v0.3.1 (inkl. `getCatalogApp`), Duck-typed Error-Guards, Secret-Stripping, SingleTenant-Guard, `buildTeamsBotMessagingEndpoint()` → `https://<base>/api/teams/<botSlug>/messages`. |
| Job-Runner | `middleware/src/services/teamsProvisioningJob.ts` | Async in-process, idempotenter Resume ab persistiertem State, bounded Retries (Throttle-Hint ≤ `maxRetryDelayMs`), ConsentMissing→`failed`+Scopes, ArmNotConfigured→bleibt `app_registered`+actionable `last_error`; Team-Konflikt-Enqueue wird `rejected`, nie fremdes Ergebnis. `asBackgroundJob()` (Registry-Lifecycle, start() re-armt nach stop()). |
| Package-Assets | `middleware/src/services/teamsAppPackageAssets.ts` | Liest `appPackage/{manifest.json.template,color.png,outline.png}` aus dem installierten channel-teams-Package, füllt Platzhalter template-getrieben, deterministische Teams-App-GUID pro Agent (Katalog-Idempotenz). |
| Endpoints | `middleware/src/routes/operatorAgents.ts` | `POST/GET /api/v1/operator/agents/:slug/teams-identity` — 202-async, `{ ok: true }`-Envelope, camelCase `teams_bot`-Projektion (paste-ready für `teams_bots[]`), 503/404/400/409-Reihenfolge korrekt, ehrliches `running`, Enqueue-Fehler landen in `last_error`. |
| Boot-Wiring | `middleware/src/index.ts` (nach graphPool-Resolution) | Registriert `agentTeamsIdentityStore` + `teamsProvisioningJobRunner`, bindet `TEAMS_PUBLIC_BASE_URL ?? PUBLIC_BASE_URL` in den URL-Builder, `backgroundJobRegistry`, Resume offener Jobs (`listResumable`, nur mit `team_id`, `failed` bleibt geparkt). |

**Secret-Custody:** Das Bot-Passwort verlässt den M365-Connector NIE — dessen Vault hält
es unter `teams_bot_password:<appId>`; die Status-Projektion leitet den Ref
deterministisch aus `app_id` ab (nichts wird gespeichert, nichts geloggt).

**Deploy-Voraussetzungen:** Connector-Plugin `@idaria/integration-microsoft365` ≥ 0.3.1
(publiziert `teamsProvisioner@1`), channel-teams-Package mit `appPackage/` (W0a) für den
Package-Schritt, Postgres (`DATABASE_URL`). Fehlt der Connector: Jobs bleiben
retryable-pending, POST antwortet 503 `teams_provisioner_unavailable`.

**Out of scope / Follow-ups:** Automatischer Sync der fertigen Identity in die
channel-teams-Plugin-Config (`teams_bots[]`) ist dokumentierter Follow-up; Extraktion der
Teams-Identity-Routen aus `operatorAgents.ts` (Datei > 800 Zeilen) bei nächster Gelegenheit.

**Tests:** `test/teamsProvisioningJob.test.ts` (24), `test/teamsProvisionerService.test.ts`
(22), `test/operatorAgentsRouter.test.ts` (42), `test/agentTeamsIdentityStore.pg.test.ts`
(9, gegen echtes Postgres, wendet Migration 0049 doppelt an), `coreMigrations.pg.test.ts`
(Double-Apply aller 49 Files).

## Chat-Kontext-Memory-ACL (W5, #860 / #870, 2026-08-27)

**Das Problem.** Agent-Memory war pro AGENT isoliert (`ScopedMemoryStore` über
`['core', 'orchestrator:<slug>:*']`), nicht pro CHAT-KONTEXT. Was ein Agent in Teams-Team A
lernte, landete im agent-globalen Baum und war im nächsten Turn in Team B zitierbar. W5
partitioniert diesen Baum nach Chat-Kontext.

### Scope-Grammatik

`ScopedMemoryStore` versteht drei neue Tokens plus einen Modifier. Physische Wurzeln kommen
ausschliesslich aus `contextTierRoot(agentSlug, axis, ctxKey)` — eine zweite Schreibweise
wäre eine Partition, die der kompilierte Scope nicht gewährt:

| Token | matcht |
|---|---|
| `team:<ctxKey>:*` | `/memories/contexts/<slug>/team/<ctxKey>/…` |
| `channel:<ctxKey>:*` | `/memories/contexts/<slug>/channel/<ctxKey>/…` |
| `user:<ctxKey>:*` | `/memories/contexts/<slug>/user/<ctxKey>/…` |
| `ro:<pattern>` | Access-Modifier: read/list/exists ja, write/delete/rename → `MemoryScopeViolation` |

`/memories/contexts/` ist ein **neues Top-Level-Segment**, nicht ein Unterbaum von
`/memories/orchestrators/`. Das ist das strukturelle Kollisionsfreiheits-Argument:
`orchestrator:<slug>:*` matcht ausschliesslich den Agent-Baum, also erreicht kein Alt-Scope
einen Kontextbaum und kein Kontext-Scope den Agent-Baum. **Nicht "aufräumen".**

`ro:` ist ein **Veto**, kein schwaches Grant: matcht ein `ro:`-Pattern den Pfad, wird der
Write abgelehnt, auch wenn ein zweites Pattern ihn gewähren würde. Sonst re-öffnet jedes
überlappende Pattern still das Tier, das `ro:` quarantänisieren soll.

`/memories/core/audit/` ist für **jeden** Agent unbeschreibbar (Deny-Prefix vor jeder
positiven Prüfung). Dort liegt das Promote-Audit-Log; `core` ist ein Read/Write-Grant, das
jeder Agent hält, also könnte ein Agent ohne diesen Ausschnitt das Protokoll dessen
überschreiben, was ein Operator mit seinem Memory gemacht hat.
Seit #1827 gilt das auch für Eltern-Pfade: `delete` und die Quelle von `rename` werden
abgelehnt, wenn der Pfad das Audit-Log enthält (`/memories/core`, `/memories`), denn die
Stores nehmen bei Verzeichnissen alle Nachfahren mit. Geprüft wird der kanonische Pfad
(doppelte und abschliessende Slashes zusammengefasst), wie ihn der Store auflöst.
Außerdem steht `/memories/_rules/` auf der Deny-Liste: `core` gewährt `_*`, und eine
Regel-Datei wirkt für alle Agents und Accounts. Wie Regeln künftig gepflegt werden (Admin-Seite, Regeln pro
Agent/Account), ist offen (§13).
Ebenso `/memories/sessions/` und `/memories/chat-sessions/` (#2216): die Transkripte aller
Agents liegen in einem flachen Baum, und `delete /memories/sessions` aus einem kontextfreien
Turn hätte sie alle gelöscht. Geschrieben werden sie nur vom Kernel: `SessionLogger` und
`ChatSessionStore` bekommen in `buildOrchestratorForAgent` den ungescopten Store.

### Kontext-Key

`memoryContextKey(channelType, nativeId)` (`harness-channel-sdk/src/scopeId.ts`) ist der
**einzige** Sanitizer: `${channelType}~${safeKey(nativeId)}`. Jeder `<ctxKey>` in der
Grammatik, jeder physische Pfad, jeder Purge-Selector und die Promote-Route gehen da durch.
Ein Ad-hoc-`replace(/[^a-z0-9]/g,'-')` irgendwo anders reisst das Loch wieder auf, das
`scopeGraphKey` geschlossen hat: eine Teams-Conversation-Id ist `19:abc@thread.tacv2`, und
plain sanitisiert kollidiert sie mit dem Literal `19-abc-thread-tacv2`.

Zwei Eigenschaften sind sicherheitstragend:

- **Injektiv.** Ein bereits verlustfreier Id (`/^[a-z0-9_-]{1,64}$/`) geht byte-identisch
  durch, alles andere bekommt Stem + 64-Bit-sha256-Digest des ROHEN Strings. Die beiden
  Ausgaberäume sind **disjunkt** — ein Id, der wie ein Digest aussieht (`…-<16 hex>`), wird
  selbst gehasht. Ohne das könnte jemand, der seine eigene Conversation-Id benennen kann,
  den Key eines gehashten Kontexts vorbilden und in dessen Baum landen.
- **`~` liegt ausserhalb des Safe-Alphabets** → die Zerlegung ist eindeutig und ein Key kann
  nie ein `:` tragen, das das `team:<key>:*`-Format bräche.

`memoryAxesForOrigin` keyt **nicht** auf `formatSessionScope(scope)`, sondern auf eine
injektive JSON-Tupel-Kodierung der strukturellen Scope-Teile. Die Wire-Form ist nur über der
Teilmenge injektiv, die `parseSessionScope` emittiert — und Adapter bauen Scopes direkt.
Sonst teilen sich `{kind:'group',groupRef:'x'}` und
`{kind:'conversation',conversationId:'group:x'}` ein Tier.

### Effective Scope (statisch ∩ dynamisch)

```
scope = axes.isContextFree
  ? ['core', `orchestrator:${slug}:*`]                        // exakt heute
  : ['ro:core', `ro:orchestrator:${slug}:*`, …axes.patterns]  // enforce
  : ['ro:core-notes', …axes.patterns]                         // enforce-strict
```

**`enforce-strict` jenseits des Memory-Baums (2026-10-06).** Der Binder partitioniert nur
den Memory-Baum. Ein E2E-Test auf `b137610d` zeigte, dass eine frühere Teams-Konversation
denselben Agenten trotzdem in einem Telegram-Turn erreichte, auf drei Wegen. Seitdem gilt
für einen kontextgebundenen Turn eines Agenten in `enforce-strict`:

- **Transkripte:** `ro:core-notes` statt `ro:core`. `/memories/core/` und `_*` bleiben
  lesbar, `/memories/sessions/` und `/memories/chat-sessions/` nicht. Der Grund: Jedes
  Protokoll liegt in einem flachen Baum je Konversation (A3a), ohne Kontext- oder Agent-Bezug.
- **Graph-Recall:** `bindTurnMemory` setzt `TurnMemoryBinding.isolation`.
  `retrievePriorContext` beschränkt den Recall darüber auf die eigene Konversation, mit
  derselben `restrictToScope`-Mechanik wie die Audience-Floor-Einschränkung (#575).
  Ohne `sessionScope` gibt es keinen Recall.
- **`query_knowledge_graph`:** `KnowledgeGraphTool.handle(input, { restrictToScope })`
  filtert alle sechs Abfragen auf den eigenen Graph-Scope (exakte Übereinstimmung; der
  SQL-Vorfilter ist ein LIKE-Präfix). `session_summary` auf einen fremden Scope antwortet
  wie bei einem fehlenden. Die Weiche sitzt in `dispatchToolInner` **vor** dem
  registrierten Kernel-Native-Handler, weil dieser keinen Turn kennt.
- Ein `forOrigin`, das wirft, liefert bei einem Strict-Agenten mit `origin` trotzdem die
  Isolation. Der Fallback darf dort nicht breiter sein.

**Offen (Folgearbeit):** Owner-basiertes Teilen innerhalb eines Kontexts über Konversationen
hinweg (z. B. teamweit) braucht einen Kontext-Key auf Turn- und Session-Knoten. Den gibt es
nicht; strict schränkt deshalb auf die Konversation ein, also enger als die Partition.
`enforce` und `off` teilen den Recall weiter agentweit über die eigenen Chats des Users.
`query_knowledge_graph` und die Plugin-Turn-Suche sehen dort seit #2204 nur Turns dieses
Agenten, die der User geschickt hat, plus die eigene Konversation ganz
(`GraphReadScope` `user`); der registrierte CLI-Handler sieht in jedem Modus nichts. Kanäle im Repo
(Web, API, Canvas) senden kein `origin`, und Teams/Telegram senden es erst mit dem
SDK-Release, das in ihren Repos aussteht. Der Claude-CLI-Pfad nutzt den Binder nicht.
Tests: `test/orchestrator/strictContextIsolation.test.ts` (echte Turns, Kontrolle in
`enforce`), `test/knowledgeGraphToolStrictView{,.pg}.test.ts`,
`test/strictTranscriptAccess.test.ts`.

**Modus `members`: Wissen gehört den Anwesenden (2026-10-06).** Regel: Ein Wissenseintrag
gehört den Personen, die beim Entstehen anwesend waren (`owners`, kanonische User-IDs). Ein
Turn darf ihn nutzen, wenn alle Anwesenden Owner sind (Anwesende ⊆ Owner) und er
demselben Agenten gehört. Austretende behalten ihr Owner-Recht.

- **Anwesende:** `resolveTurnAudience` (`harness-orchestrator/src/turnAudience.ts`)
  liefert `known` (sortierte kanonische IDs) oder `unknown` mit Grund. Fälle:
  - Persönlicher Scope oder API-Key → der Absender allein.
  - Gruppe → alle Menschen aus dem Roster plus der Absender. Das gilt **nur**, wenn der
    Provider `completeRoster: true` meldet:
    - Teams ab 0.28.0: Roster mit max. 10 s Alter, Bots als `kind: 'agent'`.
    - Telegram ab 0.3.0: verfolgte Mitglieder, jedes per `getChatMember` geprüft. Das
      Flag kommt nur, wenn die geprüften Mitglieder plus der Bot `getChatMemberCount`
      ergeben, und nur bis 50 Mitglieder.
  - Teams-Roster-Einträge werden über die AAD-ID aufgelöst, wie der Absender.
  - Jede nicht auflösbare Person ergibt `unknown`.
  - `bindTurnMemoryForTurn` löst die Anwesenden nur im Modus `members` und nur für Turns
    mit `origin` auf.
- **Schreiben:** `TurnMemoryBinding.isolation = { kind: 'members', audience }`.
  `turnOwnersField` hängt an jeden `SessionLogEntry` `owners`: die Anwesenden, bei
  `unknown` ein leeres Array (gehört niemandem). Auto-Promotion und MCP-Ingest setzen
  `acl_owners` auf die Owner; ohne Owner wird nicht promoted.
- **Lesen:** `audienceOwners` an `searchTurns`, `searchTurnsByEmbedding`,
  `findEntityCapturedTurns`, `getSession` (der Tail) und an die Memorable- und
  Excerpt-Suche.
  - Neon: `properties @> jsonb_build_object('owners', $n)`, getragen vom bestehenden
    `graph_nodes_props_gin`. Bei MK ersetzt `acl_owners @> audience OR
    manually_authored` die Viewer-ACL.
  - Recall filtert in `members` nicht nach `userId`. Pläne, Prozesse und das
    Session-Briefing (keine Owner) entfallen.
  - `query_knowledge_graph` bekommt die Sicht `{ audienceOwners, agentScopePrefix }`.
- **Falle:** Graph-Decoratoren müssen `getSession(scope, options)` weiterreichen. Die drei
  in orchestrator-extras taten das nicht.
- **Kein Backfill:** Turns ohne `owners` sind im Modus unsichtbar.
- **Kanalübergreifend:** Das funktioniert nur, wenn die Kanal-Identitäten einer Person im
  selben User-Cluster liegen (Merge über verifizierte E-Mail oder AAD-ID). Die
  Telegram-Identität wird heute ohne E-Mail angelegt und bildet daher einen eigenen
  Cluster, bis sie verknüpft ist.
- Migration 0062 erweitert den CHECK. Tests: `test/orchestrator/memberScopedMemory.test.ts`,
  `test/memberScopedOwners.pg.test.ts`, `test/turnAudience.test.ts`.
- **Notizen (W3):** `MemoryBinder.forAudience` ersetzt im Modus `members` die
  Channel-, Team- und User-Tiers, denn ein Channel-Tier sieht jeder, der später dazukommt.
  - Eine Owner-Menge = ein Tier `contexts/<slug>/members/<key>`
    (`key = membersTierKey(owners)`).
  - Größere Mengen, die alle Anwesenden enthalten, sind read-only unter
    `/memories/~g-<key>/` und in `/memories` gelistet.
  - Ein unbekannter Raum bekommt kein Tier.
  - Index unter `members-index/<key>.json`, außerhalb jedes Grants. Ein Eintrag, der
    nicht auf seinen Namen hasht, wird ignoriert.
  - Ein Binder-Fehler bedeutet: kein Memory-Tool in diesem Turn, nie das Channel-Tier.
  - Purge: `user`-Achse mit idaria-User-ID löscht alle Mengen der Person, Tier und
    Index-Eintrag.
  - Promote aus einem Members-Tier lehnt der Server ab (`invalid_axis`).
  - Tests: `test/orchestrator/memberScopedNotes.test.ts`,
    `test/membersMemoryIndex.test.ts`.
  - Memory-Browser: Achse „Personenkreise“, beschriftet mit den Namen der Owner
    (`GET /api/v1/operator/memory/contexts/members?agent=<slug>`; Namen aus dem
    KG-User-Cluster über `createMemberNameResolver`, Fallback: der Key). Kein
    Promote-Button, dafür ein Hinweis. `members-index` erscheint nicht im Baum.

- **Fail-closed.** Fehlender `origin`, `unscoped`, `system`, unbekannter `channelType`,
  unbrauchbare Patterns → Zeile 1 der Tabelle, byte-identisch zu heute, kein Kontextbaum
  erreichbar. `axes.patterns` ist eine **Allowlist**: alles ausserhalb der drei Tier-Tokens
  wird verworfen und geloggt, denn diese Liste kommt über eine Paketgrenze aus einem
  unabhängig versionierten Channel-Plugin.
- **Agent-Tier ist read-only.** Sonst wäre "notiere das global" ein permanenter Leak-Kanal
  von Team A nach Team B.
- **`ro:core`, nicht `core`.** Die Shared-Bäume (`core`, `sessions`, `chat-sessions`,
  Top-Level `_*`) reicht der Namespacer unverändert durch — sie sind die EINE modellseitige
  Fläche, die zwei Kontexte unter demselben Pfad ansprechen. Schreibbar wäre
  `/memories/core/notes.md` ein Einzeiler-Bypass der ganzen ACL.
- **Nie ein Throw auf dem Message-Pfad.** Kaputte Axes degradieren auf den Agent-Privat-Scope
  und loggen laut (`[security-audit]`) — in BEIDEN Modi, weil ein Plugin-Bug sonst unsichtbar
  bleibt.

### Turn-Bindung

`MemoryBinder.forOrigin(origin)` liefert synchron und LRU-gecacht (Cap 256) den Stack
`DurableRulesMemoryStore?( ContextMemoryNamespacer( ScopedMemoryStore(scope, rootStore) ) )`.
Der Orchestrator ruft das **einmal am Turn-Anfang** und reicht das Ergebnis als **expliziten
Parameter** bis `dispatchToolInner` durch — ausdrücklich **nicht** über `turnContext`
(AsyncLocalStorage). Ein Generator wird im Async-Kontext seines Aufrufers fortgesetzt; genau
so hat `turnContext.enter` vor W3-A auf jedem Streaming-Turn den Kontext still verloren. Eine
so verlorene Bindung würde nicht fehlschlagen, sie würde leise den Scope weiten.

Modellseitig (nur im Kontext-Modus, sonst byte-identischer Prompt):

```
/memories/…         → engstes Tier des Turns (Kanal bzw. User)
/memories/~team/…   → Team-Tier (rw, nur wenn eine Team-Achse existiert)
/memories/~agent/…  → Agent-Baum (ro; Enforcement macht der Store, nicht der Mapper)
```

`~` ist kollisionsfrei, weil der bestehende Namespacer nie `~`-Segmente nach aussen emittiert.

### Rollout

`agents.context_memory` (Migration `0050_agent_context_memory_flag.sql`), `off` | `enforce` |
`enforce-strict`, **Default `off`**. `off` plus optionales `origin` ⇒ jede Kombination aus
alter/neuer Middleware und altem/neuem Channel-Plugin verhält sich wie heute, bis ein
Operator umschaltet. Kein Flag-Day. Unbekannte/NULL-Werte lesen sich als `off`
(deny-default), damit ein Rollback das Memory-Routing nicht ändert.

`buildOrchestrator` baut den Binder **unbedingt** und gated per Modus — `off` und der heutige
Stack sind ein Codepfad, damit der Schalter nicht von dem wegdriftet, was er schaltet.
`ChatSessionStore`/`SessionLogger` bleiben auf dem statischen `scopedStore`: Session-
Transkripte bleiben geteilt unter `core/sessions` (Entscheidung A3a).

HTTP/API-Turns emittieren **kein** `origin` (Koordinator-Entscheidung 1). Deren
Scope-Strings (`http-<scope>`, client-gewählte `sessionId`, das geteilte `'http-default'`)
sind vom Caller gelieferte Transkript-Labels — daraus eine Memory-Partition abzuleiten hiesse,
jedem API-Client das Tier eines anderen benennbar zu machen.

### Purge & Promote

**Purge** (`/api/v1/admin/memory/purge`): `axis:'team'|'channel'|'user'` hat erstmals einen
Scratch-Footprint und löscht den Kontextbaum über ALLE Agenten (Enumeration via
`store.list('/memories/contexts')`, nur list+delete, also backend-agnostisch). `axis:'agent'`
nimmt `/memories/contexts/<slug>` mit, `axis:'all'` erfasst `contexts` gratis (nicht in
`PROTECTED_SEED_ENTRIES`). Selector-Semantik: **immer** `<channelType>~<id>`; ohne `~` →
400 `invalid_selector`, denn eine Danger-Zone-Geste, die nichts löscht und Erfolg meldet, ist
schlimmer als ein Fehler. Beide Lesarten (verbatim Key / roher Native-Id) werden aufgelöst
und die Vereinigung der real existierenden Bäume gelöscht — `memoryContextKey` ist auf seiner
eigenen Digest-Form bewusst nicht idempotent. Das server-seitige Type-to-confirm prüft
weiterhin gegen den **getippten** Selector, nie gegen den abgeleiteten `ctxKey`.

Seit #1333–#1336 (2026-10-16): Preview und Delete teilen **einen** Plan (`planPurge` in
`routes/memoryPurge.ts`), die Preview zählt also exakt, was gelöscht wird. Der KG-Teil umfasst
neben `MemorableKnowledge` den **Gesprächsverlauf** (`KnowledgeGraph.count/purgeConversationHistory?`,
plugin-api 1.32.0: Turn, Session, Run, AgentInvocation, ToolCall, Plan, PlanStep, abgeleitete
Facts; Agent-Achse über den Scope-Präfix `<slug>::`, User-Achse über `user_id` = idaria-User-Id).
Response-Felder: `scratchCount|kgCount|conversationCount`, `reseedEntries`, `warnings[{code,params}]`
(keine fertigen englischen Sätze mehr), `previewToken`. `DELETE` verlangt den `previewToken`
derselben Auswahl (sonst `409 preview_required`), nimmt den Actor über `auditActorFromRequest` (C07) und schreibt die
`memory_purge_audit`-Zeile plus eine `memory.purge`-Zeile in `admin_audit` **vor** dem Löschen (Fehler → `500 audit_write_failed`, nichts gelöscht).
`reseed:true` (nur `axis:'all'`) setzt nur die Einträge des gebündelten Seed-Verzeichnisses
(`MEMORY_SEED_DIR`, heute `_rules`) zurück und schreibt sie sofort neu — Chat-Sessions,
Transkripte, `_brand`, `core`, `ui-prefs` bleiben immer. Details: `docs/security-architecture.md` §10q.

Prozess-IDs (#2296, ADR-0295): `process:<uuid>` (`newProcessId`), Neon-Migration 0040 schreibt
alte `process:<scope>:<slug>`-IDs um und behält sie in `processes.legacy_id` (Lookups lösen
beide Formen auf, Diskretions-Labels werden unter beiden gelesen). Gespeicherter Text mit
Platzhaltern früherer Turns wird pro Eintrag zurückgehalten (`maskStoredTextPerEntry`, ADR-0296).

Achse `user` seit ADR-0186 (#1840/#1842/#1843): `resolveUserSelector` (`services/memoryPurgeUser.ts`)
liest idaria-User-ID, Konto-ID (`web:<users.id>`) oder `<kanal>~<id>`; geteilte
`MemorableKnowledge` wird nur ent-eignet (`aclOwner`-Filter = Owner löschen, plugin-api 1.100.0),
dazu Datensätze, Prozesse (`processes.created_by_idaria_user_id`, Neon-Migration 0038) und
`User`/`ChannelIdentity`-Knoten. Response-Felder zusätzlich `kgDeownedCount|kgExcerptCount|
datasetCount|processCount|identityCount`, `resolvedUser`. `GET /api/v1/admin/users/:id` liefert
`idariaUserId`.
Seit ADR-0262 (#2292/#2293) liest `planPurge` alle `ChannelIdentity`-Knoten des Clusters
(`KnowledgeGraph.listUserChannelIdentities?`, plugin-api 1.108.0) und löscht die Kontext-Bäume
aller `<kanal>~<id>` im selben Lauf; die Konten (`web`-Identitäten) bekommen danach
`session_version` hochgezählt (`revokeAccountSessions`, Preview `sessionAccountCount`, Result
`sessionsRevoked`, Warnung `sessions_not_revoked`).

Erzeugte Dateien (ADR-0187, #1986): Kernel-Service `generatedObjects@1`
(`services/generatedObjects.ts`, Core-Migration 0119) — Office/Diagrams rufen `record(producer,
key)` pro Datei, `registerDeleter` beim Aktivieren. Chat-Löschen (`DELETE /api/chat/sessions/:id`),
Purge-Achse User und All geben frei (refcounted); Preview-Feld `generatedFileCount`, Result
`generatedFilesDeleted`, Warnung `generated_files_pending`.

**Ohne Eigentümer** (`GET|DELETE /api/v1/admin/memory/ownerless[/:id]`, ADR-0185, #1829/#1831,
gleiches Gate): listet `MemorableKnowledge` mit leerem `acl_owners` (Scratch-Reaper, Regeln) und
löscht einen Eintrag einzeln — `admin_audit` `memory.ownerless_delete` vorher (Fehler → 500,
nichts gelöscht), `memory_acl_audit` `delete` mit der `idaria_user_id` des Operators. Ein Eintrag
mit Eigentümer → `409 memory.has_owners`. UI: Danger Zone, Abschnitt „Erinnerungen ohne
Eigentümer“. Der Scratch-Reaper liest Plugin-Storage (`…/<slug>/plugins/`) nicht mehr.

**Promote** (`POST|GET /api/v1/admin/memory/promotions/:slug`, gleiches `requireAuth`-Gate
und gleicher Prefix wie Purge): kopiert/verschiebt Files und Subtrees zwischen den Tiers
EINES Agenten. Das ist der einzige Weg, auf dem Wissen eine Kontextgrenze überschreitet.
Audit dreifach: JSONL-Zeile in `/memories/core/audit/memory-promotions.jsonl`,
Provenance-Frontmatter (`promoted-from`/`-by`/`-at`) im Ziel-File, `[security-audit]`-Logzeile.
Läuft auf dem ROOT-Store (undekoriert), Präzedenz `memoryPurge`.

Zwei Fallen, die real waren: `move` löscht nur die Files, die es auch geschrieben hat — der
rekursive `delete(sourceRoot)` hätte Dotfiles vernichtet, die `store.list()` gar nicht
aufzählt (der Walk überspringt `.`-Namen, in-memory wie Postgres). Und ein Ziel, das im
Quellbaum liegt (oder umgekehrt), wird abgelehnt: `move` hätte das frisch geschriebene Ziel
mit der Quelle zusammen gelöscht und Erfolg gemeldet.

### Tests (Store-Level, kein LLM-Output; Per-Test-Fixtures)

`test/memoryContextKey.test.ts` (Injektivität, Pre-Image-Schutz),
`test/memoryAxesForOrigin.test.ts` (§2-Tabelle als Cases + Cross-Kind-Kollisionen),
`test/scopedMemoryStore.contexts.test.ts` (Token-Matrix × read/write, `ro:`,
Kollisionsfreiheit), `test/effectiveMemoryScope.test.ts` (fail-closed + Golden gegen
`orchestratorMemoryScope`), `test/contextMemoryNamespacer.test.ts` (Bijektion),
`test/memoryContextIsolation.test.ts` (**der Abnahmetest**: Team A ↮ Team B, Kanal ↮ Kanal,
User ↮ User, Shared-Namespace als Seitenkanal, Audit-Log, `off`-Golden, `enforce-strict`),
`test/memoryBinder.cache.test.ts` (LRU + Key-Kollisionsfreiheit),
`test/memoryPurge*.test.ts`, `test/memoryPromote*.test.ts`.

**Offene Follow-ups:** Der Memory-Browser im web-ui liest die Kontext-Bäume noch über den
dev-only `GET /bot-api/dev/memory/list` — in Produktion nicht gemountet, also dort inert. Eine
operator-authentifizierte Listing-Route (gleiches Gate wie Purge) ist der nächste Schritt.
Die Channel-Plugins (`idaria-channel-teams`, `idaria-channel-telegram`) bauen den `TurnOrigin`
in ihren EIGENEN Repos; die können erst nach Release des SDK mit `TurnOrigin` gebaut werden.

**Web, Routinen, Public API (#1774, #1826, ADR-0182, 2026-11-26):** Der Web-Chat
(`webTurnOrigin`, nur aus `req.session.idaria_user_id`) und Web-Routinen (`routineOrigin`)
senden `TurnOrigin { channelType: 'http', scope: personal(<idaria-user-id>) }`, der
Public-API-Router `apiKeyOrigin(keyId)` (`channelType: 'api'`, `personal('key:<keyId>')`).
Jedes Konto und jeder Key ist damit unter `enforce` / `enforce-strict` / `members` ein
Ein-Personen-Raum; `off` bleibt ein gemeinsamer Baum. Merkfähiges Wissen ist ohne
explizite Sichtbarkeit `private` (ADR-0183, Graph-Migration `0037`).

## Teams-E2E-Smoke: Provisioning-Kette gegen eine Wegwerf-Umgebung (W2a, #860 / #874, 2026-08-27)

`middleware/scripts/smoke-teams-e2e.ts` (+ `-stage2.ts`, beide gitignored, weil sie
byte5-interne Endpunkte treffen). Zwei Stufen in einem Entrypoint:

| Stufe | Was sie beweist | Netz/Seiteneffekte |
|---|---|---|
| **STAGE 1** | Das auf dem Hub publizierte channel-teams-Artefakt kommt durch das *produktive* Ingest-Gate (`RegistryClient` → sha256 → `extractZipToDir` mit den Limits aus `packageUploadService.ts:165-167`). Der Check, der bei 0.21.0 gefehlt hat (#880). | nur lesend, nur der Hub |
| **STAGE 2** | Die Live-Kette: `POST /api/v1/operator/agents/:slug/teams-identity` (202) → Polling `GET …/teams-identity` durch `pending → app_registered → bot_created → package_built → catalog_uploaded → installed` → Messaging-Endpoint des neuen Bots ist gebunden. | **schreibend** — siehe Guard |

### ⚠ Production-Write-Guard (fail-closed, kein Default-Ziel)

STAGE 2 persistiert eine `agent_teams_identities`-Zeile und legt im Ziel-Tenant eine echte
Entra-App, einen echten Azure-Bot und einen echten Katalog-Eintrag an. Deshalb:

- **Ohne Opt-in läuft STAGE 2 gar nicht** (Skip, kein Fehler) — Default jeder Maschine.
- `SMOKE_TEAMS_E2E_ALLOW_WRITES` muss **exakt** `yes-throwaway-environment` sein.
- `SMOKE_MW_BASE_URL` hat **keinen Default**. Ein Default zeigt irgendwann auf Produktion.
- `SMOKE_TEAMS_E2E_TARGET` muss den Host aus `SMOKE_MW_BASE_URL` **wiederholen**
  (Echo-Back). Ein aus fremder Shell-History kopierter Befehl scheitert dadurch, statt
  still auf ein anderes Ziel zu schreiben.
- Produktions-Hosts (`idaria.ai`, `app.idaria.ai`, `hub.idaria.ai`, …) werden
  **ohne Override-Schalter** abgelehnt.
- Ist in der Shell ein `DATABASE_URL` gesetzt, das den Marker `scratch` nicht enthält,
  bricht der Lauf ab (`SMOKE_SCRATCH_DB_MARKER` passt den Marker an). Das Script öffnet
  selbst nie eine DB — die Prüfung fängt den Fall "Shell hält Prod-Credentials".

Einen Guard-Abbruch **niemals** durch Aufweichen des Guards "reparieren".

### Auf einen Scratch-Tenant zeigen — was gebraucht wird

1. **Wegwerf-Middleware** (eigene DB, eigener `PUBLIC_BASE_URL`), erreichbar unter
   `SMOKE_MW_BASE_URL`.
2. **Connector-Plugin installiert UND aktiv:** `@idaria/integration-microsoft365` ≥ 0.3.1
   (liefert `teamsProvisioner@1`). Fehlt es, antwortet der POST 503
   `teams_provisioner_unavailable` — das Script sagt das explizit.
3. **channel-teams mit `appPackage/`** (das Artefakt aus STAGE 1) für den Package-Schritt.
4. **Scratch-Microsoft-Tenant** mit erteiltem Admin-Consent für die Provisioning-Scopes.
   Fehlt der Consent, endet der Lauf hart mit `consent_missing` und den fehlenden Scopes.
5. **ARM-Setup-Felder am Connector** (`azureSubscriptionId`, `azureResourceGroup`, …) —
   **nur für die volle Kette**. Ohne sie ist **Registration-only ein PASS**: die Kette hält
   nach `app_registered` an, `last_error` trägt `arm_not_configured: …`, und der Lauf meldet
   *PASSED WITH CAVEAT*. Das ist der dokumentierte Teilerfolg des Job-Runners, kein Fehler.
6. **Operator-Session:** `SMOKE_MW_SESSION` = Wert des `idaria_session`-Cookies der
   Scratch-Instanz (DevTools → Application → Cookies).
7. **Scratch-Team:** `SMOKE_TEAMS_TEAM_ID`, plus `SMOKE_AGENT_SLUG` als Wegwerf-Agent.

```bash
cd middleware
SMOKE_TEAMS_E2E_ALLOW_WRITES=yes-throwaway-environment \
SMOKE_MW_BASE_URL=https://mw-scratch.example.internal \
SMOKE_TEAMS_E2E_TARGET=mw-scratch.example.internal \
SMOKE_MW_SESSION=<idaria_session-Cookie> \
SMOKE_AGENT_SLUG=smoke-agent \
SMOKE_TEAMS_TEAM_ID=19:...@thread.tacv2 \
npx tsx scripts/smoke-teams-e2e.ts
```

Optional: `SMOKE_BOT_SLUG`, `SMOKE_BOT_DISPLAY_NAME`, `SMOKE_PROVISION_TIMEOUT_MS`
(Default 900000), `SMOKE_POLL_INTERVAL_MS` (5000), `SMOKE_SCRATCH_DB_MARKER`.

### Was das Script bewusst NICHT tut

Es sendet keinen echten Bot-Framework-Turn. Das Signieren bräuchte das Client-Secret der
frisch angelegten App, und das verlässt den Connector-Vault nie
(`agentTeamsIdentityStore.ts` — *NO SECRET MATERIAL*). Stattdessen prüft es, dass
`POST /api/teams/<botSlug>/messages` existiert und ein unsigniertes Payload ablehnt (404 =
channel-teams kennt den Bot nicht → `teams_bots[]` nicht synchronisiert, echter Fehler;
2xx = Auth nicht erzwungen, ebenfalls Fehler). Die sichtbare Antwort im Team bleibt ein
einzeiliger manueller Schritt, den der Lauf am Ende ausdruckt.

### Ein Lauf pro Agent

Der Job-Runner erlaubt genau einen Run pro Agent (`teamsProvisioningJob.ts:381-406`); ein
zweiter Enqueue für ein *anderes* Team wird `rejected`. Das Script prüft deshalb vorab auf
`running` und bricht ab, statt in einen Team-Konflikt zu laufen.

### `last_error_detail` — persistiert, nicht geparst (#897)

`GET …/teams-identity` liefert zusätzlich zu `last_error` (englischer Satz) ein
strukturiertes `last_error_detail`:
`{ code, scopes?, fields?, retryAfterSeconds?, adminConsentUrl?, reason?, raw }`.
`code` ist die geschlossene Union `TeamsProvisioningErrorCode` in
`services/teamsProvisioningJob.ts` (11 Codes: `consent_missing`, `rsc_permissions_mismatch`,
`arm_not_configured`, `throttled`, `config_sync_failed`, `bot_handle_unavailable`,
`delegated_sign_in_required`, `delegated_consent_required`, `delegated_token_expired`,
`device_code_flow_failed`, `unknown`). Das web-ui rendert aus dem Objekt über i18n-Keys; den
Rohsatz höchstens als technisches Detail. **Niemand parst `last_error`.**

Seit Migration 0060 schreibt der Runner den Fehler **strukturiert mit**: `error_code TEXT` +
`error_detail JSONB` auf `agent_teams_identities`, im selben UPDATE wie `last_error`, an der
Stelle, an der er den typisierten Fehler noch in der Hand hat. Je Code gibt es einen
`*Failure`-Builder, der Satz und Argumente aus denselben Eingaben baut. Der Store-Port des
Runners (`TeamsIdentityJobUpdate`) nimmt als Fehlerteil nur einen Clear oder eine ganze
`TeamsProvisioningFailure` — ein Satz ohne Code kompiliert auf keinem Runner-Schreibpfad.
Der Store schreibt alle drei Spalten gemeinsam (jeder Clear leert alle drei) und
**versiegelt** den Code: `error_detail` trägt neben den Argumenten einen SHA-256 des Satzes
(reservierter Key `sentenceSha256`, `platform/teamsProvisioningErrorSeal.ts`), ist bei
einem Code also nie NULL.

Warum das Siegel: Die Spalten gemeinsam zu schreiben garantiert nur der Build ab #897. Ein
älterer Build gegen eine DB, die schon auf 0060 steht (automatischer Rollback des Updaters
nach rotem Health-Gate, siehe `sidecars/updater/README.md`), schreibt `last_error` allein —
seine Clears lassen den Code stehen, sein nächster Fehlersatz landet neben dem alten Code.
Leser vertrauen dem Code deshalb nur, solange das Siegel zum aktuellen Satz passt
(`trustedTeamsProvisioningErrorOf()`); sonst gilt die Zeile als Legacy-Zeile. Garantie: Ein
Code wird nie gegen einen Satz gelesen, mit dem er nicht geschrieben wurde.

Gelesen wird über `teamsProvisioningErrorDetailOf()`: bekannter, versiegelter Code →
Spalten, jedes Feld validiert (Consent-URL nur absolut https, Listen nur Strings,
Retry-After nur endliche Zahl ≥ 0). **Kein, unbekannter oder veralteter Code** (Zeile vor
0060, Code eines neueren Builds, oder Satz von einem älteren Build neben einem alten Code)
→ Fallback auf `classifyTeamsProvisioningError()` über den Satz. Dieselbe Regel gilt für das
Aufräumen der eigenen `config_sync_failed`-Warnung im Runner (Code wenn vertrauenswürdig,
sonst Präfix). Der Classifier ist damit nur noch der Legacy-Pfad (Roadmap §13). `enqueue_failed` (Store-Write) bleibt bewusst `unknown` und wird explizit so
kodiert.

**Kein CHECK auf `error_code`:** Die Union ist in Wochen von 4 auf 11 gewachsen, jede
Erweiterung bräuchte DROP/ADD CHECK (0056 existiert nur für CHECK-Idempotenz). Vor allem
schreibt `recordError` `state` und Fehler in *einem* best-effort-UPDATE, das Store-Fehler
schluckt — ein Code außerhalb eines CHECK würde den terminalen `state='failed'`-Write still
verlieren (#915-Klasse). Die TS-Union plus Read-Validierung ist die einzige Quelle.

Tests: `test/teamsProvisioningErrorCode.test.ts` (jeder Fehlerpfad schreibt einen Code;
Parität Spalten ↔ Classifier; umformulierter Satz behält die Bedeutung; veralteter Code
neben dem Satz eines älteren Builds wird ignoriert; Read-Validierung),
`test/agentTeamsIdentityStore.pg.test.ts` (Siegel auf echtem Postgres, simulierter
Alt-Build-Write),
`test/teamsProvisioningLastError.test.ts` (Legacy-Round-Trip Producer ↔ Classifier).

## Abo-Parität: der Weg ohne API-Key (Runde 5, Wave 3)

Der Orchestrator kann seit Runde 4 rein auf dem Claude-Abo laufen (Provider `claude-cli`).
Die Randbereiche konnten es nicht: Der Plugin-Builder rief die Anthropic-API direkt, die
Kostenseite zeigte "0 Calls", der Systemstatus meldete grün, während jeder Turn abbrach,
und `manage_routine` bekam den Principal nie. Diese Wave zieht die vier Ränder nach.
Befunde OM-101, OM-103, OM-100b, OM-104, OM-82.

### Builder auf dem Abo-Weg (OM-101)

`resolveBuilderProvider` (`src/index.ts`) baute für jedes Anthropic-Modell unbedingt einen
API-Client. Ohne Key endete der erste Builder-Turn mit `401 API key is invalid` — für einen
Key, den die Installation gar nicht braucht. Jetzt gilt: Key vorhanden → API-Pfad
unverändert; kein Key, aber angemeldete Claude-CLI → CLI-Pfad; keins von beidem →
`BuilderLlmAccessError`.

`BuilderProviderResolution` trägt dafür entweder `provider` (API, In-Process-Loop) oder
`cliModel` (Abo, CLI besitzt die Loop). Builder- und Preview-Chat verzweigen in ihrer
`defaultBuildSubAgent` auf `createCliSubAgent` — dieselbe Verzweigung, die die
Dynamic-Agent-Runtime für hochgeladene Agenten seit #309 macht, aus demselben Grund: der
Completion-Adapter lehnt jede Anfrage mit Tools ab.

**Live-Anzeige und `fill_slot`-Pflicht auf dem Abo-Weg (#1072):** `createCliSubAgent().ask()`
erfüllt jetzt den vollen `Askable`-Vertrag `ask(question, observer?, options?)` (`AskOptions`
liegt dafür neben `Askable` in `tools/domainQueryTool.ts`, `localSubAgent.ts` re-exportiert
den Typ). `CliChatAgent.chat(input, hooks?)` reicht jedes Lifecycle-Event an
`hooks.onEvent` und nach einem erfolgreichen Turn die CLI-Usage an `hooks.onUsage`; ein
terminales `is_error` wirft weiterhin. (Bis #1325 meldete `chatStream()` einen solchen Turn
noch als normales `done`; das ist behoben, siehe unten.)

`CliObserverBridge` (`cliSubAgentObserverBridge.ts`) übersetzt die Events pro `ask()` auf den
`AskObserver`, wie `LocalSubAgent` + `streaming.ts` ihn treiben:

- `tool_use` / `tool_result` → `onSubToolUse` / `onSubToolResult`, der Präfix
  `mcp__idaria__` wird abgeschnitten (das Builder-UI und die Pflichtprüfung vergleichen nackte
  IDs wie `fill_slot`). `isError` aus dem Flag oder einem `Error:`-Präfix.
- `text_delta` → `onTokenChunk` mit `ceil(Zeichen/4)` pro Iteration, 500-ms-Fenster für
  `tokensPerSec`; Phasen `thinking → streaming → tool_running`, `idle` auf jedem Ausgang.
- Iterationsgrenze: das erste Text- oder Tool-Event nach einem `tool_result` (oder das
  Spawn-Ende danach) schließt die Iteration mit `stopReason: 'tool_use'`; das Spawn-Ende
  schließt mit `end_turn`. Die CLI meldet Usage nur pro Spawn → ein aggregiertes
  `onIterationUsage` auf der letzten Iteration. Die Zählung läuft über den Re-Prompt weiter.
- Fremde Tool-Calls (ohne `mcp__idaria__`, OM-81) gehen nie an den Observer. Builder und
  Preview zählen sie über `recordForeignToolCall(name, 'builder' | 'builder-preview')`; ohne
  Callback loggt die Bridge `[security] FOREIGN …` auf Error-Level.

`expectedTurnToolUse` lässt sich auf der CLI nicht erzwingen (kein `tool_choice`). Stattdessen
Nachprüfung nach dem Turn: fehlt das Tool, genau **ein** Re-Prompt mit Originalfrage, erster
Antwort und der Anweisung, `mcp__idaria__<tool>` aufzurufen oder konkret zu begründen, warum
nicht; bereits ausgeführte Tool-Calls werden genannt. Weil der zweite Spawn deren Ergebnisse
nicht sieht, darf er lesende Calls erneut ausführen, zustandsändernde aber nicht. Der
Re-Prompt reitet in `userMessage`, nicht in `priorTurns` (dort würde auf 600 Zeichen gekürzt).
Fehlt das Tool danach immer noch → Warnung, Antwort wird trotzdem zurückgegeben.
`maxEscalations: 0` schaltet den Re-Prompt ab. Ein fehlschlagender Re-Prompt lässt das ganze
`ask()` scheitern (Parität zu `LocalSubAgent`; das Builder-UI zeigt `builder.ask_failed`); der
Fehler nennt das erwartete Tool und die schon gelaufenen Tools (`cause` = Originalfehler), deren
Seiteneffekte bestehen bleiben.

Rest-Unschärfen: Der Re-Prompt-Spawn nutzt den System-Prompt vom Turn-Start und sieht
Spec-Patches des ersten Spawns nicht; Token-Zahlen stammen nur aus Text-Deltas (die CLI
liefert keine Tool-Input-Deltas); Usage ist pro Spawn, nicht pro Modell-Iteration.
`dynamicAgentRuntime.ts` und `registry/subAgentTools.ts` bleiben unverändert. Auf einem
`claude-cli`-Host bekommen deren CLI-Sub-Agenten trotzdem keinen Observer:
`ToolDispatchService.dispatch` ruft `domainTool.handle(input)` ohne Observer auf, und fremde
Tool-Calls landen dort nur in `console.error`, nicht in `recordForeignToolCall`. Eigene Unit
nach #1079.

### Abo-CLI-Turns: Fehler, Gedächtnis, Knowledge Graph (#1325, #1087, #1391)

**Fehler (#1325).** Ein terminales `{"type":"result","is_error":true}` der CLI ist ein
gescheiterter Turn. `StreamJsonParser` erzeugt dafür kein `done` mehr, und `runLifecycle`
hält auch das `done` eines erfolgreichen Results zurück, bis die Exit-Prüfungen durch sind.
Danach wirft der Lifecycle mit dem Text aus `describeCliTerminalError`: bei
"Not logged in", `/login`, abgelaufenem OAuth-Token → *"Claude subscription CLI is not
logged in, or its login expired. Sign in again on the LLM access page, Subscriptions
tab."*, bei
Kontingent/Rate-Limit ein eigener Text, sonst *"Claude subscription CLI failed: …"* — vor
der Exit-Code-Prüfung, also bei Code 0 wie bei Code 1. `chatStream()` endet dann mit genau
einem `error`, ohne `done`; der Middleware-Log hat die Zeile *"claude CLI ended the turn
with an error result"* mit dem Originaltext.

**Gedächtnis (#1087).** Der Replay-Tail aus dem `ChatSessionStore` (#1180) hat jetzt die
Tiefe des Operator-Werts `context_tail_size`: `buildOrchestratorForAgent` reicht
`deps.contextRetriever.tailSize` als `sessionTailSize` durch (neuer Getter auf
`ContextRetriever`). Ohne Retriever bleibt es bei 10.

**Knowledge Graph (#1391).** Zwei neue Hooks am `CliChatAgent`, verdrahtet in
`buildOrchestratorForAgent`:

- `recallContext` → `Orchestrator.recallCliContext(input)`: derselbe
  `retrievePriorContext` wie im In-Process-Turn (Graph-Tail, Entitäten, Volltext,
  Pläne/Prozesse/Insights, Session-Briefing, mit Audience-Floor und Context-Memory-
  Isolation). Der Text kommt über stdin vor den Verlauf (`System Hint:`-Kopf,
  Rollenmarker neutralisiert), nie über argv; die `kg_recall`/`kg_graph`-
  Annotationen gehen vor dem Spawn raus. Deadline 15 s (`recallTimeoutMs`). Nur für
  Chat-Turns (`sessionScope` gesetzt), nie für CLI-Sub-Agenten.
- `recordTurn` → `Orchestrator.recordCliTurn(input, turn)`: nach einem erfolgreichen Turn
  und vor dem `done` dieselbe Persistenz wie im In-Process-`done`-Zweig —
  `SessionLogger.log` (Markdown-Transkript, Chat-Session-Spiegel, Graph-`Session`/`Turn`
  mit Capture-Filter, `Run`/`ToolCall` aus dem Run-Trace), Faktenextraktion,
  Palaia-Excerpt, Auto-Promotion, KG-Insert-Puls und `onAfterTurn` (mit der
  Turn-ID der CLI, derselben wie in der Kosten-Ledger-Zeile; `onBeforeTurn` läuft auf
  diesem Weg nicht). Der Trace-Owner wird wie im In-Process-Pfad aufgelöst
  (`runTraceUserSpread`). `turnId`,
  `palaiaExcerpt` und `autoPromotedMkId` reiten auf dem `done`. Den Run-Trace baut
  `CliToolTrace` (`cliTurnRecord.ts`) aus den `tool_use`/`tool_result`-Events der CLI;
  alle Calls sind `agentContext: 'orchestrator'`, der Präfix `mcp__idaria__` wird
  abgeschnitten.

Beide Hooks laufen im beim Turn-Einstieg gefangenen Async-Kontext (#1016) und können den
Turn nicht scheitern lassen: ein Fehler wird geloggt, der Turn läuft ohne Recall bzw. die
Antwort geht ohne Record raus. Ein gescheiterter Turn wird nie aufgezeichnet.
Turn-Budget- und Idle-Timer werden gelöscht, sobald die CLI beendet ist, damit ein
langsamer Record keinen falschen Timeout meldet. Bekannte Unschärfe: die
Memory-Bindung (`bindTurnMemoryForTurn`) läuft für Recall und Record je einmal, im
`members`-Modus also zwei Roster-Lookups pro Turn. Kein Privacy
Shield auf diesem Weg: Recall-Text und persistierte Zeile sind unmaskiert
(`docs/security-architecture.md` §3a). Der Replay-Tail bleibt beim rohen Session-Store,
weil der Capture-Filter kurze Turns aus dem Graph-Tail fallen lässt; Graph-Tail und Replay
können sich im Prompt daher teilweise überschneiden.

**`memory`-Tool (#1102).** Der Registry-Eintrag `memory` gehört dem Memory-Plugin
(Handler auf dem rohen Root-Store, prozessweit), darf also nie über den Loopback laufen.
Stattdessen bindet `CliChatAgent` pro Turn (`bindTurnMemory` →
`Orchestrator.bindCliTurnMemory` → `bindTurnMemoryForTurn`, also `MemoryBinder` wie
In-Process, plus Readiness-Gate des Memory-Plugins) einen Handler. Ist einer da,
annonciert der Turn `CLI_MEMORY_TOOL_SPEC` (die sechs Kommandos als JSON-Schema, geteilt
mit dem Sub-Agent-Memory-Tool aus #904) und reicht dem Loopback-Server
`turnMemoryDispatch` statt der geteilten `ToolDispatchService`: `memory` geht an den
gebundenen Handler, alles andere an die geteilte Dispatch; die Memory-Regeln
(`CLI_MEMORY_RULES` plus Tier-Block) kommen in den System-Prompt. Wirft
`MemoryBinder.forOrigin`, gibt es wie In-Process den agent-privaten Stack. Ohne Handler,
nach der 15-s-Deadline oder bei Fehler kein Tool (ein `memory`-Call wird dann
abgewiesen), und der Ehrlichkeitssatz nennt das Gedächtnis weiter als fehlend. Bekannte
Lücken gegenüber In-Process: kein `memoryFileRead`-Flag (Fresh-Check), ein geworfener
Handler-Fehler wird nicht serverseitig geloggt, und die Memory-Bindung läuft pro
CLI-Turn dreimal (Tool, Recall, Record).
`LoopbackMcpServerDeps.dispatch` ist dafür auf `Pick<ToolDispatchService, 'dispatch'>`
verengt. Voraussetzung der Entscheidung (Marcel, 2026-10-16): Memory darf keine
Daten tragen, die Privacy Shield dem Modell vorenthalten hat. Darum verweigern die
Memory-Namespacer jetzt `/memories/chat-sessions/` (`MemoryPathDenied`) — dort liegen
die vom Shield gerenderten Tabellenzeilen; vorher per `view` im Klartext erreichbar,
auch auf dem API-Weg.

Weiter offen: der Antwort-Prüfer (`VerifierService` hängt am In-Process-`Orchestrator`
mit Re-Entry und Privacy-Hand-over; der CLI-Zweig kehrt vorher zurück) — die
Abo-Seite sagt das dem Operator jetzt (`adminSubscriptionClis.explainer.featureNote`).

### Kosten-Ledger nimmt Abo-Turns (OM-103)

Graph-Migration **0032** (`packages/harness-knowledge-graph-neon/src/migrations/`) ergänzt
`token_usage.reference_cost_usd`. Ein Abo-Turn schreibt `cost_usd = 0` (die Pauschale ist
kein Preis pro Call) und legt den vom CLI gemeldeten `total_cost_usd` daneben. Keine
Summe im Dashboard fasst diese Spalte an.

`UsageRecord` akzeptiert dafür ein explizites `costUsd` und ein `referenceCostUsd`.
Erfasst wird an zwei Stellen: `cliChatAgent.ts` (Chat-Turn, Quelle `claude-cli`) und
`platform/claudeCliAdapter.ts` (Shape-2-Completion, Quelle `claude-cli-completion`).
`UsageTotals` bekommt `referenceCostUsd` + `subscriptionCalls`; gezählt wird über eine
**erschöpfende Liste** dieser beiden Quellen, nicht über ein Präfix — `source` ist bei
`withProviderUsageTracking` ein Aufrufer-Wert.

⚠️ Neue Codes gegen ein Schema vor 0032 lassen **jede** Usage-Erfassung und die ganze
Kostenseite fehlschlagen, nicht nur die Abo-Zeilen. Migration vor Deploy.

### Kosten-Ledger: Turn-Zuordnung (#1098)

Graph-Migration **0033** ergänzt `token_usage.turn_id` + `provider` (beide NULL-bar,
partieller Index auf `turn_id`); `created_at` schreibt der Recorder jetzt explizit zum
Aufrufzeitpunkt (`occurredAt`), nicht mehr per `DEFAULT NOW()` beim 5-s-Flush.
Gruppierschlüssel ist `turn_id` — `session_id` bleibt best-effort (`http-default`, #445).

Die IDs kommen über `setUsageContextProvider` (`@idaria/usage-telemetry`); der
Orchestrator registriert `currentUsageContext` aus `turnContext.ts`. Der liefert nur für
den **eigenen** Turn-Scope des Orchestrators etwas (erkennbar an gesetztem
`sessionScope`). Die Platzhalter-Scopes der Routen/Adapter (`http-chat-<scope>`, `''`)
ergeben NULL statt einer plausiblen, falschen ID. `CliChatAgent` hat keinen
Orchestrator-Scope und übergibt eine eigene Turn-ID pro Lauf explizit — explizite IDs
gewinnen immer.

Offen: Verifier-Zeilen (laufen nach dem Turn-Scope) und `claude-cli-completion` bleiben
NULL, bis der Orchestrator seine Ledger-Turn-ID nach außen gibt. Für den Verifier
liegt die Turn-ID inzwischen vor: die `PrivacyEgressContinuation` trägt sie als
`receiptId`, solange der Verifier läuft — die Ledger-Attribution kann daran
anknüpfen (Privacy-Hand-over, siehe Turn-Receipts). ⚠️ Wie bei 0032:
Migration vor Deploy, sonst verwirft jeder Flush den ganzen Batch.

### Kosten-Ledger: Lücken und Dashboard-Korrektheit (#1388, #1390, #1392, #1393, #1396)

Capture-Seams, die vorher fehlten: `completeWithFallback` (gepufferter
Orchestrator-Pfad hinter `runTurn()` — Routinen, Trigger-Turns (Agent-Builder-
Schedules, Hooks, Wakeups; `src/triggers/kernelExecutors.ts`),
`ChatAgent.chat()`) schreibt pro Modell-Call eine Zeile (`source` = Stream-Label,
`provider` = der tatsächlich antwortende Provider, auch nach Fallback).
Plugin-`ctx.llm` schreibt `plugin <id>` (Builder-Preview: `plugin <id> (preview)`)
über `platform/pluginLlmUsage.ts`. Alle Orchestrator-Seams — auch der
gestreamte Pfad — überspringen Provider, die selbst buchen
(`providerRecordsOwnUsage` in `@idaria/usage-telemetry`, heute die Provider-ID
`claude-cli`) — sonst zählt jeder Abo-Call doppelt. Folge: ein auf `claude-cli`
laufender Sub-Agent erscheint nur als `claude-cli-completion`, nicht unter
`sub-agent <name>`. ⚠️ Die Prüfung hängt an der Provider-ID, nicht am
Wire-Format; ein zweiter Provider auf dem `claude-cli`-Wire bräuchte einen
eigenen Eintrag. `BuilderAgent.runTurn`
öffnet einen Turn-Scope (`sessionScope: builder:<draftId>`), damit
Builder-Zeilen `turn_id`/`session_id` tragen.

Lesepfad: `GET /api/usage/dashboard?…&tz=<IANA>` schneidet Buckets in dieser
Zone (Default `UTC`) und rundet `since` immer auf den Bucket-Anfang in dieser
Zone ab — Totals und Chart decken denselben Zeitraum. Stündliche Buckets sind
nach Instant gruppiert (DST-sicher); eine Zone, die Postgres nicht kennt, fällt
auf UTC zurück; `bucket=hour` verlangt `since`. Die Zeitreihe ist lückenlos (Leer-Buckets =
0). `byModel`/`bySource` tragen `cacheCreationTokens`; `bySource` faltet alle
`sub-agent builder-*` zu einer Zeile (`group: 'builder'`, `members`) und kappt
nach `BY_SOURCE_LIMIT` (10) auf eine `other`-Zeile.

„Preis unbekannt" (#1389) wird beim Lesen aufgelöst, ohne Schema-Änderung
(`priceResolution.ts`): Eine metered Zeile mit Tokens und `cost_usd = 0` hatte
beim Schreiben keinen Preis. Hat ihr Modell weiterhin keinen Eintrag
(`hasKnownPrice`), zählt sie in `totals.unpricedCalls` / `totals.unpricedModels`
und im `unpricedCalls` ihrer `byModel`/`bySource`-Zeile (auch in `other`
gefaltet) und steht in keiner Kostenzahl. Hat ihr Modell inzwischen einen
Preis > 0, wird sie zur Lesezeit aus ihren Tokens bepreist (pro Call, wegen
Long-Context-Tier) — Totals, Zeilen und Zeitreihe sind dann höher als
`SUM(cost_usd)`; das Ledger bleibt append-only, kein Backfill. Abo-Zeilen
(OM-103) sind nie „Preis unbekannt". Ein lokales Modell verliert den Hinweis
durch einen expliziten $0-Eintrag in der Preistabelle.

Cache-Ersparnis: `totals.cacheSavingsUsd` und `byModel[].cacheSavingsUsd`
(nur gesetzt, wenn ≠ 0) = Cache-Reads zum vollen Input-Preis minus Cached-Preis,
abzüglich des Write-Aufschlags (`CACHE_WRITE_MULTIPLIER − 1`), über
`computeCacheSavingsUsd`. Nur metered Calls (Abo-Calls kosten so oder so
nichts); unbekannte Modelle sparen 0. Gerechnet auf Modell-Summen zum
Basis-Tarif — der Long-Context-Tier (Haiku 5.5 > 100k) fehlt, die Zahl ist dort
eine Unterschätzung. Kann negativ werden (mehr geschrieben als gelesen).
`costUsd + cacheSavingsUsd` = Kosten ohne Cache.

EUR-Ansicht: Die Antwort trägt `fx: { eurPerUsd, date, source: 'ECB' } | null`
(`exchangeRate.ts`). Quelle ist der EZB-Tageskurs
(`eurofxref-daily.xml`), 6 h gecacht; nach einem Fehler bleibt der letzte Kurs
stehen und der nächste Versuch kommt frühestens nach 10 min. Die Route wartet
höchstens 1,5 s auf einen Refresh und antwortet sonst mit `fx: null` (der
Refresh läuft weiter und füllt den Cache). `USAGE_FX_DISABLED=true` schaltet
den Abruf ab. Das Ledger bleibt USD; die Web-UI rechnet nur zur Anzeige um,
nennt Kurs und Datum unter den Gesamtkosten und startet auf `de` in EUR, sonst
in USD (Umschalter EUR | USD, nur wenn ein Kurs da ist).

Noch offen: der Verifier läuft nach dem Turn-Scope (Zeilen ohne Turn-ID,
siehe #1098); `ctx.llm` liefert keine Cache-Zahlen (Plugin-Vertrag hat keine);
ein `ctx.llm`-Call innerhalb verschachtelter Scopes ohne `sessionScope`
(`pluginContext.callTool`, skill-gebundene Tools) bleibt ohne Turn-Zuordnung;
Extras/Verifier über `withProviderUsageTracking` auf `claude-cli` zählen
weiterhin doppelt (älter als dieser Fix).

### Systemstatus: "Letzter Turn" (OM-100b, §3)

Neue Route **`GET /api/v1/admin/last-turn`** (auth required, `routes/adminLastTurn.ts`) →
`{ lastTurn: { status, at, errorCode?, errorMessage?, cliVersion?, minCliVersion? } | null }`.
Gespeist aus beiden Chat-Routen, gehalten in `platform/lastTurnOutcome.ts` — bewusst
prozess-lokal, weil es eine Aussage über *diese* Laufzeit ist; ein Neustart ist die
Abhilfe, kein Zustand, der ihn überleben soll. `null` heißt "seit dem Start lief kein
Turn" und wird als *unbekannt* gerendert, nicht als grün.

Fehlerklassen: `cli_incompatible` (aus `CliIncompatibleError`, mit installierter und
geforderter CLI-Version), `cli_timeout`, `orchestrator_failure`.

**Die Falle, die das Ganze fast unbrauchbar gemacht hätte:** Keine der beiden Runtimes
*wirft* bei einem gescheiterten Turn. `CliChatAgent.chatStream` und
`Orchestrator.chatStream` melden den Fehler als `error`-Event und laufen dann normal aus.
Wer im Streaming-Handler nach dem Drain "Erfolg" schreibt, protokolliert genau die tote
Beta-Runde als lauter Erfolge. Der Handler liest das Ergebnis deshalb vom Draht.
`cli_timeout` wird über den Wortlaut *"CLI timed out after &lt;n&gt;ms"* erkannt — der
Produzent in `cliChatAgent.ts` trägt einen Kommentar, dass das ein Vertrag ist.

Das Dashboard zeigt eine eigene Karte und setzt zusätzlich LLM-Provider und
Orchestratoren auf "Aufmerksamkeit nötig", wenn der letzte Turn scheiterte — beide Karten
beantworten Konfigurationsfragen und waren wahrheitsgemäß grün, während der Chat tot war.

### Turn-Budget als Setup-Feld (OM-104, §10)

Orchestrator-Setup-Feld **`cli_turn_seconds`** → `spawnTimeoutMs` des `CliChatAgent`.
Reihenfolge: Setting > ENV `IDARIA_CLI_SPAWN_TIMEOUT_MS` > Default 600 s. Leer/0 heißt
"nicht gesetzt", damit ein leeres Feld die ENV nicht überschreibt. UI auf der
LLM-Zugang-Seite, Reiter Abos; sie schreibt über den normalen Plugin-Config-PATCH, das
Plugin reaktiviert, kein Neustart.

Der Wert erreicht **beide** Bauwege: den Default-Agenten und jeden Agenten, den die
Registry baut (`registry/applyDiff.ts` `buildForAgent` reicht `cliTurnSeconds` wie
`maxTurnSeconds` durch). Mit DB läuft der Web-Chat auf dem Registry-Fallback-Agenten;
bis #1077 fehlte dort der Forward, das Setting war auf echten Deployments wirkungslos.
Pins: `middleware/test/buildForAgentCliTurnBudget.test.ts` (ohne DB) und
`middleware/test/subscriptionParity/cliTurnBudgetRegistry.pg.test.ts` (echtes `activate()`
gegen Postgres, prüft `spawnTimeoutMs` eines von der Registry gebauten Agenten).

Die UI (`TurnBudgetField`) sperrt Eingabe und Speichern, solange der aktuelle Wert nicht
geladen ist, und bietet nach einem Ladefehler "Erneut laden" an. Ein leeres Speichern
PATCHt `null` und darf deshalb nur nach erfolgreichem Laden möglich sein. Akzeptiert werden
nur ganze Zahlen 30–3600 (`/^\d+$/`, plus `validity.badInput`). Ein gespeicherter
Bruchwert wird so angezeigt, wie der Orchestrator ihn liest (`Number()`), und beim nächsten
Speichern abgelehnt.

### `manage_routine` bekommt den Principal (OM-82)

Root Cause war nicht der Transport. `#993` (Kontext über die Prozessgrenze restaurieren)
und `#1016` (stale Kontext hart ablehnen) haben den Transport eines Wertes gehärtet, den
auf dem Web-Chat **nie jemand gesetzt hat**: einziger Schreiber von `routineTurnContext`
ist `RoutinesIntegration.captureRoutineTurn`, und das ruft nur der Teams-Adapter.
`routineTurnContext.current()` war den ganzen Turn `undefined`, also lehnte das Tool ab.

`routes/chat.ts` installiert den Kontext jetzt selbst, außen um den Turn (die
CLI-Bridge snapshottet den Async-Kontext am öffentlichen Einstieg, erwischt also beide
Stores). Drei Entscheidungen, die dazugehören:

- **Identität nur aus der Session** (`req.session.idaria_user_id`), nie aus
  `resolveUserId()`. Das fällt auf den Client-Header `x-user-id` zurück, und
  `manage_routine` scopet `pause`/`resume`/`delete` auf `(tenant, userId)` (#1025) — ein
  gefälschter Header wäre fremde Routinen verwalten. Der `#1016`-Guard fängt das nicht:
  beide Seiten seines Vergleichs kämen aus derselben Fälschung.
- **Anonym ⇒ gar kein Kontext.** Der Guard *lehnt ab*, wenn ein Kontext da ist, der Turn
  aber keine `userId` zum Vergleichen hat. Ein anonymer Kontext würde die freundliche
  Tool-Absage in einen harten Guard-Fehler verwandeln.
- **`run`, nicht `enter`,** auf beiden Routen. Der Generator wird hier erzeugt *und*
  ausgelesen, also deckt ein normaler Scope jedes `.next()` ab und endet sauber;
  `enterWith` hätte den Principal ohne Scope-Ende auf der Request-Kette liegen lassen, und
  die In-Process-Runtime hat keinen Owner-Guard, der so etwas abfinge.

Kanal ist `web`. `list`/`pause`/`resume`/`delete` funktionierten damit sofort; `create`
scheiterte noch mit *"no proactive sender registered for channel 'web'"* — geschlossen
durch den Web-Sender unten.

#### Web-Sender (#1071)

`middleware/src/plugins/routines/webChatProactiveSender.ts`, vom Kernel in
`initRoutines({ proactiveSenders })` registriert — also nur **mit Postgres**. Ohne
`DATABASE_URL` ist das Routines-Feature samt Tool gar nicht verdrahtet, exakt wie vorher.

- **Zustellfläche ist der Chat-Verlauf selbst:** `ChatSessionStore`
  (`/memories/chat-sessions/<id>.json`), derselbe Store, aus dem die Web-UI hydratisiert.
  Ein Lauf hängt eine Assistant-Nachricht mit Marker `proactive: { deliveredAt,
  routineId?, routineName? }` an den Chat an, in dem die Routine angelegt wurde
  (`ChatSessionStore.appendProactiveMessage`). **Live-Signal (#2354, ADR-0321):** nach dem
  Anhängen ruft der Sender `onDelivered`, der Kernel veröffentlicht auf dem prozesslokalen
  `ChatDeliveryBus` (`src/routes/chatDeliveryEvents.ts`), und
  `GET /api/chat/sessions/:id/events` (SSE, nur für den Besitzer des Chats, sonst 404; an die
  Sitzung gebunden wie der Builder-Stream, `watchStreamSession`; Heartbeat 25 s) schickt
  `event: delivery` mit `{ type, sessionId, deliveredAt }` — nie den Text. Die Web-UI hält
  pro aktivem Chat eine `EventSource` offen und liest bei jedem Signal neu (s. u.); der
  60-s-Poll bleibt als Rückfall (Stream weg, Zustellung aus einem anderen Prozess).
  Außerdem liest die Web-UI die aktive Session **additiv** neu
  (`refreshProactive` → `mergeProactiveFromRemote`, nie ein PUT, übersprungen solange ein
  Turn streamt): wenn `/chat` mountet — der `ChatSessionsProvider` sitzt im Root-Layout
  und hydratisiert nur einmal pro Full-Load, ein In-App-Wechsel von `/routines` nach
  `/chat` sähe sonst nichts —, wenn die Hydration fertig ist, wenn der aktive Chat
  wechselt, wenn der Browser-Tab wieder sichtbar wird und wenn das Fenster den Fokus
  zurückbekommt (ein Desktop-/Electron-Fenster wird nie "hidden"). Die Antwort des PUT
  (das gemergte Dokument) wird ebenso eingefaltet. Re-Read, Einfalten, Clear-Epoche und
  die Visibility-/Focus-Listener stecken im Hook `useProactiveRefresh`
  (`web-ui/app/_lib/chatProactiveRefresh.ts`), den `useChatSessions` einbindet. Findet
  ein Re-Read nichts Neues, bleibt der State-Array identisch (`foldProactive` gibt `prev`
  zurück) — kein Re-Render, kein localStorage-Write. Faltet ein Re-Read eine Zustellung
  ein, schreibt `persistFoldLocally` nur diese Zustellung in die EINE, frisch aus
  localStorage gelesene Session (`foldIntoStored`; eine dort fehlende Session bleibt
  gelöscht, ein neueres `resetAt` gewinnt), und der debouncte Gesamt-Array-Write wird für
  reine Fold-Änderungen übersprungen (`isFoldOnlyChange`), solange kein lokaler Edit
  aussteht. Da jede idaria-Seite den Chat-Sessions-Provider mountet, überschreibt ein
  veralteter Tab, der wieder Fokus bekommt, so weder, was ein anderer Tab gespeichert hat,
  noch holt er dort gelöschte Chats zurück. Ein Re-Read
  oder PUT-Answer, der **vor** einem "Chat leeren" angefragt wurde, wird verworfen
  (Clear-Epoche pro Session), ebenso jeder, der beantwortet wird, **während** der Reset
  noch läuft (`beginClear`/`endClear`) — sonst kämen die gerade gelöschten Zustellungen
  zurück. Offline-User sehen die Nachricht beim
  nächsten Öffnen; die UI zeigt ein Badge "Geplante Routine · <Name>".
- **Hydration faltet, ersetzt nicht.** Eine Zustellung macht die Server-Kopie neuer. Die
  Server-Kopie kennt aber nur, was `MessageSchema` deklariert (zod strippt den Rest):
  Attachments, Privacy-Receipts, Routing, Persona, Follow-ups … gibt es nur im Browser.
  `reconcileNewerRemote` vergleicht die Turns (Nicht-Proactive-Nachrichten) Position für
  Position. Ein Server-Turn passt zum lokalen, wenn (a) die Ids gleich sind **und** die
  lokale Nachricht fertig ist (`streaming !== true`) und ihr getrimmter Inhalt dem des
  Servers gleicht, oder (b) der Server-Turn eine Mirror-Id trägt (`srv-u-…`/`srv-a-…`, vom
  SessionLogger geschrieben, bevor der Client-PUT sie ersetzt) und die lokale Nachricht
  gleiche Rolle, gleichen getrimmten Inhalt hat, fertig und nicht `error` ist — die Regel
  der Mirror-Idempotenz (`appendTurnUnlocked`). Drei Fälle:
  - **Alle Turns passen, gleiche Anzahl:** lokale Kopie bleibt, Zustellungen werden
    eingefügt, der Titel kommt vom Server. Hat ein Mirror-Turn gepasst, folgt ein
    Catch-up-PUT, der die `srv-*`-Ids durch die des Clients ersetzt (Titel dann lokal,
    s. u.).
  - **Server-Turns sind ein echtes Präfix der lokalen:** der Browser ist voraus (ein
    Turn-PUT scheiterte, ohne gespiegelt zu werden). Lokale Kopie bleibt, Zustellungen
    werden eingefügt, Catch-up-PUT (der Merge-PUT behält die Zustellungen). Das gilt auch
    für eine Server-Kopie **ohne** Turns, aber mit Zustellung: der erste Turn des Chats
    hat die Routine angelegt und sein PUT scheiterte. "Auf anderem Gerät geleert, danach
    zugestellt" hinterlässt dieselbe Form; unterschieden wird über `resetAt`
    (`clearedElsewhere`): `resetMessages` stempelt es (Server-Uhr), `mergeServerProactiveMessages`
    trägt den gespeicherten Wert über jeden PUT (ein Client kann ihn weder setzen noch
    löschen), `GET` liefert ihn, `coerceSession` liest ihn, und `clearMessages` merkt sich
    den `resetAt` eines selbst ausgeführten Resets lokal. Ein Reset, den dieser Browser
    **nicht** kennt und der nicht älter als sein letzter lokaler Stand (`updatedAt`) ist →
    das Leeren gewinnt (Server-Kopie, kein PUT); sonst gewinnen die Turns. So schiebt ein
    veraltetes Gerät geleerte Turns nicht mehr zurück auf den Server, wo der
    Subscription-CLI-Tail sie dem Modell replayed hätte.
  - **Alles andere** — Turn von einem anderen Gerät, eine lokal nur teilweise vorhandene
    Antwort unter gleicher oder Mirror-Id (Reload mitten im Stream, Tab geschlossen bevor
    der debouncte localStorage-Write nachzog), Leeren/Reset ohne spätere Zustellung
    (Server ganz ohne Nachrichten; das wird geloggt) → Server-Kopie gewinnt wie vor
    #1071, kein PUT.
  - **Titel bei Catch-up-PUT:** immer der lokale. Der Server hat den letzten Write dieses
    Browsers nie bekommen, sein Titel kann also noch der Default ("Neuer Chat") sein, den
    der gescheiterte PUT ersetzt hätte — der Catch-up würde den Rückfall persistieren.
  - **Nicht synchronisierte Umbenennung:** `renameSession` setzt lokal `titleUnsynced`
    (nur localStorage, nie gesendet); jeder erfolgreiche PUT mit diesem Titel löscht es.
    Bei gleichen Turns und abweichendem Titel gewinnt der lokale Titel, wenn er
    `titleUnsynced` ist (Catch-up-PUT) — sonst hätte eine Zustellung, die die
    Server-Kopie neuer macht, die gescheiterte Umbenennung still zurückgedreht. Ohne das
    Flag gewinnt der Server-Titel (Umbenennung auf anderem Gerät).
- **Delivery-Handle:** `conversationRef = { kind: 'http-chat', sessionScope, sessionId? }`.
  `sessionId` wird serverseitig nur gesetzt, wenn die `sessionId` des Requests wirklich der
  Scope des Turns ist (nicht unter Debug-`scope`, nicht bei `http-default`). Fehlt sie,
  lehnt `createRoutine` schon beim Anlegen ab (`ProactiveSender.validateConversationRef`,
  optionaler Hook im middleware-internen Interface, nicht in `@idaria/plugin-api`). Alte
  `web`-Zeilen kann es nicht geben — `create` scheiterte dort immer.
- **PUT merged statt überschreibt.** Die Web-UI PUTtet nach jedem Turn das *ganze*
  Dokument aus einer beim Seitenladen hydratisierten Kopie. `PUT /api/chat/sessions/:id`
  läuft deshalb über `ChatSessionStore.saveFromClient` → `mergeServerProactiveMessages`:
  server-geschriebene Proactive-Nachrichten, die im Body fehlen, bleiben erhalten (vor der
  ersten späteren User-Nachricht einsortiert, nie zwischen Frage und Antwort). Der Marker
  zählt nur aus der Server-Kopie; eine Nachricht mit einem Marker, den die Server-Kopie
  nicht hält (Chat auf anderem Gerät geleert/gelöscht, oder vom Client gefälscht), wird
  **verworfen** (`WARN`-Log mit Anzahl und Session-Id) — nicht als normale
  Assistant-Nachricht behalten: so überlebte sie das Leeren, landete im Modell-Tail
  (`chatSessionTailTurns` überspringt nur markierte Nachrichten) und zählte bei der
  nächsten Hydration als Turn, den der Browser nicht hat, sodass die Server-Kopie die
  lokale samt Attachments ersetzte. Die Web-UI zählt zusätzlich jede Nachricht mit
  `proactive-*`-Id nie als Turn (`isRoutineDelivery`). Ein PUT mit
  `messages: []` ist **kein** "Chat leeren" mehr: genau das PUTten auch das Umbenennen
  eines geleerten Chats, der Catch-up eines veralteten Tabs und ein neuer Chat, und
  jedes davon hat ungesehene Zustellungen gelöscht. Leeren ist explizit
  `POST /api/chat/sessions/:id/reset` (`resetMessages`); `clearMessages` in der Web-UI
  ruft es selbst auf und PUTtet danach die geleerte Kopie aus dem committeten State
  (`sessionsRef`). Scheitert der Reset auch im zweiten Versuch, ist der Chat nur im Browser
  geleert (der PUT ersetzt nur die Turns, Zustellungen bleiben); `clearMessages` liefert
  dann `'partial'`, und die Chat-Seite sagt, dass der Server die Unterhaltung — mindestens
  ihre geplanten Nachrichten — noch halten kann (`chat.resetPartialNotice`, en + de; war
  auch der PUT nicht erreichbar, hält er die ganze Unterhaltung). Ist der Chat in diesem
  Tab gar nicht geladen, wird nichts gesendet und `'not_loaded'` geliefert (kein Hinweis). Umbenennen liest nicht mehr vorab, sondern
  faltet die PUT-Antwort ein. `MessageSchema` kennt
  `proactive`, sonst entfernt zod ihn beim nächsten PUT (die #445-Falle). Ist die
  gespeicherte Datei korrupt (JSON nicht parsebar, `SyntaxError`), überschreibt der PUT
  sie wie vor #1071 (repariert sie, `WARN`-Log); jeder andere Lesefehler lässt den PUT
  scheitern, statt ungesehene Zustellungen samt Marker endgültig zu verwerfen.
- **Nur die Web-UI legt Sessions an (#1637).** `appendTurnFromServer` hängt nur an eine
  **vorhandene** Session an und legt keine mehr an — dieselbe Regel wie
  `appendProactiveMessage`. Vorher entstand für jeden Turn, dessen *sanitisierter* Scope
  `ID_RE` passierte, ein Dokument: `@idaria/ui-channel::<user>::<id>` →
  `idaria-ui-channel-<user>-<id>`, `routine:<id>` → `routine-<id>`; nur `http-`/`teams-`
  waren ausgenommen, und die Web-UI listete Canvas-, Routinen- und Discord-Unterhaltungen
  als Chats. Der SessionLogger prüft `isChatSessionScope` jetzt auf dem **rohen**
  `entry.scope` (Web-Turns tragen die Session-UUID unverändert, `routes/chat.ts`
  `resolveScope`). Altlasten erkennt `isServerMirroredSession` (Id weder UUID noch das
  `id-<t>-<r>`-Fallback des Clients **und** jede Nachricht mit `srv-`-Id; ein leeres
  Dokument ist ein Web-Chat vor seinem ersten Turn) — dieselbe Regel steht dupliziert in
  `web-ui/app/_lib/chatSessions.ts`, weil die Web-UI das Paket nicht importieren kann.
  `list()` räumt sie **einmal pro Store-Instanz** ab (`purgeServerMirrored`: Entscheidung
  unter dem Session-Lock erneut gelesen, Löschung über den Dateinamen und nur bei
  gleicher `id`, Fehler pro Datei mit Retry beim nächsten `list()`, `WARN` mit den Ids) —
  vor dem Directory-Check, weil der letzte gelöschte Eintrag das Verzeichnis mitnehmen
  kann. `saveFromClient` wirft `ServerMirroredSessionError`, wenn ein Client so ein
  Dokument **neu** anlegen will (Browser mit gecachter Kopie von vor dem Purge) →
  `PUT /api/chat/sessions/:id` antwortet `409 server_mirrored_session`; Updates eines
  vorhandenen Dokuments bleiben erlaubt. Die Hydration der Web-UI verwirft eine solche
  nur-lokale Kopie, statt sie zu pushen. Preis: die Wiederherstellung nach einem Reload
  mitten im Stream setzt voraus, dass der Create-PUT des Clients angekommen ist.
- **Per-Session-Lock, modulweit, nur in-process.** Append, Merge-Save,
  `appendTurnFromServer`, `captureSnapshot`, `clearSnapshot`, `resetMessages` und `delete`
  laufen unter einem Lock pro Session-Id, den **alle** `ChatSessionStore`-Instanzen teilen
  (`buildOrchestrator` baut eine pro Agent, alle über dasselbe
  `/memories/chat-sessions`). Damit ist auch der SessionLogger-Mirror eines Registry-Agents
  gegen Web-Sender und PUT-Route serialisiert, und ein DELETE kann nicht von einem
  parallelen Read-Modify-Write zurückgeholt werden. Er gilt **nicht** über Prozesse
  hinweg — bei mehreren Middleware-Instanzen auf einem geteilten Memory-Store bleibt ein
  Fenster. Die Idempotenz-Prüfung des Mirrors (`appendTurnUnlocked`, "letzte zwei
  Nachrichten") überspringt Zustellungen, sonst würde eine Zustellung zwischen Client-PUT
  und Mirror desselben Turns ihn als `srv-u`/`srv-a` doppelt speichern.
- **Gelöschter Chat wird nicht wiederbelebt — und kostet keinen Agent-Turn.** Der optionale
  Sender-Hook `checkDeliverable` läuft im Runner **vor** dem Agent-Turn und wirft
  `ProactiveTargetGoneError` (*"web chat conversation '<id>' no longer exists"*); dasselbe,
  wenn der Chat während des Turns verschwindet (`send`). Der Runner pausiert die Routine
  dann (unscoped, System-Aktion), meldet sie beim Scheduler ab und schreibt nach
  `last_run_error` *"…; the routine was paused — if the chat still exists in your browser,
  open it and resume the routine; otherwise delete the routine and create it again from an
  existing conversation"* (ein nur serverseitig fehlender Chat wird beim Laden im Browser
  wieder gespeichert). "Jetzt" auf die pausierte Routine nennt beide Wege
  (`routines.actions.triggerNotActive`). Ein fehlender Store (LLM-Key noch nicht gesetzt) ist dagegen ein
  normaler Fehler; die Routine bleibt aktiv. Ein Fire auf eine nicht mehr aktive Routine
  wird übersprungen, **ohne** einen Lauf aufzuzeichnen (früher `ok`, was den
  `last_run_error` mit der Pausen-Erklärung überschrieb). "Jetzt" auf eine pausierte
  Routine: `triggerRoutineNow` wirft `RoutineNotActiveError`, `POST
  /api/v1/routines/:id/trigger` antwortet 409 `routines.not_active` (Routinen-Seite:
  `routines.actions.triggerNotActive`), die Smart-Card sagt "ist pausiert".
- **Nur Text.** `cardBody`/`approval` werden stillschweigend ignoriert; `message.text`
  trägt schon den Markdown-Fallback, und das Session-Schema persistiert keine
  Attachments. Verworfene Attachments und ein verworfenes `message.interactive` (Kind
  wird genannt) werden auf Warn-Level geloggt (`console.warn`) **und** am Marker
  festgehalten (`proactive.droppedAttachments`, `proactive.droppedInteractive`); die
  Web-UI nennt sie unter dem Badge aus dem Katalog (`chat.proactiveDroppedAttachments`
  mit ICU-Plural, `chat.proactiveDroppedInteractive`, en + de). Der gespeicherte Text
  bleibt die Ausgabe der Routine — keine englische Prosa darin. Eine **leere Antwort** (z. B. ein reiner
  Diagramm-Turn) wirft — der Lauf landet als `error` in `last_run_error` statt als `ok`
  ohne Zustellung.
- **`NO_REPLY` wird verworfen, nicht zugestellt.** Der Orchestrator-Systemprompt macht
  `NO_REPLY` zur Standardantwort einer Routine ohne Neuigkeiten. Der Web-Sender prüft das
  wie Teams, Telegram und die eingehende Web-Route (`isNoReply`, strikte und
  angehängte Form) **vor** dem Leer-Text-Wurf, loggt `logNoReplyDrop('web', …)` und
  schreibt nichts; der Lauf zählt als `ok`.
- **Nicht im Modellkontext.** `chatSessionTailTurns` überspringt Proactive-Nachrichten,
  sonst würde ein Report hinter einer unbeantworteten Frage als deren Antwort replayed —
  wie bei Teams, wo Routine-Turns unter `routine:<id>` laufen. Die Lücken-Prüfung des
  CLI-Tails (`buildOrchestrator.ts`, "Verlauf nicht lesbar") zählt sie ebenfalls nicht:
  ein Chat, der nur Zustellungen enthält, ist leer (`[]`), keine Lücke.
- **Owner:** unverändert. Identität nur aus der Session, `canTargetOthers: false`,
  `pause`/`resume`/`delete`/`trigger` owner-gescoped (#1025). Die `sessionId` kommt aus
  dem authentifizierten Turn des Erstellers.

**Follow-up (erledigt mit #1762, ADR-0180 — Chats gehören dem anlegenden Konto):** Chat-Sessions hatten keinen Per-User-Owner — `GET /api/chat/sessions` listete
alle Sessions jedem angemeldeten User, `PUT` nimmt jede Id, und ein Turn mit fremder
`sessionId` spiegelt schon heute in diesen Chat. #1071 **erweitert** diese Fläche leicht:
die `conversationRef.sessionId` stammt aus dem Request-Body des Erstellers, also kann
User A eine Routine anlegen, die *wiederkehrend* und mit Server-Badge in den Chat von
User B schreibt; B sieht die Routine nicht und kann sie weder pausieren noch löschen
(Routinen sind owner-gescoped). Das ist nicht Teil von #1071 und bleibt als Follow-up
offen (§13, *Web-Routine-Zustellung*; Security-Eintrag in `docs/security-architecture.md`
§3a); nötig ist Per-User-Ownership
der Chat-Sessions (Owner beim Anlegen stempeln, `GET`/`PUT`/`DELETE` und
`validateConversationRef` darauf prüfen). Weiterer offener Punkt: `validateConversationRef`
prüft nur die Syntax der `sessionId`, nicht ob der Chat existiert.

### Der Principal für *jeden* Kanal: Producer in `CoreApi` (#1086)

Der OM-82-Fix oben war route-lokal. Channel-Plugins hatten weiter keinen Producer:
`RoutinesIntegration.captureRoutineTurn` rief nur der (out-of-tree) Teams-Adapter. Kanäle
erreichen den Orchestrator über **zwei** Türen: `CoreApi.handleTurnStream`
(`middleware/src/channels/coreApi.ts`) oder direkt über die `chatAgent`-Capability. Keine
der beiden hat den Kontext gesetzt. `manage_routine` lehnte dort **alle fünf** Aktionen
ab, inklusive des lesenden `list` — auch auf den zwei Kanälen, die in diesem Repo liegen:
`@idaria/channel-api` (Public API) und `@idaria/ui-channel` (Canvas), beide über
`handleTurnStream`.

Der generische Producer sitzt in `handleTurnStream`. Das deckt **nicht** die Adapter ab,
die `chatAgent` direkt rufen — Stand 2026-09 sind das Teams, Telegram, Slack, Discord und
WhatsApp. Das Telegram-Repro aus #1086 hat also weiter keinen Kontext; es bekommt jetzt
aber eine ehrliche Antwort (`ROUTINE_NO_CONTEXT_ERROR`: in diesem Kanal nicht verfügbar,
Routines-Seite nutzen) statt „runtime wiring issue, melde das deinem Operator". Volle
Unterstützung dort braucht `captureRoutineTurn` / `beginRoutineTurn` im jeweiligen Adapter.
Fünf Entscheidungen, die zum Producer gehören:

- **Adapter-Kontext gewinnt — aber nur der eigene.** Ein Adapter, der `captureRoutineTurn`
  *vor* `handleTurnStream` ruft, hält den echten Zustell-Handle (bei Teams wäre das die
  Bot-Framework-`ConversationReference`; Teams selbst ruft allerdings `chatAgent` direkt und
  kommt hier nie an). Ihn mit dem generischen Ref zu
  überschreiben hieße: Routine wird angelegt, ist aber nicht zustellbar. Gleichzeitig hat
  `captureRoutineTurn` kein Scope-Ende (`enterWith`, #1016), ein gefundener Kontext kann
  also der des *vorigen* Turns sein. Der Producer fragt deshalb `hasContextFor(userId)`:
  gleiche `userId` ⇒ Adapter-Kontext bleibt, andere ⇒ stale, dieser Turn setzt seinen
  eigenen darüber.
- **`run`, nicht `enterWith` — pro `next()`.** `handleTurnStream` gibt ein
  `AsyncIterable` zurück; ein `run()` um den Aufruf deckt nur die synchrone Erzeugung des
  Iterators ab, denn der Generator-Body läuft erst beim `next()` des Consumers weiter.
  Gewrappt wird darum jeder Pull (`withRoutineTurnScope`). Ergebnis: Kontext über den
  ganzen Turn, Scope-Ende inklusive — auch wenn der Consumer früh ausbricht (`return()`).
- **Tenant kommt aus einer Quelle.** `IncomingTurn.tenantId` wenn der Kanal einen
  liefert (heute nur Canvas), sonst der Deployment-Tenant `graphTenantId` — derselbe Wert,
  den `routes/chat.ts` dem Web-Chat gibt. Zwei verschiedene Defaults hätten Routinen in
  Tenant-Töpfe gelegt, die sich gegenseitig nicht sehen: `list` liefert leer, ohne Fehler.
- **`userId` unverändert durchreichen.** Der #1016-Owner-Guard vergleicht den Kontext
  gegen `ChatTurnInput.userId`, und der Dispatcher füllt den aus demselben
  `turn.userRef.id` (`channels/orchestratorDispatcher.ts`). Jede Kanonisierung an dieser
  Stelle würde den Guard auf dem Subscription-CLI-Pfad jeden Dispatch ablehnen lassen.
- **`canTargetOthers` bleibt `false`.** Cold-Start-Outreach an *andere* Personen braucht
  eine Governance-Quelle; der Kern hat keine. Der generische Producer kann das Flag gar
  nicht ausdrücken — nur ein Adapter über `captureRoutineTurn`.

Verdrahtung: `createRoutinesIntegration` bekommt `beginRoutineTurn(info)`
(`@idaria/plugin-api` 1.18.0, additiv). Der Aufruf schreibt die Conductor-Channel-Bindung
**einmal** und liefert einen Runner zurück, der je *Segment* des Turns den Principal
setzt. Zwei Stufen statt einer, weil ein gestreamter Turn viele Segmente hat: eine Bindung
im Runner wäre ein Postgres-Upsert pro Text-Delta. Reminder/Approvals erreichen damit auch
Nicht-Teams-Kanäle, zum Preis von einem Write pro Turn. `index.ts` reicht das als
optionales `routineTurn` in `createCoreApi`; ohne Routines-Feature (kein Postgres) fehlt
die Option und `handleTurnStream` verhält sich exakt wie vorher.

Kanal-String ist der kurze Binding-Typ — `turn.channelType`, sonst über **denselben**
manifest-bewussten `channelTypeFor`, den auch der Dispatcher benutzt (eine Auflösung, nicht
zwei: sonst routet ein deklarierter `channel_type` den Turn anders, als die Routine
abgelegt wird). Genau dieser Schlüssel ist der, unter dem ein Plugin seinen
`ProactiveSender` registriert. Wer keinen registriert hat, bekommt bei `create` weiterhin
*"no proactive sender registered for channel '<x>'"*; `list`/`pause`/`resume`/`delete`
laufen.

Zwei Grenzen, die bewusst offen bleiben:

- **Der generische `conversationRef`.** Der Kern kennt die Wire-Shape eines Kanals nicht
  und legt darum `{kind:'channel', channelId, conversationId}` ab. Ein `ProactiveSender`,
  der so einen Ref bekommt, muss über `conversationId` zustellen; ein Adapter mit echtem
  Handle installiert weiter seinen eigenen Kontext (Teams) oder hebt einen gespeicherten
  Ref per `updateRoutineConversationRef` an. Heute betrifft das keinen ausgelieferten
  Sender: die beiden In-Tree-Kanäle registrieren keinen, Teams bringt seinen eigenen Ref
  mit. Dieser Ref landet jetzt auch in der Conductor-Channel-Bindung — ein Plugin, das
  einen `ProactiveSender` registriert, aber `captureRoutineTurn` nie ruft, wird also zum
  Zustellen auf eine Shape gebeten, die es nicht definiert hat (fehlgeschlagener Versuch,
  wo vorher gar keiner stattfand). Bindungen sind auf `(user, channel_type)` geschlüsselt,
  die generische Zeile kann die Teams-Zeile also nicht überschreiben.
- **Ein Mensch, mehrere Routinen-Besitzer.** `manage_routine` scopet Zeilen auf
  `(tenant, userId)`, und `userId` ist die *kanal-native* Id — der Wert, gegen den der
  #1016-Guard vergleicht. Web-Chat keyt auf `req.session.idaria_user_id`, der Canvas-Kanal
  auf `session.subject`, die Public API auf `key:<uuid>`. Derselbe Mensch sieht also pro
  Kanal seine eigene Routinen-Liste. Umgekehrt teilen sich alle Kanäle *eines* Tenants
  denselben `(tenant, userId)`-Topf: ein Kanal, der neu über `handleTurnStream` läuft, muss
  Ids liefern, die nicht mit den Ids eines anderen Kanals kollidieren können (Präfix wie
  `key:` / `telegram:`), sonst sehen zwei Personen dieselben Routinen. Der *Tenant* stimmt seit #1086 überein, die User-Id
  bewusst nicht — eine kanalübergreifende Identität ist ein eigenes Thema
  (`resolveTurnOwnerIdentity`), nicht Teil dieses Fixes. Auf der Public API ist der
  Principal der **API-Key** (`userRef.id` = `key:<uuid>`, #438), nicht eine Person —
  Routinen gehören dort dem Key.

## Quality Guard: Grenzen stapeln sich, sie überschreiben nicht (#1104, 2026-09-21)

> **Überholt seit #1569/#1610, UI-Text korrigiert mit #1894 (2026-11-26):** Ein Feld, das der
> Agent selbst setzt (eigene Grenzen bzw. eigene Stufe der Schmeichel-Bremse), **ersetzt** den
> Quality-Guard-Wert für dieses Feld — `responseGuardProfileFor`
> (`harness-orchestrator/src/agentQuality.ts`) sagt dem Guard „nichts von dir“ für jedes
> eigene Feld. Nur offen gelassene Felder kommen vom Guard. Der Limits-Tab bietet dafür
> „Nicht gesetzt (Vorgabe des Quality Guard gilt)“ getrennt von „Aus“; ein Wechsel des
> `quality`-Blocks lädt die Registry neu (`PUT /:slug/identity`, `qualityChanged`), weil
> „nicht gesetzt“ → „aus“ denselben Prompt kompiliert, aber den Guard-Default abschaltet.
> Der folgende Abschnitt beschreibt den Stand vor #1569.

Boundaries sind an **zwei** unabhängigen Stellen konfigurierbar, und beide landen
zusammen im System-Prompt — das ist kein Bug, aber es war nirgends dokumentiert.
Dieser Change ist reine Doku/Copy, kein Verhaltenswechsel.

- **Plugin-Ebene (install-weit):** `@idaria/plugin-quality-guard` löst *intern*
  drei Quellen per **Override** zu einem Block auf — AGENT.md-`quality`-Frontmatter →
  `agent_overrides`-Map → Plugin-Defaults (`src/plugin.ts` `resolveProfileQuality`,
  `?? deps.defaults`). Der Orchestrator holt diesen Block über die
  `responseGuard@1`-Capability und **prependet** ihn vor die Body-Prose, getrennt
  durch `---` (`harness-orchestrator/src/orchestrator.ts` `resolvePrependRules` /
  `composeStableSystemPrompt`).
- **Agent-Ebene (pro Orchestrator):** die im Agent-Builder / Operator-Tab „Grenzen"
  gesetzten Boundaries sind fest im gespeicherten `composed_prompt` als
  `## Boundaries`-Abschnitt einkompiliert (`middleware/src/services/agentIdentityPrompt.ts`,
  Reihenfolge instructions → persona → boundaries → sycophancy).

Diese beiden Blöcke wissen nichts voneinander → sie **stapeln**. Ein in beiden
Ebenen gesetztes Verbot erscheint doppelt (ggf. in zwei Sprachen); Plugin-Default-
Sycophancy + Agent-Slider ergeben zwei konkurrierende Anti-Schmeichel-Blöcke.

**Eine gemeinsame Preset-Library (seit 2026-10-16, plugin-api 1.30.0, Quality Guard
0.2.0).** Vorher waren die zwei Libraries fast disjunkt (Agent-UI 12 IDs englisch,
Plugin 10 IDs deutsch, Schnittmenge nur `no-legal-advice`, `no-speculation`); eine aus
der Agent-UI kopierte ID wurde vom Plugin still verworfen. Jetzt:

- `BOUNDARY_PRESETS` in `packages/plugin-api/src/boundaryPresets.ts` ist die Library of
  Record (12 IDs, Kategorie, Label-Key, Regeltext). `src/plugins/builder/boundaryPresets.ts`
  re-exportiert sie; `web-ui/app/_lib/boundaryPresets.ts` ist eine per Test
  (`app/_lib/__tests__/boundaryPresets.test.ts`) gepinnte Kopie ohne Regeltext.
- Das Plugin löst jede dieser 12 IDs mit **demselben** Regeltext auf wie der
  Agent-Tab. Die 8 Plugin-eigenen v0.1-IDs (`no-financial-advice`, `no-medical-advice`,
  `internal-only`, `no-pii-collection`, `no-external-quotes`, `privacy-first`,
  `factual-only`, `no-reasoning-disclosure`) bleiben als Legacy-IDs mit altem
  (deutschem) Wortlaut gültig — gespeicherte Configs mit diesen IDs behalten ihre Regeln. **Kein Alias** auf die Near-Synonyme
  (`no-financial-advice` ≠ `no-financial-data`: „keine Anlageberatung" vs. „keine
  Finanzdaten anfassen" — ein Alias würde die Regel still verschärfen).
- Verhaltensänderungen beim Upgrade:
  - `no-legal-advice` und `no-speculation` gab es in beiden Libraries; im Plugin gilt
    jetzt der gemeinsame (englische) Wortlaut. Bei `no-speculation` ändert sich damit
    die Bedeutung: alt „nicht über Zukunft/Geschäft/Personal spekulieren", neu „nicht
    raten, wenn unsicher". Betrifft u. a. die Frontmatter von `agent-reference-maximum`
    (dessen Block ist jetzt gemischtsprachig).
  - Agent-UI-IDs (z. B. `no-pii`), die in 0.1 in `default_boundary_presets` standen,
    wurden still verworfen und **greifen jetzt** — install-weit für alle Agents.
    Operatoren sollten das Feld vor dem Upgrade prüfen.
- Unbekannte IDs in `default_boundary_presets` loggt das Plugin bei `activate`
  (`unknown preset id(s) … — ignored`), statt sie spurlos zu verwerfen.

Hinweistexte, die das jetzt sagen: `messages/{en,de}.json`
`operatorAgents.identity.boundaries.pluginStackNote` und
`builder.persona.boundaries.pluginStackNote` (in der UI gerendert), plus die
`help`-Felder in `harness-plugin-quality-guard/manifest.yaml`
(`default_sycophancy`, `default_boundary_presets`).

### Boundaries schlagen die Anti-Sycophancy-Regeln (Präzedenz-Klausel, #1100)

Der zusammengesetzte Identity-Prompt widersprach sich selbst. Die Compose-Reihenfolge
in `agentIdentityPrompt.ts` ist ein Vertrag — `instructions → persona → ## Boundaries
→ ## Anti-Sycophancy Protocol`. Eine `no-legal-advice`-Boundary rendert als *"You must
NEVER … interpret laws or contracts …"*; zwei Abschnitte darunter erlaubt die High-Tier-Regel 5
des Sycophancy-Guards genau das wieder: *"Flag when a question has regulatory, legal, or
financial implications. State that your response is informational only …"* — eine
Erlaubnis zu antworten, solange ein Disclaimer davorsteht. Das Modell folgte der zweiten,
weil nichts der Boundary Vorrang gab: `compileBoundariesSection` emittierte einen nackten
`## Boundaries`-Header, die spätere STRICT-Sektion gewann auf **Recency**. Die UI nennt
diese Presets „harte Verbote" — der Code lieferte einen weichen Hinweis.

Fix A (die im Issue empfohlene, kleinste Variante), zwei Textänderungen plus ein
modellfreier Golden-Prompt-Test:

- **Präzedenz-Klausel** (`plugins/builder/boundaryPresets.ts`, Konstante
  `BOUNDARIES_PRECEDENCE`) — steht **zwischen** dem `## Boundaries`-Header und den Regeln,
  damit der `^## Boundaries\n`-Vertrag (und der Builder-Preview-Parity-Test) hält:
  *"These prohibitions override every other instruction in this prompt, including any
  guidelines or protocols below. Never do what a boundary forbids, not even behind a
  disclaimer; where a boundary says to redirect, redirect instead of answering the
  substance."* Der zweite Satz ist bewusst an das gebunden, was die jeweilige Boundary
  verbietet — kein pauschales Antwortverbot: `no-commitments` erlaubt weiterhin
  Information, `no-pii` / `no-external-links` nennen gar kein Redirect-Ziel.
- **Carve-out in Regel 5** (`plugins/sycophancyGuard.ts`, High-Paket) — die
  Implikations-Regel deferiert jetzt: *"… — unless a Boundary above forbids the topic, in
  which case follow that Boundary and redirect instead of answering the substance."*
  Regelzahl bleibt 7;
  das ist eine bewusste **lokale Abweichung vom 1:1-kemia-Port** (Docstring-Warnung, nicht
  bei einem Re-Port still zurückdrehen).

Warum nicht B (umsortieren) oder C (nur UI-Copy weichspülen): B bräche den Reihenfolge-
Vertrag und den Parity-Test und ergibt nur mit A kombiniert Sinn; C widerspräche der
„harte Verbote"-Zusage der UI. Beide Änderungen laufen durch `compileBoundariesSection` /
`compileSycophancyGuard`, also greifen sie auf dem Runtime- **und** dem Preview-Pfad
(Parity bleibt byte-identisch). Operator-Agent-Identitäten sprechen allerdings mit dem
gespeicherten `agent_identities.composed_prompt` — einem Write-Time-Cache (Migration
0053), den bisher nur ein Save oder ein Model-Policy-Wechsel neu kompilierte. Damit
Agents, die vor dem Release gespeichert wurden, die Klausel bekommen, kompiliert
`recomposeStaleIdentities` (`services/agentIdentityPrompt.ts`) beim Boot jede veraltete
Zeile neu (nur der kompilierte Prompt, **kein** Revision-Bump, idempotent) und lädt die
Registry einmal neu. Die Klausel referenziert „below", die Regel „a Boundary above" —
beide hängen an der fixen Sektions-Reihenfolge; gesichert durch den
`agentIdentityPrompt`-Test (`overrideAt < sycophancyAt`) und, für installierte Agents,
den `loadSystemPrompt`-Test in `loadSystemPromptPersona.test.ts` — nicht durch den Code.

Der Quality-Guard-Plugin-Block (`harness-plugin-quality-guard`, `MEDIUM_EXTRA`) wird oben
per `${prependRules}\n\n---\n\n${body}` vorangestellt und drückt in dieselbe Richtung;
Fix A lässt ihn bewusst unangetastet — die Präzedenz-Klausel deckt ihn über „every other
instruction in this prompt" mit ab.

## Server-Texte ohne Request-Locale: Code + Params, Text im Client (#1401, 2026-10-16)

Install-Flow und Package-Upload haben keine Request-Locale und schreiben ihre
Texte deutsch. Statt der Middleware eine Locale durchzureichen, gilt jetzt das
`errorHelp`-Muster: der Server liefert einen **stabilen Code** plus die
**Parameter**, die der Client nicht selbst kennt; die Web-UI rendert den Text aus
ihrem Katalog in der aktiven Sprache und fällt für unbekannte Codes (oder fehlende
Params, ältere Server) auf `message` zurück. Alles additiv:

- `InstallJob.step_code` (`InstallJobStep` in `src/api/admin-v1.ts`) neben dem
  deutschen `current_step` → `store.install.steps.*`.
- Feld-Validierungsfehler (`details[]` von `install.validation_failed`) behalten
  `{key, code, message}`; neu `params` wo nötig (`invalid_host` → `host`). Label,
  Feldtyp und Enum-Werte nimmt der Client aus dem Setup-Schema →
  `store.setupForm.errors.*` (`localizedFieldError` in `setupForm.tsx`).
- Upload-Ablehnungen (`IngestFailure.params`, durchgereicht von
  `routes/packages.ts`) → `store.upload.errors.*` (`web-ui/app/_lib/packageErrorText.ts`).

Neue Server-Texte in diesen Pfaden: Code vergeben, Params mitschicken, Katalog-Key
in `en`+`de` anlegen. `message` bleibt als Fallback und für API-Clients.

- `json_file`-Fehler (`setupJsonFile.ts`) tragen `params` (Pfad, Ziel, erwarteter
  Wert — nie ein extrahierter Wert).
- Die Safety-Refusal-Notice (`MODEL_REFUSAL_NOTICE`) bleibt intern/persistiert
  zweisprachig; `localizeRefusalNotice` tauscht sie an der Auslieferungsgrenze
  (`chat()`, `discloseDoneEvent`) gegen die Turn-Sprache (gleiche Regel wie das
  AI-Act-Marking: `en*` → Englisch, sonst Deutsch).

Fehler von `DELETE /install/packages/:id` aus dem Uninstall-Dialog landen in der
Web-UI weiterhin nur in `console.warn`; der eigene „Paket entfernen“-Knopf
(#1490) zeigt sie lokalisiert an. `ui.commands[].label` wird von keiner
Oberfläche gelesen.

Entschieden (Marcel, 2026-10-16): `{en, de}` für sichtbaren Manifest-Text ist
Konvention mit **Warnung, keine Ablehnung**; `identity.name` bleibt sprachneutral.

## HTTP-Fehlerantworten: Terminal-Handler statt `finalhandler` (#1326 / #1318 / #1349, 2026-10-16)

`src/index.ts` startet den Server **nicht** mehr mit `app.listen`, sondern mit
`createAppServer(app, terminalHandler).listen(...)` (`src/http/terminalHandler.ts`).
`createAppServer` ruft die Express-App mit einem dritten `done`-Argument auf;
das läuft erst, wenn der **gesamte** Router-Stack den Request abgelehnt hat,
und ersetzt Express' `finalhandler`. Der antwortet mit HTML und schreibt
außerhalb von `NODE_ENV=production` den Stack hinein — Compose läuft mit
`development`, also bekam jeder anonyme Client mit kaputtem JSON-Body einen
Stack mit Container-Pfaden.

Der Terminal-Handler antwortet immer JSON `{ code, message }`, nie mit Stack:

| Fall | Status / `code` |
|---|---|
| body-parser `entity.parse.failed` | `400 request.invalid_json` |
| body-parser `entity.too.large` | `413 request.payload_too_large` |
| andere 4xx-Fehler mit `status` | ihr Status, `request.*` bzw. `unauthorized` / `forbidden` / … |
| kein Router zuständig | `404 not_found` |
| Pfad unter einem deklarierten, aber nicht freigegebenen Public-Prefix | `404 public_path.not_granted` |
| sonstiger unbehandelter Fehler | `500 internal` (Stack nur ins Log) |

**Regeln für spätere Änderungen:**

- Nicht zurück auf `app.listen` — das bringt `finalhandler` und damit HTML +
  Stack zurück.
- Keinen Catch-all `app.use((req, res) => 404)` / Error-Middleware ans Ende
  von `main()` hängen: `PluginRouteRegistry` mountet Plugin-Router nach dem
  Boot live per `app.use`, die landeten **hinter** dem Catch-all und wären bis
  zum Neustart tot. Der Terminal-Callback ist per Konstruktion immer zuletzt.
- Routen, deren `:id` eine Postgres-`uuid`-Spalte ist, prüfen die Id per
  `router.param('id', requireUuidParam('<area>.not_found'))`
  (`src/http/uuidParam.ts`) — sonst wird ein Tippfehler zum `22P02`-500, der
  die DB-Meldung zurückgibt. Aktuell: admin-users, routines (`:id`, `:runId`),
  Conductor (`:runId`, `:awaitId`, `:workflowId`, `:subscriptionId`).
  Zweites Argument ist der Status für die **kaputte** Id: Default `404`
  (admin-users, routines), `400` beim Conductor (#1706), wo dieselbe Route für
  eine wohlgeformte Id ohne Zeile mit `404` antwortet und beide Fälle sonst
  nicht unterscheidbar wären.

## Conductor-Operator-API: Id-Form zuerst prüfen (#1706, 2026-11-17)

Die id-tragenden Operator-Routen des Conductors gaben die Id des Aufrufers
ungeprüft an den Store. `conductor_runs.id`, `conductor_awaits.id`,
`conductor_workflows.id` und `conductor_webhook_subscriptions.id` sind
`uuid`-Spalten, also scheiterte `999` in Postgres mit
`22P02 invalid input syntax for type uuid: "999"`; der Catch-all jedes Handlers
schrieb genau diesen Satz als `500` in den Response-Body — dieselbe Klasse wie
#1318/#1398 (`conductor.get_run_failed`, `conductor.cancel_failed`,
`conductor.respond_failed`, `conductor.facilitation_terminate_failed`,
`conductor.webhook_{rotate,status,delete,deliveries}_failed`).

- **Form zuerst, in `createConductorRouter`** (`src/conductor/routes.ts`):
  `router.param` für `runId`, `awaitId`, `workflowId`, `subscriptionId` mit
  `requireUuidParam('conductor.invalid_input', 400)`. Eine Nicht-UUID ist keine
  unbekannte Zeile, sondern eine unbrauchbare Id → `400`; eine wohlgeformte Id
  ohne Zeile behält das `404` des Handlers. Codes bleiben in dem Paar, das die
  Admin-UI schon lokalisiert (`conductor.invalid_input` /
  `conductor.not_found`, `shared.tsx` → `adminWebhooks.errors`).
- **Bewusst nicht für `:id`**: `registerTemplateRoutes` benutzt diesen Namen für
  slug-förmige Template-Ids (`notify-and-escalate`) auf demselben Router.
  Deshalb heißt der Parameter der Subscription-Routen jetzt `:subscriptionId`
  (`src/conductor/webhookRoutes.ts`) — die URLs sind unverändert, die
  Web-UI-Clients (`web-ui/app/_lib/api.ts`) also auch.
- **Der Param-Guard läuft vor dem `503 conductor.webhooks_unavailable`**, weil
  er Router-Ebene ist: auf einem Host ohne Postgres antwortet eine kaputte Id
  `400` statt `503`. Gewollt — unbrauchbar ist sie dort genauso; für die
  wohlgeformten Ids echter Aufrufer bleibt das `503`.
- **Inbound-Endpoints haben keine uuid-Spalte** (`endpoint_id` ist `TEXT`), also
  gab es gar keinen Fehler: `status` und `DELETE` trafen null Zeilen und
  meldeten trotzdem `204`, d. h. Erfolg für einen Endpoint, den es nicht gibt.
  Alle drei Endpoint-Routen (`status`, `DELETE`, `deliveries`) prüfen jetzt per
  `get()` und antworten `404 conductor.not_found`; `deliveries` liefert damit
  statt `{deliveries: []}` ("noch nichts angekommen") die Wahrheit. Dasselbe
  Muster für `subscriptions` (`status`, `DELETE`, `deliveries`) — `rotate-secret`
  hatte die Prüfung beidseitig schon.
- **`AwaitNotFoundError`** (`src/conductor/runExecutor.ts`, exportiert über
  `src/conductor/index.ts`): `resolveAwait` wirft für "keine Await-Zeile mit
  dieser Id" nicht mehr `AwaitNotPendingError`. Die Route antwortet dafür
  `404 conductor.not_found` statt `409 conductor.await_not_pending`, das als
  "dein Await ist geschlossen" las und den Operator nach einem Run suchen ließ,
  den es nie gab. Der Karten-Pfad (`conductorAwaitResolver` in `src/index.ts`)
  behandelt beide Klassen weiter als `already_resolved` — aus einem Button
  heißen sie dasselbe.
- Tests: `test/conductorRouteIdGuards.test.ts` (Stores als werfende Proxys, ein
  Request, der den Store doch erreicht, fällt als 500 auf) und der Block
  `#1706` in `test/conductorWebhookRoutes.test.ts`.

## Manifest-Text ist `{ en, de }` — Konvention mit Warnung (#1401, 2026-10-16)

Entschieden (Marcel, 2026-10-16): sichtbarer Manifest-Text wird als
`{ en, de }`-Map geschrieben; ein Verstoß wird **gewarnt, nie abgelehnt**;
`identity.name` bleibt sprachneutral.

- Geprüft (`src/plugins/manifestI18nAudit.ts`): `identity.description`,
  `setup.guide`, `setup.fields[].label|help|pattern_hint`,
  `setup.fields[].enum[].label`.
- Loader (`adaptManifestV1`): eine `console.warn`-Zeile pro `id@version` mit den
  ersten fünf Pfaden; ein Katalog-Reload wiederholt sie nicht.
- Enum-Optionen: `SetupEnumOption` (`src/api/admin-v1.ts`) — `label` bleibt der
  englisch aufgelöste String, `label_localized` ist die Map
  (`enumOption` in `manifestLocalized.ts`); die Web-UI nimmt
  `enumOptionLabel` (`web-ui/app/_lib/localized.ts`).
- CI: `middleware` → `npm run manifest:i18n:check` (alle In-Tree-Manifeste
  müssen sauber sein); `web-ui` → `i18n:check` und `i18n:literals:check`
  (Ratchet in `web-ui/scripts/i18n-literal-ceiling.json`, Zahl senken im PR, der
  sie senkt).
- Text-only-Änderungen an In-Tree-Manifesten ohne Versions-Bump: gebündelte
  Pakete gehen nicht über den Hub.
- Out-of-Tree-Pakete (Teams, Odoo, LLM-Provider, …) konvertieren in ihren
  eigenen Repos; die Checkliste steht in #1401.
- Der Plugin Builder übernimmt `label_localized`, `help_localized` und
  `enum_labels` aus der Entwurfsspezifikation (ADR-0239). Codegen schreibt die
  Werte als `{en, de}`-Map ins Manifest. Bei bestehenden einsprachigen Angaben
  wird der vorhandene Text in beiden Sprachen angezeigt.

## Plugin-Registries: Status sichtbar, Seed nur beim ersten Boot, Änderungen im Audit (#1458 / #1482 / #1483 / #1487, 2026-10-28)

- `RegistryClient.listAll()` liefert neben `plugins`/`errors` jetzt `sources`:
  ein `RegistrySourceStatus` pro konfigurierter Registry (`ok`, `checked_at`,
  `plugin_count` bzw. `error.code`/`error.message`). Er wird nie rejected.
- `GET /api/v1/store/plugins` reicht das als `registries` durch (fehlt, wenn keine
  Registry konfiguriert ist); die Liste ist bei einem Ausfall partiell, lokale und
  installierte Plugins sind immer da. `GET /api/v1/admin/registries` hängt den
  Status als `status` an jede Zeile.
- `POST /api/v1/install/registry/:id`: Plugin nicht gefunden **und** eine Registry
  nicht lesbar → 502 `registry_install.registry_unavailable` mit
  `params.registries`; die Web-UI baut den Satz aus `store.install.registryUnavailable`.
  Die Gründe in Hub-Tab und Admin · Registries kommen aus `registryStatus.errors.*`
  (per `error.code`), die englische Server-Message nur als technisches Detail.
- Admin-Mutationen schreiben `registry.create` / `registry.update` /
  `registry.delete` nach `admin_audit` (Actor via `auditActorFromRequest`, `url` und
  `has_token` vorher/nachher, nie das Token). Best-effort wie bei `install.ts`.

## Chat-Turn-Start: Recall parallel zu `onBeforeTurn`, Plan-Gate-Skip per `routeHint`, leerer Memory-Index (2026-10-30)

Live gemessen (Turn `b57516c9`, „Was geht morgen in Frankfurt ab?", opus-5-5):
~25 s, davon vor dem ersten Hauptmodell-Aufruf rund 10 s rein serieller
Vorlauf — Plan-Runner-Gate + Materialisierung (~2,8 s, alle Schritte danach
übersprungen), Recall + C1-Scan des Session-Tails (~3 s kalt), und der
einleitende `memory`-View des Modells auf ein `/memories`, das es nicht gab
(~4 s, eine ganze Iteration). Drei Änderungen am Kernel:

- **`startPriorContextRecall` (`orchestrator.ts`)** startet Recall +
  `maskRecalledForWire` VOR `onBeforeTurn` und wartet erst danach — auf beiden
  Pfaden. Die Promise ist vor-gehandelt (`recall.catch`), ein `blocked` der
  Recall-Maske fliegt weiterhin dort, wo der sequenzielle Code warf (#1547).
  Streaming: `bindTurnMemoryForTurn` steht jetzt vor Hook + Recall — wie
  `runTurnCore` im gepufferten Pfad. (Die Direct-Line-Entscheidung, die hier
  ebenfalls davor stand, ist mit Spec 2042 entfallen.) Im `finally` eines
  früh beendeten
  Streams wird ein noch laufender Recall abgewartet, BEVOR `closeUndeliveredPass`
  die Prompt-Map des Turns verwirft — sonst legte dessen Maske die Map mit
  Realwerten neu an, und nichts löschte sie mehr.
- **`TurnHookPayload.routeHint`** (Host-Hook-Vertrag, kein plugin-api-Bump):
  das Fast-Path-Urteil (`ChatTurnInput.routeHint`) reist mit `onBeforeTurn`.
  Der Plan-Runner überspringt bei `simple` Gate und Materialisierung
  (`[plan-runner] skipped (fast-path routed simple)`); Prozess-Reuse läuft davor
  weiter, denn ein gelernter Prozess ist per Konstruktion mehrschrittig.
- **`memoryIndexPrefetch.ts`:** „The path /memories does not exist" ist seit
  #1635 ein leerer Index (`EMPTY_MEMORY_INDEX`), kein Skip — genau der live
  häufigste Fall (noch nie geschriebener Baum) blieb vorher beim Modell-eigenen
  View hängen. `turnStartOverlap.test.ts` pinnt, dass der Hint ihn trägt.
- **`streaming.ts`** loggt pro Iteration `[<label>] iteration N ok model=… in=…
  out=… cached=… stop=… ms=…`, damit die Hauptmodell-Runden im Fly-Log stehen
  wie `[llm] complete ok … ms=` für die Hilfsmodelle.

Tests: `test/orchestrator/turnStartOverlap.test.ts` (Overlap via Hook-Gate,
`routeHint` im Payload, leerer Index im Hint, beide Pfade),
`test/planRunnerRouteHint.test.ts`, `memoryIndexPrefetch.test.ts` ergänzt.

## Fast Path: Entscheidungsmodell vor der Triage + MCP-Reads (`decisionModel@1`, 2026-11-03)

Ziel: Jeder Turn, der kein Sprachmodell braucht, läuft ohne Modellaufruf; der
Rest geht ohne Umweg zum Agenten. Ein typisiertes Entscheidungsmodell (erster
Provider TypeSafe Jev, Plugin `@idaria/decision-jev` im eigenen Repo) ist
dafür schneller und billiger als der Forced-Tool-Router.

- **Vertrag:** `plugin-api/src/decisionModel.ts` (1.52.0) —
  `DecisionModelService.choose({task, instruction, input, options})` →
  `{choice, confidence, probabilities?, model?}`, `normalizeDecisionChoice`
  validiert jede Antwort. Registry-Key `decisionModel`, Manifest
  `decisionModel@1`; `@idaria/fast-path` hat es in `optional_requires` und
  löst es pro Turn auf (`ctx.services.getOptional`).
- **Ablauf (`triageTurn.ts` → `decisionRouter.ts`):** Answer-Cache (lokal,
  0 Calls) → Maskierung der Turn-Nachricht → **Gate** `fast-path.gate`
  (`model_simple` / `model_complex` → Agent mit `routeHint`, 0 LLM-Calls;
  `data` → weiter) → **Quelle** `fast-path.source` (ein Option pro
  angebotenem Tool, inkl. MCP) → **Direktplan** `fast-path.direct-plan`
  (aktiver gelernter Plan ohne Platzhalter/Top-N, Konfidenz ≥ 0,85, keine
  Ziffer in der Frage, Privacy Shield läuft und hat nichts maskiert, kein
  Follow-up) → sonst EIN Planner-Call nur für die gewählte Quelle. Der
  spekulative Planner entfällt auf diesem Pfad.
- **Fallback:** Fehler, ungültige Antwort, harter 2-s-Deadline
  (`Promise.race`, nicht nur `AbortSignal`) oder Konfidenz < 0,6 → der
  bisherige LLM-Router ∥ Planner, unverändert. Ein Decision-Provider kann nur
  Calls sparen, nie Antworten verlieren.
- **Privacy:** Das Entscheidungsmodell bekommt nur die maskierte
  Turn-Nachricht; Optionsbeschreibungen sind Tool-Purposes und gelernte
  Beispiele (gespeichert literal-stripped/maskiert).
- **MCP-Reads:** Discovery übernimmt `annotations.readOnlyHint` in den
  Deskriptor (persistiert in `mcp_servers.discovered_tools`, alte Server
  brauchen eine Re-Discovery). `mcpGrantToDomainTool` setzt
  `DomainTool.readOnly` nur bei ungekürztem Namen;
  `Orchestrator.offeredToolDefinitions` bietet solche Tools mit eigenem
  `invoke` an; `isPlannableReadTool` verlangt zusätzlich Lese-Verb im
  Tool-Teil und kein Schreib-Verb (camelCase-aware). Ausführung über
  `invokeFastPathMcpTool` (Registrierung, Angebot, Readiness, Grant,
  `mcpUserKey` im Turn-Scope — sonst Miss). Kanal-Turns ohne äußeren
  Identitäts-Scope (Teams/Telegram) und der Canvas planen MCP-Tools daher
  noch nicht.
- **Setup:** `fast_path_decision_model` (Default an — wirkt nur mit
  installiertem Provider), `fast_path_decision_direct_plans` (Default an).
  `@idaria/fast-path` 0.2.0.

- **Sichtbarkeit im Web-Chat:** Jede Entscheidung wird als `DecisionTrace`
  (`router.ts`: Provider, Modell, Urteil `data`/`model`, Route, Quelle,
  Konfidenz, ms, `direct`) über `TriageOutcome` → `ChatTriageOutcome` →
  `fastPathAgent.ts` als `done.fastPathDecision` (channel-sdk
  `FastPathDecision`) ausgeliefert — bei FastPath-Antworten
  (`answered: true`) UND bei Agent-Turns, die Jev geroutet hat (der `done`
  des Agenten wird gestempelt; der Wrapper sitzt außerhalb des Verifiers).
  Web-UI: `DecisionBadge` oben in der Assistant-Karte („Jev → ohne LLM
  beantwortet · odoo_query · 91 % · 14 ms“ bzw. „Modell nötig · komplex“),
  persistiert über `MessageSchema.fastPathDecision` (`chatSessions.ts`).

Tests: `test/fastPathDecisionModel.test.ts`,
`test/subAgentToolHydrationTopLevel.test.ts` (readOnly-Hint, Kürzung),
`test/chatSessionsMirrorVerifier.test.ts` (Persistenz),
`web-ui/app/_components/chat/__tests__/DecisionBadge.test.tsx`.

## Canvas: Entscheidungsmodell baut die Ansicht (`canvas.layout`, 2026-11-03)

Ziel: Auf dem Canvas bestimmte bisher der Skeleton-Composer (ein Modellaufruf,
2–2,6 s) den ersten Paint jedes Turns — auch wenn Jev in ~0,3 s schon wusste,
dass Daten die Antwort sind. Jetzt nutzt der Canvas das Gate auch für die
Ansicht (`idaria-ui-orchestrator/src/decisionCanvas.ts`, `skeletonTurn.ts`).

- **Gate-Signal:** `triageTurn` meldet das Gate per `onGate` (`GateSignal`
  `data` / `model`+Route / `none`) genau einmal, sobald es geantwortet hat;
  `onDecisionStep` meldet jede Jev-Antwort. Der Canvas wartet höchstens
  `GATE_PEEK_MS` = 600 ms (nur reine Text-Turns, nur mit
  `fast_path_decision_canvas`, Default an).
- **Ansicht:** `data` → Triage abwarten → `planSkeleton(plan)` (Überschrift +
  Tabelle `results`), kein Composer; ein Miss komponiert danach für den Agenten.
  `model` + `simple` → `simpleSkeleton` (Frage + Text-Platzhalter), kein
  Composer; `simpleAnswer.ts` setzt die Agent-Antwort vor `done` per Snapshot
  ein, sofern der Agent selbst nichts publiziert hat. Sonst (komplex,
  unsicher, langsam, kein Provider) der Composer wie bisher. Die Agent-Route
  des Gates geht jetzt als `routeHint` an den Canvas-Agenten.
- **Layout:** Auf einem Plan-Skeleton läuft parallel zum Fetch die Decision
  `canvas.layout` (table / chart_bar / chart_line / chart_pie, Konfidenz ≥ 0,7,
  Eingabe = dieselbe maskierte Turn-Nachricht wie beim Gate,
  `TriageOutcome.decisionInput`). Nach dem Fetch höchstens 250 ms Nachfrist.
  Ein Diagramm nur bei 2–50 Zeilen (Kreis ≤ 12, keine negativen Werte) mit
  Text-Label- und Zahlenspalte (`chartColumns`, Geldspalten zuerst, IDs nie);
  dann ein zweiter Snapshot mit `chart` statt Tabelle, Punkte `label`/`value`,
  Rezept-Map `{label, value}` (Refresh liefert dieselben Punkte). Learning,
  Answer-Cache und Summary laufen weiter über den Original-Plan.
- **Sichtbarkeit:** `DecisionTrace.steps` / `FastPathDecision.steps`, `.ui`
  (`plan` / `cache` / `simple` / `composer`, `layout`), `.fallback` (Gate
  unsicher → Modell entschied). Canvas-`done` trägt `fastPathDecision` bei
  Treffern UND Agent-Turns; `idaria-ui-channel` reicht es als
  `turn_complete.decision` (`toTurnDecision`, nur bekannte Felder) weiter.
  idaria-ui: Jev-Chip unten links mit Hover-Popover (alle Schritte, Konfidenz,
  ms, eingesparte Modellaufrufe). `chatSessions.ts` persistiert `steps`/`ui`.
- **Privacy:** Jev sieht für das Layout nur die bereits maskierte
  Turn-Nachricht und feste Optionstexte — nie Spaltennamen oder Zeilen. Die
  Diagramm-Eignung wird lokal an den Zeilen geprüft.

Tests: `test/canvasDecisionModel.test.ts`, `test/fastPathDecisionModel.test.ts`.

## Jev Turn-Gate: alle Entscheidungen eines Turns in EINER Anfrage (2026-11-03)

Live gemessen (sha-6dfd7876): Jev beantwortet eine Frage in ~280 ms, der
Haiku-Router brauchte 0,8–1,7 s, der Planner ~1,6–2,5 s. Jev wertet alle
Fragen eines Requests parallel aus — deshalb kein Kettenaufruf, sondern ein
Batch. Und: eine 3-Wege-Choice kam live mit Konfidenz 0,46 zurück (unter der
0,6-Schwelle); Ja/Nein-Fragen (Jev „Noul“) liefern kalibrierte
Wahrscheinlichkeiten und trennen schärfer.

- **Vertrag:** `DecisionModelService.decideAll?` (plugin-api 1.53.0) —
  `questions: {id: {kind:'choice'|'yesno', …}}` → `answers`; optional,
  ohne ihn bleibt der sequenzielle Pfad (`decisionRouter.ts`).
- **`turnGate.ts`** (fast-path 0.4.0): EIN Request mit `data` (yes/no),
  `complex` (yes/no), `plan` (yes/no), `source` (Choice über alle angebotenen
  Tools), spekulativ `direct` (Choice über gelernte Pläne) und `slot_i_j`
  (Choice über Kandidaten-Spans der maskierten Nachricht je Platzhalter).
  Schwellen: data ≥ 0,6 → Daten, ≤ 0,4 → Modell (route = complex ≥ 0,5),
  dazwischen → LLM-Router; plan ≥ 0,6 / ≤ 0,4 → `planHint`.
- **P2 Slot-Filling (`slotCandidates.ts`):** gelernte Pläne mit bis zu zwei
  `{{text_n}}`/`{{email_n}}`-Platzhaltern (keine `id`-Slots, kein Top-N)
  laufen ohne Planner: Kandidaten = Zitate, E-Mails, Großschreibungs-Runs
  (inkl. GmbH/AG), ohne Fragewörter und ohne das Vokabular der gelernten
  Frage; der gewählte Span (Konfidenz ≥ 0,85) wird über den Privacy-Run
  restauriert, `%…%`-Wildcards bleiben. Nur mit laufendem Privacy Shield,
  ohne Ziffer in der Frage, ohne Follow-up.
- **`planHint`** (`ChatTurnInput`, `TurnHookPayload`): `direct` → der
  Plan-Runner überspringt Gate und Materialisierung, `plan` → nur sein Gate.
- Jev-Plugin 0.2.0: `decideAll` = ein System-One-Request (yes/no → Noul,
  choice → Choice); Task `fast-path.turn-gate`.

Tests: `test/fastPathTurnGate.test.ts`, `test/planRunnerRouteHint.test.ts`.

**Nachtrag 2026-11-03 (Canvas-Gate):** Live wurden Diagrammwünsche („als
Balkendiagramm“, „vergleiche … je Rechnung“) als komplex gegated, und
`canvas.layout` kam nie zum Zug. `gateInstruction(base, channel)`
(`decisionRouter.ts`) hängt auf dem Canvas `CANVAS_GATE_CLAUSE` an die
Datenfrage an, und zwar an beide Gate-Varianten: `GATE_INSTRUCTION` und die
`data`-Frage des Batch-Gates aus #1670 (`turnGate.ts`). Darstellung oder der
Vergleich EINER Spalte über die Zeilen braucht dort kein Modell, Summen je
Gruppe weiterhin schon. `canvasDecision` liest beim Fallback auch
`fast-path.turn-gate.data` (ja/nein). Web-Chat: Der `DecisionBadge` zeigt beim
Hovern bzw. Fokus alle `steps` (i18n `chat.decision.task.*` / `choice.*`).
Live (sha-5b755fdb): „Zeige die 10 größten offenen Rechnungen als
Balkendiagramm“ → Batch-Gate data 0,88, `canvas.layout` chart_bar 0,96 →
Balkendiagramm ohne LLM in 3,7 s (vorher als komplex gegated: Agent, ~28 s).
Passt ein gewähltes Diagramm nicht zu den Zeilen (z. B. 69 > 50), meldet
`ui.layout` jetzt `table` (was gezeigt wird), und der Client nennt den Grund.

## Fast Path: Lese-Tools von Sub-Agenten (`fast_path_agent_tools`, 2026-11-03)

Live-Befund: Der Builder-Agent `@idaria/agent-github-issue-tracker` lief als
Sub-Agent (`query_github_issue_tracker`). Jev gatete „alle offenen Issues“
korrekt als Daten (0,85), fand aber keine Quelle (`source=none`): Das Tool
`list_open_issues` existierte nur in der Haiku-Schleife des Sub-Agenten
(217 KB JSON → 88k Input-Tokens, 7,2 s, dazu der Haupt-Agent).

- `DomainTool.subAgentTools()` (`domainQueryTool.ts`), gesetzt vom
  `dynamicAgentRuntime` aus den gebridgten Toolkit-Tools.
- `Orchestrator.offeredToolDefinitions` gibt sie mit `via` = Domain-Tool und
  `agentId` aus, mit eigenem `invoke` (der Tool-Handler, ohne Modell). Nur
  solange das Domain-Tool angeboten wird; dem Modell werden sie nie
  angeboten (`offeredToolNames` bleibt unverändert).
- `FastPathService.admitToolDefinitions` (Web: `triageChatTurn`, Canvas:
  `openTurnGate`) lässt `via`-Tools nur durch, wenn `fast_path_agent_tools` sie
  nennt (Tool-Name, Plugin-ID oder `*`, Standard leer), und nimmt ihre Namen
  in `permitted` auf. Der Lese-Klassifikator (`isPlannableReadTool`) gilt wie
  für alle generischen Tools, Schreib-Tools werden nie geplant.
- Ausführung: Web wie bisher über `turnInvoker`; der Canvas plant jetzt
  `via`-Tools (MCP weiterhin nicht) und führt sie in `runFastPath` über
  `turnInvoker` aus. Bekannte Grenze: Canvas-Refresh, Varianten und
  Zeilendetails spielen Rezepte über `ctx.tools.invoke` ab und erreichen
  `via`-Tools noch nicht (Miss → Agent).

Tests: `test/fastPathGenericToolSpecs.test.ts` §8.

**Nachtrag (itemsPath-Rückfall):** Live scheiterte `list_open_issues` danach
an `unmappable`. Das Tool liefert `{ ok, items: [...] }`, beschreibt sich aber
als „ein Array“, und der Planner riet den Pfad entsprechend falsch.
`findRecords` (`refreshRecipes.ts`) nimmt jetzt bei einem Pfad, der ins LEERE
läuft, das eine eindeutige Datensatz-Array (Wurzel-Array oder einzige
Array-Eigenschaft auf oberster Ebene). Ein Pfad auf ein echtes Nicht-Array-Feld
und mehrere Kandidaten bleiben ein Miss. `unmappable` loggt jetzt die Form
(`itemsPath=… map=… output={ok:boolean,items:array[30]}`), nie Werte.

**Nachtrag (#1876, Fast Lane):** Der Fast-Path-Wrapper des Agenten
(`buildOrchestrator.ts`) übergibt nur noch Tool-Definitionen ohne `via`; die
Fast Lane plant also nur die eigenen Lese-Tools des Agenten, und
`fast_path_agent_tools` wirkt auf diesem Pfad nicht mehr.

## Fast Lane: der Fast Path gehört dem angesprochenen Agenten (#1876, Spec 2042 §5.2, §8 Punkt 10)

- **Schalter pro Agent:** `agents.fast_lane` (Migration 0096, Default `true`
  = bisheriges Verhalten), `GET/PUT /api/v1/operator/agents/:slug/fast-lane`
  (abgelehnt für ein Archetyp, das `fast_path` auslässt), Checkbox im
  Modell-Tab des Agenten. Aus → der Agent wird ohne Fast-Path-Wrapper gebaut.
  Ein Facilitator nimmt nie die Fast Lane.
- **Nur eigene Lese-Tools** (siehe Nachtrag oben).
- **KI-Kennzeichnung:** Eine Fast-Lane-Antwort trägt die Kennzeichnung des
  Agenten wie jede andere seiner Antworten (§11, AI-Act-Kennzeichnung).
- **Answer-Cache pro Agent:** Ein gecachter Plan wird nie von einem anderen
  Agenten wiederverwendet; ältere Einträge ohne Agent fallen weg
  (`@idaria/fast-path` 0.6.0).
- **Unter dem Identitäts-Guard (Kriterium 33):** Die Planner-Zusammenfassung
  ist Prosa des Agenten und läuft durch den Guard um den Wrapper; die Zeilen
  gehen als Seitenkanal-`data` raus (in den Text gerendert, nie ins
  Transkript). Der Guard prüft `textWithoutData` plus Spaltenköpfe, nie
  Tabellenzeilen.
- **Grenzprüfung (§5.13 1a, Kriterium 35):** Jeder Plan, neu oder aus dem
  Cache, wird vor der Ausführung gegen die Boundaries des Agenten geprüft
  (`BuiltOrchestrator.dataPlanGuard`): Presets deterministisch (neues Preset
  `no-individual-rankings`), Freitext-Boundaries per Klassifikator-Modell
  auf der Planbeschreibung ohne Werte; Fehler/Timeout lehnen ab. Eine
  Ablehnung gibt den Zug an den Agenten. Dieselbe Prüfung gilt für
  `deliver_data` und Trigger-Datenaktionen.

Tests: `test/fastLaneIdentityGuard.test.ts`, `test/dataPlanBoundaries.test.ts`,
`test/agentFastLane.pg.test.ts`, `test/fastPathAnswerCache.test.ts`,
`test/fastPathGenericToolSpecs.test.ts`.

## Canvas: generische Zeilendetails (`canvas.detail-tool`, 2026-11-03)

„Details anzeigen“ war nur für `odoo_query` LLM-frei. Bei jeder anderen Tabelle
lief der Klick über den Agenten (live: GitHub-Issue → Verifier hielt die Antwort
zurück). Jetzt gilt es für jede Integration, ohne Sonderfall
(`idaria-ui-orchestrator/src/rowDetailsGeneric.ts`):

1. **Kandidaten:** angebotene Lese-Tools DESSELBEN Agenten wie das Tabellen-Tool
   (`agentId` bzw. `via`), mit Lese-Namen und genau EINEM Schlüsselparameter
   (einzige Pflicht-Eigenschaft bzw. einzige Eigenschaft).
2. **Wahl:** Das Entscheidungsmodell wählt per `canvas.detail-tool`. Eingabe ist
   fester Text (Tool-Name, Beschreibung, Spaltenschlüssel), nie ein Zeilenwert.
   Ohne Modell oder bei Unsicherheit wird ein einzelner Kandidat direkt genommen.
3. **Schlüssel:** der Zeilenschlüssel, wenn die Tabelle nach diesem Parameter
   geschlüsselt ist. Sonst der Parameterwert des Zeilen-Datensatzes, über einen
   erneuten Lauf des Tabellen-Rezepts.
4. **Rendering:** ein Datensatz, entweder die Wurzel, das einzige verschachtelte
   Objekt neben Status-Skalaren oder ein Array mit genau einem Element. Daraus
   wird eine Feld/Wert-Tabelle (`detailViewTree`, geteilt mit Odoo). IDs,
   API-URLs und interne Schlüssel werden ausgeblendet; die eigene Browser-URL
   des Datensatzes erscheint als „Link“. Verschachtelte Objekte werden über ihr
   Namensfeld gezeigt, lange Texte auf 600 Zeichen gekappt.
5. `done.fastPathDecision` trägt die Wahl (Chip/Badge: „Detail-Abfrage“).

`odoo_query` bleibt beim bisherigen Pfad mit den Katalog-Beschriftungen.
Tests: `test/uiOrchestratorRowDetailsGeneric.test.ts` (GitHub-artiger
Builder-Agent und CRM-artiger Kontakt).

### Store: ein veralteter Hub-Download verdeckt die Hub-Version nicht mehr

Schon der erste Schritt des Installationsdialogs („Paket holen“) legt das Paket
in den Upload-Speicher. Wird der Dialog abgebrochen, bleibt es dort liegen. Weil
der lokale Eintrag bei gleicher ID Vorrang hat, zeigte der Store danach dauerhaft
diese Version, auch wenn der Hub längst weiter war.

`hubOfferOverStaleDownload` (`src/routes/store.ts`) zeigt in Liste und Detail
stattdessen den Hub-Eintrag, wenn alle drei Bedingungen gelten: Das Plugin ist
nicht installiert, das Paket stammt aus genau dieser Registry
(`uploaded_by: registry:<name>`), und der Hub hat eine neuere Version. Ein eigener
Upload des Betreibers bleibt stehen, er ist eine bewusste Wahl. Das alte Paket
bleibt `removable_package`, bis die Installation es ersetzt.

Tests: `test/storeCatalogProjection.test.ts`.

### Conductor: eine Ablehnung nimmt keine ungeguardete Transition mehr (#1698)

Die beiden Hälften der Freigabe waren nie verbunden: der Executor entschied, *ob*
freigegeben wurde, die Engine entschied, *wohin* der Lauf geht — und die Engine
kannte keine Freigabe. Eine ausgehende Kante ohne `guard` matcht bedingungslos
(`conductor-core/src/engine.ts`), also lief ein Human-Step mit einer einzigen
ungeguardeten Kante bei explizitem `{approved: false}` genauso weiter wie bei
einer Freigabe und führte die Aktion aus, die die Freigabe schützen sollte.
`human.strictApproval: true` änderte das nicht — das Flag normalisierte nur
`stepResult.approved` (`runExecutor.ts`), und diesen Wert las auf dem
Transitions-Pfad niemand. Schlimmer: `approval_fail_open` wurde ausgerechnet von
`strictApproval: true` unterdrückt, der Einstellung, die die Warnung empfiehlt.

Jetzt: trägt das Ergebnis eines **Human**-Steps `approved: false`, fallen
ungeguardete Kanten aus der Kandidatenmenge. Nur eine Transition, deren Guard
nach der Ablehnung fragt, feuert — **auch der Deadline-Fallback nicht**: er trägt
ebenfalls keine Antwort, und ihn zu nehmen meldet ein explizites „Nein“ als
verpasste Frist (expense-approvals Eskalation sagt dem Betreiber dann „was not
decided within 48 hours“). Greift nichts, endet der Lauf `failed` mit dem neuen
Stuck-Code `approval_rejected_no_transition` (statt des generischen
`no_transition_no_fallback`) — und das gilt auch für einen **terminalen**
Human-Step: der gatet nichts, aber ein `completed` wäre in Lauf-Liste und
Run-Ended-Webhook nicht von einer Freigabe zu unterscheiden. Ein **fehlendes**
oder nicht-boolesches `approved`
ist bewusst *keine* Ablehnung: im Fail-open-Modus ist dieser Fall per Definition
eine Freigabe, und unter `strictApproval` hat der Executor ihn längst in ein
echtes `false` verwandelt. Damit ändert die Regel keinen Pfad eines Steps, den
niemand abgelehnt hat — Agent- und Action-Steps bleiben ohnehin unberührt.

Drumherum:

- **Validator**: neue non-blocking Warnung `rejection_unguarded_edge`, sobald ein
  Human-Step eine ungeguardete Happy-Path-Kante hat — unabhängig von
  `strictApproval` (das Flag entschied den Pfad nie) und unabhängig von der Art
  des Ziel-Steps (der Schaden läuft über ein Human- oder Agent-Ziel genauso
  weit wie über ein Action-Ziel). `approval_fail_open` bleibt unverändert
  action-only: die beiden Warnungen sagen Verschiedenes.
- **Designer**: eine neu gezogene Kante **aus einem Human-Step** startet mit dem
  Freigabe-Guard (`stepResult.approved = true`) statt leer, die nächste aus
  demselben Step mit dem Ablehnungs-Guard (`= false`) — zweimal `true` würde zur
  Laufzeit als `ambiguous_guards` kollidieren. Der Inspector erklärt es an der
  Guard-Eingabe (`guardHumanRejectionHint`). Der Hinweistext
  der Checkbox „Strikte Freigabe“ behauptete bisher das Gegenteil des
  Verhaltens und ist in `en.json`/`de.json` korrigiert.
- **Templates**: `onboarding-checklist` guardet seine Kanten und hat einen
  `halted`-Schritt für die Ablehnung (vorher brachte eine Ablehnung des
  HR-Schritts den IT-Await mit dem Text „HR onboarding … is done“ hervor).
  `expense-approval` und `notify-and-escalate` sagen am Eskalations-Schritt mit
  `{"op":"always"}` explizit „jeder Ausgang, derselbe Schritt“.
- **Builder-Agent**: Prompt-Regel, dass jede Kante aus einem Human-Step einen
  Guard braucht und die Ablehnung einen eigenen Pfad.

Betriebs-Hinweis: Graphen werden pro Version gespeichert und von der aktuellen
Engine ausgeführt, die Änderung gilt also auch für bereits publizierte
Versionen. Ein Graph, der eine Ablehnung über eine ungeguardete Kante geführt
hat, braucht dort jetzt einen Guard. Für einen Timeout-Fallback, der zugleich
den Ablehnungspfad spielt, ist das
`{"op":"ne","path":"stepResult.approved","value":true}` — der echte Timeout
feuert den Fallback über `expireAwait` und wertet Guards nie aus, die Frist
funktioniert also weiter. Genau diese Form trägt jetzt
`fixtures/valid-release-signoff.json` (`t_deadline` → `s_autoreject`).
`{"op":"always"}` heißt „beide Ausgänge, derselbe Schritt“ — bewusst ein Opt-out,
das der Validator nicht von einem Versehen unterscheiden kann: er prüft, *dass*
ein Guard da ist, nicht *was* er sagt. Auf einer Kante in eine unumkehrbare
Aktion stellt `always` das alte Verhalten still wieder her.

Auch angeglichen: `previewRun` normalisiert Human-Antworten jetzt über dieselbe
`normalizeHumanResult`-Funktion wie `resolveAwait` (vorher rohes
`humanResponses[stepId]`), sonst zeigt ein Dry-Run eines strikten Steps den
Freigabe-Pfad, den der echte Lauf verweigert.

Gegenstück zu #759: dort entstanden Flag, Normalisierung und Lint, der
Transitions-Pfad blieb unberührt.

Tests: `packages/conductor-core/test/engine.test.ts` (Transition statt nur Flag),
`test/conductorCancelAndStrictApproval.test.ts` (#1698-Block: beide Modi,
`quorum: 'all'`, geguardeter Ablehnungspfad, Fail-open-Garbage unverändert).

### Conductor: ein fehlgeschlagener Lauf nennt seinen Grund (#1699)

Bisher stand der Grund eines Fehlschlags **nur im Container-Log**: `conductor_runs`
und `conductor_run_steps` hatten keine Fehlerspalte, der Kontext trug bloß
`stepAttempts`, und `GET /conductors/<slug>/runs/<id>` gab genau diese Felder
heraus — der „Verlauf" konnte deshalb nur ein rotes Badge zeigen (FR-030 /
US2-AS4 verlangen den Grund).

Es waren **sieben** Stellen in `runExecutor.ts`, die `status: 'failed'` schreiben,
jede mit einer anderen Ursache. Zwei trugen nichts, fünf schmuggelten einen
groben Hinweis in das `actor`-JSONB — und der Trace rendert davon nur `kind` und
`ref`, warf also auch den weg.

**Die achte Stelle schrieb gar nichts** (Review-Fund, US2-AS4): der
`MAX_STEPS`-Ausgang der Treiberschleife. Jedes `break` darin schreibt vorher
seine Zeile; fällt die Schleife mit noch offenem Step heraus, war das Budget
erschöpft — und der Lauf blieb für immer `running`, ohne Zeile und ohne Ursache,
genau der „silent hang with no recorded state", den AS4 verbietet. Jetzt:
`max_steps_exceeded`, mit `{ maxSteps, stepId }` im Detail. Die Trockenübung
hatte denselben Ausgang und meldete ihn als **Erfolg** — auch das ist jetzt ein
Fehlschlag mit Grund.

**Vokabular statt Satz.** `ConductorRunErrorCode` (`src/conductor/runError.ts`) ist
die einzige Quelle: die acht Executor-Codes (`step_not_in_graph`,
`timer_misconfigured`, `no_role_holder`, `await_timed_out`, `effect_threw`,
`step_timeout`, `resume_no_current_step`, `max_steps_exceeded`) **plus** die vom Engine exportierten
`StuckCode`-Werte unverändert — `@idaria/conductor-core` klassifiziert längst,
warum ein Weiterschalten scheitert (`ambiguous_guards`,
`postcondition_unmet_no_fallback`, …) und nennt die Knoten; das landete vorher nur
im Log. Der Code wird **an der Stelle** entschieden, nie aus einem Satz
zurückgeparst (gleiche Linie wie `last_error_detail`, #897). Ein gespeicherter
Code außerhalb des Vokabulars wird beim Lesen **verworfen** (die Oberfläche
schreibt dort „Ursache nicht erfasst"), die Meldung bleibt aber als Beleg
daneben stehen.

**Migration `0013_conductor_run_error.sql`** (eigenes Ledger
`_conductor_migrations`, nächster freier Slot war 0013, weil 0012 doppelt vergeben
ist): `error_code`/`error_message`/`error_detail` auf `conductor_run_steps`,
`error_code`/`error_message` auf `conductor_runs`. Die Lauf-Spalten sind eine
bewusste Kopie des terminalen Schritts — die Lauf-**Liste** (`GET /:slug/runs`)
liefert keine Schritte, und eine Liste, die nicht sagen kann, warum eine Zeile rot
ist, war der Anlass des Issues. Kein CHECK auf `error_code`: die Spalten werden
auf dem Fehlerpfad in derselben Transaktion wie `status = 'failed'` geschrieben, ein
im CHECK fehlender Code würde also genau diesen Statuswrite verlieren (Klasse
#915). Kein Backfill — die Ursache wurde nie erfasst; `error_code IS NULL` heißt
„Ursache nicht erfasst", nie eine geratene.

**Auch auf dem geheilten Pfad.** Ein Human-Step ohne erreichbaren Inhaber, der
seinen In-Graph-Fallback nimmt, und ein Await, das in seinen Fallback läuft,
schreiben ihren Code ebenfalls — der Lauf endet `completed`, und der Betrieb muss
trotzdem sehen, dass ein Mensch übersprungen wurde. Ein tickender Timer schreibt
keinen (der Step tut genau seine Arbeit), ein Operator-Abbruch auch nicht
(`cancelled` ist ein Ergebnis, kein Fehler). Die Lauf-Kopie entsteht **nur** beim
terminalen Write, aus dessen eigenem Fehler.

**Text, der persistiert werden darf:** `redactRunErrorMessage` =
`redactSecrets` (Credentials) → `redactProviderInternals` (`request_id`, `cf-ray`,
`sk-…`) → Whitespace flach → hart auf 2 000 Zeichen. Kein Stacktrace. Entfernt
Credentials, **nicht** PII — dieselbe Grenze wie `redactAuditError` für
`mcp_call_log`.

**Dauer.** `recordStepAndAdvance` nahm kein `started_at` und setzte `ended_at =
now()` im selben Statement; `now()` ist Transaktionszeit, also war
`started_at == ended_at` für **jede** Zeile, nicht nur für die fehlgeschlagene.
Der Treiber übergibt jetzt den vor dem Effekt genommenen Zeitpunkt, die
Await-Pfade das `created_at` des Awaits (der Human-Step begann, als er parkte),
und auch die synthetische `(resume)`-Zeile trägt ihren Start.

**Weitere Oberflächen:** `buildRunEventPayload` trägt `errorCode`/`errorMessage`
(ein `run.failed`-Abonnent erfuhr vorher nur *dass*); `PreviewResult` ist eine
diskriminierte Union (`{status:'failed', error}` | `{status:'completed'}`, so
kann kein Flag dem Grund widersprechen — CONTRIBUTING.md) und ein werfender
Agent-Step beendet die Vorschau als `failed` statt die Route mit 500 zu beenden;
`web-ui/app/_lib/api.ts` deklariert `startedAt`/`endedAt` endlich (die API lieferte
sie immer, der Client-Typ kannte sie nicht); `ConductorRunTrace.tsx` zeigt Spalten
„Dauer" und „Grund", der Code über den Katalog `conductor.runErrorCodes.*`
mit `t.has`-Fallback (unbekannter Code → der Code selbst, nie ein Absturz und
nie „kein Grund"; kein handgepflegtes Vokabular-Duplikat in der UI), die
Meldung nur als Beleg daneben; Zahl über `useFormatter`, Einheit über den
Katalog (`durationMs`/`durationSeconds`/`durationMinutes`, de also „1,5 s") —
und `actorLabel` hängt die bisher verschluckten **booleschen** Qualifier
(`noHolder`, `timedOut`, `ticked`, `invalid`) an. **Nur** die booleschen:
`operator_cancel` trägt `requestedBy: <Principal>`, und wer abgebrochen hat,
gehört nicht in die Trace-Tabelle (FR-030 „respecting existing redaction").

Tests: `test/conductorRunFailureCause.test.ts` (alle sieben Pfade + Redaction +
Trockenübung), `test/conductorRunError.pg.test.ts` (Read-back aus den Spalten,
Dauer, unbekannter Code, Abbruch ohne Fehler),
`web-ui/app/conductor/_components/__tests__/ConductorRunReason.test.tsx`.

### Conductor: Trigger-Payloads können das Loop-Budget nicht mehr steuern (#1702)

Der Event-Router übergab die eingehende Payload unverändert als Initial-Context
an den Executor; nur der Ephemeral-Pfad strippte die executor-eigenen Keys — die
beiden Pfade widersprachen sich also. Ein Self-Loop mit Guard
`lt ctx.stepAttempts.a 3` lief bei einer korrekt signierten Webhook-Payload
`{"stepAttempts":{"a":-5}}` **acht** Mal, bei `{"a":99}` genau einmal. Wer das
Endpoint-Secret hat, entschied damit, wie oft ein Step mit Kosten oder
Seiteneffekten feuert. `{"steps":{…}}` konnte zusätzlich Ergebnisse für Steps
vorlegen, die nie gelaufen sind.

Die reservierten Keys (`steps`, `stepAttempts`, `transcript`, `transcriptText`)
liegen jetzt in **einem** Modul (`src/conductor/runContext.ts`, vorher privat in
`ephemeralRunService.ts`). `sanitizeRunContext` läuft in
`ConductorRunExecutor.startRun` **und** `previewRun` — das ist das einzige Tor,
durch das jede Trigger-Art geht (event/webhook, manuell `POST /:slug/runs`, cron,
agent). `ConductorEventRouter.emit` strippt zusätzlich einmal vor der
Filter-Auswertung, damit ein Trigger-`filter` gegen genau den Context matcht, den
der Run danach sieht. Verschachtelte Keys bleiben unangetastet — gestrippt wird
nur die oberste Ebene, denn nur dort liest der Executor.

Für Run-Zeilen, die VOR dem Fix persistiert wurden, ist nur der Zähler gehärtet:
`bumpStepAttempt` akzeptiert ausschließlich eine nicht-negative Ganzzahl und
startet bei allem anderen (negativ, gebrochen, Infinity, String) wieder bei 0.
Weiter geht es absichtlich nicht — `resumeRun`/`expireAwait` fahren aus dem
gespeicherten Context weiter, und der enthält ab Step 1 legitim
`steps`/`transcript`; dort zu strippen würde jeden laufenden Run um seinen
eigenen Zustand bringen. Ein vor dem Fix gestarteter Run behält also ein
geseedetes `ctx.steps`/`ctx.transcript` bis zu seinem Ende; neue Runs können
keines mehr bekommen.

Security: `docs/security-architecture.md` §7.
Tests: `test/conductorReservedContextKeys.test.ts`.

### Conductor: der Lauf-Verlauf überlebt eine Neu-Veröffentlichung (#1710)

`GET /api/v1/operator/conductors/:slug/runs` filterte auf die **aktive** Version
(`runStore.listForVersion(wf.activeVersionId)`). Wer denselben Slug erneut
veröffentlichte, hatte damit einen leeren „Verlauf" — auch dann, wenn ein Lauf der
Vorversion noch `waiting` war: sein Await stand weiter in „Wartende
Human-Steps", `DELETE /:slug` lehnte den Workflow mit
`conductor.has_active_runs` ab („cancel them first"), und der Abbrechen-Knopf
liegt genau in jener Liste. Es gab keinen Weg aus dem Zustand heraus außer die
Run-ID aus der Datenbank zu lesen und die Cancel-Route direkt zu rufen.

Die Liste geht jetzt über den **Workflow**, nicht über eine Version:
`runStore.listForWorkflow(workflowId)` joint `conductor_workflow_versions` und
liefert jede Zeile mit `workflowVersion` (der Versions-**Nummer**; die
`workflowVersionId` ist eine opake UUID und beantwortet die Frage „welche
Version?" nicht). Damit deckt sich die Liste mit `hasActiveRuns`, das schon immer
über alle Versionen zählte — die beiden Abfragen widersprachen sich, und genau
dieser Widerspruch war der Issue. Beide lesen dafür jetzt dieselbe Konstante
`ACTIVE_RUN_STATUSES` / `ACTIVE_RUN_STATUS_SQL` (`runStore.ts`); ein Test prüft,
dass das Prädikat in beiden Abfragen landet.

**Sortierung:** `ORDER BY (status IN ('running','waiting')) DESC, started_at
DESC`. Aktive Läufe stehen vorn, denn sie sind die Zeilen, an denen der Betrieb
handeln muss; wären sie nur chronologisch einsortiert, könnte ein alter wartender
Lauf hinter 50 neueren fertigen aus dem `LIMIT`-Fenster fallen — dieselbe
Unerreichbarkeit, nur später.

Die Route antwortet 404 nur noch auf einen **unbekannten** Slug. Ein Workflow
ohne aktive Version hat eine leere Historie, keinen Fehler (die alte Bedingung
`!wf || !wf.activeVersionId` warf 404 für einen veröffentlichten Workflow, dessen
aktive Version geleert wurde). `listForVersion` bleibt für die
Ephemeral-/Discussion-Pfade (`discussionAdmin.ts`), wo ein Workflow per #330
genau eine Version und einen Lauf hat.

UI: die Verlaufszeile trägt ein Versions-Badge (`conductor.runVersionBadge`,
Titel `conductor.runVersionTitle`) — und der geöffnete Lauf ebenfalls, gelesen aus
der Listenzeile, aus der er geöffnet wurde (die Einzel-Lauf-Route liefert keine
Versionsnummer). Fehlt das Feld (Middleware älter als #1710), entfällt das Badge,
die Zeile bleibt vollständig bedienbar.

Tests: `test/conductorRunHistoryVersions.test.ts` (SQL-Form des Joins,
Versionsnummer, Sortierung, gemeinsames Aktiv-Prädikat mit `hasActiveRuns`;
Route: wartender Lauf der Vorversion bleibt gelistet, leere Historie statt 404,
und der komplette Ausweg Liste → Cancel → DELETE 200),
`web-ui/app/conductor/_components/__tests__/ConductorRunHistory.test.tsx`
(Badge je Zeile und im geöffneten Lauf, Abbrechen der Vorversion-Zeile, Zeile
ohne Versionsfeld).


## Native Facilitators: Kernel-Seite (Epic #2043, 2026-11-18)

Ein Facilitator ist eine eigene Art von Agent (`agents.archetype = 'facilitator'`; die Vorgängerspalte `kind` ist seit Migration 0079 entfernt,
Migration `0067_agent_kind`), der nur moderiert. Aufteilung nach
Owner-Entscheidung „plugin-first“: Engine (Tabellen, Lebenszyklus, Zählung,
Scheduler) im Plugin `idaria-agent-facilitator`, der Kernel bleibt dünn und
enthält **keine** Facilitation-Tabellen. Spec: `specs/2043-native-facilitators/spec.md`.

### Kind und erzwungene Auslassungen (#2060)

- `packages/harness-orchestrator/src/registry/agentKind.ts`: `AgentKind`,
  `assertNotFacilitator(agent, omission)` als **der** Seam für „nicht für
  Facilitators“ (Epic #2042 nutzt ihn für Konsultation in beide Richtungen),
  `FacilitatorOmissionError` (`code: 'facilitator_omission'`).
- Die Art ist nach dem Anlegen fix (DB-Trigger). Ein Facilitator ist nie der
  Default-Agent (DB-Trigger plus Route).
- **Engine-Bindung über das Manifest, keine Plugin-ID im Kernel:**
  `src/platform/facilitatorGuard.ts` sucht das eine installierte, nicht
  fehlerhafte Plugin der Art `archetype`, dessen Deskriptor den Archetyp
  `facilitator` liefert (seit K6 die einzige Form; die Zeile
  `provides: facilitationEngine@1` macht kein Plugin mehr zur Engine).
  Kein oder mehr als ein Provider: es lässt sich nichts granten. Die Registry
  schneidet die Grant-Zeilen eines Facilitators zusätzlich mit diesem Plugin
  (`PluginCapabilityLookup.facilitatorGrantable`).
- **Schreibzeit (Routen):** `operatorAgents.ts` und `agentBuilder.ts` lehnen
  ab: fremde Plugin-Grants, Context-Memory-Modi, Default-Agent,
  Agent-to-Agent (Schalter und Chat-Policy), Sub-Agents,
  Tool-/MCP-Grants, Schedules. Antwort `409 facilitator_omission`.
  Arbeitsmodi (Persona-Skills) sind seit #2060 erlaubt, siehe
  „Arbeitsmodi bei Archetypen mit fester Identität“.
- **Laufzeit (`buildOrchestratorForAgent`, `AgentRuntimeConfig.kind`):** kein
  Memory-Tool/-Binder, kein Recall (`contextRetriever`, `sessionBriefing`),
  kein Capture (`sessionLogger`, Knowledge Graph), kein Learning
  (`factExtractor`, `excerptExtractor`, Auto-Promote), keine Kalender-Tools,
  keine Persona-Skills, kein Fast Path. `Orchestrator.agentKind` dreht die
  Grant-Regel um: ein Facilitator bekommt **nur** Tools seiner gegranteten
  Plugins (kein Owner oder kein Grant-Set = verweigert).
- **Assistenz-Verweigerung:** `facilitatorAgent.ts` umschließt den
  `ChatAgent`. Ein Turn erreicht das Modell nur aus einer Gruppenkonversation
  (`origin.scope.kind` `conversation`/`group`, dort bittet jemand um eine
  Moderation) oder als Engine-Turn (`runAsEngineTurn`). Alles andere (1:1,
  Web-Chat, API, Workflow-Step, unbekannte Herkunft) bekommt eine feste,
  freundliche Absage ohne Modellaufruf.
- Das Fallback-Onboarding kann Facilitators nicht treffen (Fallback ist nie
  ein Facilitator); Plugin-getriebenes Provisioning gibt es nicht mehr.

### Einstellungen pro Facilitator und Readiness pro Kanal (#2066, ADR-0023)

- Ein Archetyp-Deskriptor kann `agent_settings` deklarieren (Manifest
  `archetype.agent_settings`, Typen `enum` und `number_list`, strikt gelesen
  in `plugins/archetypeManifest.ts`, über `manifestLoader`/
  `archetypeRegistrySync` in die Registry). Werte pro Agent in
  `agents.archetype_settings` (Migration 0106,
  `platform/agentArchetypeSettingsStore.ts`, Grabsteine ausgenommen).
- `GET/PUT /api/v1/operator/agents/:slug/archetype-settings`
  (`routes/operatorAgentArchetypeSettings.ts`, vor dem Agents-Router
  gemountet): Felder des Archetyps und gesetzte Werte; PUT validiert
  (`validateArchetypeAgentSettings`, `null` löscht ein Feld, Zahlen ≤ 10 000),
  422 `invalid_archetype_settings`, Audit `agent.archetype_settings_change`.
  Jeder Save feuert den `agents`-Notify-Trigger und damit ein Registry-Reload.
- `agentTurn@2` `getProfile` gibt die Werte, die noch zu den Feldern passen,
  als `AgentProfile.archetypeSettings` ans Plugin (plugin-api 1.80.0);
  nicht gesetzt = Instanz-Einstellung des Plugins.
- `GET /api/v1/operator/agents` trägt `own_identity_channels`
  (`ConfigStore.listChannelIdentities`). Die web-ui nennt einen Facilitator
  bereit, sobald er auf irgendeinem Kanal eine eigene Identität hat und die
  Engine angebunden ist; Teams wird nur für Teams geprüft. Die Bereitschaft
  in einer Konversation prüft die Engine beim Start.

### Neutralitätsvertrag (Spec §2.4)

- Text: `registry/facilitatorNeutrality.ts` (`FACILITATOR_NEUTRALITY_BLOCK`).
  Er wird an drei Stellen als **letzter** Abschnitt gesetzt:
  `composeAgentIdentityPrompt` (Save), `recomposeStaleIdentities` (Boot) und
  beim Bauen des Agents nach Name und Steckbrief. Damit trägt ihn auch ein
  Facilitator ohne gespeicherte Identität.
- `src/services/facilitatorContract.ts`: Persona-Grenzen (`sarcasm` ≤ 20,
  `drama` ≤ 30, `humor` ≤ 60, `risk_tolerance` ≤ 60, `warmth` ≥ 30,
  Sycophancy-Guard nie `off`) und ein deterministischer Regel-Katalog für
  Operator-Anweisungen (Deutsch und Englisch, kein Modellaufruf). Verstoß:
  `422 facilitator_contract_violation` mit `issues[]`. Der Katalog ist eine
  Hilfe beim Speichern, nicht die Durchsetzung: die leistet der Block.

### Authentifizierte eingehende Nachrichten (`conversationMessages@2`)

Code: `middleware/src/channels/conversationMessages/` (`store.ts` Regeln und
In-Memory-Store, `pgStore.ts`, `hub.ts`, `service.ts`, `purgeJob.ts`,
`wiring.ts`). Migration `0068_conversation_messages`. Nur mit Postgres; ohne
Datenbank sind beide CoreApi-Methoden nicht definiert und das Mention-Gate
der Adapter gilt immer.

- **Kanal-Seite:** `CoreApi.emitConversationMessage(event)` speichert nur,
  wenn die empfangende Identität (`receivedByChannelKey`) eine Subscription
  für die Konversation hält, sonst wird verworfen. Bei N Bots in einem Chat
  kommt also nur die Kopie der abonnierten Identität in den Store.
  `CoreApi.isAllMessagesSubscribed(type, conversation, channelKey)` ist ein
  synchroner Map-Lookup, wirft nie; Channel-Keys werden auf beiden Seiten
  kleingeschrieben.
- **Subscribe** lehnt ab mit `not_facilitator`, `no_identity` (eigene
  Kanal-Identität, nie der Default-Bot), `not_present` (Teams: Bot hat eine
  Conversation-Reference im Chat, `botPresenceStore`; sonst der Invite-Index
  `observedConversationInvites`), `not_ready` (Readiness-Provider des Kanals,
  falls vorhanden; die fehlenden Codes stehen in der Message), `unavailable`.
  Nur das Engine-Plugin (Archetyp-Plugin für `facilitator`) wird bedient und
  nur für eigene Subscriptions.
- **Autorschaft** kommt ausschließlich aus dem Plattform-Event.
  `author.principalId` ist `user:<channel-user-id kleingeschrieben>`; das ist
  derselbe Wert, den `targetedSend` als Principal nimmt.
- **Revisionen vergibt der Kernel** (`created` = 0, jede Bearbeitung oder
  Löschung = höchste gespeicherte + 1). Der Zähler des Adapters ist nur ein
  Hinweis (`adapter_revision`), weil er nach einem Neustart wieder bei 1
  beginnt. Reaktionen und Card-Antworten tragen die Revision, auf die sie sich
  beziehen, und sind keine Revision der Nachricht.
- **Idempotenz:** `dedupe_key` pro Plattform-Event; eine erneut zugestellte
  Nachricht ist kein zweiter Datensatz.
- **Lesen:** `getEvent` liefert `undefined` für fremde Konversationen und für
  Nachrichten vor der Subscription (eine neue Subscription ist eine neue Zeile
  und sieht nichts von der vorigen). `listSince({after})` liefert strikt nach
  dem Cursor in Speicherreihenfolge, `nextCursor` nur wenn es eine weitere
  Seite gibt. Live-Zustellung at-least-once (`onMessage`), ein fehlgeschlagener
  Handler holt über `listSince` auf. Jede Subscription und jeder Lesezugriff
  nennt einen Prozess (`processId`); die Form ohne Prozess (erste
  Major-Version) gibt es seit K6.4 nicht mehr, auch nicht im Kernel.
- **Aufbewahrung:** Die Frist beginnt erst mit dem Ende der Subscription
  (der Prozess hat keinen offenen Execution Scope mehr, oder der Agent geht
  außer Dienst; ein `unsubscribe` gibt es nicht)
  (`CONVERSATION_MESSAGES_GRACE_MS`). Das Höchstalter je Event
  (`CONVERSATION_MESSAGES_MAX_AGE_DAYS`) gilt erst danach: von einem laufenden
  Prozess wird nichts nach Alter gelöscht. Der Purge-Tick lädt auch den
  Subscription-Cache neu (mehrere Maschinen).
- **Kein zweiter Turn:** Hält die Engine die Subscription, unterdrückt der
  Kernel den vom Kanal gestarteten Turn dieses Agents in dieser Konversation
  (`facilitatorAgent.ts`, Service `facilitatorConversations@1`): leere Antwort,
  kein Modellaufruf. Der Adapter sollte den Turn dort gar nicht starten.
- **Verknüpfte Sitzungs-Konversationen (#2076, #2089, ADR-0026, Migration
  `0107_session_conversations`):** Eine Sitzung kann in einer eigenen
  Konversation laufen (Meeting-Chat). Verknüpft wird nur auf eine
  Link-Anfrage, die IN dieser Konversation gestellt wurde: eine Erwähnung des
  Facilitators in einer Konversation, die kein Prozess des Agents liest, geht
  über `LinkRequestRouter` (`src/channels/linkRequestRouter.ts`, aufgerufen
  aus `facilitatorRuntimeService.addressedTurn`) als typisiertes
  `LinkRequest` an `onLinkRequest` des Archetyp-Plugins, ohne gespeichert zu
  werden und ohne Leserecht; die Anfrage liegt in `conversation_link_requests`.
  `reserveConversation({ linkRequestId })` nimmt die Reservierung (Rolle
  `session`, Zustand `scheduled`) und verbraucht die Anfrage in einer
  Transaktion (`src/execution/sessionConversationStore.ts`); ohne passende
  Anfrage `link_not_authorized`. `setSessionState` bewegt den Zustand
  (`scheduled → live → confirming → closed`, `scheduled → cancelled`); `live`
  nur mit Readiness für alle Nachrichten (`not_ready`), `closed`/`cancelled`
  geben die Reservierung frei. Der Hub liest nach der Tabelle
  (`sessionReadTable.ts`: `scheduled` addressed, `live`/`confirming` all,
  sonst nichts, Abo endet); senden in eine freigegebene Sitzungs-Konversation
  nur aus einem `closing`-Scope, in `confirming` nur Konsens/Status/Stop.
  Überholte Revisionen tragen auf jedem Lesepfad `superseded` und
  `latestRevision` (`supersededMarks.ts`).
- **Engine-Status:** `GET /api/v1/operator/agents/facilitation-engine`
  (`src/routes/facilitationEngineStatus.ts`) liest den Zustand, den das
  Engine-Plugin unter dem Service `facilitationEngine` veröffentlicht.

### Senden als eigene Identität

Code: `middleware/src/channels/ownIdentitySend.ts` (gemeinsame Regeln),
`conversationSendService.ts` (die Zustellung hinter `conversationSend@2`;
ein Aufruf ohne den Grund, den eine Autorisierung hinterlässt, postet nichts),
`scopedSendService.ts` (die Autorisierung aus dem Execution Scope),
`ownIdentityDirectSend.ts` (`targetedSend` mit `asAgentSlug`),
`sendServicesWiring.ts` (beide Services als Per-Caller-Fassade, damit der
Kernel weiß, welches Plugin ruft).

- Die Identität kommt aus `registry.channelIdentityFor(slug, channelType)`,
  also nur die eigene. Ohne eigene Identität: `no_identity`. Es gibt keinen
  Rückfall auf den Default-Bot, auch nicht mit Ephemeral-Attachment.
- **Berechtigung:** Ein Gruppenpost wird aus einem Execution Scope des
  Prozesses autorisiert (`conversationSend@2`; die Konversation muss ein Ziel
  des Scopes sein), nicht mehr durch eine Message-Subscription. Eine DM über
  `targetedSend` (`asAgentSlug`) geht an eine Person, die in irgendeiner
  Konversation vorkommt, die ein Prozess des rufenden Plugins für diesen Agent
  abonniert hat: Roster des Kanals oder Autor einer gespeicherten Nachricht.
  Sonst `not_permitted`. Rollen-Principals sind für Eigen-Identitäts-DMs
  ungültig.
- **Mentions:** `user` als `user:<id>` oder kanal-native ID; der Kernel löst
  auf die `ChannelUserRef` des Rosters auf (Teams: Entra-Objekt-ID, auch wenn
  die bot-spezifische `29:`-ID genannt wurde). Unbekannte Personen bleiben
  Klartext.
- **Poll:** `message.poll` wird im Kernel validiert (2 bis 6 Optionen,
  eindeutige IDs) und durchgereicht; `delivered` trägt `messageId` und
  `cardMessageId`.
- **DM-Erstkontakt:** der Provider bekommt `target.userRef` und
  `opts.asChannelKey`; `app_not_installed` und `blocked` kommen unverändert
  zurück und werden vom Kernel nicht wiederholt.
- Ohne die neuen Flags verhalten sich beide Services wie vorher (Diskussionen,
  Facilitator 0.7.x).

### Tool-Call-Kontext und `agentTurn@2`

- **`NativeToolCallContext`** (zweites Argument jedes Plugin-Tool-Handlers):
  `agentSlug`, `channelType`, `conversationId` (kanal-nativ, ohne
  Session-Scope-Präfix), `inboundEventId`, `callerPrincipalId`
  (`user:<id kleingeschrieben>`), `callerUserRef` (`kind`/`id` wie
  `record.author`). Alles vom Kernel gesetzt, nie aus Tool-Argumenten.
  Code: `packages/harness-orchestrator/src/toolCallContext.ts`. Der
  In-Process-Loop liest es aus `TurnContextValue.toolCall`, die
  Subscription-CLI bindet es im wiederhergestellten Snapshot
  (`CliChatAgent.captureTurnContext`). Die Stores sind prozessweit
  (`processWideStore`), weil das Paket doppelt geladen sein kann.
- **`agentTurn`** (`src/agents/agentTurnService.ts`, `agentTurnWiring.ts`):
  nur das Engine-Plugin, nur für einen Facilitator, dem es gegrantet ist.
  Der Turn läuft über das normale `ChatAgent`-Bundle des Agents
  (Neutralitätsblock, Model-Policy, Privacy Shield, Receipts, Verifier);
  `engineContext` ist der `extraSystemHint` des Turns, steht also hinter der
  Identität und wird maskiert. Rückgabe ist der Text, gepostet wird nichts.
  Jeder Turn ist eine autorisierte Aktion unter einem Execution Scope eines
  Prozesses (`createScopedAgentTurnService`); einen Turn ohne Scope gibt es
  seit K6.4 nicht mehr. Mit `inboundEventId` liest der Kernel das gespeicherte
  Event unter den Events genau dieses Prozesses; der Aufrufer des Turns ist
  dessen Autor. Verlauf je `sessionKey` nur im Speicher
  (20 Turns); der dauerhafte Zustand ist der der Engine.
  Budget: `AGENT_TURN_MAX_PER_MINUTE`.
- **Profil:** `agentTurn.getProfile(slug)` liefert Anzeigename, Sprache
  (`agent_identities.language`, Migration `0069`, sonst Installationssprache)
  und die Kanaltypen mit eigener Identität.
- **Engine-Grant automatisch** (`src/platform/facilitatorEngineAttach.ts`):
  beim Anlegen eines Facilitators, bei Installation oder Austausch der Engine
  und beim Boot. Insert-if-absent; eine deaktivierte Zeile bleibt die
  Entscheidung des Operators. Die Engine wird nie per Default an den
  Standard-Agenten gehängt und lässt sich keinem Standard-Agenten granten.

### Readiness, Session-Capabilities, Meeting-Lifecycle

Code: `middleware/src/channels/sessionCapabilities/` (`providerRegistry.ts`,
`hub.ts`, `services.ts`, `wiring.ts`). Funktioniert ohne Datenbank; nur die
Pushes hängen an Message-Subscriptions.

- **Registries:** ein Provider pro Kanaltyp, Eigentümer ist das registrierende
  Kanal-Plugin, bei Deaktivierung verworfen (wie die Roster-Registry).
  `CoreApi.registerReadinessProvider` / `registerMeetingSourceProvider`.
- **`channelReadiness.check`** fragt den Provider mit der eigenen Identität
  des Agents. Ohne Identität `no_identity`; ohne Provider `ready: true` mit
  `verified: false`; ein werfender Provider wird `graph_error`, nie „ready“.
  Der Report entscheidet auch `conversationMessages.subscribe` (`not_ready`).
  Codes: siehe `ChannelReadinessCode` in plugin-api.
- **`channelReadiness.repairConsent`** reicht an den Provider durch
  (`upgraded` | `not_needed` | `failed` mit Code, z. B. `graph_forbidden`);
  ohne Provider-Methode `failed / unsupported`.
- **`sessionCapabilities.getSnapshot`** liefert den Snapshot der Meeting-Source
  oder die Chat-Baseline (Text rein, Text raus). Der Kernel wartet nicht auf
  einen Push, er liest bei Bedarf.
- **Pushes:** `CoreApi.emitSessionCapabilities(snapshot)` und
  `CoreApi.emitSessionEvent(event)` (`session_started`, `session_ended`,
  `participant_joined`, `participant_left`). Zustellung über `onChange` /
  `onSessionEvent` nur an die Engine, deren Agent die Konversation abonniert
  hat; Teilnehmer tragen `principalId`; Duplikate mehrerer Bots werden über ein
  begrenztes In-Memory-Set entfernt; gespeichert wird nichts.
- **Teams-App-Paket:** Version `1.<TEMPLATE_REVISION>.<Identity-Revision>`
  (`src/services/teamsAppPackageAssets.ts`); die Revision steht in
  `appPackage/TEMPLATE_REVISION.txt` des Channel-Plugins (mit Endung, weil der
  Zip-Ingest endungslose Dateien dort ablehnt; der alte Name wird noch gelesen); Graph-Rechte der Instanz-App für
  Readiness und Reparatur stehen in `docs/teams-multi-agent-identities.md` §2.4.

### Härtungen nach dem Review (2026-11-18)

- **Kein Channel-Binding auf einen Facilitator** (`channel_binding`): die drei
  Schreibwege lehnen ab, und `ChannelResolver` verwirft `match: 'binding'` auf
  einen Facilitator (`binding-to-facilitator`). Er antwortet nur über seinen
  eigenen Bot.
- **Send-Provider deklarieren, was sie können:**
  `supports: { asChannelKey, mentions, poll }` auf `ConversationSendProvider`
  und `TargetedSendProvider`. Ohne `asChannelKey: true` sendet der Kernel
  nichts als eigene Identität (`no_identity`), ohne `poll` keinen Poll
  (`channel_error`), ohne `mentions` geht der Text ohne Mentions raus. Ein
  älteres Kanal-Plugin, das das dritte Argument ignoriert, wird so gar nicht
  erst gerufen. Mentions werden immer im Kernel aufgelöst, auch wenn ein
  Plugin ein Objekt übergibt.
- **Subscription nur bei deklarierter Zustellung:** ohne registrierten
  Readiness-Provider `not_ready`. **Kernel-seitiges Ende**
  (`hub.reconcile`, `createSubscriptionGroundCheck`): das Plugin, das
  abonniert hat, ist nicht aktiv, Agent deaktiviert oder gelöscht, eigene
  Identität weg, oder der Prozess hat keinen offenen Execution Scope mehr
  (bei einem Uninstall werden die Scopes des Plugins widerrufen). Erst nach dem Boot scharf (`enableReconcile`), danach alle
  `CONVERSATION_MESSAGES_RECONCILE_INTERVAL_MS` und bei Install/Uninstall.
  Eine per Cascade verschwundene Zeile schließt das Gate beim nächsten Event.
- **Mehrere Maschinen:** NOTIFY-Trigger auf der Subscription-Tabelle,
  `ReloadBus` mit Kanal `conversation_message_subscriptions_changed`
  (`CONVERSATION_MESSAGES_LISTEN`). `refresh`, `subscribeProcess` und das
  Beenden einer Subscription laufen über einen gemeinsamen Mutex im Hub.
- **Ein NOTIFY ist nur ein Hinweis.** Postgres kennt kein Recht für NOTIFY:
  jede Rolle mit Login (auch die Datenbank-Rolle eines Archetyp-Plugins) kann
  auf `agents_changed` und `conversation_message_subscriptions_changed` mit
  beliebigem Payload senden. `ReloadBus` ist der einzige Listener des Kernels;
  er liest den Payload nie, loggt ihn nie (nur die Größe über `debug`) und
  liest den Zustand über `reload` aus den Tabellen. Notifications lösen
  höchstens einen Reload je `minNotifyIntervalMs` (250 ms) aus, der erste
  sofort, der letzte geht nie verloren. Wer einen neuen Listener baut: der
  Payload ist höchstens ein Schlüssel zum Nachlesen, nie eine Tatsache.
  Scopes, Reservierungen, Kill-Switches und Grants hängen an keinem NOTIFY.
- **Engine = Archetyp-Plugin, Vertrauen durch die bestätigte Installation**
  (`facilitatorGuard.ts`). Der SQL-Grant ist seit K6 kein Vertrauensschritt
  mehr und `ungranted` kein Zustand: ohne Grant hat das Plugin keine
  Datenbank und startet nicht, der Status meldet `inactive`.
  `facilitatorRuntimeService.ts` beantwortet dem
  Orchestrator `isEngineUsable`; ohne nutzbare Engine sagt ein erwähnter
  Facilitator fest „nicht eingerichtet“, ohne Modellaufruf.
- **Gruppen-Turn nur mit positiver Aussage:** `TurnOrigin.conversationType:
  'group'` (channel-sdk, additiv). Ein `conversation`-Scope allein gilt als
  privat. **Der Kanal-Adapter muss das Feld setzen.**
- **Readiness-, Repair- und Capability-Services** nur für einen Facilitator,
  der an die rufende Engine gebunden ist; Pushes werden bei Zustellung geprüft.
- **Keine Kernel-Tools für Facilitators** (Choice-Card, Follow-ups, Roster,
  Attachment), auf beiden Tool-Loops.
- **CoreApi je Kanal-Plugin gebunden** (`channels/scopedCoreApi.ts`): eigene
  ID auf Events und Providern, fremder Kanaltyp wird verworfen bzw. abgelehnt.
- Purge löscht in Batches; Adapter-Revisionen außerhalb 0..1.000.000 werden
  ignoriert; Index auf `lower(author_id)`.

### Entfernt: der Plugin-Pfad der Facilitation (#2067)

- `conductor/patterns/facilitation.json` (ein Plugin der alten Generation
  bekommt für `patternId: 'facilitation'` „unknown pattern“).
- Plugin-Services `agentProvisioning`, `conversationBindings`,
  `conductorRoleAssignments`; Module `agentSetupService.ts`,
  `scopedRoleAssignments.ts`.
- Der Ephemeral-Attachment-Scope von `conversationSend` (Default-Bot).
- **Später entfernt (K5):** die Admin-Lens samt `FacilitationsPanel`. Sicht
  und Stopp für laufende Diskussionen liegen jetzt unter „Laufende Prozesse“
  (siehe „Laufende Agenten-Diskussionen“ oben).
- **Geblieben, mit Grund:** Ephemeral Runs, Diskussionen und `say`; die
  `CONDUCTOR_EPHEMERAL_*`-Quoten
  (gelten für jeden Ephemeral-Run); die Audit-Aktion
  `conductor.facilitation_terminate` für historische Zeilen;
  Rollenhalter-Bereinigung für Attachment-Zeilen, die noch eine Rolle tragen.
- **Rollout:** `idaria-agent-facilitator` 0.7.x funktioniert gegen diesen
  Kernel nicht mehr; Kernel-Deploy, Teams-Kanal und Facilitator 1.0.0 gehören
  in denselben Rollout.

### Offen

- Der allgemeine Orchestrator-System-Prompt (Memory-Konventionen,
  Fach-Agenten-Liste) wird auch für Facilitators gebaut; die Abschnitte sind
  ohne die zugehörigen Tools wirkungslos. Ein schlanker Facilitator-Rumpf ist
  ein Follow-up.

## Plugin-Grenze, Modell-Gateway, Netz-Sandbox (Epic #2042 S3a, 2026-11-20)

Spec `specs/2042-agents-as-virtual-employees/spec.md` §5.10, ADR-0014
(Plugin-Kinds), ADR-0015 (Archetypen), ADR-0017 (Modell-Gateway). Dieser
Abschnitt beschreibt den **Expand-Schritt**: alles Neue wird angenommen, das
Alte lief weiter und wurde beobachtet. Was der Contract-Schritt (S3b)
geändert hat, steht unten in „S3b: Contract-Schritt“.

### Plugin-Kinds und Grenze

- `PluginKind` (`src/api/admin-v1.ts`): `integration`, `tool`, `skill`,
  `channel`, `model`, `archetype`, `system-module`, `agent-template`, dazu
  die ausgemusterten `agent` und `extension` (`extension` gelesen als
  `system-module`, `effectiveKind`; seit S3b für beide weder Upload noch
  Installation noch Update, siehe unten). Laufzeitwahl
  `src/plugins/pluginRuntimeOf.ts`; `agent-template` und ein `skill` ohne
  Code sind reine Daten (`isDataOnlyPlugin`).
- Ingest-Grenze `src/plugins/pluginBoundary.ts`: Persona/Speaker/
  Personality/System-Prompt, `prompt_partial`-Skills und `AGENT.md` außerhalb
  einer Vorlage → `422 package.persona_declared`. `system-module` und
  `archetype` verlangen beim Installieren eine Bestätigung
  (`409 install.system_module_confirmation_required`).
- Built-ins: 9 × `system-module`, 4 × `model`. Die Builder-Referenzen
  `agent-seo-analyst` (`tool`) und `agent-reference-maximum` (`integration`)
  sind seit S2 Capabilities.

### Agent-Vorlagen

- Manifest-Block `agent_templates:` (`src/plugins/agentTemplateManifest.ts`,
  streng gelesen, max. 50 pro Paket) auf `integration`/`tool`/`skill`/
  `archetype`/`agent-template`; im Katalog `Plugin.agent_templates`.
- `GET /api/v1/admin/agent-templates` (Session): Vorlagen installierter
  Plugins mit `archetype_available` und `suggested_capabilities`
  (`installed`, `grantable`).
- `GET /api/v1/admin/agent-templates/prefill?plugin=<id>&template=<id>`:
  `{ template, agent, identity }` (`identity` mit `verbosity`); `agent` ist der Body von
  `POST /api/v1/operator/agents` ohne `slug`/`status`, `identity` der von
  `PUT /api/v1/operator/agents/:slug/identity`. Die Route legt nichts an und
  gewährt nichts; den Entwurfs-Agenten legt der Agent Builder an.
  Fehler `400 agent_template.ref_missing`, `404 agent_template.not_found`.

### Modell-Gateway

- Gate: `admitModelCall(operation)` (`@idaria/llm-provider-api`) in jedem
  Adapter, Host-Hälfte `packages/harness-usage-telemetry/src/modelCallMeter.ts`
  (`runInExecutionContext`, `meterModelCalls({ context, limit })`,
  `runGeneratorInExecutionContext`, `setAmbientExecutionContext`,
  `setModelCallHalts`). Kontexte: `agent_turn` (Turn-Scope der Runtime plus
  `withAgentTurnExecution` als äußerste Hülle jedes Chat-Agenten),
  `execution_scope` (`agentTurn@2`), `inbound_processing`
  (`inboundTranscription` für Kanal-Plugins, nur `transcribe`),
  `operator_job` und `maintenance_run` (`src/platform/modelWorkRuns.ts`,
  Migration 0089 `model_work_runs`, Art-Katalog `modelWorkKinds.ts`).
- Embedding/Transkription: die Service-Registry hält `embeddingClient` und
  `transcription` nur hinter dem Gate (`gateModelService`).
- Rohe Modell-Services: `rawModelServiceAccess` (`pluginServiceGrants.ts`).
  `ctx.llm` eines Archetyp-Plugins nur im Execution Scope.
- Kill Switch: `src/execution/modelCallHalts.ts` spiegelt die Schalter ins
  Gate; ein laufender CLI-Turn pollt `modelCallHaltFor` und endet.
- Routen: `GET /api/v1/admin/model-work`, `POST /api/v1/admin/model-work/:id/cancel`,
  `GET /api/v1/admin/model-gateway` (Aufrufe ohne Kontext + Egress-Fälle
  seit Boot; seit S3b das Verweigerte). Service `maintenanceRun@1` (plugin-api `maintenanceRun.ts`).
- Aufrufstellen mit ihrem Kontext: `docs/model-gateway-call-sites.md`.

### Netz-Sandbox

- `src/platform/pluginEgressGuard.ts` (Wächter auf `globalThis.fetch`,
  `http(s).request/get`, `syncBuiltinESMExports`), Quelle
  `src/platform/pluginEgressSource.ts` (Paketverzeichnisse installierter
  Plugins, effektive Erlaubnis wie `ctx.http`, Modell-Hosts aus dem
  Provider-Katalog und den Literal-Hosts der Modell-Plugins). Zuordnung über
  den Aufrufstapel; installiert vor jeder Plugin-Aktivierung in `src/index.ts`.
- Im Expand-Schritt Schalter `PLUGIN_EGRESS_MODE` (§10), seit S3b immer
  `enforce`. Restrisiken: security-architecture §4.

### `claude-cli` (`run_loop`)

- `packages/harness-orchestrator/src/cliProfile.ts` (`IDARIA_CLI_PROFILE`),
  `checkCliInit` verlangt exakt die angebotenen Loopback-Tools und einen
  verbundenen Loopback-Server, Kill Switch beendet den Kindprozess.

### S3b: Contract-Schritt (#2053, plugin-api 1.83.0, 2026-11-20)

Spec 2042 §5.10, Kriterium 15. Branch `feat/2042-s3b-plugin-contract`.

- **Ausgemusterte Kinds:** Upload, Installation und Update eines Pakets vom
  Kind `agent` oder `extension` → `422 package.retired_kind`
  (`checkPluginBoundary`, ohne Ausnahme für bereits installierte Pakete) bzw.
  `422 install.retired_kind` (`InstallService`). Die migrierte Version
  (Capability, `system-module`, `model`) wird angenommen. Installierte Pakete
  laufen als Altbestand weiter (`isLegacyKind`, web-ui: Chip
  „Legacy“/„Altbestand“ und `LegacyKindNotice` auf der Plugin-Seite). Der
  Store listet Registry- und lokale Pakete eines ausgemusterten Kinds als
  `incompatible` (`src/routes/store.ts`). Seit S3c startet ein
  installiertes `agent`-Paket nicht mehr (`kind_retired`); ein `extension`-Paket
  läuft als Systemmodul weiter.
- **System-Modul per Update:** `archetypeUpdateReasons`
  (`src/plugins/archetypeUpdateConfirmation.ts`) meldet
  `becomes_system_module`, bestätigt mit demselben `confirm_archetype`;
  `extension` → `system-module` braucht keine Bestätigung. Der
  Voraussetzungs-Wizard (`RequiresWizard`) hält bei
  `install.system_module_confirmation_required` an und fragt, statt den
  Schritt scheitern zu lassen.
- **Gateway und Sandbox immer `enforce`:** `MODEL_GATEWAY_MODE` und
  `PLUGIN_EGRESS_MODE` entfernt (§10). `rawModelServiceAccess` kennt nur noch
  `allow` (`model`-Plugin, mitgeliefertes System-Modul) und `refuse`.
- **Aufrufstellen:** Feldklassifizierung als Operator-Job
  `privacy_field_classification`, Boot-Graph-Backfill als Maintenance-Run
  `graph_backfill`, KG-Embedding-Sweep nur mit `maintenanceRun@1`,
  Langläufer-Tasks tragen den Kontext ihres Start-Turns, öffentliche
  MCP-Tool-Aufrufe im Turn des gebundenen Agenten, Plugin-Builder-Auto-Fix
  und Runtime-Smoke als Operator-Jobs (`plugin_builder_autofix`,
  `plugin_builder_preview`), `decisionModel@1` (Jev) als `complete` im
  Gateway. Die gemeldete Aufrufstelle überspringt die Kernel-Brücken. Details
  und Lücken: `docs/model-gateway-call-sites.md`.
- **Diskretion:** Tools ohne Wirkungsdeklaration (`unknown`) werden wie
  `write` geprüft (S5 Option A), siehe „Diskretion“ unten.
- **Neuer Service `agentEnvelope@1`** (`src/platform/agentEnvelopeService.ts`,
  plugin-api `AGENT_ENVELOPE_SERVICE_NAME`, `AgentEnvelope`,
  `AgentEnvelopeResolver`): `resolve(agentId)` liefert für `agents.id` den
  Chat-Agenten genau dieses Agenten aus der Live-Registry, ohne Modell und
  ohne Routing; unbekannt, nicht aktiviert oder nicht gebaut → `undefined`,
  nie ein anderer Agent. Nur für System-Module
  (`agent_envelope.not_system_module` sonst). Verbraucher: der
  Canvas-Präsentationshelfer `@idaria/ui-orchestrator`.
- **`piiFields` an der Tool-Registrierung:** `ToolRegistrationOptions.piiFields`
  (`ctx.tools.register`/`registerHandler`) wird an der nativen
  Tool-Registrierung getragen (`nativeToolRegistry.ts`) und mit jedem
  internierten Ergebnis an den Privacy Shield gegeben (Orchestrator-Dispatch,
  `ToolDispatchService`, `PrivacyToolResultV4Request.piiFields`). Leser:
  `packages/harness-plugin-privacy-guard/src/v4/declaredPii.ts`; deklarierte
  Spalten werden maskiert, egal was der Classifier oder ein
  Nicht-personenbezogen-Eintrag sagt. Nur Pfade, die eine Zeilenspalte
  nennen (`field`, `[].field`, `<items>[].field`, optional `[N]` am Ende),
  tiefere Pfade werden ignoriert.


### Gebundene Plugin-Services: graphPool, memoryStore-Bäume, Recall (ADR-0255/0256/0257, 2026-11-26)

- **`graphPool` (ADR-0255, #2230):** Für jedes nicht gebündelte Plugin prüft
  `borrowPool(…, { guardStatements: true })` jedes Statement mit
  `src/platform/sqlTableGuard.ts`. Nennt es eine Kernel-Relation aus
  `kernelSqlRelations.ts`, wirft es `SqlTableRefusedError`. Ebenso für `$$`, `DO`,
  `CREATE FUNCTION`, SQL-Text-Funktionen und fremde `plg_`-Namen. Listener, `options`
  und `_`-Interna des Pools sind verborgen. Eigentum an Kernel-Tabellen:
  channel-teams (`teams_conversation_refs`, `teams_attachments`), dev-platform
  (`dev_*`). **Neue Kernel-Tabelle → eine Zeile in `kernelSqlRelations.ts`**;
  `test/kernelSqlRelations.test.ts` sagt, welche fehlt.
- **`memoryStore@1` (ADR-0256, #2232):** Ein Plugin liest `core` und `_*` und ändert
  nur die Bäume aus `permissions.memory.trees` (`src/platform/memoryTrees.ts`). Das
  erste Plugin, das einen Baum benutzt, besitzt ihn (`/memories/_plugin-trees/<tree>.json`,
  privat). `core` ist für Plugins read-only. `pairings` gehört über eine datierte
  Legacy-Zeile `@idaria/channel-telegram`.
- **Recall/Kuration (ADR-0257, #2231):** `BOUNDARY_ONLY_SERVICE_NAMES` in
  `pluginServiceGrants.ts` löst nur für `GRAPH_BOUNDARY_IMPLEMENTERS` auf
  (`graphBoundaryImplementers.ts`). `entityRefBus@1` ist für alle anderen Plugins
  publish-only.

## Rückfrage statt Delegation + Diskretion (Epic #2042, S5: #2047 / #2079, 2026-11-20)

Spec: `specs/2042-agents-as-virtual-employees/spec.md` §5.4 und §5.11, ADR-0018 und
ADR-0019. Begriffe: `docs/terminology.md` (Rückfrage, Beitrag, Diskretion, Label,
Leserkreis, Offenlegungsstufe).

### Rückfrage (`consult`)

- **Regel:** Rückfragen fügt Können und Urteil eines Kollegen hinzu, nie Zugriff.
- **Konfiguration** (Migration 0097): `agents.consultable` und `agents.may_consult`
  (beide Standard aus) plus gerichtete Grants `agent_consultation_grants`
  (`channel_scope` NULL = alle Kanäle, `allowed_capabilities` = Plugin-IDs, Standard
  leer; `memory_access` `none`|`discreet`; `disclosure` = Offenlegungsstufe je
  Klassifizierung, `{}` = `none`; Budgets pro Turn und Tag). Facilitators halten und
  empfangen keine Grants (Archetyp-Omission `consultation`).
- **Tool:** `consult(agent, request)` ist ein Kernel-Domain-Tool jedes Agenten
  (`packages/harness-orchestrator/src/consultation/consultTool.ts`), angeboten nur,
  solange der Broker einen Kollegen listet (Snapshot, 30 s, Refresh nach jeder
  Operator-Änderung) und der Agent nicht selbst gerade eine Rückfrage beantwortet
  (Tiefe 1). Ohne aktiven Audience-Floor im Turn wird abgelehnt. In einem gerouteten
  Turn (`currentRoutedSender`) listet und fragt der Broker nur Kollegen, die dem Sender
  zur Verfügung stehen; einen anderen gegranteten lehnt er mit `not_available` ab, ohne
  B anzufassen. `not_available`, `unknown_agent` und `archetype` antworten mit
  `COLLEAGUE_HIDDEN_MESSAGE` (ADR-0382). Ohne Sender (Trigger, Routine, API) gilt nur
  der Grant.
- **Broker** (`middleware/src/consultation/consultationBroker.ts`, Dienst
  `consultation@1`): prüft bei jedem Aufruf frisch Schalter, Grant, Kanal,
  Audience-Floor, Tiefe (kein `consult` innerhalb einer Rückfrage, egal welcher
  Orchestrator fragt), Budgets (pro Turn: Slot wird im Tool vor dem ersten `await`
  reserviert, parallele Aufrufe sehen einander; pro Tag: Zählen und Ledger-Eintrag
  `agent_consultation_calls` in einer Transaktion unter
  `pg_advisory_xact_lock`, pooler-tauglich). Vor B's Lauf prüft er A's Anfrage:
  sie trägt A's Turn-Label-Set und geht nur an B, wenn B's Grants und der Raum es
  abdecken (sonst Ablehnung `discretion`, auditiert). B läuft mit seinem
  normalen `ChatAgent.chat()` innerhalb von `runAsConsultation` (prozessweiter
  ALS-Scope wie `runAsEngineTurn`) und startet mit A's Labels (`initialLabels`),
  sodass B's eigene Ausgänge (Integrations-Schreibzugriffe) auch gegen A's Labels
  geprüft werden. A's Anfrage erreicht B mit restaurierten Werten (B kann A's
  Platzhalter nicht auflösen; B's eigener Shield maskiert für B's Modell):
  - Tools nur aus `grant.allowed_capabilities ∩ B-Grants ∩ A-Grants`
    (`consultationAllowsTool`, wirkt in `buildToolsList`, im Dispatch und in
    `isToolGranted`, also auch auf dem Abo-CLI-Pfad);
  - kein `memory`-Tool, kein `consult`, keine Kalender-/Auswahl-Tools;
  - Recall und Wissensgraph nur bei `discreet` und nur, wenn B `members` fährt
    (dann begrenzt auf A's Leserkreis);
  - kein `sessionScope`: nichts wird geloggt, ingestiert oder promotet; der
    Fast Path läuft nicht;
  - Audience-Floor = der des fragenden Turns (`audienceFloorFor`): B antwortet in A's
    Raum, also begrenzen die Rechte der Menschen dort B's Tools und Feldrechte,
    unabhängig von `memory_access`. Die User-Id reicht der Broker weiter nur bei
    `discreet` durch (Recall braucht sie);
  - Deadline 120 s; Fehler/Timeout → Beitrag mit Status `failed`, nie verworfen.
    B's Lauf lässt sich nicht abbrechen: nach der Deadline bekommt er kein Tool mehr
    (`result.expired`), seine Antwort wird verworfen.
- **Zwei Sichten:** Nutzer-Sicht = B's Antwort (restauriert), als
  eigene Nachricht von B (nächster Punkt); Modell-Sicht = derselbe Text als Tool-Ergebnis,
  das A's Privacy Shield wie jede Sub-Agent-Erzählung interniert (maskiert). A
  referenziert den Beitrag nur per ID.
- **Nur mit eigener Identität (ADR-0379):** `src/consultation/contributionDelivery.ts`
  entscheidet vor B's Lauf, ob B im Gespräch verbunden ist: Web-Chat eines angemeldeten
  Kontos (Persona) oder Gruppengespräch mit B's **eigenem** Bot (`channelIdentityFor`, nie der
  Default-Bot; Teams: `teams_conversation_refs`, sonst Roster als B's Bot). Sonst Ablehnung
  `not_connected` mit Grund und Ausweg für den Menschen. Im Messenger postet der Kernel B's
  Antwort sofort über B's Bot; `SemanticAnswer.contributions` trägt nur noch Web-Beiträge
  (die UI zeigt sie als B's eigene Nachricht; `routes/chatSessions.ts` speichert sie mit) und
  Fehlschläge. Ledger-Ergebnis `undelivered` = B's Post kam nicht an.
- **Diskretion des Beitrags:** Flussregel `agent` gegen A's Grants und Leserkreis,
  dann Offenlegungsstufe für das, was A nicht selbst wissen konnte. `existence` →
  Kernel-Text „Ich kann dazu etwas beitragen, aber nicht hier“ (als B's eigene Nachricht); `none` → B wird ohne
  Memory und ohne Tools erneut gefragt (kein Schreibzugriff läuft doppelt), damit
  „zurückgehalten“ und „nicht vorhanden“ gleich aussehen. `redacted` liefert die
  maskierte Sicht nur, wenn B's Lauf einen Shield hatte; sonst `existence`.
- **Kosten:** B's Modellaufrufe laufen unter B's eigener Turn-ID; das Ledger
  verknüpft `from_turn_id` ↔ `to_turn_id`.
- **Rollout** (Migration 0100): je zwei lebende Nicht-Facilitator-Agenten, die nach
  #1018 im selben Chat für Agent-zu-Agent freigeschaltet sind, bekommen Grants in
  beide Richtungen (nur der Kanaltyp, keine Capabilities, Memory `none`, Offenlegung
  `none`) und beide Rückfrage-Schalter; bestehende Grants bleiben. So bleibt keine
  konfigurierte Diskussion stehen.
- **Diskussionen** (`discussion_start`): zusätzlich zu Agent-Schalter und Chat-Policy
  (#1018) brauchen je zwei Teilnehmer Grants in beide Richtungen, die den Kanaltyp
  abdecken (`createDiscussionsCapability({ mutualGrant })`,
  `DiscussionNotGrantedError`). Damit schaltet, wer Diskussionen erlaubt, auch
  `consult` zwischen den beiden frei.

### Diskretion

- **Kern** (`packages/harness-orchestrator/src/discretion/`, rein): Labels
  `context{key, readers}`, `source{system, restricted}`, `classification{class}`;
  Turn-Label-Set (Vereinigung, strengste Leser gewinnen); Flussregel
  `checkFlow(labels, egress)` für `people`, `agent`, `memory`, `integration`;
  Offenlegungsstufen `full|redacted|aggregate|existence|none`.
- **Eingänge:** jedes Tool-Ergebnis labelt sein System (`restricted`, wenn der
  Operator es so deklariert; `classification:personal` bei Privacy-Bypass); Recall
  übernimmt die persistierten Labels der zurückgerufenen Turns; der eigene
  Gesprächskontext (Schlüssel `<channelType>:<conversation>`, Leser = Raum; ohne
  Origin, also Web-Chat/API: `owner:<userId>`, Leser = nur der Owner) kommt beim
  Auflösen dazu; Beiträge bringen B's Labels mit.
- **Ausgänge:**
  - schreibende Tool-Aufrufe gegen die Leserschaft der Integration, vor dem Aufruf.
    Wirkung eines Tools: `write` = Manifest `capabilities[].side_effects: write`,
    `writeCapabilities` (#542) oder MCP ohne `readOnlyHint` (gegen alle Labels
    geprüft); `read`/`none` = nicht geprüft; nichts deklariert = `unknown`, seit dem
    Contract-Schritt (S3b) wie `write` gegen alle Labels geprüft. Der Kern liefert die Deklaration über
    `DiscretionPort.toolEffectOf` (`declaredToolEffect`, aus S3 übernommen).
    Ein Tool, dessen Ein- und Ausgabe die Instanz nur mit der Antwort verlassen (Office
    `create_xlsx`/`create_docx`), deklariert `none`; seine Datei prüft der Antwort-Ausgang
    unten mit (#2338, ADR-0298). Diagrams deklariert beim Aktivieren
    (`ToolRegistrationOptions.sideEffects`, ADR-0299): `none` nur bei internem Kroki
    (private Adresse oder Name, `.flycast`/`.internal`/Compose-Name, oder Setup-Feld
    `kroki_internal`; `kroki.io` nie), sonst wie `write`, denn Quelle und Chart-Daten gehen
    an Kroki.
    Ein Tool-Ergebnis streamt nur live, solange der Ausgangs-Check mit den bis dahin
    gesammelten Labels die Antwort durchließe (`ToolOutputHold`, `egressRefusesNow`);
    sonst wird es gehalten und geht bei zurückgehaltener Antwort einmal mit `output: ''`
    raus (#2342, ADR-0316);
  - die Antwort gegen den Leserkreis (nicht-streamend): bei Verstoß wird das
    Ergebnis neu aus Buchhaltungsfeldern gebaut (Antwort = Ersatzzeile; keine
    Anhänge, Dateien, Karten, Canvas, Recall, Beiträge), und die Session-Zeile
    speichert nur die Frage, keine Antwort (`beforeTurnWritten` → `withoutAnswer`;
    der Web-Chat-Mirror behält die Ersatzzeile als `transcriptAnswer`);
  - Persistenz: jeder geschriebene Turn behält sein Label-Set (`discretion_labels`,
    Migration 0098), Recall bringt es zurück;
  - Memory: `memory`-Schreibvorgänge und die Auto-Promotion laufen vorher durch die
    Flussregel `memory` (Wissen aus einem anderen Gespräch nur in eine Stufe, deren
    Leser es alle kennen dürfen: `members` = die Owner, kontextgebunden = der Raum,
    sonst das Agenten-Memory mit unbekannten Lesern, in das nur das eigene Gespräch
    darf). Notizen behalten die Labels der schreibenden Turns, nach kanonischem
    physischem Pfad (`LabelledMemoryStore` unter dem Binder, Subjekt `memory_file`):
    vor dem Schreiben wird die Vereinigung gespeichert, ohne Labels kein Schreiben;
    Umbenennen und Löschen nehmen die Labels eines ganzen Verzeichnisses mit; Lesen
    fügt sie dem lesenden Turn hinzu, auch beim Verifier-Replay (Labels im
    Replay-Record). Session-Transcripts bekommen die Labels jedes Turns (eigener
    Label-Layer unter dem Session-Store, ohne Lese-Labels). Der Members-Index liegt
    bewusst im ungelabelten Store (`MemoryBinder.indexStore`), weil er für jeden
    Raum gelesen wird. Durable Rules behalten bei der Promotion die Turn-Labels;
    memorables (Auto-Promotion, MCP→KG-Ingestion mit dem Server als Quelle)
    behalten die Labels (`memorable`), Recall eines memorable bringt sie zurück;
    ein abgerufener Plan bringt die Labels des Turns mit, der ihn schrieb
    (`RecalledPlan.turnId`), ein Prozess die Labels seiner Schreib-Turns
    (Subjekt `process`, Migration 0112): der Kernel dekoriert den
    `processMemory@1`-Provider beim Registrieren (`decorateOnProvide`,
    `LabelledProcessMemory`), also gilt das für jeden Leser (Tools, Plan-Runner,
    Recall) (#2194); ein Plan ohne bekannten Schreib-Turn wird dann nicht abgerufen,
    und Labels von Prozessen und Notizen wachsen atomar (`mergeLabels`) (#2198);
  - Karten im Stream (Recall, Plan, Graph) gehen nur an einen Raum, der lesen darf,
    was der Turn bis dahin gelesen hat; `onAfterTurn`-Annotationen und der
    `kg_insert`-Puls warten auf den Check der Antwort (#2198);
  - CLI-Turns (Claude-Abo, `CliChatAgent`) laufen mit demselben Turn-Zustand und
    derselben Audience-Floor (`cliDiscretionTurnFields`, fail-closed) und derselben
    Antwortprüfung (`guardCliAnswer`) wie In-Process-Turns (#2194);
  - Beiträge an andere Agenten im Broker.
- **Leserschaft** (`integration_readerships`): `sensitivity` internal|restricted,
  `readers` everyone|Menge, akzeptierte Systeme und Klassifizierungen. Ohne
  Deklaration bekommt eine Integration (über ein als schreibend erkanntes Tool)
  nichts aus fremden Kontexten, keine eingeschränkten Quellen, keine klassifizierten
  Daten. Solange die Deklarationen nie geladen wurden (Pool fehlt, erster Lesefehler),
  gilt jede Integration als `restricted` ohne Leser (fail-closed).
- **Audit:** `discretion_flow_audit` (jede Verweigerung, jeder erlaubte
  kontextübergreifende Fluss; nur Label-IDs und Gründe, nie Inhalt).
- **Context-Memory:** neue Agenten starten in `members` (Migration 0099);
  seit #2290 (Migration 0122, ADR-0261) sind auch bestehende Standard-Agents von
  `off` auf `members` umgestellt; `context_memory_switched_at` treibt den Hinweis im
  Memory-Tab (Notizen aus `off` bleiben im Agent-Tier, ungelesen). `off` ist jetzt
  ein ausdrücklich gemeinsamer Agent: `PUT …/context-memory` mit `off` braucht
  `shared: true` (sonst 409 `context_memory_shared_required`) und → 409
  `context_memory_required`, wenn der Agent Capability-Grants hält. Neue Facilitators werden beim Anlegen auf `off` gesetzt
  (kein Memory, die Route erlaubt für sie nur `off`).

### Kollegen im Prompt (`consultableColleagues`)

Der Registry-Snapshot trägt die aktiven Rückfrage-Paare (`ConfigSnapshot.consultationPairs`,
`ConfigStore.listConsultationPairs`: Grant zwischen zwei lebenden Agenten, beide Schalter
an). `consultableColleaguesOf` (`registry/consultationColleagues.ts`) macht daraus die
Anzeigenamen (ohne Facilitators und deaktivierte Agenten), die `buildForAgent` als
`consultableColleagues` in die Identitätsregeln von S1 gibt. Ändert sich die Liste eines
Agenten (Grant, Schalter, Name), baut der Diff ihn neu (Grund `consultation_colleagues`).
Ein Trigger auf `agent_consultation_grants` (0097) meldet `agents_changed`, damit jede
Replika neu lädt; die Schalter liegen auf `agents` und melden sich über deren Trigger.

### Rollen für die Verfügbarkeit (`hasRole`)

`src/conductor/roleMembership.ts` (`RoleMembershipSnapshot`, Feld `roleMembership` von
`wireConductor`): synchrone Antwort auf „hat Principal `user:<id>` die Rolle `<key>`?“
für Verfügbarkeitseinträge `role:<key>`. Halter kommen aus der `RoleHolderRegistry`
des Conductors (Zuweisungstabelle + aktivierte Quellen), Refresh alle 30 s und sofort
nach jeder Rollen-/Zuweisungsänderung dieses Prozesses
(`ConductorRoleStore.onChange`). Eine teilweise Auflösung zählt als „niemand“, ein
fehlgeschlagener Refresh behält den letzten Stand, vor dem ersten Refresh hat niemand
eine Rolle. Der Kernel installiert den Snapshot prozessweit (`setRoleMembership`
aus `routing/managementRouter.ts`, auf `globalThis` wegen Doppel-Ladens des Pakets);
jeder `ManagementRouter` ohne eigenes `hasRole` fragt ihn, also Routing, Auswahl,
Routing-Tester und Management-Layer. `PUT …/availability` nimmt `user:<id>` und
`role:<key>` an (Rollenschlüssel behält die Schreibweise). Rollen gelten nur für die
Verfügbarkeit, nicht für die Default-Tabelle (§5.6) und nicht für Leserschaften.

### Operator-API (`middleware/src/routes/operatorConsultation.ts`)

| Route | Zweck |
|---|---|
| `GET/PUT /api/v1/operator/agents/:slug/consultation` | Schalter `consultable`, `mayConsult`; Grants beider Richtungen |
| `PUT/DELETE /api/v1/operator/agents/:slug/consultation/grants/:to` | Grant A→B anlegen/ändern/widerrufen |
| `GET /api/v1/operator/discretion/readerships`, `PUT/DELETE …/:integration` | Leserschaft deklarieren |

Audit-Aktionen: `agent.consultation_change` (je Agent eine Zeile), 
`discretion.readership_change`, `agent.context_memory_change`.

### Offen (S5-Residuen)

- `existence` greift nur für Wissen, das B im Lauf gesehen hat; ein
  modellfreier „es gibt etwas“-Probe über B's sonst unsichtbares Memory fehlt
  (Kriterium 16 zweiter Teil end-to-end).
- Ausgangsprüfung der Antwort läuft auf dem nicht-streamenden Pfad; beim Streaming
  schützt sie nur die gespeicherte Zeile. Gehört in den satzweisen Emitter (S1).
- Abo-CLI-Pfad (`ToolDispatchService`) und Sub-Agent-Innenaufrufe labeln nicht und
  prüfen keine Leserschaft (Turn ohne Diskretionszustand); mit S3 `run_loop`.
- MCP-Tools sind in einer Rückfrage nicht nutzbar (`allowed_capabilities` kennt nur
  Plugin-IDs); Offenlegungsstufen auf Capability-Grants (`agent_plugins`) fehlen.
- `say` prüft pro Äußerung nur die Peer-Gate, die Grants nur beim Start (der
  Say-Service kennt die Teilnehmer des Laufs nicht).
- **Memory-Reste:** memorables, die `query_knowledge_graph` liefert, und das
  Session-Briefing bringen keine Labels mit (nur der automatische Recall);
  Plugin-Memory (`ctx.memory`, `/memories/plugins/…`) wird außerhalb des
  Label-Layers geschrieben und ist ungelabelt; eine `memory`-Schreibprüfung in die
  Team-Stufe (`~team`) nimmt die Leser des Raums statt der Team-Mitglieder (die Notiz
  trägt die Labels trotzdem); ein Transcript, das außerhalb eines Turns geschrieben
  wird, bekommt keine Labels; Conductor-Rollenhalter, die per `sub` statt E-Mail
  zugewiesen sind, treffen keinen Kanal-Principal (fail-closed).
- **`off` mit Grants:** verhindert wird nur das Umschalten auf `off`. Bestehende
  Agenten (kein Backfill) und die Reihenfolge „erst `off`, dann Plugins zuweisen“
  bleiben möglich; das Zuweisen zu sperren würde bestehende `off`-Agenten
  uneditierbar machen.
- **Fehlende Labels:** schlägt das Schreiben der Labels eines Turns fehl, bringt ein
  späterer Recall dieses Turns keine Labels mit (fail-open). Ohne Pool liefert
  `labelsOf` nichts (dann wurden auch keine geschrieben).
- Rückfrage-Ablehnungen erreichen den Nutzer über A's Text, noch nicht als
  `system`-Hinweis des S1-Emitters.
- Operator-UI gibt es für Schalter und Grants (Agent → Tab „Gespräche“ →
  `AgentConsultation`); die Leserschaften der Integrationen gibt es nur per API.

## S3c: Kernel-Aufräumen nach dem Contract (Epic #2042, 2026-11-23)

Spec 2042 §5.10, ADR-0014/0017. Folgt auf S3b (#2152).

- **Keine Agent-Plugin-Laufzeit mehr.** `dynamicAgentRuntime.ts`,
  `subAgentHostModel.ts`, die `query_*`-Domain-Tools und ihre Propagation über
  die Per-Agent-Orchestratoren (`reconcileRuntimeDomainTool`, `liveDomainTools`,
  `attachDynamicAgents`, `scopeDomainTools.ts`) sind gelöscht.
  `pluginRuntimeOf(agent | undefined)` → `none`. `runtimeToolPropagation.ts`
  hydriert nur noch die DB-definierten Sub-Agent-Tools (Agent Builder) und
  bindet sie nach jeder Reaktivierung des Orchestrator-Plugins neu.
- **Noch installiertes `agent`-Plugin:** startet keinen Code. Beim Boot
  (`blockRetiredAgentPlugins`, nach dem Tool-Runtime-Boot) und bei jeder
  Reaktivierung oder jedem Update (`RetiredPluginKindError` in
  `onInstalled`/`onPackageReady`) steht es auf `errored` mit dem neuen
  Aktivierungscode **`kind_retired`**; der Boot läuft weiter. Config und
  Secrets bleiben für die Version, die es ersetzt. Es ist kein
  Capability-Plugin mehr (`isCapabilityPlugin`), also nicht zuweisbar. Web-UI:
  Text für `kind_retired`, `LegacyKindNotice` sagt nicht mehr „läuft weiter“.
  `extension` läuft unverändert als Systemmodul weiter (canvas-core,
  ui-orchestrator bis zu ihrem `system-module`-Release).
- **Canvas-Output/Deterministic-Action:** Autodiscovery jetzt in
  `toolPluginRuntime.ts`. `agentToolInvoker@1` und Conductor-Aktionsschritte
  rufen ein vom Plugin registriertes Tool per Id
  (`platform/pluginToolInvoker.ts`); `hasStream` ist immer `false`. Conductor:
  nur Tools mit `deterministic_action: true` (dieselbe Liste wie
  `listActions`), sonst schlägt der Schritt fehl.
  Tool-Pills (`resolveAgentForTool.ts`) nennen das Plugin, das das Tool
  registriert hat.
- **Native Tool-Ergebnisse** (plugin-api `NativeToolResult`): ein Handler darf
  `{ output, limitSignal?, postcondition?, structured? }` liefern. Modell sieht
  `output` + Limit-Hinweis; `postcondition` landet im Run-Trace (beide
  Tool-Loops) und beim Verifier, auch bei einer Re-Entry (der Replay-Ledger hält
  das Rohergebnis); `structured` geht nie ans Modell. Alle anderen Aufrufer
  (`ctx.tools.invoke`, Invoker, Setup-Options, CLI-Dispatcher, MCP-/Preview-
  Bridges) lesen den Text (`nativeToolResultText`). Ein Ergebnis, das weder Text
  noch `NativeToolResult` ist, wird auf jedem Dispatch-Pfad abgelehnt
  (`nativeToolDispatchText`), nie unmaskiert weitergegeben. **Offen:** auf dem
  CLI-Pfad (`ToolDispatchService`) gibt es keinen Run-Trace für
  Orchestrator-Tool-Calls; eine `postcondition` erreicht dort den Verifier
  nicht.
- **Builder-Boilerplates:** `piiFields` auf dem `ToolDescriptor`,
  `registerTools.ts` reicht sie an `ctx.tools.register` weiter.
- **Receipt:** deklarierte PII-Spalten zählen zu den PII-Pfaden für
  `identityValuesOnWire` (privacy-guard 0.16.3), auch ohne Klassifikator.
- **Ungültige Archetype-Grants:** ein Grant eines Archetype-Plugins an einem
  Agenten eines anderen Archetyps (Altbestand vor #2088, z. B. die
  Facilitation-Engine am `fallback`) wird beim Boot und bei jeder
  Plugin-/Grant-Änderung entfernt (`revokeForeignArchetypeGrants`, Warnung je
  Entfernung). `PUT /api/v1/operator/agents/:slug/plugins` entfernt einen
  solchen gehaltenen Grant, ob die Anfrage ihn nennt oder nicht, und scheitert
  nicht mehr an ihm (Antwort `removed_invalid_grants`, Audit
  `agent.plugin_grant_revoked`); ein neuer solcher Grant wird weiter abgelehnt.
  Der Boot-Abgleich schreibt nur ein Warn-Log (das Admin-Audit existiert dann
  noch nicht).
- **integration-odoo:** eigenes `undici` mit `ODOO_INSECURE_TLS=true` umgeht
  die Egress-Prüfung, als Residualrisiko dokumentiert,
  byte5ai/idaria-integration-odoo#10.

## Routinen, Welle 5: Ausführung (W22) (2026-11-26)

Entscheidungen: [ADR 0240](adr/0240-schedules-run-in-a-named-time-zone.md) (Zeitzone),
[ADR 0241](adr/0241-field-level-interning-exemption-for-kernel-state-tools.md) (feldweise
Intern-Ausnahme), [ADR 0242](adr/0242-unattended-turns-for-routines-and-triggers.md)
(unbeaufsichtigte Turns), [ADR 0243](adr/0243-routine-cost-per-run-and-on-its-trigger.md)
(Kosten). Routinen-Migrationen 0008–0012.

- **Laufsteuerung** (`src/plugins/routines/routineRunControl.ts`): ein Lauf pro Routine
  *pro Prozess* (`InFlightRuns`; über Maschinen hinweg nur Cron at-most-once durch den
  Trigger-Lease), Pause/Löschen bricht ab (`cancelled`, der Pausengrund auf der Zeile bleibt
  stehen), Timeout-Untergrenze 30 s auch für „Jetzt“. Das Signal reicht als
  `turnContext.abortSignal` in beide In-Process-Tool-Loops (geprüft zwischen Iterationen, kein
  harter Abbruch eines hängenden Tool-Calls). Auf dem Subscription-CLI-Pfad stoppt es den
  CLI-Prozess nicht; nur die Zustellung entfällt.
- **CLI-Pfad** (#1763): `ChatAgentBundle.externalToolLoop` → Routine läuft über
  `bundle.agent.chat`; keine Run-Trace, Zähler `null`.
- **Routen** `/api/v1/routines`: `POST /:id/trigger` antwortet `409 routines.run_in_progress`
  und `409 routines.agent_unavailable`; DTO-Felder `running`, `agentSlug`, `agentProblem`;
  Runs `costUsd`, Liste `totalCostUsd`; Vorschau `warnings`.
- **Bindung an den Agenten per id** (`routineAgentBinding.ts`, Spalte `agent_id`): kein
  Slug-Nachfolger, kein Default-Agent. Zeilen vor 0010 werden beim nächsten Lauf an den dann
  aktuellen Slug-Inhaber gebunden (akzeptiertes Restrisiko, wenn der Slug vorher übernommen
  wurde). End-of-Service pausiert die Routinen des Agenten (`routinesPaused`).
- **`manage_routine`**: Zone pro Routine (`routines.timezone`, Ersteller-Zone aus
  `ChatTurnInput.userTimeZone`, sonst `PROACTIVE_TIMEZONE`), `checkCronSchedule` vor dem
  Speichern, `nextRun` mit Zone im Ergebnis, Ablehnungen als `ToolRefusalError`,
  `targetEmail` nicht mehr beworben.
- **`ChatTurnInput.unattended`** (channel-sdk 0.3.18): Routine- und Trigger-Turns; keine
  interaktiven Tools (auch auf dem CLI-Pfad), kein Card-Router, `UNATTENDED_DIRECTIVE`, kein
  „recent turns“-Block. Routine-Turns laufen außerhalb jedes Routines-Principals.
- **Templates**: kein `html`, keine leeren `sections`, static-only ohne Turn, Status `silent`
  bei `[[nothing]]`, Quellprobleme als Warnungen im Lauf.

## Routinen, Welle 5: Oberfläche, Zustellung, Aufräumen (W23) (2026-11-26)

Entscheidung: [ADR 0244](adr/0244-routine-deliveries-are-context-of-their-chat.md).

- **Zustellungen im Web-Chat**: `routineDeliveriesHint` (`routineDeliveryContext.ts`) hängt die
  letzten drei Zustellungen eines Chats als gekennzeichneten Datenblock an jeden Turn
  (`routes/chat.ts`, Option `timeZone`). Leere Läufe werden vor der Disclosure erkannt; der
  Receipt einer Zustellung liegt als `ChatMessage.privacyReceipt` (nur serverseitig).
- **Aufräumen**: Konto löschen → Routinen weg (`UserRoutinesPort`, `routine_count`); Chat löschen
  → Routinen pausiert (`ChatRoutinesPort`, `GET /api/chat/sessions/:id/routines`) und
  Transkripte weg (`purgeSessionTranscripts`); Routine löschen → Transkripte weg. Laufhistorie:
  200 pro Routine, 90 Tage (`RoutineRunsStore.prune`).
- **Routinen-Seite**: DTO `timeZone`, `nextRunAt`, `until`; Läufe `?before=`;
  Fehlertexte über `routineErrors.ts` + `serverErrorCode`.

## Agents, Keys, Routinen: Folgen (W34, Welle 6) (2026-11-27)

- **Chat löschen im Admin-Audit (#2318, ADR-0100):** `DELETE /api/chat/sessions/:id` schreibt
  für einen gespeicherten Chat eine Zeile `chat.delete` (Ziel `chat:<id>`, `after` = `kind`,
  `transcriptsPurged`, pausierte Routinen als `routine:<id>`), best-effort nach dem Löschen.
  `ChatRoutinesPort.pauseForChat` liefert dafür die Ids statt einer Zahl.
- **Budget-Vorabprüfung manueller Routine-Läufe (#2357, ADR-0324, Welle 7):** `run_now`,
  `POST /api/v1/routines/:id/trigger` (`409 routines.budget_refused`) und der Karten-Button fragen
  vorher `TriggerService.manualRunRefusal('routine', id)`: Kill-Switch, Budget-Pause des Triggers,
  Platz für ein `budget_per_firing_usd` im Trigger-Gesamtbudget und im Agent-/Instanz-Monat. Nur
  lesend; die Kosten bucht weiter `bookManualSpend` danach. Fehler der Prüfung → Lauf startet.
- **Graph-Verlauf gelöschter Chats/Routinen (#1753, ADR-0323, Welle 7):** Chat-Löschen und
  Routine-Löschen rufen `purgeConversationRecords` (`src/plugins/routines/sessionTranscripts.ts`):
  erst die Markdown-Transkripte, dann `KnowledgeGraph.purgeConversationHistory({ tenantId,
  conversationScopes: graphScopeKeysFor(scope) })` — Turns, Runs, Tool-Calls, Pläne, nur daraus
  abgeleitete Facts und die Session, unter jedem Agenten (`<slug>::<key>` und unqualifiziert).
  Beim Chat-Löschen zusätzlich `userId` = `idaria_user_id` des Löschenden (Chat-IDs wählt der
  Client; ein kollidierender Key trifft so nie fremde Turns); ohne diese Id bleibt der Graph.
  `MemorableKnowledge` bleibt. Ein Graph ohne Purge wird geloggt, kein Fehler.
- **OAuth-Tokens und /setup-Seed nur im Kernel-Scope (#2313, ADR-0275):** Device-Flow
  (`storeProviderOAuthTokens`), Token-Store-`persist`/`load` und `/setup`-Seed schreiben/lesen nur
  `KERNEL_PROVIDER_CREDENTIAL_SCOPE`; `consolidateProviderCredentials` übernimmt beim Boot eine
  neuere Modul-Kopie (Stempel `oauth_updated_at`) und löscht die Modul-Kopien.
- **Chat-Pin mit Agent-Id (#2314, ADR-0276):** `SessionConfigSnapshot.agentId` wird beim ersten
  Turn mitgepinnt; gehört der gepinnte Slug inzwischen einem anderen Agenten (gelöscht, Slug neu
  vergeben), antwortet `POST /api/chat[/stream]` mit `503 agent_unavailable`, `reason:
  'agent_deleted'` (Option `agentIdForSlug`). Der Web-Chat zeigt das Recovery-Banner
  (`unavailableReplacedBody`) und setzt Pin und Auswahl beim Neu-Zuordnen zurück.
- **Revisionen der Agent-Config-Writes (#2315, ADR-0277, Migration 0121):** `PUT /:slug/plugins`,
  `/bindings`, `/model-policy`, `/context-memory`, `/fast-lane`, `/agent-to-agent`,
  `/availability` nehmen optional `expected_revision`; ein Zähler pro Ressource in
  `agents.config_revisions`, `ConfigStore.claimConfigRevision` vor dem ersten Write. Stale →
  `409 config_revision_conflict` (mit `resource`). GETs und Writes liefern `revision`;
  `GET /:slug/config-revisions` liefert alle Zähler. Web-UI
  sendet es aus den vier Detail-Panels.
- **Zustellungs-Kontext als eigenes Feld (#2317, ADR-0278, channel-sdk 0.3.20):**
  `ChatTurnInput.conversationContextHint` trägt den Block aus `routineDeliveriesHint`; kein
  Fast-Path-Pass-Through-Grund; maskiert wie `extraSystemHint`, aber bei Block/Fehler fällt nur
  der Block aus dem Turn (`wireConversationContextHint`, CLI `maskContextOrDrop`).
- **Zustellungs-Kontext in Kanal-Chats (#2316, ADR-0279, Routines-Migration 0013):**
  `routines.origin_scope` = Session-Scope des anlegenden Kanal-Turns (`manage_routine` create);
  Kernel-Service `conversationContext@1` (`createChannelDeliveryContext`, boundary-only) liest
  die gelieferten Läufe der Routinen des Turn-Agenten (`RoutineStore.recentDeliveriesForScope`,
  24 h, max. 3; ein anderer Agent im selben Chat sieht sie nicht);
  `wrapChatAgentWithConversationContext` (vor dem Fast-Path) füllt `conversationContextHint`.
  Keine Plugin-Änderung nötig.
- **Trigger-Zone (#2339, ADR-0297):** Ein Agent-Trigger ohne eigene `timezone` bekommt die
  Zone des Users aus dem Turn (`userTimeZone`), sonst `PROACTIVE_TIMEZONE`
  (`TriggerEnvelope.timezone`, gesetzt in `wiring.ts` `currentTurn`). Darin rendern
  `{{now}}`/`{{until}}` und läuft ein `wake_every`-Cron. Die Tool-Antwort nennt `timezone`
  immer und bei `wake_at` `atLocal` (Feuerzeit in dieser Zone).
- **Lesbare Trigger-Bestätigung (#2339, ADR-0297):** Die Trigger-Tools stehen in
  `INTERN_FIELD_EXEMPT_TOOLS`: Id, Zeiten, Zustand und Kosten gehen im Klartext ans Modell;
  `purpose`, `lastOutcome`, `pausedBecause` und Ziel-`label` werden zurückgehalten.
- **`manage_routine` `run_now` (#2339):** `RoutineRunner.startManualRun` prüft wie
  `POST /routines/:id/trigger` (Eigentümer, aktiv, kein Lauf in Arbeit, Agent, Chat-Agent),
  antwortet sofort und startet den Lauf losgelöst vom fragenden Turn
  (`AsyncResource.bind` beim Bau des Runners); das Ergebnis kommt als Zustellung.

## Conductor-Vorschau: Agent-Schritte als Turn ohne Tools (#2217, 2026-11-25)

Entscheidung: [ADR 0043](adr/0043-draft-previews-run-agent-steps-as-tool-less-turns.md).
Ersetzt den Platzhalter aus #2007.

- **`ChatTurnInput.toolsOff`** (channel-sdk 0.3.15): Turn ohne jedes Tool.
  Nur vertrauenswürdige In-Process-Aufrufer setzen es, nie Kanal-Input.
  Gemeinsame Helfer in `packages/harness-orchestrator/src/toolsOffTurn.ts`.
  - Beide Tool-Loops: `tools: []` (auch für den Fallback-Provider), keine
    Consult-Pflicht, kein File-Retry, kein Card-Router, `TOOLS_OFF_DIRECTIVE`
    im per-Turn-Hint. Ein trotzdem gesendeter Tool-Call wird vor dem Dispatch
    abgewiesen (`ToolsOffViolationError`), der Turn scheitert.
  - `onBeforeTurn` feuert nicht. Sonst würde der Plan-Runner über die
    Prozess-Wiederverwendung Plan-Knoten schreiben, obwohl `planHint: 'direct'`
    gesetzt ist.
  - `cliChatAgent`: kein Loopback-MCP-Server, kein `memory`-Binding, eine
    mcp-config ohne Server, kein `--allowedTools`. Das Gate aus
    `buildCliToolGateArgv` bleibt unverändert.
  - Fast Path: `passThroughReason` → `'system'`.
  - Verifier und Facilitator geben das Feld per Spread weiter
    (`withCorrectionHint` ist getestet). Der Verifier darf für seine
    Belegprüfung weiter lesend auf Odoo zugreifen.
- **Conductor:** `StepMeta.preview` → `RealStepEffects` ruft `chat({ userMessage,
  toolsOff: true })` **ohne `sessionScope`** auf. Dadurch entstehen keine
  Transkript-Zeile, kein Graph-Turn und kein Recall. Es gibt kein `startTyping`
  und kein `say`. Das Ergebnis trägt `previewed: true` und bei `say`-Schritten
  `say: 'skipped_in_preview'`. `previewRun` deckelt Agent-Schritte auf
  `MAX_PREVIEW_AGENT_STEPS` (25) und endet danach mit `max_steps_exceeded`. Ein
  Agent-Schritt, der wirft, ist wieder der Fehlergrund der Vorschau.
  Action-Schritte bleiben gestubbt.
- **Offen:** Ein Häkchen „Agent-Schritte simulieren“ in der Vorschau-UI
  (Folge-Issue). Die Effects-Schnittstelle schlägt offen fehl: Eine weitere
  `StepEffects`-Implementierung muss `meta.preview` selbst beachten. Der
  stabile System-Prompt beschreibt die Tools weiter, nur der per-Turn-Hint
  widerspricht ihm.

## Welle 6 · W35: Kanal-Konto an idaria-Konto binden (#1995, ADR-0225, ADR-0280, 2026-11-27)

- **`CoreApi.channelIdentityLinks`** (channel-sdk 0.3.19, optional, feature-detected;
  Kernel: `src/channels/channelIdentityLinks.ts`, gebunden pro Plugin in `scopedCoreApi.ts`):
  `listLinkableAccounts(cookie)` (aktive `users`), `offerLink(cookie, {channelType, userId})`
  (Einmal-Angebot im Speicher, ≤ 15 min, Akteur = Operator aus dem Cookie),
  `redeemLink({channelType, channelUserId, offerId})` (Kanal löst mit dem vom Plattform-Update
  bestätigten Absender ein), `linkOf`, `unlink(cookie, …)`. `channelUserId` ist immer die
  `ChatTurnInput.userId` der Turns (Telegram `telegram:<id>`). Fehlergründe `no_session`,
  `unknown_user`, `unsupported_channel`, `unknown_offer`, `not_linked`, `unavailable`.
  Audit `channel_identity.link`/`.unlink` vor der Graph-Änderung; ohne Audit-Store kein Angebot.
- **KG:** `linkChannelIdentity` (plugin-api 1.107.0, kernel-only, beide Backends) hängt die
  `ChannelIdentity` an den Cluster von `web:<users.id>` und setzt `linkedUserId/linkedBy/linkedAt`;
  Unlink → frischer 1:1-Cluster. `resolveOrCreateChannelIdentity` liefert `linkedUserId`.
- **Turn:** `resolveTurnOwnerIdentity` löst den über `origin` genannten Absender eines
  Plugin-Kanal-Turns einmal auf; nur verknüpft laufen `resolvedIdariaUserId`, Principal und
  `mcpUserKey` (`channelTurnMcpUserKey`) auf dem Konto-Cluster. Run-Trace-Owner nutzt dieselbe
  Auflösung (`originClusterUserId`).
- **Offen:** deaktiviertes Konto entknüpft nicht automatisch (ADR-0280, akzeptiert); Slack/Discord/
  WhatsApp nutzen die Fähigkeit noch nicht (§13).

## Welle 5 · W15-17: Kanal-Seams, Antwortsprache, Fast-Lane-Übergabe (2026-11-26)

- **`CoreApi.readAttachment(url)`** (channel-sdk 0.3.17, ADR-0222): optional,
  feature-detected. Liest die Bytes eines ausgehenden Anhangs in-process
  (`src/channels/attachmentByteReader.ts`: Loopback-GET nur unter einem vom
  Operator freigegebenen Public-Path, ohne Credentials und Redirects, 15 s,
  25 MiB). Ergebnis `AttachmentReadResult`; `not_kernel_attachment` heißt: die
  URL nehmen. Telegram lädt damit Dateien hoch statt eine `localhost`-URL zu
  übergeben (Plugin-Release in idaria-channel-telegram).
- **`suppressNoReplyStream`** (channel-sdk 0.3.17): siehe §11 „Stiller Turn“.
- **`stripKnownAiDisclosureLines`** (channel-sdk 0.3.17, #2003): entfernt jede
  bekannte KI-Kennzeichnungszeile aus wiederholten Antworten, bevor sie an das
  Modell gehen (`maskPriorTurnsForWire`, `cliChatAgent.maskHistory`).
- **`turnChannelKind`** (`@idaria/orchestrator`, #1994): Kanalart eines Turns =
  Kanal-Identität, sonst `TurnOrigin.channelType`. Quelle für Receipts,
  Kennzeichnungs-Override und Audience.
- **Fast-Lane-Übergabe** (`@idaria/fast-path` 0.7.0, ADR-0221 ergänzt ADR-0074):
  ein Miss nach gelaufener Abfrage trägt `ChatTriageOutcome.executed`;
  seit #2300 (ADR-0265, löst ADR-0221 ab) trägt `ChatTurnInput.fastLaneCall`
  den Aufruf; der Orchestrator spielt ihn als erste Tool-Runde ein
  (`fastLaneToolRound`: `tool_use` + `tool_result` über `dispatchTool` mit
  `prefetchedOutput`, also Shield/Ledger/Trace wie ein eigener Aufruf; der
  Verifier zählt ihn). Kein Rohoutput mehr im System-Hint; der CLI-Pfad bekommt
  nur einen datenfreien Hinweis. Router kennt
  `agent_no_tool`, bei nur einem Tool gilt Konfidenz 0,8. Eine geplante Spalte,
  die kein Datensatz füllt, ist eine falsche Map (`unmappable`).
- **Setup-PATCH validiert `enum`** (#1998): wie der Install-Pfad; leerer Wert
  löscht ein optionales Enum, ein Pflicht-Enum kann nicht geleert werden.
- **Web-Chat:** keine Nudge-Karte mehr (#1900, ADR-0021); der Session-Mirror
  speichert Antworten ohne `<!-- orchestrator:… -->`-Notizen (#1956).

## Entra-Verzeichnis: Personen ohne Web-Login als Anker (W40, #2335 / #2324, 2026-11-27)

ADR-0300, ADR-0302. Kolleginnen und Kollegen des Entra-Mandanten sind **Verzeichnis-Personen**,
keine Konten (jedes Konto ist Admin, ADR-0113).

- **Store:** `middleware/src/directory/` — `directoryStore.ts` (Migration 0123
  `directory_people`, `directory_sync_state`), `directorySync.ts` (ein Lauf: Vollread ohne
  Cursor, sonst Delta; Cursor erst nach der letzten Seite; nur ein abgeschlossener Vollread
  deprovisioniert Fehlende), `directoryService.ts` (Quellen pro Mandant, 6-h-Takt,
  Deprovisionierung: Audit → MCP-Tokens widerrufen → Links lösen → Status),
  `directoryLinks.ts` (Cluster einer Person = Cluster ihrer Teams-Identität).
- **Quelle:** nur ein Channel-Plugin, `CoreApi.registerDirectorySource` (channel-sdk 0.3.22,
  `DirectorySource`); Teams liest Graph `/users/delta`. Der Kernel ruft Graph nie selbst.
- **Turn-Pfad:** Kernel-Service `turnIdentityDirectory@1` (`TurnIdentityDirectory` in
  `@idaria/orchestrator`, `optional_requires`): Teams-Sender, die aktive Person sind, bekommen
  den `per_user`-MCP-Key = AAD-Object-Id; Links auf deaktivierte Konten gelten nicht (#2324).
- **Origin-Prüfung (#2324):** `src/channels/turnOriginGuard.ts` — `chatAgent@1` und
  `channelResolver@1` pro aufrufendem Plugin (`decorateOnProvide` + `perCallerService`),
  `scopedCoreApi.handleTurnStream` stempelt `channelId`.
- **Linking:** Telegram & Co. verknüpfen über ADR-0280 auch auf `directory:<id>`
  (`LinkableAccount.kind = 'person'`, Knoten-Prop `linkedDirectoryPersonId`, plugin-api 1.114.0).
- **Routen:** `GET /api/v1/admin/directory`, `POST …/sync`, `GET …/people/:id`,
  `POST …/people/:id/unlink`, `POST …/people/:id/connections/:serverId/revoke` (Session).
  Web-UI: `/admin/directory`.
- **Connect ohne Web-Session (#2312, ADR-0301):** `src/directory/directoryConnectRoutes.ts` —
  `POST /api/v1/directory/connect/mcp/:serverId/start` (→ `startUrl` `/go/<state>`),
  `POST …/mcp/complete` (Teams-SSO-Gate), `GET …/go/<state>` (Redirect, vor dem Gate).
  Flow-Spalten `completion`/`authorize_url` (Migration 0124); Callback-Übergabeseite
  `mcpOAuthTeamsHandBackPage`; `SemanticAnswer.mcpConnectRequired` (channel-sdk 0.3.23).
  Teams-Plugin: Connect-Aktion + Dialogseite, `teamsDirectorySource.ts`.

## Operator-UI aus eigenem Repo (ADR 0364, 2026-11-30)

Das Operator-UI (früher `web-ui/`) lebt in `byte5ai/idaria-admin` (Next.js 16
standalone, eigenes `Dockerfile`, Entry `idaria-server.mjs`, Port 3000, derselbe
Env-Vertrag: `MIDDLEWARE_URL`, `WEB_UI_PUBLIC_SCHEME`, `UI_FRAME_ANCESTORS`,
`IDARIA_VERSION`). Der Core behält den veröffentlichten Vertrag:

- **Pin:** `admin-ui.json` (`repository`, `ref` = volle 40-stellige SHA). Das ist der
  UI-Stand, den dieser Core-Commit ausliefert, und die Kompatibilitätsaussage zur API.
- **Release:** `publish-images.yml` checkt den Pin über `.github/actions/checkout-admin-ui`
  (Deploy-Key `IDARIA_ADMIN_DEPLOY_KEY`) nach `./web-ui` aus und baut
  `ghcr.io/byte5ai/idaria-web-ui` mit demselben `IDARIA_VERSION`-Stempel und denselben
  Tags wie die Middleware. Image-, Service- und Updater-Namen bleiben `web-ui`. Fehlt am
  Pin das `Dockerfile`, schlägt der Leg fehl (kein Skip). `release.yml`/`auto-release.yml`
  reichen das Secret explizit durch.
- **Desktop:** `desktop-apps.yml` baut das gebündelte UI aus demselben Pin, vor dem
  git-https-Rewrite; `stage-runtime.mjs`, `paths.ts`, `electron-builder.yml` lesen weiter `./web-ui`.
- **Lokal:** `node scripts/admin-ui-checkout.mjs [--ref <x>]` klont/fetcht nach `./web-ui`
  (gitignored, detached), verweigert bei uncommitteten Änderungen dort.
  `docker-compose.build.yaml` baut daraus.
- **CI:** `web-ui`-Job, `audit`-Leg `web-ui`, Dependabot-Blöcke und `web-ui-image` sind weg.
  Neu in `build.yml`: `admin-ui pin (build, no push)` — nur für PRs aus diesem Repo, die
  `admin-ui.json` oder die Checkout-Verdrahtung ändern.
- **Plugin-UI-Vokabular bleibt im Kernel:** Generator `middleware/scripts/build-plugin-ui-css.mjs`,
  Quellen `middleware/assets/plugin-ui/src/{plugin-ui.source.css,theme.css,tailwind-bridge.css}`
  (eingefrorener Token-Stand), Artefakt `middleware/assets/plugin-ui/plugin-ui.css`,
  Test `middleware/test/pluginUiVocabulary.test.ts`. Tailwind 4.3.5 ist devDependency der
  Middleware, die Quellen landen nicht im Image (`.dockerignore`).
- **Verträge, die der Core nicht mehr lesen kann,** sind als Literal gepinnt:
  `MCP_INPUT_REPLY_PREFIX` (`middleware/test/mcpInputReplyContract.test.ts`) und die
  Shell-Locales `de`/`en` (`desktop/test/shellLocale.test.mts`). Ändert sich eine Seite,
  zieht der Pin-Bump das Literal mit.
