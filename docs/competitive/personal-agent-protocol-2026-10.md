# Protokoll-Analyse: Personal Agent Protocol (PAP / "Poppy") und idaria

**Datum:** 2026-10-14 · **Analysierter Stand:** PAP Draft 0.1 (Seite „Updated Oct 13, 2026") · **idaria-Stand:** `main` @ `dc62f031`
**Quelle:** <https://personalagentprotocol.org/> (Introduction, Specification, Extensions, Guides, Path to 1.0) · Lizenz Apache 2.0
**Schwerpunkt:** Passung zum Conductor (Spec 005, `@idaria/conductor-core` + `middleware/src/conductor/`)

> **TL;DR** — PAP ist kein Konkurrent und kein Ersatz für irgendetwas in idaria,
> sondern ein **Außenprotokoll für genau die Grenze, die idaria heute nicht hat**:
> ein fremder persönlicher Agent (ChatGPT, Meta AI, Instinct) will mit einem
> Unternehmen interagieren, das idaria betreibt. Die passende Rolle ist die
> **Company-Seite** — genauer: die idaria-Installation *des Kunden* wird zur
> Company. idaria kennt die Muster schon, überwiegend aus der Client-Perspektive:
> `.well-known`-Discovery und RFC-8414/9728-Auth-Discovery (`mcpCimd.ts`,
> `mcpAuthDiscovery.ts`), einen internet-facing MCP-Server mit Default-Deny-Gates
> (#542), Zwei-Phasen-Bestätigung für Writes (ADR-0005), KI-Kennzeichnung hinter
> dem Modell (`aiDisclosure.ts`) und — der eigentliche Treffer — **durable
> Human-Steps mit `strictApproval`, Deadline und Fallback** im Conductor, deren
> *Form* die PAP-**Operations-Extension** (propose → confirm → track, at-most-once)
> genau beschreibt. Die *Vertrauensgrenze* ist aber eine andere: Bei PAP bestätigt
> der Endkunde von außen über seinen Agenten, beim Human-Step ein interner Mensch.
> Was fehlt, ist klar umrissen: eine Await, die von außen per Protokoll erfüllt
> wird; Resource-Server-Logik (Session-Tokens eines Issuers prüfen, DPoP);
> Revision-Binding; ein Sicherheitsmodell für fremde Agenten, die Workflows
> auslösen. **Empfehlung:** jetzt nicht bauen, aber drei Conductor-Issues
> ableiten, die auch ohne PAP Wert haben (Revision-Binding, Operation-Objekt,
> extern erfüllte Await), und zu Draft 0.2 bzw. am 2027-01-15 neu bewerten —
> früher, wenn ein Pilotkunde mit Endkunden-Kontakt es verlangt.

---

## 1. Was PAP ist

PAP beantwortet eine Frage, die heute binär beantwortet wird: Darf ein
persönlicher Agent auf meinen Diensten handeln? Heute entweder gar nicht (Bot-Block)
oder als der Nutzer selbst mit vollem Zugriff (Passwort + Browser-Klicks). PAP legt
Zwischenstufen fest — suchen, nach Anmeldung lesen, mit Nutzerfreigabe buchen,
Vollzugriff — und lässt *beide* Seiten wählen: das Unternehmen, was es Agenten
erlaubt, und die Person, was ihr Agent für sie darf.

**Rollen.** *Personal Agent* (handelt für eine Person, identifiziert sich immer als
Agent, meldet sich am Konto an), *Company* (erklärt, welche Agent-Interaktionen es
zulässt, welche Kanäle es bietet, wie viel Zugriff es gibt), *User* (wählt
Anmeldeweg und ob der Agent nur lesen oder auch ändern darf). Zusätzlich kann das
Unternehmen einen *Company Agent* betreiben, mit dem der Personal Agent spricht.

**Fünf Bausteine** (Spec §3–§7), alle auf bestehenden Standards:

| Baustein | Mechanik |
|---|---|
| **Discovery** | `GET /.well-known/poppy.json` (HTTPS): `protocol_version`, `organization`, `auth` (Issuer, erlaubte Sign-in-Arten + Scopes), `agent.protocols`, `apis[]` (`openapi` \| `mcp`), `web.browser_session_endpoint`, `extensions`. Die OAuth-Metadaten des Issuers (RFC 8414) müssen `poppy_domains` mit der Domain des Dokuments enthalten — verhindert Issuer-Hijacking. |
| **Identity & Sessions** | Der Personal Agent hat eine `client_id`, die eine HTTPS-URL auf ein Metadaten-Dokument ist (`jwks_uri`, `redirect_uris`, `extensions`); Auth per `private_key_jwt`. Pro Nutzer und Company eine **stabile, opake User-ID** ohne PII (auch nicht gehasht). Session-Start per JWT-Bearer-Grant (RFC 7523); Session-Tokens kurzlebig („hours, not days"); Account-Tokens = Refresh-Tokens, dürfen nie in Modell-Kontext/Logs/URLs. Drei Sign-in-Arten: **direct** (Auth-Code + PKCE + `iss`-Check), **device** (RFC 8628), **mediated** (Agent reicht Credentials an einen Company-Endpoint). Scopes `poppy:read`, `poppy:write`, Custom-Scopes. |
| **DPoP** | Jeder API-Request trägt `Authorization: DPoP` + per-Request-Proof (ES256, `htm`/`htu`/`ath`/`jti`, Server-Nonce). Nur MCP nutzt Bearer, gebunden an `resource`. |
| **Web** | Optional: der Agent-Browser weist sich mit einem ≤60 s gültigen `poppy-browser+jwt` per Form-POST aus; die Company setzt ihr eigenes Cookie und wendet die Session-Rechte auf jeder Seite an. |
| **APIs** | `openapi` (3.0/3.1, DPoP) und `mcp` (Streamable HTTP ≥ 2025-06-18, Bearer + RFC 9728 Protected-Resource-Metadata). Fehler `invalid_token` / `sign_in_required` / `insufficient_scope` im `WWW-Authenticate`. |
| **Conversations** | `POST /` (öffnen), `POST /{id}/messages`, `GET /{id}/events` (cursor, optional long-poll/SSE), `POST /{id}/handoff`, `POST /{id}/close`. Nachrichten: `id` (idempotent), `sender: agent \| human`, `text`, `data`, `context` (`locale`, `time_zone`, `user_available`). Beide Seiten müssen **wahrheitsgemäß markieren, ob Mensch oder KI spricht**; `responder` wechselt bei Handoff auf `human`. Ereignisse `message`, `state`, `authorization` (Sign-in mitten im Gespräch), `user_requested`, `direct_opened/closed`. |

**Extensions.** Optional, mit Major-Version, plain (`operations`) oder
domain-präfixiert (`example.com/gift-wrap`); wer sie nicht kann, ignoriert sie;
eine Company kann `extension_required` (403) antworten. Heute existiert **eine**:

**Operations (v1)** — „die Company bittet den Personal Agent, eine Aktion zu
bestätigen, bevor sie ausgeführt wird; ein Datensatz über alle Kanäle; höchstens
einmal ausgeführt." Ablauf *propose → approve → confirm → track*:

- Vorschlag kommt über den bestehenden Kanal zurück (OpenAPI `202` + `operation`,
  MCP `structuredContent.operation`, Conversation-Message `operation`).
- Objekt: `operation_id`, `revision` (ab 1), `state`, `summary` (Klartext-Bedingungen),
  `terms` (maschinenlesbar), `expires_at`, `user_approval_required`, `url`,
  `confirmation {revision, approved_by, confirmed_at}`, `result {summary, data}`.
- Zustände `proposed` → `in_progress` → final `succeeded | failed | cancelled | expired`.
  Final ist unveränderlich; ein neuer Versuch braucht eine neue Operation.
- `POST /poppy/operations/{id}/confirm` mit `revision` + `approved_by: user | standing_permission`;
  geänderte Bedingungen = neue Revision, nur die jüngste ist bestätigbar (`terms_changed` 409).
  `user_approval_required: true` schließt Standing Permission aus.
- At-most-once über die Operation-ID, kein `Idempotency-Key` nötig; die Company darf
  `failed` nicht melden, solange sie nicht weiß, ob die Aktion griff; Bestätigung auf der
  Website und am Endpoint können die Aktion nicht doppelt auslösen.
- Eine Chat-Nachricht bestätigt **nie**, auch wenn sie die Worte des Nutzers enthält —
  nur der Endpoint.

**Status und Governance.** Draft 0.1, „a revision can break compatibility with
earlier drafts". Kein GitHub, kein SDK, keine Referenzimplementierung, keine
Testsuite; Feedback per Mail an `feedback-personal-agent-protocol@sierra.ai` —
**Sierra** (Bret Taylor) führt das Projekt. Design-Partner: 3 Personal Agents
(**Instinct, Meta, OpenAI**), 21 Companies (Bank of America, BBVA, Chime, Cigna,
Comcast, DIRECTV, FOX, Gap, GEICO, Hertz, Insurify, Liberty Mutual, Nordstrom,
PayPal/Venmo, Rocket, SiriusXM, Synchrony, Target, United, Walmart, Wells Fargo),
19 Technologie-Anbieter (1Password, Adyen, Atomic, Cloudflare, ElevenLabs, Genesys,
Klaviyo, Mastercard, NiCE, Notion, Okta, OneSignal, Plaid, Shopify, Sierra, Stripe,
Visa, Zapier, Zendesk). Offene Themen: Payments, Push-Benachrichtigungen, Attachments.
Auffällig: **ausschließlich US-Konzerne, kein einziger europäischer Partner, kein
Anthropic, kein Google.**

**Abgrenzung.** PAP ersetzt MCP nicht — MCP ist eine der beiden API-Optionen, die
eine Company anbietet. Gegenüber A2A (Agent↔Agent-Tasks, Agent Cards) ist PAP
enger und zugleich tiefer: Es regelt *Konto-Delegation* (wer darf in wessen Namen
was) und den *Mensch-oder-KI*-Status in jedem Gespräch — beides hat A2A nicht.
Gegenüber AP2/ACP (Agentic Payments) ist PAP die Schicht darunter; Payments sind
in PAP ausdrücklich offen.

---

## 2. Welche Rolle idaria einnehmen könnte

PAP hat zwei Implementierungsseiten. Die Frage „passt PAP zu idaria?" zerfällt
daher in zwei Fragen mit sehr unterschiedlichen Antworten.

### 2.1 idaria als **Company** — das ist die Rolle

Ein Unternehmen, das idaria betreibt, hat bereits einen Company Agent (seine
idaria-Agenten), Kanäle, Konnektoren zu seinen Systemen (Odoo, M365, Dynamics,
bexio) und — über den Conductor — Prozesse mit Freigabestufen. Fehlt nur die
**Außentür**: ein standardisierter Weg, auf dem ein fremder Personal Agent
anklopfen, sich ausweisen, am Kundenkonto anmelden und innerhalb erteilter Rechte
handeln kann. Genau das beschreibt PAP. Das ist für idaria-Kunden mit
Endkunden-Kontakt (Versicherung, Versorger, Handel, Banken — auch mittelständisch)
in 2–3 Jahren ein echtes Thema, wenn ChatGPT/Meta AI im Namen ihrer Nutzer Verträge
ändern wollen.

Zwei Einschränkungen gehören dazu. Erstens: Die Company ist **immer die
Installation des Kunden**, nie idaria selbst — idaria liefert die Fähigkeit, der
Kunde die Außentür. Zweitens: Heute hat kein idaria-Pilot messbaren
Endkunden-Agent-Traffic; die Rolle ist eine Wette auf 12–24 Monate, keine
Antwort auf eine vorliegende Anfrage.

Der Satz aus der Spec, der idarias Kernversprechen trifft: *„Before sign-in, a
company only sees an ID with no personal information."* Die Privacy-Shield-Logik
(Rohdaten bleiben auf dem Server, das Modell bekommt ein identitätsfreies Digest,
`docs/trust-and-privacy.md`) ist dieselbe Denkrichtung, nur von innen nach außen.
Juristisch ist die opake User-ID allerdings ein **Pseudonym** und damit nach
DSGVO weiterhin personenbezogen — „no personal information" ist eine technische,
keine datenschutzrechtliche Aussage. Sobald die Kunden-Installation die
Company-Seite betreibt, stellt sich die Verantwortlicher-/Auftragsverarbeiter-Frage
für idaria neu.

### 2.2 idaria als **Personal Agent** — der B2E-Fall, ehrlich abgewogen

Der Personal Agent in PAP ist als Verbraucherprodukt gedacht (ChatGPT, Meta AI).
Es gibt aber einen Enterprise-Fall, der näher an idarias Kundschaft liegt als der
Endkunden-Fall: ein idaria-Agent, der **für Mitarbeitende bei Lieferanten
handelt** — Reise buchen, Bestellung ändern, Ticket beim SaaS-Support eröffnen —
bei einem Lieferanten, der PAP als Company spricht. Das ist B2E, und es passt zu
„agents meet real work".

Warum trotzdem sekundär: (a) Der Fall setzt voraus, dass die *Lieferanten* bereits
Companies sind — die Partnerliste ist heute rein US-Konsumgüter, kein DACH-Zulieferer
darunter; die Nachfrage entsteht frühestens nach den Companies. (b) Technisch ist es
ein zweiter Client-Stack neben MCP: DPoP-Keypair pro Nutzer *und* Company,
Account-Token-Tresor außerhalb des Modell-Kontexts, `client_id`-Metadaten mit
`jwks_uri` und `private_key_jwt`. Die CIMD-Erfahrung (ADR-0007) und der
Credential-Tresor sind übertragbar, der Rest ist neu. (c) Die Delegation
„Mitarbeiter → idaria-Agent → Lieferantenkonto" braucht genau die
Plattform-Identität, die Spec 575 erst schafft. Fazit: beobachten, nicht
ausschließen; wenn ein Kunde einen PAP-sprechenden Lieferanten nennt, ist das der
Trigger.

---

## 3. Mapping PAP → idaria

Die Spalte „idaria-Gegenstück" nennt die Datei, ADR oder Spec, aus der die Aussage
stammt — nach derselben Regel wie `docs/ai-act-transparency.md`: keine Behauptung
ohne Codestelle.

| PAP-Konzept | idaria-Gegenstück | Status |
|---|---|---|
| `/.well-known/poppy.json` publizieren | `.well-known/idaria-mcp-client` wird bereits geserved (`services/mcpCimd.ts`, `CIMD_METADATA_PATH`), Public-Path-Allowlist in `auth/publicPaths.ts`, Public-Base-URL aus `FLOW_PUBLIC_BASE_URL` | **teilweise** — Route-Muster vorhanden, Dokument fehlt |
| RFC 8414 / 9728 Discovery | `services/mcpAuthDiscovery.ts` liest beide Dokumente — als **Client** | **teilweise** — Leserichtung vorhanden, Publizieren fehlt |
| OAuth Authorization Server (Issuer mit `poppy_domains`, Token-/Revocation-Endpoint, Consent-Page) | idaria ist OAuth-**Client** (`services/mcpOAuthService.ts`, `mcpOAuthClient.ts`, Spec 005 deklarativer Broker). Eigene Auth ist provider-pluggable, aber nur Authn (`auth/providerRegistry.ts`, laut Spec 575 „authn-only, no attribute/role facet"); genau eine Rolle `admin` (`auth/migrations/0001_users.sql`) | **fehlt** — größter Einzelbaustein |
| `client_id` = HTTPS-URL mit `jwks_uri`, `private_key_jwt` | CIMD-Prinzip ist bekannt (ADR-0007), aber **idaria publiziert sein eigenes** Client-Dokument. Als Company müsste idaria *fremde* Client-Dokumente abrufen, prüfen (`client_id` == URL, keine Redirects), cachen, allow-/denylisten und `private_key_jwt` validieren. Wiederverwendbar: `guardedOutboundFetch.ts` + `ssrfGuard.ts` (dieselbe Fetch-Disziplin, die `mcpCimd.ts` für den Self-Probe nutzt) | **fehlt** — nur die Fetch-Guards sind da |
| DPoP (ES256-Proof pro Request, Nonce, Replay-Cache) | – | **fehlt** |
| Opake, stabile User-ID pro Company (technisch PII-frei, rechtlich ein Pseudonym) | Scope-/Identitätsmodell ist in Arbeit (Spec 575, `coreApi.resolveIdentity` ist „v1 passthrough"); eine Tabelle „externe Agent-Identität ↔ Kundenkonto" gibt es nicht | **fehlt** — Spec 575 ist die Vorbedingung |
| Sign-in-Arten direct / device / mediated | Broker beherrscht Auth-Code + PKCE + Refresh (`oauth/engine.ts` lt. Spec 005-Broker), aber als Client | **teilweise** |
| `apis[]: mcp` — Company bietet MCP-Server | **Public MCP Server existiert** (#542 W2-3: `mcp/publicMcpServer.ts`, `publicMcpRouter.ts`, `wirePublicMcp.ts`): internet-facing, stateless Streamable-HTTP, vier Default-Deny-Gates (API-Key → Key-Binding auf genau einen Agenten → Tool-Allowlist → Scopes `mcp:list` / `mcp:invoke` / `mcp:write:<tool>`), Rate-Limiter und `ToolIdempotencyStore` verdrahtet. Auth ist **API-Key** (`@idaria/api-key-auth`), nicht OAuth-Bearer mit RFC-9728-Metadata, wie PAP es verlangt | **teilweise** — Server, Scoping und Idempotenz da; Token-Art tauschen |
| `apis[]: openapi` | Operator-API unter `/api/v1/...` (`api/admin-v1.ts`), kein OpenAPI-Dokument als Agent-Oberfläche | **fehlt** |
| Conversations-Protokoll (`POST /`, `/messages`, `/events`, `/handoff`, `/close`) | Channel-SDK: `SemanticAnswer`, `ChannelKind`, `conversationEventHub.ts`, `targetedDeliveryService.ts`; ein Channel-Plugin ist genau die Abstraktion für einen neuen Eingangskanal (`docs/creating-plugins.md`) | **teilweise** — als Channel-Plugin baubar |
| `sender: agent \| human` wahrheitsgemäß; `responder` | `harness-channel-sdk/src/aiDisclosure.ts`, `resolveTurnDisclosure` — Kennzeichnung sitzt **hinter dem Modell** im Ausgangs-Contract, nicht im Prompt (`docs/ai-act-transparency.md` §2). Der Mechanismus liefert den Wert für `responder`. **Offen:** Art. 50 AI Act gilt gegenüber dem *Menschen*, und der sitzt hinter dem Personal Agent eines Dritten — ob der die Kennzeichnung durchreicht, regelt PAP nicht, und wer haftet, wenn nicht, auch nicht | **teilweise** — Mechanismus da, Durchreichung ungeregelt |
| Handoff an einen Menschen (`status: queued`, `responder: human`) | Conductor Human-Step: durable Await (`conductor/awaitStore.ts`, `conductor_awaits`), Principal `user:` \| `role:`, Reminder, Deadline, Fallback; Role-Resolver late-bound (`roleHolderResolver.ts`) | **vorhanden** — Conductor ist der Handoff-Backend |
| Operations: Vorschlag → Bestätigung → Ausführung | ADR-0005 Two-Phase-Confirm für Writes („Preview des exakten Changes, erst nach Bestätigung senden, Draft-by-default"); Conductor `HumanStepConfig.strictApproval` (#759: nur explizites `{approved:true}` zählt) | **vorhanden im Prinzip** |
| Operation-States `proposed` / `in_progress` / `succeeded` / `failed` / `cancelled` / `expired` | Await-Status `waiting \| resolved \| timed_out \| cancelled` (`awaitStore.ts:4`); Run-Status `running \| waiting \| completed \| failed \| cancelled` (`runStore.ts:4`) | **teilweise** — `proposed`+`expires_at` ≈ `waiting`+`deadline_at`; `in_progress`/`succeeded` ≈ Folgeschritt; es fehlt ein Objekt, das *beides* über Kanäle hinweg als eine ID trägt |
| `revision` — nur jüngste Revision bestätigbar | kein Äquivalent; eine Await hat genau eine Nachricht und ein `responseSchema` | **fehlt** |
| At-most-once über Operation-ID, Retry-sicher | Zwei Richtungen: **ausgehend** schützt `toolIdempotency.ts` (prozesslokaler Dedupe-Cache + `AsyncLocalStorage`-Scope, nur für Tools mit `writeCapabilities`) die nachgelagerte Write-Aktion; **eingehend** ist der Await-Claim in `awaitStore.ts` (`ON CONFLICT (run_id, step_id) WHERE status='waiting'`, Claim-then-act in Postgres, überlebt Neustarts) die Deduplizierung einer Antwort. Was fehlt: ein wiederholter Confirm muss die **unveränderte Operation zurückgeben** statt 409, und die Dedupe muss an die Revision gebunden sein | **teilweise** — Muster da, Operation-ID-Semantik fehlt |
| `approved_by: standing_permission` | Conductor-Rollen + Scoped-Role-Assignments (`scopedRoleAssignments.ts`), Credential-Grants (`credentials/asks.ts`, #578) | **teilweise** — Policy-Objekt „stehende Freigabe für Company+Konto+Aktion+Terms" fehlt |
| `result.summary` muss *jede* gemachte Änderung beschreiben | Receipts (hash-chained, `plugin-api/src/privacyReceipt.ts`), Run-Trace (Spec 005 US9, FR-030) | **vorhanden** — Audit-Substrat da |
| Rate-Limits, Fehlercodes im `WWW-Authenticate` | Per-Key-Rate-Limiter + separater Write-Rate-Limiter am Public-MCP-Router (`@idaria/api-key-auth` `createRateLimiter`); kein `WWW-Authenticate`-Fehlerkatalog nach PAP-Vokabular (`sign_in_required`, `insufficient_scope`) | **teilweise** |
| Inbound-HTTPS-Erreichbarkeit | ADR-0007: viele Installs haben „no inbound HTTPS route at all"; 501-Degradation | **Konsequenz:** eine firewalled Installation kann keine PAP-Company sein — das ist ein Deployment-Profil, kein Code-Problem |

**Bilanz:** Von 19 Konzepten sind 3 vorhanden, 11 teilweise, 5 fehlen. Die
fehlenden sind nicht zufällig verteilt — vier davon (Authorization-/Resource-Server,
fremde Client-Dokumente prüfen, DPoP, Identität externer Nutzer) gehören zur
*Identitäts-/Sessions-Schicht*, einer (Revision) zur Operations-Extension. Alles
andere ist Kanal- und Prozess-Arbeit, deren Muster idaria hat. Besonders bemerkenswert: Der Public MCP Server (#542) hat das
PAP-Autorisierungsmodell für `apis[].mcp` bereits in Gates gegossen — ein Key sieht
genau einen Agenten, nur allowgelistete Tools, Writes nur mit explizitem
`mcp:write:<tool>`-Scope. PAP ersetzt daran nur die Token-Quelle (API-Key →
Session-Token aus einem Issuer); die Scope-Durchsetzung ist genau die, die der
Guide „Enforcing scopes everywhere" fordert.

---

## 4. Der Conductor als Operations-Backend

Das ist der Kern von Marcels Frage, deshalb ausführlicher.

### 4.1 Warum die Passung so gut ist

Die Operations-Extension beschreibt in Protokollform *exakt* das, was Spec 005 als
Human-Step definiert — nur von außen gesehen:

| Operations-Extension | Conductor Human-Step (Spec 005 / `conductor-core/src/types.ts`) |
|---|---|
| Die Company schlägt eine Aktion mit `summary` + `terms` vor | `HumanStepConfig.message` + `responseSchema` |
| `expires_at` — danach `expired`, nichts passiert | `deadline` + `fallbackTransitionId` (validiert: `deadline_without_fallback`) |
| Nur explizite Bestätigung zählt; eine Chat-Nachricht ist keine Bestätigung | `strictApproval: true` — nur `{approved:true}` advanced; Validation-Warning `approval_fail_open` sonst |
| `approved_by: user` | `principal.kind = 'user'` |
| `approved_by: standing_permission` | `principal.kind = 'role'` + Scoped-Role-Assignment — die *Policy*, wer stehend freigeben darf |
| Mehrere Berechtigte | `quorum: any \| all` |
| At-most-once; Retry des Confirm ist safe | `ON CONFLICT ... WHERE status='waiting' DO NOTHING`, atomares Claim-then-act; `toolIdempotency.ts` für die nachgelagerte Write-Aktion |
| `in_progress` → `succeeded`/`failed` mit `result.summary` | Folge-`action`-Step mit Postcondition; Run-Trace als `result` |
| Ein Datensatz über alle Kanäle (API, MCP, Conversation, Website) | Run + Await sind bereits kanalunabhängig; `say`-Step projiziert in Kanäle |

Mit anderen Worten: **eine PAP-Operation hat die Form eines Conductor-Runs mit
genau einem Human-Step** — ausgelöst durch einen Trigger, der von außen kommt.

Der Unterschied, der die Abbildung von „deckungsgleich" auf „gleiche Form, andere
Vertrauensgrenze" zurückstuft: Beim Human-Step bestätigt ein **interner** Mensch
(idaria-Nutzer oder Rolleninhaber, authentifiziert durch idarias eigene Session);
ADR-0005 meint dieselbe Person. Bei PAP bestätigt der **Endkunde von außen**, über
einen Agenten, den idaria nicht kontrolliert, authentifiziert durch ein
Session-Token eines Issuers. Das ist nicht ein weiterer Kanal für dieselbe Await,
sondern eine Await, deren Erfüllung von außen per Protokoll kommt und deren
Beweiskraft geringer ist (die Spec sagt selbst: eine Confirmation beweist, dass der
Agent *behauptet*, der Nutzer habe zugestimmt). Das ist ein eigenes Conductor-Issue
(Abschnitt 7, Phase 0, „extern erfüllte Await"), kein Konfigurationsflag.

### 4.2 Was konkret zu bauen wäre

Drei Erweiterungen, alle innerhalb der bestehenden Seams, keine neue Engine-Semantik:

1. **Trigger `event` mit Katalog-Event `pap.operation.proposed`.** Ein PAP-Company-
   Plugin (Channel-Plugin, siehe 4.3) emittiert über `ctx.events.emit` (FR-012; heute
   noch Operator-Emit-Route und Webhook-Route in `eventRouter.ts`) ein Event mit
   `operation_id`, `summary`, `terms`, `expires_at`, `user_id` (opak). Ein Workflow
   abonniert es mit Filter — z. B. „nur Operationen über 500 €" oder „nur Vertrags-
   kündigungen" — und startet. Nichts davon ist neu: `Trigger.kind='event'` +
   `filter: Predicate` existieren.

2. **Human-Step mit externem Principal.** Heute ist `Principal.kind ∈ {user, role}`
   — beides idaria-interne Identitäten (`principalId.ts`). Für PAP braucht der Step
   einen dritten Kind, etwa `external` mit `ref = <opake PAP-User-ID>@<client_id>`,
   dessen „Kanal" der PAP-Conversations-Endpoint ist und dessen Antwort nur über
   `POST /poppy/operations/{id}/confirm` eintrifft. Der Await ist die Operation:
   `deadline_at` = `expires_at`, `timed_out` = `expired`, `cancelled` = `cancelled`,
   `resolved` + Folgeschritt = `in_progress` → `succeeded`. Zusätzlich ein
   `revision`-Zähler auf dem Await, der bei jeder Änderung von `message`/`terms`
   hochzählt — und `recordResponse` lehnt eine Antwort mit veralteter Revision ab
   (`terms_changed`). Das ist eine kleine Migration auf `conductor_awaits`, kein
   neues Modell.

3. **Operation-Objekt als Projektion.** `GET /poppy/operations/{id}` ist eine
   Read-Projektion über Run + Await + Folgeschritt — dieselbe Idee wie der
   Run-Trace (`transcript.ts`), nur im PAP-Schema. `POST .../cancel` ist
   `runStore.cancel` (#759 existiert). `POST .../confirm` ist `awaitStore.recordResponse`
   mit Revision-Check. Die Reihenfolge der Confirm-Prüfungen aus der Spec (Token →
   Scope → Revision → `approved_by` → State) bildet sich auf Middleware-Guards ab.

Der Conductor gewinnt dabei auch *ohne* PAP: **Revision-Binding** (eine Freigabe gilt
für genau die Fassung, die der Mensch gesehen hat) und **ein kanalübergreifendes
Operation-Objekt** sind zwei Lücken, die heute im Human-Step bestehen — die Spec
hat sie bloß präzise benannt. Das ist der eigentliche Wert der Lektüre für das
Conductor-Backlog, unabhängig davon, ob PAP sich durchsetzt.

### 4.3 Der PAP-Eingang als Channel-Plugin

Der Conversations-Teil von PAP ist ein Kanal wie Teams oder Telegram: ein Endpoint
nimmt Nachrichten entgegen, idaria antwortet, Ereignisse fließen zurück. Die
Channel-SDK-Abstraktion (`harness-channel-sdk`, `idaria-channel-*`-Repos) ist der
richtige Ort. Besonderheiten gegenüber Teams:

- Der Kanal ist **inbound-HTTP mit eigener Auth** (DPoP-Session-Token), nicht
  Bot-Framework. Die SSRF-/Public-Path-Disziplin von `publicPaths.ts` gilt.
- `sender: human` darf nur gesetzt werden, wenn der Personal Agent die Worte des
  Nutzers wörtlich weiterreicht — idaria muss das als *Provenienz-Label* in den Turn
  nehmen (die qm-Analyse hat genau diese Provenance-Labels als #579 vorgeschlagen).
  Umgekehrt setzt idaria `responder: agent`, bis ein Human-Step einen Menschen
  einbindet — dann `human`. Die AI-Act-Kennzeichnung liefert den Wert bereits.
- `authorization`-Event mitten im Gespräch („bitte anmelden, um dein Konto zu
  sehen") entspricht dem Credential-Ask-Muster (`credentials/asks.ts`), nur in
  Gegenrichtung.

### 4.4 Was der Conductor *nicht* löst

Die Identitäts-/Sessions-Schicht. Sie zerfällt in zwei Teile mit sehr
unterschiedlichem Gewicht:

- **Resource Server** (unvermeidbar): Session-Tokens eines Issuers auf jedem
  Pfad prüfen, DPoP-Proofs validieren (ES256, `ath`, `jti`-Replay-Cache, Nonce),
  Scopes durchsetzen, PAP-Fehlervokabular im `WWW-Authenticate`. Heute prüft idaria
  nur eigene API-Keys (`@idaria/api-key-auth`) und eigene Sessions.
- **Authorization Server** (verlagerbar): Consent-Page, fremde `client_id`-Dokumente
  dereferenzieren, `private_key_jwt`, Session- und Account-Tokens ausgeben. Die Spec
  verlangt nur, dass `auth.issuer` RFC-8414-Metadaten mit `poppy_domains` publiziert.
  Ein Kunden-IdP (Keycloak, Entra, Okta — Entra/Okta sind laut ADR-0007 ohnehin die
  Realität) kann diese Rolle übernehmen, **wenn** er `poppy_domains` in seine
  Metadaten bekommt (Keycloak: SPI; Entra/Okta: heute nicht ohne Weiteres) und die
  Grant-Typen (JWT-Bearer RFC 7523, Device RFC 8628) sowie ggf. DPoP unterstützt
  (Keycloak kann DPoP). Dann ist idaria *nur* Resource Server — aus dem größten
  Baustein wird Integrationsarbeit beim Kunden.

Spec 575 (Scope-Modell + Identitätsprojektion) bleibt die harte Vorbedingung —
ohne eine echte Plattform-Identität gibt es keine Zuordnung „externe Agent-Identität
↔ Kundenkonto", und `coreApi.resolveIdentity` ist laut Spec 575 noch ein Passthrough.

---

## 5. Sicherheitsmodell — der eigentliche Blocker

Mit PAP lösen **fremde Agenten Conductor-Workflows aus**. Das ist eine neue
Angriffsfläche, die keine der obigen Zeilen abdeckt, und sie wiegt schwerer als DPoP:

| Risiko | Was PAP mitbringt | Was idaria hat | Lücke |
|---|---|---|---|
| Prompt-Injection über Conversations (`text`/`data` eines fremden Agenten landet im Turn) | `sender`-Markierung; sonst nichts | Privacy Shield (Datenquellen-Ergebnisse), Tool-Error-Redaction; **keine** Provenienz-Screening-Stufe — die qm-Analyse hat sie als #579 vorgeschlagen | Eingehende PAP-Nachrichten brauchen ein Provenienz-Label (`external-agent:<client_id>`) und eine Screening-Stufe *vor* dem Orchestrator-Turn |
| Welche Workflows sind von außen auslösbar? | Scopes (`poppy:read/write`, Custom) | Event-Trigger starten *jeden* abonnierten Workflow (`eventRouter.ts`); Public MCP hat Per-Key-Allowlists (#542) | Ein expliziter „extern auslösbar"-Marker auf Workflow-Version + Scope-Bindung, analog zur Key-Binding-Tabelle |
| Missbrauch / Flooding | Rate-Limits, `rate_limited`, Allow-/Denylists für `client_id` | Per-Key-Rate-Limiter am Public MCP | Per-`client_id`- und per-Session-Budgets; Deny-by-default für unbekannte `client_id` |
| Mandanten-Isolation | – | Single-Tenant per Design (ADR-0007: „no tenant column") | Keine Lücke *innerhalb* einer Installation; Multi-Tenant-Fork (Roadmap) müsste es neu lösen |
| Vertrauen in `approved_by` | Spec: beweist nur die Behauptung des Agenten | Hash-chained Receipts, Run-Trace | Eine Confirmation sollte als Receipt mit `client_id`, Session, Revision und Zeit persistiert werden — idarias Audit-Substrat ist hier *besser* als die Spec |
| Credentials des Endkunden (mediated sign-in) | Secret-Felder, nie in Logs | Vault (`secrets/`), `secretRedaction.ts` | Mediated Sign-in sollte idaria als Company **nicht** anbieten (nur `direct`/`device`) — Passwörter von Endkunden gehören nicht in die Installation |

Ohne die ersten drei Zeilen ist eine PAP-Company-Implementierung nicht
freigabefähig, unabhängig vom Spec-Stand.

---

## 6. Risiken und Gegenargumente

- **Draft bricht Kompatibilität.** Explizit: „a revision can break compatibility with
  earlier drafts." Alles, was jetzt gebaut wird, ist Wegwerfcode, sofern es nicht
  intern wiederverwendbar ist (siehe 4.2: Revision-Binding ist es).
- **Governance liegt bei Sierra.** Ein Wettbewerber im Agent-Markt (Sierra verkauft
  Customer-Service-Agents) kontrolliert die Spec; keine Foundation, kein öffentlicher
  Issue-Tracker. Ob daraus ein Standard wird, entscheidet sich an OpenAI und Meta,
  nicht an der Spec-Qualität.
- **US-only-Partnerkreis.** Keine EU-Company, keine EU-Bank, keine Aufsicht im Boot.
  Für idarias Kundschaft (DACH-Mittelstand) ist das heute irrelevant — oder die Chance,
  die erste EU-Company-Implementierung zu stellen (siehe 6).
- **Keine Referenzimplementierung, kein Konformitätstest.** Interop-Risiko ist
  vollständig beim Implementierer.
- **Inbound-Erreichbarkeit.** Die Company-Rolle setzt eine öffentlich erreichbare
  HTTPS-Origin voraus — genau das Deployment-Profil, das ADR-0007 als *nicht*
  selbstverständlich einstuft. Für On-Prem-Kunden hinter Firewall ist PAP
  strukturell nicht erreichbar.
- **Trust-Modell der Bestätigung.** Die Spec sagt selbst: eine Confirmation beweist,
  dass *der Agent behauptet*, der Nutzer habe zugestimmt — nicht, dass der Nutzer
  die Terms gesehen hat. Für regulierte Kunden (Versicherung, Bank) wird das
  nicht reichen; die Website-Bestätigung ist „undefined". idarias Receipts
  (hash-chained) wären hier ein Mehrwert, den die Spec nicht hat — Feedback-Thema.
- **Nachfrage.** Kein idaria-Pilot hat heute Endkunden-Agent-Traffic. PAP wird
  relevant, wenn ChatGPT-Nutzer bei einem idaria-Kunden *ankommen* — das ist
  beobachtbar (User-Agent, Bot-Block-Logs), nicht zu schätzen.

---

## 7. Empfehlung

**Jetzt (Phase 0, Aufwand S):**

1. **Nicht bauen.** Draft 0.1 ist einen Tag alt und darf brechen.
2. **Drei Conductor-Backlog-Issues** ableiten, die *ohne* PAP Wert haben — als
   Follow-ups zu #759 (`strictApproval`):
   - **Revision-Binding auf Awaits.** Eine Freigabe gilt für genau die Fassung, die
     der Mensch gesehen hat. Heute überschreibt `recordResponse` per
     `ON CONFLICT (await_id, responder_id) DO UPDATE`, und eine geänderte
     `message`/`terms` hat keinen Zähler. Nötig: `revision` auf dem Await, Antwort
     trägt die Revision, veraltete Antwort → `terms_changed`, Payload-Historie
     statt Überschreiben.
   - **Kanalübergreifendes Operation-Objekt.** Eine ID, die Vorschlag, Freigabe und
     Ergebnis über Web-Chat, Teams und API trägt, inkl. „wiederholter Confirm gibt
     das unveränderte Objekt zurück". Heute sind Await und Folgeschritt zwei Dinge
     ohne gemeinsame Außen-ID.
   - **Extern erfüllte Await.** Ein `Principal.kind`, dessen Antwort nicht von einem
     idaria-Nutzer kommt, sondern über einen authentifizierten Endpoint von außen —
     mit eigener Beweiskraft-Stufe im Receipt. Das ist die Vorbedingung für PAP
     *und* für jede Kunden-/Lieferanten-Freigabe per Link oder API, die ein Kunde
     heute schon fragen könnte.
3. **Wiedervorlage:** bei Draft 0.2 oder am 2027-01-15, je nachdem, was zuerst
   kommt. Prüfkriterien: 1.0-Zeitplan, Beitritt von Anthropic/Google, erste
   EU-Company, Konformitätstest, Referenzimplementierung.
4. *Optional:* Spec-Feedback an Sierra — (a) Receipts als Bestätigungsnachweis,
   (b) Rollen/Quorum für B2B-Konten, (c) AI-Act-Durchreichung. Realistisch: als
   Nicht-Partner ohne US-Bezug wenig Einfluss; nur, wenn Marcel die Sichtbarkeit
   als EU-Stimme will. Nicht als Voraussetzung für irgendetwas.

**Wenn 1.0 erscheint oder ein Pilotkunde mit Endkunden-Agenten rechnet (Phase 1, M):**

4. Company-Discovery + Conversations als Channel-Plugin `idaria-channel-pap`
   (poppy.json, Conversations-Endpoints, Disclosure-Mapping). Setzt Spec 575 voraus.
   `apis[].mcp` zeigt auf den bestehenden Public MCP Server (#542); dessen
   API-Key-Gate bekommt eine zweite Token-Quelle (PAP-Session-Token vom Issuer),
   Binding/Allowlist/Scopes bleiben unverändert.
5. Operations-Extension auf den Conductor (4.2) — Trigger-Event, extern erfüllte
   Await, Projektions-Endpoints. Dazu das Sicherheitsmodell aus Abschnitt 5
   (Provenienz-Label + Screening, „extern auslösbar"-Marker, Per-`client_id`-Budgets)
   — das ist der größere Teil des Aufwands.
6. Resource-Server-Rolle: Session-Tokens eines Issuers prüfen, DPoP, Scopes,
   PAP-Fehlervokabular. Den Issuer stellt der Kunden-IdP (Keycloak kann DPoP und per
   SPI `poppy_domains`; Entra/Okta sind abzuklären).

**Danach (Phase 2, L):**

7. Eigener Authorization Server + Consent-Page — nur, wenn ein Kunde keinen IdP
   hat, der die Issuer-Rolle übernehmen kann. Bis dahin ist das Kunden-IdP-Arbeit,
   kein idaria-Code.

**Nicht jetzt:** die Personal-Agent-Rolle (2.2). Beobachten; der Trigger ist ein
Kunde, der einen PAP-sprechenden Lieferanten nennt.

**Positionierung:** PAP passt in den Satz „idaria macht Agenten dependable enough for
real work" als dritte Richtung — nach *innen* (eigene Agenten, Conductor) und
*seitwärts* (Teams, Slack) nun *von außen* (fremde Personal Agents) — mit derselben
Garantie: Freigabe vor Wirkung, Nachweis danach, KI-Kennzeichnung immer. Das ist
eine Geschichte, die kein US-Partner der Liste erzählen kann, weil keiner
self-hosted ist.

---

## 8. Offene Fragen für Marcel

- Gibt es einen Pilot-/Zielkunden mit Endkunden-Kontakt (B2C), bei dem
  Personal-Agent-Traffic in 12–24 Monaten plausibel ist? Das entscheidet Phase 1.
- Gibt es umgekehrt einen Kunden, dessen *Lieferanten* in der Partnerliste stehen
  (Shopify-Shops, Stripe-Händler, Zendesk-Support)? Das wäre der B2E-Trigger (2.2).
- Sollen die drei Conductor-Issues (Revision-Binding, Operation-Objekt, extern
  erfüllte Await) jetzt ins Backlog, als Follow-up zu #759?
- Spec-Feedback unter byte5-/idaria-Namen (Sichtbarkeit als EU-Stimme) — oder still
  beobachten bis zur Wiedervorlage?
