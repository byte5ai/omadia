# Ein Plugin bauen & im Hub veröffentlichen

Diese Anleitung führt von „leeres Verzeichnis" bis „installierbar aus dem Hub".
Ein Plugin ist ein **standalone Package**, das als `.zip` hochgeladen wird — der
Server validiert das Manifest, prüft Peer-Dependencies und registriert es im
Katalog. Der Manifest-`kind` sagt, **was** das Plugin liefert (Spec 2042 §5.10,
ADR-0014); ein Plugin liefert genau eines davon:

| kind | Liefert | `activate()` gibt zurück | Beispiel |
|---|---|---|---|
| `integration` | Capability: Zugang zu einem System (Credentials, Client, Tools) | `{ close }`; Tools per `ctx.tools.register` | `@idaria/integration-odoo` |
| `tool` | Capability: ein Werkzeug (Zod-Tools) | `{ close }`; Tools per `ctx.tools.register` | `@idaria/plugin-web-search` |
| `skill` | Capability: Know-how, auch ohne Code | – (reine Daten möglich) | |
| `channel` | Wo Menschen Agenten erreichen (Transport + Adapter) | **`ChannelHandle` über `activate(ctx, core)`** | `@idaria/channel-whatsapp` |
| `model` | Ein Modell (Text, Embeddings, Transkription); nur der Modell-Gateway ruft es | Provider über `llm_provider:` / `ctx.services.provide` | `idaria-llm-mistral` |
| `archetype` | Ein Agenten-Archetyp (§1) | Prozess-Dienste | `idaria-agent-facilitator` |
| `system-module` | Infrastruktur von idaria selbst | beliebig | `@idaria/verifier` |
| `agent-template` | Vorlagen für Agenten (inaktive Metadaten, §1) | – (reine Daten, kein Code) | |

Kein Plugin ist ein Akteur: keine Persona, kein Speaker, keine eigene Identität.
Ein Manifest mit `persona`/`speaker`/`personality`/`system_prompt`, einem
`prompt_partial`-Skill oder einem `AGENT.md` (außer in einer Agent-Vorlage)
weist der Kern beim Upload ab (`422 package.persona_declared`). Die früheren
Kinds `agent` und `extension` sind **ausgemustert**: Upload, Installation und
Update eines solchen Pakets antworten `422 package.retired_kind` bzw. `422
install.retired_kind`, auch als Update eines Pakets, das unter diesem Kind
installiert ist (seit plugin-api 1.83.0). Bereits installierte Pakete laufen
als Altbestand weiter, bis ihre migrierte Version sie ersetzt: ein
Agent-Plugin wird zu einer Capability plus einem Agenten aus dem Agent
Builder, eine `extension` zu `system-module` oder `model`. Ein Plugin hat
keine Persona und keinen System-Prompt; Persona-Vorlagen liefert es als
`agent_templates:`. Plugins mit den neuen Kinds, `agent_templates:` oder
`side_effects` verlangen den Kern mit plugin-api 1.78.0:
`compat.core: ">=1.78.0 <2.0"`.

> **Quellen der Wahrheit (nicht halluzinieren):**
> - Capability-Plugin (`integration` / `tool`): Referenzen
>   `middleware/packages/agent-reference-maximum/` und
>   `middleware/packages/agent-seo-analyst/`, Boilerplate
>   `middleware/assets/boilerplate/{integration,tool}/`,
>   Package-Contract (10 Punkte) `…/integration/CLAUDE.md`.
> - Channel: SDK-Contract `middleware/packages/harness-channel-sdk/src/`,
>   öffentliches Referenz-Plugin **`byte5ai/idaria-channel-whatsapp`**
>   (Teams/Telegram-Quelle liegt privat). Resolver
>   `middleware/src/channels/dynamicChannelResolver.ts`.
> - Runtime-Contract `middleware/packages/plugin-api/src/pluginContext.ts`
>   (das Package `@idaria/plugin-api`).
> - Manifest-Schema `docs/harness-platform/manifest-schema.v1.yaml`
>   (`channel:`-Block = Section 14).

---

## 0. Voraussetzungen

- Node `>=20` (das Repo pinnt die genaue Version in `.nvmrc` → `nvm use`).
- Zugang zur Admin-UI (lokal `http://localhost:3333`, sonst der Host der eigenen
  idaria-Instanz) für den lokalen Upload.
- Zum **Publishen** auf den Hub: das `HUB_PUBLISH_TOKEN` (Bearer-Token; liegt im
  Vercel-Env des Hub-Projekts bzw. lokal in `hub/.env.local` — **write-only,
  nie im Chat/Log leaken**).
- Wenn dein Plugin eine **Nicht-Host-Dependency** braucht (z.B. ein Channel,
  der `@whiskeysockets/baileys` nutzt): zusätzlich `esbuild` als devDependency
  zum Bundlen (siehe §5).
- Für Plugin-Repos, die `@idaria/*` aus einem Geschwisterverzeichnis beziehen
  (`../odoo-bot/middleware/packages/*`, teils `../_idaria-main/…`): ein gebauter
  Core-Checkout an einem dauerhaften Ort. Die Pakete liegen auf keiner Registry
  (ADR 0158). Anlegen und aktualisieren aus einem Core-Checkout:

  ```bash
  node scripts/plugin-sdk-setup.mjs --link <Verzeichnis mit den Plugin-Checkouts>
  # Repos mit ../_idaria-main: --name _idaria-main (wiederholbar, ersetzt den Default odoo-bot)
  ```

  Das Skript baut nach `~/.idaria/plugin-sdk` (änderbar über
  `IDARIA_PLUGIN_SDK_DIR`) und setzt den Symlink. Nie auf ein Verzeichnis unter
  `/tmp` verlinken: nach einem Neustart ist es leer.

---

## 1. Welchen `kind` baust du?

Bei vagem „Plugin" zuerst klären, was es liefern soll (Tabelle oben):

- **Capability** (`integration`, `tool`, `skill`): Tools, die ein Agent nutzt,
  dem der Operator sie gewährt. Das Ergebnis geht als **Daten** an den
  aufrufenden Agenten, nie als Text an einen Menschen. Installieren hängt das
  Plugin an keinen Agenten (INV-8).
- **`channel`** — User-Surface. Empfängt native Events, übersetzt sie in den
  `IncomingTurn`-Shape, fährt einen Agenten-Turn und rendert die Antwort
  zurück. Ein Kanal darf die Bots mehrerer Agenten transportieren; deren
  Identität gehört dem Kern. **Keine** `capabilities`/`playbook`/`skills`. → §4b.
- **`model`** — hält Modell-Credentials und spricht mit Modell-APIs. Nur
  Modell-Plugins dürfen das (siehe „Modellzugriff und Netz“ unten).
- **`archetype`**, **`system-module`**: Installation verlangt eine
  ausdrückliche Bestätigung, ebenso ein Update, das ein Plugin zum
  System-Modul macht (`becomes_system_module`). Ein System-Modul, das für
  einen bestimmten Agenten arbeitet (etwa der Canvas-Helfer
  `@idaria/ui-orchestrator`), holt dessen Hülle über `agentEnvelope@1`
  (`AGENT_ENVELOPE_SERVICE_NAME`): `resolve(agentId)` liefert den Chat-Agenten
  genau dieses Agenten oder `undefined`, ohne Modell. Andere Kinds bekommen
  den Service nicht. Ein Plugin, das ihn nutzt, deklariert
  `compat.core: ">=1.83.0 <2.0"`.
- **`agent-template`** — nur Vorlagen (siehe unten).

### Was ein Tool tut: `capabilities[].side_effects`

Jedes Tool eines Capability-Plugins deklariert im `capabilities:`-Eintrag
mit seiner `id` (= Tool-Name), was es tut: `read` (liest ein System), `write`
(ändert eines) oder `none` (berührt kein System). Der Kern liest das als
`Plugin.tool_side_effects` (`declaredToolEffect`, `src/plugins/toolSideEffects.ts`).
Schreibzugriffe über ein Plugin-Tool werden gegen die Leserschaft des Ziels
geprüft (Spec 2042 §5.11, Kriterium 17). Ein Tool ohne Deklaration gilt als
`unknown` und wird seit plugin-api 1.83.0 wie `write` gegen alle Labels des
Turns geprüft, nie als `read`; ein Wert außerhalb der drei wird mit Warnung
verworfen. Deklariere deshalb jedes Tool.

```yaml
capabilities:
  - id: "crm_create_note"
    side_effects: "write"     # read | write | none
```

### Personenbezogene Felder eines Tool-Ergebnisses: `piiFields`

Ein Tool, das Personendaten liefert, deklariert die Felder bei der
Registrierung (`ToolRegistrationOptions.piiFields` an `ctx.tools.register`
und `ctx.tools.registerHandler`, plugin-api 1.83.0; Typ `ToolPIIField` aus
`piiAnnotation.ts`). Der Privacy Shield maskiert jede deklarierte Spalte
eines internierten Ergebnisses, egal was sein Classifier oder ein
Nicht-personenbezogen-Eintrag des Operators sagt. Die Deklaration maskiert
nur zusätzlich, sie gibt nie ein Feld frei. Es zählen nur Pfade, die eine
Spalte der Ergebniszeilen nennen: `name`, `[].name`, `<items>[].name`; ein
abschließendes `[N]` (Odoo-many2one `[id, label]`) maskiert die ganze Spalte.
Tiefere Pfade ignoriert der Kern. Kerne vor 1.83.0 lesen die Option nicht;
ein Plugin, das sich auf die Maskierung verlässt, deklariert
`compat.core: ">=1.83.0 <2.0"`.

```ts
ctx.tools.register(spec, handler, {
  piiFields: [{ path: '[].name', idPath: '[].id', type: 'PERSON' }],
});
```

### Agent-Vorlagen: `agent_templates:`

Eine Vorlage ist ein Preset aus Identität, Persönlichkeit und vorgeschlagenen
Capabilities für einen Agenten eines bestehenden Archetyps. Sie ist
**inaktive Metadaten**: sie läuft nicht, gewährt nichts und spricht nie. Erst
der Operator macht im Agent Builder einen Agenten daraus. Ein Paket vom
`kind: agent-template` trägt nur Vorlagen (mindestens eine); Capability- und
Archetyp-Plugins dürfen zusätzlich Vorlagen mitliefern, die sie nutzen.

```yaml
agent_templates:
  - id: "hr-assistant"            # a-z 0-9 -, eindeutig im Paket
    archetype: "standard"         # optional, Default standard
    name: "Hanna"                 # vorgeschlagener Name
    short_description: "HR-Kollegin"        # ≤ 80 Zeichen
    long_description: "Beantwortet Fragen zu Urlaub und Abrechnung."
    instructions: "Du bist die HR-Kollegin des Teams. …"
    language: "de"                # BCP 47, optional
    verbosity: "brief"            # Antwortumfang: tldr | brief | standard | detailed | max
    persona: { axes: { warmth: 80, formality: 40 } }   # wie im Agent Builder
    quality: { sycophancy: "low" }
    capabilities: ["@idaria/integration-odoo"]         # nur Vorschläge
```

Der Kern liest den Block **streng**: ein unbekanntes Feld oder ein Wert über
dem Limit weist das Manifest ab. `channel`-, `model`- und
`system-module`-Pakete dürfen keine Vorlagen tragen. Der Agent Builder liest
die Vorlagen installierter Plugins über `GET /api/v1/admin/agent-templates`
und die Vorbelegung über `GET /api/v1/admin/agent-templates/prefill?plugin=…&template=…`.

### Modellzugriff und Netz

- **Modelle nur über `ctx.llm`.** Der Aufruf läuft im Kontext dessen, der das
  Plugin gerade nutzt: im Turn des aufrufenden Agenten (dessen Modell-Policy,
  Budget und Trace), für ein Archetyp-Plugin nur in einem Execution Scope
  (sonst `LlmScopeRequiredError`). Rohe Modell-Services (`anthropicClient`,
  `llm`, `llmProviderPool`) bekommt kein Plugin außer `model`-Plugins und den
  mitgelieferten System-Modulen des Kerns (`RawModelServiceRefusedError`).
  Ein Modellaufruf außerhalb jedes Ausführungskontexts wird verweigert, etwa
  aus `activate()` oder einem Timer. `embeddingClient` und `transcription`
  sind immer durch den Gateway gebunden. Seit plugin-api 1.83.0 gilt das
  immer; `MODEL_GATEWAY_MODE` gibt es nicht mehr.
- **Netz nur über `ctx.http`** (Allow-List aus `permissions.network.outbound`,
  `$config.*`-Hosts, `web_scanner`-Modi). Der globale `fetch` und `node:http(s)`
  sind für Plugin-Code sandboxed: eine Anfrage, die das Plugin selbst stellt,
  muss von seiner Netzerlaubnis gedeckt sein, und **Modell-Provider-Endpunkte
  sind für jedes Nicht-`model`-Plugin gesperrt**, auch wenn sie in der
  Allow-List stehen. Der Kern verweigert eine solche Anfrage immer
  (`PluginEgressRefusedError`); `PLUGIN_EGRESS_MODE` gibt es nicht mehr. Was
  der Kern verweigert hat: `GET /api/v1/admin/model-gateway`.

---

### `kind: archetype` — ein Archetyp-Plugin

Ein Archetyp-Plugin liefert **einen Agenten-Archetyp** (das Berufsbild eines
Agenten, siehe `docs/terminology.md`). Es wird keinem Agenten angehängt; der
Administrator legt im Agenten-Verzeichnis Agenten dieses Archetyps an. Es
läuft in der Extension-Runtime.

Das Manifest trägt den Deskriptor, den der Kern durchsetzt:

```yaml
identity:
  kind: "archetype"
archetype:
  id: "facilitator"                # klein, a-z 0-9 -, nicht "standard"
  label: { en: "Facilitator", de: "Facilitator" }
  label_plural: { en: "Facilitators", de: "Facilitatoren" }
  description: { en: "…", de: "…" }
  noun: "a facilitator"            # für Ablehnungssätze der API
  omits: [plugin_grant, tool_grant, memory, default_agent, channel_binding,
          persona_skill, fast_path, agent_to_agent, consultation, sub_agent,
          assistance]              # Pflicht, darf leer sein
  omission_reasons: { memory: "…" }
  adds: [conversation_messages, agent_turn, own_identity_send,
         session_capabilities]     # Kern-Dienste nur für Agenten des Archetyps
  requires: [own_channel_identity]
  role_contract: |                 # schließt die Identität jedes Agenten ab
    …
```

- Der Kern liest den Block **streng**: ein unbekannter Eintrag in `omits`,
  `adds` oder `requires` weist das Manifest ab, statt ihn zu überspringen.
- Ein unbekannter `identity.kind` wird beim Ingest abgewiesen (früher wurde er
  stillschweigend zu `agent`).
- Die Installation verlangt eine ausdrückliche Bestätigung; der Dialog zeigt
  genau diese Listen.
- Zwei installierte Plugins für denselben Archetyp: keines wird registriert.
- `compat.core` muss den Kern verlangen, der `archetype` kennt (plugin-api
  ≥ 1.60.0): ein älterer Kern bietet das Plugin aus dem Hub gar nicht an.

## 2. Scaffold aus der Boilerplate (Capability-Plugin)

Wähle `tool` (lokale Logik, kein externes System) oder `integration`
(externes System mit Zugangsdaten). Ein Capability-Plugin hat keine Persona
und keinen System-Prompt; Rolle und Charakter gehören einem Agenten (Agent
Builder), siehe Spec 2042 §5.10 und ADR-0014.

```bash
cp -R middleware/assets/boilerplate/tool \
      middleware/packages/<slug>
cd middleware/packages/<slug>
```

Package-Layout (flach, am Root):

```
<slug>/
├── manifest.yaml         # deklarative Definition (Schema v1), kind integration|tool
├── package.json          # name === manifest.identity.id, "type":"module", "private":true
├── tsconfig.json         # NodeNext, rootDir:"./", outDir:"./dist"
├── types.ts              # lokales PluginContext-Duplikat (KEIN Cross-Import!)
├── plugin.ts             # activate(ctx) → registerToolkit → { close() }
├── registerTools.ts      # jedes Tool → ctx.tools.register
├── toolkit.ts            # Capability → ToolDescriptor[] (Zod-Input + run)
├── client.ts             # externe API (LLM-frei, testbar) — nur integration
├── index.ts              # Barrel
├── assets/               # icon.png etc. (optional)
└── scripts/build-zip.mjs # tsc + stage + zip → out/<id>-<version>.zip
```

> Ein **Channel** wird i.d.R. NICHT aus der Agent-Boilerplate gescaffoldet —
> es gibt (noch) keine Channel-Boilerplate. Nimm `byte5ai/idaria-channel-whatsapp`
> als Vorlage; das Layout steht in §4b.

---

## 3. Manifest ausfüllen (`manifest.yaml`)

Ersetze alle `{{PLATZHALTER}}`. Die **`identity`**-Felder + `compat.core` sind
das, was Hub und Katalog für die Listing-Kachel lesen — der Rest wird beim
Install voll validiert.

```yaml
schema_version: "1"

identity:
  id: "de.byte5.agent.<slug>"      # === package.json "name". byte5-privat: reverse-DNS;
                                   # public OSS: "@idaria/<slug>" (wie @idaria/plugin-office)
  kind: "integration"              # integration | tool | skill | channel | model | archetype
                                   # | system-module | agent-template (agent/extension: Upload abgelehnt)
  domain: "<domain>"               # z.B. coaching, m365.sharepoint, whatsapp — lowercase, dotted
  name: "<Anzeigename>"
  version: "0.1.0"                 # SemVer; === package.json "version"
  description:                     # Sprachkarte (OM-50 / #885). Eine blanke
    en: "<description EN>"         # Zeichenkette wird als ENGLISCH gelesen —
    de: "<Beschreibung DE>"        # deutscher Text dort landet im en-Slot.
  authors:
    - name: "byte5 GmbH"
      email: "info@idaria.ai"
  license: "Proprietary"           # oder MIT (public OSS)
  icon: "./assets/icon.png"        # PNG oder SVG
  categories: ["<kategorie>"]

compat:
  core: ">=1.0 <2.0"
  node: ">=20"

multi_instance: true
privacy_class: "strict"
depends_on: []                     # IDs von Parent-Integrations (Secret-Chain)

setup:
  fields: []                       # Setup-Felder → rendern automatisch im Install-Drawer
  self_test: false

capabilities: []                   # Tools liefert das toolkit; je Capability side_effects (read|write|none) (NICHT für channel)

permissions:
  memory:
    reads: ["session:*", "agent:de.byte5.agent.<slug>:*"]
    writes: ["agent:de.byte5.agent.<slug>:*"]
  network:
    outbound: []                   # erlaubte Hosts (leer = kein ausgehender Netzzugriff)
```

**Regeln, die sonst erst zur Install-/Ingest-Zeit knallen:**
- `package.json` `name`/`version` müssen **exakt** `identity.id`/`identity.version` spiegeln.
- **Shared/Host-Deps via `peerDependencies`** (nicht `dependencies`) — Ingest warnt sonst
  via `peers_missing`. Eigene, nicht-Host-Deps werden gebundelt (siehe **§5**).
- `setup.fields` nur deklarieren, wenn der Parent (`depends_on`) sie **nicht** schon
  hat (sonst silent override).
- `setup.fields[].type`: `string | url | secret | oauth | enum | boolean | integer | host_list`.
  `enum` braucht `enum: [{value,label}]`, `oauth` braucht `provider` + `scopes`.
- `string`/`secret`-Felder können `multiline: true` setzen → Install-Drawer rendert
  eine Textarea (z.B. für PEM-Keys). Ältere Cores ignorieren das Flag (Fallback:
  Wert base64-encoden und im Plugin dekodieren).
- `identity.description` ist eine **Sprachkarte** (`en:` / `de:`), genau wie
  `setup.guide` und `setup.fields[].label`. Eine blanke Zeichenkette bleibt
  erlaubt, wird aber als **englisch** gelesen: deutscher Text an dieser Stelle
  landet im `en`-Slot und erscheint englischsprachigen Nutzern als Beschreibung
  (OM-50 / #885). Der Weg in die Oberfläche: `manifestLoader.adaptManifestV1`
  löst `en` nach `Plugin.description` auf (Suche, Hub, ältere Konsumenten) und
  hängt die vollständige Karte als `description_localized` an, `routes/store.ts`
  gibt sie weiter, und `PluginCard` bzw. `store/[id]` wählen daraus mit
  `pickLocalized` die Sprache des Nutzers. Fallback-Kette:
  angeforderte Sprache → `en` → `de` → erster vorhandener Eintrag.
  Für die deutschen Texte gelten die Copy-Regeln des Projekts: keine Gedankenstriche,
  kein KI-Vokabular, ganze Sätze für Fachanwender statt Entwickler-Jargon.
  `middleware/test/manifestDescriptionLocalized.test.ts` hält das für alle
  mitgelieferten Plugins fest.

---

## 4a. Implementieren — Capability-Plugin (`tool`, `integration`, `skill`)

- **`activate(ctx)`** registriert jedes Tool mit
  `ctx.tools.register(spec, handler, options?)` und gibt `{ close() }` zurück;
  `close()` ruft die Dispose-Funktionen der Registrierungen auf
  (Boilerplate: `registerTools.ts`).
- Der Kern bietet die Tools den Agenten an, denen der Operator das Plugin
  freigegeben hat; der aufrufende Agent entscheidet, wann er sie nutzt. Kein
  eigener LLM-Client, keine eigene Tool-Loop, kein Sub-Agent: die Laufzeit für
  Plugins vom Kind `agent` (`query_<slug>`-Tools) gibt es nicht mehr (S3c). Ein
  noch installiertes `agent`-Plugin startet nicht und steht auf `errored` mit
  dem Code `kind_retired`.
- Der Handler gibt Text zurück — oder `{ output, postcondition?, limitSignal?,
  structured? }` (`NativeToolResult`, siehe unten).
- PII-Spalten des Ergebnisses deklarierst du mit `piiFields` in den Optionen von
  `ctx.tools.register`; die Privacy Shield maskiert sie immer.
- Secrets/Config nur über `ctx`:
  `await ctx.secrets.get(k)` / `.require(k)` (async), `ctx.config.get<T>(k)` (sync).
- Kein System-Prompt, kein `AGENT.md`, keine `prompt_partial`-Skills: was ein
  Agent über das Plugin wissen muss, steht in den Tool-Beschreibungen und im
  `playbook:`.

Details + Zod-Support-Matrix + Lifecycle-Budgets (`activate` ≤10s, `close` ≤5s):
die 10 Punkte in `middleware/assets/boilerplate/integration/CLAUDE.md`.
Kanonische Vorlage: `middleware/packages/agent-seo-analyst/`.

```bash
npm install
npm run lint:fix && npm run typecheck   # nicht bauen — nur prüfen
```

---

## 4b. Implementieren — Channel

Ein Channel ist ein **Plattform-Adapter**: er hält Transport (WebSocket /
Webhook / Long-Poll) offen, übersetzt native Events in `IncomingTurn`, fährt den
Orchestrator-Turn und rendert die Antwort zurück. Quelle: `@idaria/channel-sdk`
(`middleware/packages/harness-channel-sdk/src/`). Öffentliche Referenz:
**`byte5ai/idaria-channel-whatsapp`**.

**Export-Contract (≠ agent!).** Der Kernel-Resolver
(`middleware/src/channels/dynamicChannelResolver.ts` → `pickChannelPlugin`)
importiert `dist/plugin.js` und akzeptiert drei Export-Shapes, in dieser
Priorität:

1. **`export async function activate(ctx, core)`** — bare function. ← **bevorzugt**
2. `export default { activate(ctx, core) {…} }` — Default-Objekt mit Methode.
3. `export default <ChannelPlugin-Instanz>`.

Es gibt **keinen** Konstruktor mit Deps — alles kommt über `ctx` (PluginContext)
und `core` (CoreApi):

```ts
import {
  getChatAgent,                 // SDK-Helper: löst den Orchestrator auf
  isNoReply,
  type CoreApi, type ChannelHandle, type IncomingTurn,
} from '@idaria/channel-sdk';
import type { PluginContext } from '@idaria/plugin-api';

export async function activate(ctx: PluginContext, core: CoreApi): Promise<ChannelHandle> {
  // 1. Transport öffnen (NICHT awaiten bis "verbunden" — activate-Budget = 10s).
  // 2. Auf inbound Events: IncomingTurn bauen → Turn fahren → rendern → zurücksenden.
  // 3. Optionale Admin-/Status-UI via ctx.routes.register (siehe unten).
  return { async close() { /* Sockets/Timer freigeben (≤5s) */ } };
}
```

**Einen Turn fahren — zwei Wege:**

```ts
// (a) Gefaltete Antwort (ein await, kein Event-Loop) — am einfachsten:
const agent = getChatAgent(ctx);              // ← SDK-Helper, Typ ChatAgent | undefined
if (!agent) throw new Error('orchestrator unavailable');
const answer = await agent.chat({ userMessage: turn.text, sessionScope, userId });
// answer: SemanticAnswer { text, interactive?, attachments?, followUps?, disclaimer? }

// (b) Live-Event-Stream (für Channels mit Tipp-/Tool-Trace-Anzeige):
for await (const ev of core.handleTurnStream(turn)) { /* ev: ChatStreamEvent */ }
```

> `core.handleTurnStream(turn)` ist seit der Orchestrator-Verkabelung **real**
> an den aktiven `chatAgent` gebunden (`middleware/src/index.ts` →
> `orchestratorDispatcher`). Vorher war der Dispatcher ein Stub, der Turns
> still verschluckte (Log `stub dispatcher: turn ignored`) — wer darüber fuhr,
> bekam keine Antwort. Für simple Frage→Antwort genügt
> `getChatAgent(ctx).chat(...)` (gibt direkt eine `SemanticAnswer`).

**`core` (CoreApi)** — was der Channel sonst auf dem Kernel aufruft:
- `handleTurnStream(turn): AsyncIterable<ChatStreamEvent>` (siehe oben),
- `registerRoute` / `registerRouter` — channel-scoped Express-Routen (auto-503 bei deactivate),
- `resolveIdentity(ref)`, `log(level, msg, ctx?)`.
- optional, per `typeof core.x === 'function'` prüfen: u. a. `registerWebSocket`,
  `registerRosterProvider`, `registerTargetedSendProvider`, und
  `readAttachment(url)` — liest die Bytes eines ausgehenden Anhangs in-process
  (für Plattformen, die die URL nicht erreichen; ADR-0222). Bei
  `not_kernel_attachment` die URL nehmen; scheitert beides, dem Nutzer eine
  sichtbare „Datei konnte nicht zugestellt werden“-Notiz senden.

**Inbound → Turn.** `IncomingTurn = { channelId, conversationId, userRef:{ kind,
id, displayName? }, text, attachments?, metadata?, rawEvent? }`. `userRef.kind`
ist ein geschlossener Union — WhatsApp = `'whatsapp-phone'`, Telegram =
`'telegram-chat'`, Teams = `'teams-aad'`, Slack/Discord/`custom`. `isNoReply()`
filtert die `NO_REPLY`-Sentinel; `SemanticAnswer` rendert der Channel native.

**Manifest-Besonderheiten (channel).** Keine `capabilities`/`playbook`/`skills`.
Dafür der `channel:`-Block (Schema Section 14):

```yaml
identity:
  kind: "channel"
lifecycle:
  entry: "dist/plugin.js"          # exportiert activate(ctx, core)
admin_ui_path: "/api/<slug>/admin/index.html"   # Top-Level → web-ui rendert iframe
channel:
  transport:
    kind: "websocket"              # webhook | websocket | long-poll
    routes: []                     # nur für kind=webhook nötig
  capabilities: ["text", "typing_indicator"]   # text|attachments|interactive_cards|user_sso|…
  adapters: ["text", "markdown"]   # text|markdown|adaptive_card|telegram_keyboard|…
```

**Admin-UI / Auth-Surface (z.B. QR-Code).** Express-Router mit
`ctx.routes.register('/api/<slug>/admin', router)` mounten (static `index.html`
+ JSON-API), im Manifest `admin_ui_path` auf `…/index.html` zeigen → web-ui
rendert automatisch ein `<iframe src="/bot-api{admin_ui_path}">` auf der
Store-Detail-Page. Harte Regeln (siehe
`middleware/assets/boilerplate/integration/assets/admin-ui/CLAUDE.md`):
`fetch()` **relativ** (`api/status`), jede Antwort `{ ok, … }`, Stylesheet
`/bot-api/_harness/admin-ui.css`, nur `var(--*)`-Tokens, keine externen Scripts/Fonts.

**WhatsApp/Baileys-Lehren (aus `channel-whatsapp`, falls relevant):**
- Auth-State über `ctx.memory` persistieren (überlebt Restart) →
  `permissions.memory.{reads,writes}` deklarieren.
- WhatsApp adressiert Chats teils per **LID** (`…@lid`), nicht per Telefonnummer.
  Self-Chat-Erkennung gegen `sock.user.lid` (eigene LID) UND die PN matchen.
  Allowlist gegen `senderPn`/`participantPn` (nicht die LID-Ziffern).
- `fromMe:true`-Nachrichten NICHT pauschal droppen (sonst antwortet ein
  same-account-Bot nie im Self-Chat) — nur die eigenen Replies via Sent-ID-Set
  ausschließen, um Loops zu vermeiden.

---

## 5. Dependencies & Bundling — die wichtigste Falle

**Der Host installiert KEINE Plugin-Dependencies.** Ein hochgeladenes Package
wird unter `<packagesDir>/<id>/<version>/` entpackt (kein `npm install`,
`middleware/src/plugins/packageUploadService.ts`) und zur Laufzeit per
dynamischem `import()` **in-process** geladen. Bare Specifier (`import x from
'foo'`) werden gegen das **Host-`node_modules`** aufgelöst — ein Symlink
`<packagesDir>/node_modules → <host>/node_modules`
(`uploadedPackageStore.ensureHostNodeModulesLink`) bridged das.

Folge — **zwei disjunkte Klassen von Deps:**

| Klasse | Wohin in `package.json` | Beim Build |
|---|---|---|
| **Host-bereitgestellt** (`@idaria/*`, `express`, `zod`, …) | `peerDependencies` | `external` lassen (NICHT bundeln) |
| **Eigene, nicht-Host** (`@whiskeysockets/baileys`, `qrcode`, …) | `dependencies` | **in `dist/` bundeln** |

Ein Plugin, das eine Dep importiert, die der Host **nicht** schon hat, crasht
zur Laufzeit mit `Cannot find package 'X'` — **`tsc` allein reicht dann nicht**,
weil `tsc` nur transpiliert, nicht bündelt. Lösung: ein `esbuild`-Bundle-Step im
Build (siehe `idaria-channel-whatsapp/scripts/build-zip.mjs`):

```js
import { build } from 'esbuild';
await build({
  entryPoints: ['src/plugin.ts'],
  outfile: 'dist/plugin.js',
  bundle: true, platform: 'node', format: 'esm', target: 'node20',
  // Host-Peers NICHT inlinen; alles andere (Baileys, qrcode, …) wird gebundelt:
  external: ['@idaria/channel-sdk', '@idaria/plugin-api', 'express'],
  // ESM-Banner, damit gebundelter CJS-Code require/__dirname hat:
  banner: { js: "import{createRequire}from'node:module';const require=createRequire(import.meta.url);" },
});
```

Hinweise:
- **Type-only Imports** (`import type { … }`) verschwinden im Bundle von selbst —
  `@idaria/plugin-api` taucht z.B. gar nicht als Runtime-Import auf, wenn nur Typen
  daraus genutzt werden.
- `typecheck` läuft separat (`tsc --noEmit`). Für ein standalone-Repo, das nicht
  neben dem Core-Checkout liegt, die `@idaria/*`-Typen via `tsconfig.paths` auf die
  gebauten `.d.ts` mappen (siehe channel-whatsapp `tsconfig.json`).
- Peer-`@idaria/*` sind nicht auf npm → `npm install` mit
  `legacy-peer-deps=true` (`.npmrc`), sonst 404 beim Peer-Auto-Install.

---

## 6. ZIP bauen

```bash
node scripts/build-zip.mjs
# agent (tsc):     ▶ tsc … ✓ built out/de.byte5.agent.<slug>-0.1.0.zip
# channel (esbuild): ▶ esbuild bundle … ✓ built out/idaria-channel-whatsapp-0.1.0.zip
```

Das Script: kompiliert/bundelt nach `dist/`, kopiert Runtime-Artefakte
(`manifest.yaml`, `package.json`, `README.md`, `dist/`, `skills/`, `assets/`,
`LICENSE`) nach `out/<id>-<version>-package/`, verifiziert dass der `dist/`-Entry
existiert, und zippt nach `out/<id>-<version>.zip`. **Im ZIP sind nur
Runtime-Artefakte** — keine `*.ts`-Quellen außerhalb `dist/`, kein
`node_modules`, kein `.env`. Der `safeName` strippt `@` und ersetzt `/` durch `-`
(`@idaria/channel-whatsapp` → `idaria-channel-whatsapp`).

Extension-Allowlist im Host-Extractor: `.yaml .md .json .js .mjs .cjs .map .png
.svg .jpg .txt` + `LICENSE / README / NOTICE`. Ein gebundeltes `dist/plugin.js`
(auch mehrere MB) ist nur eine `.js`-Datei — passt.

---

## 7. Lokal installieren (Smoke-Test vor dem Publish)

In der Admin-UI: **Store → Tab „Lokal" → Upload-Dropzone** → `out/<id>-<version>.zip`
hineinziehen. Der Server validiert das Manifest und registriert das Package im
Katalog; es erscheint als **Verfügbar** im Lokal-Tab. Ein Klick auf die Kachel →
Detailseite → **Jetzt installieren** (Setup-Felder rendern automatisch aus
`setup.fields`; bei Channels öffnet sich nach Install die Admin-UI/QR-Sektion).

Äquivalent per Admin-API (alle JWT-gated):
`POST /api/v1/install/plugins/:id` → `POST /api/v1/install/jobs/:id/configure`.

---

## 8. Auf den Hub veröffentlichen (Deployment)

Der Hub (Registry `registry.idaria.ai`, Katalog im Browser unter `hub.idaria.ai`) ist eine **dumme Registry**: ein Publish schreibt nur
Artefakt + `index.json` um, **kein Redeploy**. Der nächste Index-Read enthält das
Plugin. Versionen sind **immutable**. Contract: `hub/app/api/publish/route.ts`
(Service-Seite) ↔ `middleware/src/plugins/registryClient.ts` (Core-Konsum).

**Schritt für Schritt:**

```bash
# 1. Token bereitstellen — NICHT echoen. Aus dem Hub-Env lesen:
export HUB_PUBLISH_TOKEN="$(grep -E '^HUB_PUBLISH_TOKEN=' hub/.env.local | cut -d= -f2-)"
export HUB=https://registry.idaria.ai
export ZIP=out/idaria-channel-whatsapp-0.1.0.zip

# 2. Publish (multipart):
curl -sS -X POST "$HUB/api/publish" \
  -H "Authorization: Bearer $HUB_PUBLISH_TOKEN" \
  -F "file=@${ZIP}"
# → 201 { "ok": true, "id": "@idaria/channel-whatsapp", "kind": "channel",
#         "storage": "blob", "version": { "version": "0.1.0", "sha256": "…", … } }

# 3. Verifizieren, dass der Index das Plugin trägt:
curl -sS "$HUB/registry/index.json" | jq '.plugins[].id'
```

- **Auth:** `Authorization: Bearer <HUB_PUBLISH_TOKEN>` (timing-safe geprüft).
  Fehlt/falsch → **401 `publish.unauthorized`**; Hub ohne Token konfiguriert →
  **503 `publish.disabled`**.
- **Body:** multipart `file=<zip>` **oder** roher `Content-Type: application/zip`.
- **Max 50 MiB** (= Core's Artefakt-Cap) → sonst **413 `publish.too_large`**.
- **Immutable:** Re-publish derselben `(id, version)` → **409
  `publish.version_exists`**. Zum Überschreiben (nur dev): `?overwrite=true`.
  Sonst: Version in `manifest.yaml` **+** `package.json` bumpen, neu bauen, neu
  publishen.
- Der Hub extrahiert `manifest.yaml` + `package.json`, validiert leicht
  (`schema_version: "1"`, `identity.*`, gültiger `kind`), rechnet sha256 über die
  **exakten** Upload-Bytes und legt/aktualisiert den Index-Eintrag.

> **Prod-Token (CI/headless):** der echte `HUB_PUBLISH_TOKEN` liegt im
> Vercel-Env des `idaria-hub`-Projekts (das `hub/.env.local` enthält nur den
> **lokalen** Dev-Token für `localhost:3100`). Ziehen via
> `cd hub && vercel env pull <tmp> --environment=production --yes`, Wert
> rausgreifen, danach Tmp-File löschen — nie echoen.

Artefakt-URL (host-gepinnt, wird beim Read auf `HUB_PUBLIC_URL` umgeschrieben):
`$HUB/registry/<id>/<version>/plugin.zip`.

### In-tree-Pakete (`plugin-office`, `plugin-web-search`)

Zwei Pakete unter `middleware/packages/` werden zusätzlich auf den Hub
publiziert: `@idaria/plugin-office` und `@idaria/plugin-web-search`. Ihr ZIP
entsteht **ausschließlich** über das gemeinsame, geguardete Script
`middleware/scripts/build-plugin-zip.mjs` — nie per Hand gezippt. Hintergrund
(#1075): office 0.1.2 wurde aus einem nie committeten Working-Tree publiziert,
der Hub trug danach einen Setup-Guide, den das Repo nicht hatte.

```bash
cd middleware
npm ci && npm run build                     # Peers (plugin-api, …) brauchen dist/
npm run package -w @idaria/plugin-office    # → <repo>/out/idaria-plugin-office-<version>.zip
npm run package -w @idaria/plugin-web-search
```

Das Script bricht hart ab, wenn `manifest.yaml` `identity.version`/`identity.id`
nicht mit `package.json` `version`/`name` übereinstimmt, wenn unter dem
Paketordner **irgendetwas** uncommitted oder untracked ist — auch gitignorierte
Dateien außer Build-Output (`dist/`, `node_modules/`, `*.tsbuildinfo`), denn die
Root-`.gitignore` ignoriert `tmp/`, `build/`, `logs/` überall und `tsc` würde
`src/tmp/*.ts` trotzdem kompilieren —, wenn `HEAD` auf keinem Remote-Tracking-Ref
liegt (Dry-Run nur mit `--allow-unpushed-commit`, Ausgabe dann als
„NOT PUBLISHABLE" markiert), wenn nach dem frischen Build (`dist/` +
`*.tsbuildinfo` gelöscht, dann `npm run build`) `lifecycle.entry` fehlt oder
nicht im Archiv landet, oder wenn unter `dist/` ein Symlink liegt. Das ZIP ist
flach (`manifest.yaml`, `package.json`, `dist/`) und byte-reproduzierbar; die
Ausgabe nennt Commit-SHA und sha256.
`middleware/test/pluginPackageVersions.test.ts` hält Manifest, `package.json`
und den Lockfile-Workspace-Eintrag jedes Pakets mit `manifest.yaml` im CI
synchron.

Vor dem Publish:

1. `latest_version` aus `$HUB/registry/index.json` lesen — nur eine **höhere**
   Version publizieren. Eine höhere Nummer beweist keinen neueren Inhalt: bei
   Zweifel das Live-ZIP herunterladen und gegen den Build diffen.
2. Vom Merge-Commit auf `main` bauen, nicht von einem Feature-Branch.
3. **Ein** Plugin nach dem anderen publizieren, **nie** `?overwrite=true`, danach
   `index.json` pollen (die Blob-Liste ist eventually consistent).

> **Bundled-IDs:** Beide IDs sind auf einem Standard-Kernel mitgeliefert. Ein
> Hub-Install derselben ID läuft durch `PackageUploadService.ingest` und wird
> dort mit `package.id_conflict_bundled` abgelehnt (#789), außer die Middleware
> läuft mit `PLUGIN_ALLOW_BUNDLED_ID_OVERRIDE=1`. Das ZIP ist außerdem nicht
> eigenständig lauffähig: office bündelt seine Runtime-`dependencies` (`docx`,
> `exceljs`, `jszip`) nicht, sie müssen im Host-`node_modules` liegen.
>
> **Toter Update-Badge:** Die Update-Erkennung im Store (`routes/store.ts`,
> Detailseite und `enrichWithRegistry`) vergleicht die Hub-`latest_version` mit
> der gespeicherten `installed_version` und nimmt Bundled-IDs nicht aus. Jede
> höhere Hub-Version zeigt auf Kernels mit älterer `installed_version` also
> „Update verfügbar", der Klick endet in 422 `package.id_conflict_bundled`.
> Für office besteht das schon (Hub 0.1.2 > installiert 0.1.1); ein Publish von
> web-search 0.2.0 erzeugt es für web-search neu. Vor diesem Publish die
> Update-Erkennung für Bundled-IDs abschalten oder den Badge bewusst in Kauf
> nehmen.

---

## 9. Im Hub-Tab erscheinen lassen

In der Admin-UI ist die Default-Registry `registry.idaria.ai` bereits geseedet
(verwalten unter **Admin → Registries**). **Store → Tab „Hub"** zieht
`index.json` und zeigt dein Plugin als **Verfügbar** mit dem Badge
`Hub · <registry>`. „Jetzt installieren" lädt das ZIP, prüft sha256, ingestet es
lokal und startet dann den normalen Install-Job.

**Zwei harte Constraints** (aus dem Core-Client — sonst schlägt der Install fehl):
1. Die ZIP-Route **streamt** das Artefakt (kein 302-Redirect) — der Client
   fetcht mit `redirect: 'error'`.
2. Der `download_url`-Host muss == registrierter Registry-Host sein
   (**Host-Pinning**) — nie eine Blob-/`*.vercel.app`-URL.

---

## 10. Troubleshooting

| Symptom | Ursache / Fix |
|---|---|
| Channel aktiviert nicht / `activate is not a function` | Falscher Export-Shape. `dist/plugin.js` muss `export async function activate(ctx, core)` (oder `export default {activate}`) liefern — siehe §4b. |
| Channel ackt Nachrichten, antwortet aber nie | Turn wird ins Leere gefahren. Über `getChatAgent(ctx).chat(...)` ODER `core.handleTurnStream(turn)` fahren (beides an den aktiven Orchestrator gebunden) — und sicherstellen, dass das Orchestrator-Plugin aktiv ist (`anthropic_api_key` gesetzt). |
| Plugin crasht zur Laufzeit mit `Cannot find package 'X'` | `X` ist nicht im Host-`node_modules` und wurde nicht gebundelt. Entweder `X` in `dist/` bundeln (esbuild, §5) oder — wenn host-bereitgestellt — als `peerDependencies` deklarieren. |
| Ingest warnt `peers_missing` | Eine deklarierte Peer-Dep fehlt im Host. Host-Dep ergänzen, oder (für eigene Deps) auf `dependencies` + Bundle umstellen. |
| `npm install` schlägt mit 404 auf `@idaria/*` fehl | Peers sind privat/nicht-npm. `.npmrc` mit `legacy-peer-deps=true`; `@idaria/*`-Typen via `tsconfig.paths` resolven. |
| Plugin taucht nicht im **Hub**-Tab auf, obwohl publiziert | Eine **lokale** Kopie gleicher `id` ist installiert → Merge bevorzugt lokal (local-wins). Built-ins (z.B. `@idaria/plugin-office`) sind deshalb nie im Hub-Tab — zum Test ein Nicht-Built-in publishen. Ein Hub-Install einer Built-in-ID scheitert mit `package.id_conflict_bundled` (#789, Override nur via `PLUGIN_ALLOW_BUNDLED_ID_OVERRIDE=1`), siehe §8 „In-tree-Pakete". |
| `409 publish.version_exists` | Version existiert (immutable). Version bumpen oder `?overwrite=true` (dev). |
| `401 publish.unauthorized` / `503 publish.disabled` | `HUB_PUBLISH_TOKEN` falsch/fehlt bzw. im Hub-Env nicht gesetzt. |
| Admin-UI/QR lädt nicht im Store-iframe | `fetch()` war absolut statt relativ, oder Response ohne `{ ok }`, oder `admin_ui_path` zeigt nicht auf `…/index.html`. Siehe §4b + admin-ui CLAUDE.md. |
| Install scheitert mit `install.missing_capability` | `requires:` im Manifest hat keinen aktiven Provider → der Install-Wizard zeigt die zu installierende Chain. |

---

## Referenzen

- Package-Contract Capability-Plugin (10 Punkte): `middleware/assets/boilerplate/integration/CLAUDE.md`
- Admin-UI-Constraints: `middleware/assets/boilerplate/integration/assets/admin-ui/CLAUDE.md`
- Kanonischer Agent: `middleware/packages/agent-seo-analyst/`
- Channel-SDK: `middleware/packages/harness-channel-sdk/src/` (`@idaria/channel-sdk`) — inkl. `getChatAgent(ctx)`
- API-Key-Auth (server-to-server Bearer statt Session-Cookie): `middleware/packages/harness-api-key-auth/src/` (`@idaria/api-key-auth`) — `requireApiKey(...)` als mountbare Express-Middleware, inkl. Key-Store, Scopes, Rate-Limit, Audit-Log
- Öffentliches Channel-Referenz-Plugin: `byte5ai/idaria-channel-whatsapp`
- Runtime-Contract: `middleware/packages/plugin-api/src/pluginContext.ts` (`@idaria/plugin-api`)
- Manifest-Schema (inkl. `channel:`-Block §14): `docs/harness-platform/manifest-schema.v1.yaml`
- Channel-Resolver (Export-Shapes): `middleware/src/channels/dynamicChannelResolver.ts`
- Turn-Dispatcher (CoreApi → Orchestrator): `middleware/src/channels/coreApi.ts` + `middleware/src/index.ts`
- Dep-Resolution / Symlink-Bridge: `middleware/src/plugins/{packageUploadService,uploadedPackageStore}.ts`
- Hub-Publish-Route (Service): `hub/app/api/publish/route.ts`
