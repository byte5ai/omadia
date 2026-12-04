# idaria terminology

**Binding for the whole idaria project:** code comments and identifiers of new code, docs,
specs, UI texts, API descriptions, issues, pull requests, plugin manifests and marketing in
`byte5ai/idaria` and every `idaria-*` sister repo use these terms with these meanings.
Where an older text uses a term differently, the older text is wrong and gets corrected.
The German column is the term shown to German-speaking users.

Source: `specs/2042-agents-as-virtual-employees/spec.md` and
`specs/2043-native-facilitators/spec.md`. A change to a definition here changes those specs
in the same pull request, and the other way round.

## The building blocks, for everyone

| Term | German | In one sentence | Examples |
|---|---|---|---|
| **Agent** | Agent | A virtual colleague with a name, a role and a personality. | "Mira, sales" |
| **Archetype** | Archetyp | The job profile of an agent, fixed when it is created and never switched. | standard agent, facilitator |
| **Capability** | Fähigkeit | What an agent is given: access to a system, a tool, or know-how (skill). | Odoo access, Jira, web search, skill "write offers" |
| **Channel** | Kanal | Where people reach agents. | Teams, Slack, Telegram, web chat |
| **Model** | Modell | The AI an agent thinks with. | Claude, GPT, Mistral, Ollama |
| **System module** | Systemmodul | Infrastructure of idaria itself that serves all agents and operators. | Conductor, memory system, idaria Proof, idaria UI |
| **Builder** | Builder | Admin tools for setting things up. | Agent Builder, Plugin Builder |
| **Plugin** | Plugin | Only the delivery form: an installable package from the hub. | `idaria-integration-odoo`, `idaria-channel-teams`, `idaria-llm-mistral` |

In one breath: agents are virtual colleagues; they are given capabilities, people reach
them through channels, a model makes them think; system modules are the infrastructure
behind them; plugins are only the boxes all of this is delivered in. Below the agents runs
the deterministic **management layer**: it routes, enforces permissions and discretion,
schedules and audits, but never answers and never uses a model to pick who answers. There
is no orchestrator agent.

## Actors and roles

| Term | German | Definition | Not to be confused with |
|---|---|---|---|
| **Agent** | Agent (pl. Agenten) | A virtual colleague: one configured entity with its own identity, personality, capabilities, permissions, memory, model policy and channel identities. The only thing that speaks to people in conversations (besides `system` notices). Created by an operator. | Not a plugin, not a tool, not a "bot" (a bot is one channel identity of an agent), not an "assistant" in the sense of one entity serving everyone. |
| **Archetype** | Archetyp | The job profile of an agent (in German product texts explained as "Berufsbild"), fixed when the agent is created; an agent never switches it. `standard` is the built-in archetype; further archetypes come from archetype plugins (today `facilitator`). The archetype defines what an agent of that class inherits, adds and deliberately omits. | Not an agent template (a preset of one agent), not a working mode, not a role ("Mira, sales"). Never "agent type". |
| **Standard agent** | Standard-Agent | An agent of the built-in archetype `standard`, idaria's normal agent: works for people and teams and may pursue their interests. | Not the default agent. |
| **Facilitator** | Facilitator | An agent of the archetype `facilitator`: an impartial moderator of group processes. Serves no particular person, holds no business capabilities and no general memory. | Not a moderation mode of a standard agent, not a capability. |
| **Default agent** | Standard-Ansprechpartner | The agent that answers a message nobody explicitly addressed, configured per human user and channel, per user, per channel or for the instance; any entry can be `off`. | Not a special super-agent, not the standard archetype. Formerly "fallback agent" / "Standard Orchestrator". |
| **Area** | Bereich | A part of the organisation (Sales, Service …) the operator files an agent under, so the workforce reads as an org chart. Optional free text per agent; ordering only, no effect at run time (ADR-0377). | Not a team (see Team), not a role, not a supervisor, grants no rights. Not a `role:` principal of availability (a group of people), not the archetype (the job profile). Agents in an area stay peers. |
| **Team** | Team | The agents an operator groups around one of them, the **lead** ("Leitung"): a named relation lead → **member** ("Mitglied"). An agent may have several leads (the relation is acyclic). Its effects are the org chart, the co-invitation (when a person adds the lead's own bot to a conversation, the direct members are brought along where the platform allows it) and the team consultation: the lead may ask its direct members when a person who may use the lead asks, and the member answers with its own rights (ADR-0384, ADR-0386, ADR-0387). | Not a reporting line and not delegation: the lead cannot instruct a member, speak for it or use its systems. Not availability for addressing a member directly. Not an area (a label on one agent). Not Microsoft Teams, the channel. |
| **Operator** | Administrator | The person who runs an idaria instance and configures agents, plugins, permissions and defaults. | Not byte5 (byte5 maintains the software, the operator runs the instance). |
| **User** | Nutzer | A human who works with agents through a channel. | Not an agent. |
| **Initiator** | Initiator | The person who starts a facilitation in a group. | Not the facilitator's owner; the group owns the process. |
| **Participant**, **stakeholder** | Teilnehmer, Stakeholder | In a facilitation: the people who take part; confirmed recipients outside the process who receive the final protocol and next steps and, where agreed, invitations to follow-up meetings, with no participant or read rights in the running facilitation. A participant has a scope: **home participant** (the facilitation's home conversation, sees the whole facilitation) or **session participant** (only a linked session; sees that session's agenda, posts and summary). | A session participant is not a home participant. |

## Inside an agent

| Term | German | Definition | Not to be confused with |
|---|---|---|---|
| **Identity** | Identität | Display name, avatar, descriptions and instructions of an agent. | |
| **Personality** | Persönlichkeit | The configured way an agent communicates (persona axes, tone, verbosity), within the bounds of its archetype. | "Persona skill" (retired term, see working mode). |
| **Instructions** | Anweisungen | The operator's standing guidance for an agent. | |
| **Working mode** | Arbeitsmodus | A skill an agent selects per turn to shape how it works on a request. Never changes the agent's name, personality or boundaries. | Formerly "persona skill"; it no longer replaces the identity. |
| **Internal helper** | interner Helfer | A run inside one agent's envelope that does part of its work: sub-agent helper, fast lane, model router, mode selection, presentation helper. Has no name towards people; its work is the agent's own. | Not an agent, not a consultation. Formerly "sub-agent" for the configured kind. |
| **Fast lane** | Schnellspur | The agent's internal helper that answers simple data questions without the full model loop, rendering data without a model seeing it. | Formerly "fast path" as a separate answer path. |
| **Envelope** | Rahmen | Everything an agent may use in a turn: its identity, instructions, personality, boundaries, model policy, skills, capability grants and memory scope, capped by the audience's rights. "No more, no less." | |
| **Availability** | Verfügbarkeit | Which users (named people, groups or everyone in the tenant) may use an agent, and in which channels (all or selected). Set by the operator in the Agent Builder, checked by the management layer before every turn. | Not grants (what the agent can do), not reach (which systems), not discretion (what it may tell whom), not the default agent (routing preference), not a channel identity (how it appears). |
| **Reach** | Reichweite | Every connected system an agent can read or write through its grants. Shown on its page. | |
| **Model policy** | Modellrichtlinie | Which models an agent may use, including cheaper ones for internal helpers. | |

## Working together

| Term | German | Definition | Not to be confused with |
|---|---|---|---|
| **Consultation** | Rückfrage | One agent asking another agent, as a colleague, for a contribution. Off by default, configured per agent and per pair; possible only where the asked agent has an identity of its own in the conversation; never gives the asking agent more access than it has itself. Inside a team the assignment permits it and the member uses its own rights (ADR-0387). | Not delegation to a hidden sub-agent. |
| **Contribution** | Beitrag | What a consulted agent answers: unchanged, as that agent's own message under its own identity (ADR 0379). In a facilitation: what a participant contributes (idea, position, vote, commitment …). | |
| **Speaker** | Absender | Who a message is from: an agent, or `system`. Stamped by the management layer, never by a model. | |
| **System notice** | Systemhinweis | A message of the management layer (for example "this agent is not available"), never attributed to an agent. | |
| **Agent discussion** | Agentendiskussion | A visible conversation between agents in a chat, run by the Conductor, authorised like a consultation. | Not a discussion step of a facilitation. |

## Platform

| Term | German | Definition | Not to be confused with |
|---|---|---|---|
| **idaria** | idaria | The team-first agentic OS. | |
| **Instance** | Instanz | One installation of idaria, run by an operator. | |
| **Kernel** | Kern | The core software of idaria (`byte5ai/idaria`), including the management layer and the agent runtime. | |
| **Management layer** | Verwaltungsebene | The deterministic part of the kernel below the agents: routing, identity, permissions, discretion, privacy shield, memory scoping, scheduling, audit, Conductor. Never answers, never uses a model to choose who answers. | Not an agent. Formerly "orchestrator" in the product sense. |
| **Agent runtime** | Agentenlaufzeit | The code that runs one agent's turns. Its package is still named `harness-orchestrator` for historical reasons. | |
| **Orchestrator** | (not used) | **Retired as a product term.** Only a code name of the agent runtime package. Never in UI texts, docs for users or operators, specs or marketing. idaria has no orchestrator agent. | |
| **System module** | Systemmodul | Infrastructure of idaria itself that provides platform functions to all agents and operators: built into the kernel or delivered as a plugin of kind `system-module` (formerly `extension`). For example Conductor, the memory system, idaria Proof, idaria UI, the dev platform, the agent runtime, the verifier, the fast lane. No identity; agents use it through kernel services and their grants. | Not an agent, not a capability; being delivered as a plugin does not make it a capability. |
| **Conductor** | Conductor | The system module for operator-designed processes (workflows with triggers, steps, human steps). | Not the management layer as a whole; not a plugin. |
| **Privacy shield** | Privacy Shield | The kernel component that masks personal and classified data before a model sees it and restores it for permitted readers. | |
| **Harness** | Harness | The kernel's deterministic machinery around models: routing, permissions, guards, budgets, scheduling and emission. Used in code and developer docs; in product texts say management layer. | Not an agent, not a model. |
| **Audience floor** | Leserkreis-Grenze | The rule that an answer may contain only what every human who can read it is allowed to know; enforced by the management layer. | |
| **Model** | Modell | The AI an agent thinks with, chosen by the agent's model policy; delivered by a model plugin. | Not the model context. |
| **Model context** | Modellkontext | The conversation history and inputs a model sees in one agent's turns. | Not a session. |
| **Side channel** | Seitenkanal | The path on which data from a source system reaches people without passing through a model; the agent coordinates and gets a status. | |

## Plugins and capabilities

| Term | German | Definition | Not to be confused with |
|---|---|---|---|
| **Plugin** | Plugin | Only the delivery form: an installable package from the hub. Delivers exactly one of: capabilities, a channel, a model, an archetype, a system module, agent templates; its manifest `kind` says which. Never an actor: no identity, never speaks to people. | Not an agent. "Plugin" says how something is delivered, never what it does. |
| **Capability plugin** | Fähigkeits-Plugin | A plugin that delivers capabilities (kinds `integration`, `tool`, `skill`). Installing it attaches it to no agent. | Formerly "agent plugin"; kind `agent` is retired. |
| **Channel plugin** | Kanal-Plugin | A plugin that delivers a channel (kind `channel`). | |
| **Model plugin** | Modell-Plugin | A plugin that delivers a model, embeddings or transcription (kind `model`, today `extension`, for example `idaria-llm-anthropic`). Only the model gateway calls it. | |
| **Archetype plugin** | Archetyp-Plugin | A plugin that delivers an archetype (kind `archetype`), for example `idaria-agent-facilitator`. The operator then creates agents of that archetype; the kernel runs them under all agent rules. Installing it needs an explicit confirmation. | Not a plugin that is attached to an agent. |
| **Capability** | Fähigkeit | Something an agent may be granted: a tool, an integration scope (read or write), a skill. | |
| **Grant** | Freigabe | The permission that gives one agent one capability (or one consultation). | |
| **Model gateway** | Modell-Gateway | The kernel service through which every model call runs (operations `complete`, `embed`, `transcribe`, `run_loop`); only it calls model plugins, and every call needs an execution context (agent turn, execution scope, inbound processing, operator job or maintenance run). | Not a model plugin. |
| **Execution scope** | Ausführungsfreigabe | A bounded authorization the kernel issues for the actions of an archetype plugin's process (`configuring`, `active`, `closing`, `scheduling`, `follow_up`), each with a deadline, a budget and the targets it may send to. | Not a grant, not an envelope. |
| **Reservation** | Reservierung | The exclusive hold of one running process (a facilitation or an agent discussion) on a conversation; at most one per conversation; released by the process itself, or by the kernel when it ends the process (agent disabled or deleted, archetype plugin removed). | Not a binding; never removes one. |
| **Follow-up permission** | Nachverfolgungsberechtigung | The non-exclusive permission a facilitation keeps after its reservation is released: remind owners of open action items and post status in its home conversation until `ended`. | Not a reservation; another process may hold the conversation meanwhile. |
| **Tool** | Werkzeug | A function an agent can call. | |
| **Integration** | Integration | A connection to a third-party system (ERP, CRM, mail, calendar) with its credentials in the vault; agents never see the secrets. | |
| **Skill** | Skill | Instructions and knowledge an agent can load; delivered by a skill plugin or authored, imported or forked in the instance. A capability, never an actor. | Not an agent, not a plugin by itself. |
| **Agent Builder** | Agent Builder | The admin tool in which an operator creates and configures agents (identity, personality, capabilities, skills, helpers, triggers); a model proposes, the operator decides. | Not an agent. Not the Plugin Builder: it never creates code or plugins. |
| **Plugin Builder** | Plugin Builder | The admin tool in which an operator generates capability plugins as code. | Not an agent. Not the Agent Builder: it never creates agents or personas. Not the Conductor's workflow designer. |
| **Agent template** | Agentenvorlage | A preset of identity, personality and suggested capabilities from which an operator creates an agent of an existing archetype. Never runs itself. | Not an archetype. |
| **MCP server** | MCP-Server | An external tool provider connected through the Model Context Protocol; its tools are capabilities. | |

## Channels and conversations

| Term | German | Definition | Not to be confused with |
|---|---|---|---|
| **Channel** | Kanal | A messaging platform through which people reach agents: Teams, Slack, Discord, Telegram, WhatsApp, iMessage, web chat, the public API. Provided by a channel plugin. Every capability must work through plain text in every channel. | Not a Teams "channel" inside a team (that is a conversation). |
| **Channel identity** | Kanalidentität | The bot or account through which one agent appears in a channel. | |
| **Conversation** | Gespräch | A 1:1 chat, group chat, channel thread or meeting chat. | |
| **Binding** | Zuordnung | A configured link from a whole conversation to one agent. Explicit addressing and a user's selection come before it. | Not a selection. |
| **Selection** | Auswahl | A user's stored choice of an agent for one conversation, made in channels without one identity per agent (for example `/agent Mira`); per user, so people in one group can each keep their own agent. | Not a binding. |
| **Explicit addressing** | direkte Ansprache | Reaching an agent through its own channel identity, a mention, an explicit selection, or the agent slug of an API conversation. | |

## Memory and discretion

| Term | German | Definition | Not to be confused with |
|---|---|---|---|
| **Memory** | Gedächtnis | What an agent keeps across turns, stored in context tiers; recall only where the current context allows it. | Not the process state of an archetype plugin. |
| **Discretion** | Diskretion | The rule that information flows only to recipients who may know it, in the permitted level of detail, across memory, capability calls and agent-to-agent communication. | |
| **Label** | Herkunftskennzeichen | What every piece of information carries about its origin (context, source system, grant, classification); it persists into everything derived from it. | |
| **Audience** | Leserkreis | The humans who can read an answer; their rights cap what any agent may disclose. | |
| **Disclosure level** | Offenlegungsstufe | How much of an information may flow: `full`, `redacted`, `aggregate`, `existence`, `none`. | |

## Proactivity

| Term | German | Definition | Not to be confused with |
|---|---|---|---|
| **Trigger** | Auslöser | What lets an agent act unasked: a **hook** on an event, a one-shot **wakeup** or a short-lived **timer**. Always with a deadline, limits and a budget enforced by the management layer. | Not a heartbeat; idaria has none. |
| **Routine** | Routine | A trigger a user asked an agent to run on a schedule; the user stays its owner. | |
| **Plugin job** | Plugin-Job | Technical maintenance of a plugin (for example a sync). Never calls a generative model; a job that keeps an index current may use embeddings as a maintenance run. | Not a trigger. |
| **Maintenance run** | Wartungslauf | The execution context of a kernel or plugin job that keeps an index current: only embeddings, charged to the instance's maintenance budget, deadline per run, never posts to people. | Not an agent turn. |

## Facilitation

| Term | German | Definition | Not to be confused with |
|---|---|---|---|
| **Facilitation** | Moderation | One moderated process of a facilitator with a group, from preparation to follow-up. | |
| **Session** | Sitzung | An asynchronous phase in the chat or a live meeting within a facilitation. | Not the model context; not a chat session in the UI sense. |
| **Step** | Schritt | One item of the agenda (collect, discuss, cluster, prioritise, decide, assign …). | |
| **Discussion step** | Diskussionsschritt | A step of kind `discuss` in which the participants discuss a topic under moderation. | Not an agent discussion. |
| **Format** | Format | An agenda template for a kind of process (decision, prioritisation, assignment, idea collection, retrospective, alignment). | |
| **Decision method** | Entscheidungsverfahren | How a step decides (ranked vote, single choice, approval, consent, assignment), counted deterministically. | |
| **Session protocol**, **facilitation protocol** | Sitzungsprotokoll, Moderationsprotokoll | The protocol of one session (to its participants and the home participants) and the final protocol of the whole facilitation (to home participants and confirmed stakeholders, only at close or abort). | Stakeholders never receive session protocols. |
| **Result status** | Ergebnisstatus | How a final protocol (session protocol or facilitation protocol) ended: `published` (no confirmation required), `confirmed`, `not confirmed` (with its reason: objection, participants not verifiable, not delivered, stopped) or `aborted`. Always shown with the protocol; it never widens who receives it. | "Final" means the status is set; it does not mean confirmed. Not the delivery status. |
| **Delivery status** | Zustellstatus | Whether a closing document reached its recipients: `delivered` or `not delivered`. | Not the result status. |
| **Definition of done** | Definition of Done | When the facilitation has reached its goal; versioned, changed only by group consent. | |

## Retired terms

| Do not use | Use instead |
|---|---|
| Orchestrator (as a product concept, in UI, docs, specs, marketing) | Agent, or management layer, depending on what is meant |
| Standard Orchestrator, fallback agent | Default agent |
| Sub-agent (towards users) | Internal helper (inside one agent) or agent (if people address it) |
| Persona skill, "answering as X" | Working mode |
| Direct Line | Explicit addressing; consultation |
| Fast path (as a separate answer path) | Fast lane of an agent |
| Plugin of kind `agent`, "agent plugin" for capabilities | Capability plugin; archetype plugin for a new agent class |
| Agent type ("Agent-Typ") | Archetype |
| Manifest kinds `extension`, `provider`, `ui` | `system-module`; `model`; a UI is a part any plugin may bring |
| Heartbeat | Trigger (hook, wakeup, timer) |
