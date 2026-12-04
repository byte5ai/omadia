/**
 * Spec 2042 §5.4 / ADR-0018 (#2047) — the consultation broker: the kernel side
 * of the harness tool `consult(agent, request)`.
 *
 * Consulting adds a colleague's skill and judgement, never access. On every
 * call, fresh from the database:
 *  1. both agents exist, neither archetype omits consultation (facilitators);
 *  2. A's `may_consult`, B's `consultable`, the directed grant A→B, its
 *     channel scope, and B's own identity in A's conversation (ADR-0379:
 *     without one there is no consultation);
 *  3. the audience floor is active for A's turn;
 *  4. the per-turn and per-day budgets (the day budget atomically with the
 *     call ledger), depth 1.
 * Then B runs its ordinary turn inside the consultation scope: tools only from
 * `grant.allowed_capabilities ∩ B's grants ∩ A's grants`, memory only when
 * `discreet` (and then bounded by A's audience), nothing written, no further
 * consultation, a timeout. A's request is checked first: B starts with A's
 * labels and receives them only when B's grants and the room cover them.
 * B's output is checked by the discretion rule for A and A's audience and
 * capped by the grant's disclosure levels (§5.11); a contribution capped at
 * `none` is regenerated from permitted context only (no memory, no tools),
 * so the visible answer cannot tell "withheld" from "does not exist".
 * What passed goes out as B's own message (`contributionDelivery.ts`); the
 * agent egress rule it passed is at least as strict as the people egress of
 * that room (same readers, and no classification at all).
 *
 * ADR-0387 — inside a team (A leads B directly, and a person who may use A
 * asks) the team assignment is the permission: no switch and no grant row is
 * needed, B's own availability is not asked, B uses its own grants, and A's
 * model reads B's answer in B's masked wording. Everything else above holds.
 *
 * Cost: B's model calls are recorded under B's own turn id; the call ledger
 * links it to A's turn.
 */

import { randomUUID } from 'node:crypto';

import type { AgentSpeaker, Contribution } from '@idaria/plugin-api';
import { withoutFoldedAiDisclosure, type ChatTurnInput, type SemanticAnswer, type TurnOrigin } from '@idaria/channel-sdk';
import {
  archetypeOmits,
  audienceRoomFor,
  checkFlow,
  currentConsultation,
  currentLiveTurnId,
  currentRoutedSender,
  decideDisclosure,
  existenceText,
  labelSummary,
  runAsConsultation,
  speakerFor,
  turnContext,
  unionLabels,
  violationSummary,
  type ConsultOutcome,
  type ConsultRefusalReason,
  type ConsultRequest,
  type ConsultTarget,
  type ContributionModelView,
  type ConsultationPort,
  type ConsultationRunScope,
  type DiscretionAuditEntry,
  type LabelSet,
  type RoutedSender,
  today,
} from '@idaria/orchestrator';

import type {
  ActiveConsultationPair,
  ConsultationGrant,
  ConsultationStore,
} from './consultationStore.js';
import { teamConsultationBlock } from './teamConsultationStanding.js';
import { COLLEAGUE_HIDDEN_MESSAGE, notConnectedMessage, type ColleagueIdentity, type ContributionDelivery } from './contributionDelivery.js';

/** What the broker needs of a registry entry (structural, for tests). */
export interface ConsultRegistryEntry {
  readonly agent: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly status?: string;
    readonly archetype?: string;
    readonly identityName?: string | null;
    readonly identityShortDescription?: string | null;
    readonly identityLanguage?: string | null;
    readonly avatarEtag?: string | null;
  };
  readonly plugins: ReadonlyArray<{ readonly pluginId: string; readonly enabled: boolean }>;
  readonly built: {
    readonly bundle: { readonly agent: { chat(input: ChatTurnInput): Promise<SemanticAnswer> } };
  };
}

export interface ConsultRegistry {
  get(slug: string): ConsultRegistryEntry | undefined;
  /** ADR-0366 — the instance default agent, which holds only the base modules. */
  instanceDefaultSlug?(): string | undefined;
}

/**
 * ADR-0387 — may a lead's model read what a member of its team answered, in
 * the member's masked wording? The one place this default lives. `false`: the
 * person still gets the member's message, the lead learns only that it was
 * delivered.
 */
export const LEAD_READS_MEMBER_ANSWER = true;

export type ConsultationBrokerStore = Pick<
  ConsultationStore,
  'getSwitches' | 'getGrant' | 'startCall' | 'finishCall' | 'listActivePairs'
>;

export interface ConsultationBrokerDeps {
  readonly store: ConsultationBrokerStore;
  readonly getRegistry: () => ConsultRegistry | undefined;
  /** ADR-0379 — where B speaks for itself. `undefined` (not wired yet) = nowhere. */
  readonly getDelivery: () => ContributionDelivery | undefined;
  /**
   * May this sender address the agent (its availability)? With a routed
   * sender, B is offered and consulted only when this holds (ADR-0382); it
   * also decides what a refusal tells. Absent = no.
   */
  readonly isAvailableTo?: (agentId: string, sender: RoutedSender) => boolean;
  /**
   * ADR-0389 item 6 — was the agent given to this sender in the room the
   * turn was routed in (`sender.room`), by a giver who may still use it?
   * Asked only with a room; counts wherever the broker asks whether a person
   * may use an agent: the sender, and every person on a shared room's
   * roster. Absent = nobody has room access.
   */
  readonly hasRoomAccess?: (agentId: string, sender: RoutedSender) => boolean;
  /**
   * ADR-0387 — does `leadAgentId` lead `memberAgentId` directly (one edge of
   * the org chart, this direction)? Read fresh on every call. Absent, `false`
   * or a failed lookup = no team: ADR-0018 and ADR-0382 apply unchanged.
   */
  readonly leadsMember?: (leadAgentId: string, memberAgentId: string) => Promise<boolean>;
  /** ADR-0387 — every lead → member pair, by slug, for offering `consult`. */
  readonly listLeadPairs?: () => Promise<readonly { readonly lead: string; readonly member: string }[]>;
  /**
   * The plugins that own a base-module tool (`memory`, …). Every standard
   * agent holds the base modules without a grant row (ADR-0366), so a source
   * label of such a system is covered for every agent a consultation reaches.
   */
  readonly baseModuleSystems?: () => ReadonlySet<string>;
  /** Overrides {@link LEAD_READS_MEMBER_ANSWER} (tests). */
  readonly leadReadsMemberAnswer?: boolean;
  readonly audit?: (entry: DiscretionAuditEntry) => void;
  /** Deadline of B's run. Default 120 s. */
  readonly timeoutMs?: number;
  readonly log?: (message: string) => void;
}

export interface ConsultationBroker extends ConsultationPort {
  /** Re-read the offering snapshot (after a grant or switch change, at boot). */
  refresh(): Promise<void>;
}

/** The terms of a consultation the broker reads off a grant. */
type ConsultationTerms = Pick<
  ConsultationGrant,
  'channelScope' | 'allowedCapabilities' | 'memoryAccess' | 'disclosure' | 'maxCallsPerTurn' | 'maxCallsPerDay'
>;

/**
 * ADR-0387 — the terms of a lead asking its member when no grant row refines
 * them: the defaults of `agent_consultation_grants` (migration 0097). Every
 * channel, no memory, two calls a turn, fifty a day. Derived per call, never
 * stored: leaving the team ends it with the next call.
 */
export const TEAM_CONSULTATION_TERMS: ConsultationTerms = {
  channelScope: null,
  allowedCapabilities: [],
  memoryAccess: 'none',
  disclosure: {},
  maxCallsPerTurn: 2,
  maxCallsPerDay: 50,
};

const DEFAULT_TIMEOUT_MS = 120_000;
/** How long the offering snapshot is trusted before a background refresh. */
const SNAPSHOT_TTL_MS = 30_000;
/** Channel type of a turn that names none (web chat, API without origin). */
const NO_ORIGIN_CHANNEL = 'web';
/** Channels on which a turn without an origin has exactly one reader. */
const ONE_READER_CHANNELS: ReadonlySet<string> = new Set([NO_ORIGIN_CHANNEL, 'api']);

class ConsultTimeoutError extends Error {}

/** What B says in the end, and how the call ledger records it. */
interface Said {
  readonly text: string;
  /** What B's own bot posts, when it differs from `text` (a line about B). */
  readonly ownText?: string;
  readonly status: Contribution['status'];
  readonly labels: LabelSet;
  /** ADR-0387 — what A's model gets instead of `text`, inside a team. */
  readonly modelView?: ContributionModelView;
  readonly ledger: {
    readonly status: 'delivered' | 'withheld' | 'failed';
    readonly outcome: string;
    readonly toTurnId: string | undefined;
  };
}

/** As routing stamps it, avatar included: the web chat shows B as its own persona. */
function speakerOf({ agent }: ConsultRegistryEntry): AgentSpeaker {
  return speakerFor({ ...agent, identityName: agent.identityName ?? null, avatarEtag: agent.avatarEtag ?? null });
}

/**
 * B's identity guard or verifier refused its text, or the turn ended in an
 * error notice: what came back is the harness's, never B's words, and the
 * masked view still holds what was refused.
 */
function isNotColleaguesAnswer(answer: SemanticAnswer): boolean {
  return answer.speaker?.kind === 'system' || answer.answerIsError === true;
}

/** Plugin ids an agent holds an enabled grant for. */
function grantedSystems(entry: ConsultRegistryEntry): Set<string> {
  return new Set(entry.plugins.filter((p) => p.enabled).map((p) => p.pluginId));
}

/**
 * ADR-0387 item 9 — a member's labels as they join its lead's turn: every
 * source the lead does not hold itself is marked as read through the team, so
 * what keeps it is reused only while a direct member still holds that system.
 */
export function readThroughTeam(labels: LabelSet, leadHolds: ReadonlySet<string>): LabelSet {
  return {
    labels: labels.labels.map((label) =>
      label.kind === 'source' && !leadHolds.has(label.system) ? { ...label, viaTeam: true as const } : label,
    ),
  };
}

/** `grant.allowed_capabilities ∩ B's grants ∩ A's grants`. */
export function consultationEnvelope(
  grant: Pick<ConsultationGrant, 'allowedCapabilities'>,
  from: ConsultRegistryEntry,
  to: ConsultRegistryEntry,
): Set<string> {
  const fromSystems = grantedSystems(from);
  const toSystems = grantedSystems(to);
  return new Set(grant.allowedCapabilities.filter((id) => fromSystems.has(id) && toSystems.has(id)));
}

/**
 * ADR-0387 item 12 — in a team consultation the member is told that the
 * asking agent leads a team it belongs to. Said by the kernel per call, from
 * the edge the call was permitted by; nothing else about the team is told.
 */
const leadClause = (inTeam: boolean): string => (inTeam ? ', who leads a team you are a member of,' : '');

/**
 * B's answer is read by the person in A's conversation, not by A (ADR-0379).
 * "Write to them" alone let B address A by name ("Karen, deinen Resturlaub …").
 */
function frameRequest(from: AgentSpeaker, request: string, inTeam: boolean): string {
  return (
    `Your colleague ${from.displayName}${leadClause(inTeam)} asks you for a contribution to a conversation with a person. ` +
    `Your answer is posted there as your own message under your name and is read by that person, ` +
    `not by ${from.displayName}. Answer as yourself and address the person who asked, never ` +
    `${from.displayName}; do not introduce yourself as consulted.\n\n` +
    `${from.displayName}'s request:\n` +
    request
  );
}

/**
 * ADR-0387 — a member asked with the person's own message instead of the
 * lead's wording: the lead's turn holds something the member may not receive,
 * and the person's message holds none of it.
 */
function framePersonMessage(from: AgentSpeaker, message: string): string {
  return (
    `Your colleague ${from.displayName}${leadClause(true)} brings you into a conversation with a person, for the part of the ` +
    `person's message below that is yours to answer. Your answer is posted there as your own message under ` +
    `your name and is read by that person, not by ${from.displayName}. Answer as yourself and address the ` +
    `person, never ${from.displayName}; do not introduce yourself as consulted. Leave what is not yours to ` +
    `answer to your colleagues.\n\n` +
    `The person's message:\n` +
    message
  );
}

const isGerman = (locale: string | undefined): boolean => locale?.toLowerCase().startsWith('de') === true;

/** The harness's line ABOUT B, shown with A's answer. */
function failedText(speaker: AgentSpeaker, locale: string | undefined): string {
  return isGerman(locale)
    ? `${speaker.displayName} konnte gerade nicht antworten.`
    : `${speaker.displayName} could not answer right now.`;
}

/** The same fact as B's own message, through B's bot. */
function ownFailedText(locale: string | undefined): string {
  return isGerman(locale) ? 'Ich konnte gerade nicht antworten.' : 'I could not answer right now.';
}

/** B's long answer was split and a later part did not arrive. */
function partialText(speaker: AgentSpeaker, locale: string | undefined): string {
  return isGerman(locale)
    ? `Die Antwort von ${speaker.displayName} kam nur teilweise an.`
    : `The answer of ${speaker.displayName} arrived only in part.`;
}

export function createConsultationBroker(deps: ConsultationBrokerDeps): ConsultationBroker {
  const log = deps.log ?? (() => undefined);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let pairs: readonly ActiveConsultationPair[] = [];
  /** ADR-0387 — lead → member pairs by slug, part of the offering snapshot. */
  let leadPairs: readonly ActiveConsultationPair[] = [];
  let refreshedAt = 0;
  let refreshing: Promise<void> | undefined;

  const refused = (reason: ConsultRefusalReason, message: string): ConsultOutcome => ({
    kind: 'refused',
    reason,
    message,
  });

  // ADR-0389 — in the room the turn was routed in, room access counts like
  // availability; outside it (no room) nothing changes.
  const isAvailableTo = (agentId: string, sender: RoutedSender): boolean =>
    deps.isAvailableTo?.(agentId, sender) === true ||
    (sender.room !== undefined && deps.hasRoomAccess?.(agentId, sender) === true);

  async function finishCall(callId: string, { status, outcome, toTurnId }: Said['ledger']): Promise<void> {
    await deps.store
      .finishCall(callId, { status, outcome, ...(toTurnId ? { toTurnId } : {}) })
      .catch((err: unknown) => log(`[consultation] ledger update failed for ${callId}: ${String(err)}`));
  }

  async function runColleague(
    entry: ConsultRegistryEntry,
    scope: ConsultationRunScope,
    request: ConsultRequest,
    from: AgentSpeaker,
    personMessage: string | undefined,
    inTeam: boolean,
  ): Promise<SemanticAnswer> {
    const parent = turnContext.current();
    const turn: ChatTurnInput = {
      userMessage:
        personMessage !== undefined ? framePersonMessage(from, personMessage) : frameRequest(from, request.request, inTeam),
      // B runs in A's conversation and for A's audience. No `sessionScope`:
      // nothing of the run is logged, ingested or promoted. The user id only
      // with `discreet` memory, where recall needs it.
      ...(request.origin ? { origin: request.origin } : {}),
      // #2379 / ADR-0350 — B answers A's user, so its own frozen clock reads in
      // that person's zone, as A's did.
      ...(parent?.userTimeZone ? { userTimeZone: parent.userTimeZone } : {}),
      ...(scope.memoryAccess === 'discreet' && request.userId ? { userId: request.userId } : {}),
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // B's run cannot be aborted: from now on it gets no tool, and its
        // answer is discarded (see `consultationAllowsTool`).
        scope.result.expired = true;
        reject(new ConsultTimeoutError());
      }, timeoutMs);
      timer.unref?.();
    });
    // A clean outer scope: A's roster and MCP caller identity carry over (B
    // answers in A's room, for A's user); A's raw-result taps (canvas sink,
    // routine capture) do not, so none of B's raw data leaves its shield.
    const outer = {
      turnId: '',
      // #2379 — outside a turn, today in the turn zone, never a UTC date.
      turnDate: parent?.turnDate ?? today(),
      ...(parent?.chatParticipants ? { chatParticipants: parent.chatParticipants } : {}),
      ...(parent?.mcpUserKey ? { mcpUserKey: parent.mcpUserKey } : {}),
      // ADR-0206 — a consultation inside an unattended run is unattended too.
      ...(parent?.mcpUnattended ? { mcpUnattended: true } : {}),
      ...(parent?.audienceFloor ? { audienceFloor: parent.audienceFloor } : {}),
    };
    try {
      return await Promise.race([
        turnContext.run(outer, () =>
          runAsConsultation(scope, () => entry.built.bundle.agent.chat(turn)),
        ),
        deadline,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function check(
    request: ConsultRequest,
  ): Promise<
    | { ok: false; outcome: ConsultOutcome }
    | {
        ok: true;
        from: ConsultRegistryEntry;
        to: ConsultRegistryEntry;
        grant: ConsultationTerms;
        channelType: string;
        identity: ColleagueIdentity;
        delivery: ContributionDelivery;
        /** ADR-0387 — A leads B directly and a person who may use A is asking. */
        inTeam: boolean;
        /**
         * ADR-0387 — set when B gets the person's own message instead of A's
         * request, and starts with the conversation's labels only.
         */
        personMessage: string | undefined;
      }
  > {
    // Depth 1, enforced here as well as by the tool: no consultation starts
    // inside a consultation run, whichever orchestrator asks.
    if (currentConsultation()) {
      return { ok: false, outcome: refused('depth', 'a consultation cannot start inside another consultation.') };
    }
    const registry = deps.getRegistry();
    if (!registry) return { ok: false, outcome: refused('unavailable', 'the agent registry is not available.') };
    const from = registry.get(request.fromAgentSlug);
    const to = registry.get(request.toAgentSlug);
    if (!from) return { ok: false, outcome: refused('unavailable', 'your own agent is not active.') };
    // ADR-0382 — whether a colleague exists, or is a facilitator, is told to
    // nobody: the same text as for one the person may not address.
    if (!to || to.agent.status === 'disabled') {
      return { ok: false, outcome: refused('unknown_agent', COLLEAGUE_HIDDEN_MESSAGE) };
    }
    if (from.agent.id === to.agent.id) {
      return { ok: false, outcome: refused('no_grant', 'an agent cannot consult itself.') };
    }
    if (archetypeOmits(from.agent, 'consultation') || archetypeOmits(to.agent, 'consultation')) {
      return { ok: false, outcome: refused('archetype', COLLEAGUE_HIDDEN_MESSAGE) };
    }
    // ADR-0382 — a routed turn consults only colleagues available to its
    // sender, before anything about B is looked up; an unknown sender (trigger,
    // routine, API) leaves it to the grant. ADR-0387 — a member of A's own
    // team is reached through A: there the people in the room must be allowed
    // to use A, and B's own availability is not asked.
    const sender = currentRoutedSender();
    const inTeam = sender !== undefined && (await asksOwnTeam(registry, from, to, sender, request));
    const isAvailable = inTeam || (sender !== undefined && isAvailableTo(to.agent.id, sender));
    if (sender !== undefined && !isAvailable) {
      return { ok: false, outcome: refused('not_available', COLLEAGUE_HIDDEN_MESSAGE) };
    }
    const [fromSwitches, toSwitches, storedGrant] = await Promise.all([
      deps.store.getSwitches(from.agent.id),
      deps.store.getSwitches(to.agent.id),
      deps.store.getGrant(from.agent.id, to.agent.id),
    ]);
    // ADR-0387 — the team assignment is the permission: neither switch is
    // needed, and without a grant row the default terms apply. A grant row of
    // the operator's still sets the terms (channels, memory, budgets).
    if (!inTeam && !fromSwitches?.mayConsult) {
      return { ok: false, outcome: refused('may_not_consult', 'you are not allowed to consult colleagues.') };
    }
    // ADR-0379 — what a refusal tells about B: an unknown sender learns no
    // name and no cause.
    const refusedAbout = (reason: ConsultRefusalReason, message: string) =>
      ({ ok: false, outcome: refused(reason, isAvailable ? message : COLLEAGUE_HIDDEN_MESSAGE) }) as const;
    if (!inTeam && !toSwitches?.consultable) {
      return refusedAbout('not_consultable', `${to.agent.slug} does not take consultations.`);
    }
    const grant: ConsultationTerms | undefined = storedGrant ?? (inTeam ? TEAM_CONSULTATION_TERMS : undefined);
    if (!grant) {
      return refusedAbout('no_grant', `you have no grant to consult ${to.agent.slug}.`);
    }
    const channelType = request.origin?.channelType ?? NO_ORIGIN_CHANNEL;
    if (grant.channelScope !== null && !grant.channelScope.includes(channelType)) {
      return refusedAbout('channel_not_granted', `you may not consult ${to.agent.slug} in this channel.`);
    }
    // ADR-0379 — B answers as itself in this conversation, or is not asked.
    const delivery = deps.getDelivery();
    const connection = await delivery?.connect({
      agentSlug: to.agent.slug,
      ...(request.origin ? { origin: request.origin } : {}),
      ...(request.userId !== undefined ? { userId: request.userId } : {}),
      unattended: turnContext.current()?.mcpUnattended === true,
    });
    if (!delivery || connection?.connected !== true) {
      const cause = connection?.connected === false ? connection.cause : 'no_conversation';
      return refusedAbout('not_connected', notConnectedMessage(cause, speakerOf(to).displayName));
    }
    // Spec §5.4 step 5 — no consultation without an active audience floor.
    if (!turnContext.current()?.audienceFloor) {
      return {
        ok: false,
        outcome: refused('no_audience_floor', 'the audience floor is not active, so no consultation can run.'),
      };
    }
    if (request.callsThisTurn >= grant.maxCallsPerTurn) {
      return {
        ok: false,
        outcome: refused('turn_budget', `you reached the limit of consultations of ${to.agent.slug} for this turn.`),
      };
    }
    // Spec §5.11 — the request carries everything A's turn has read: B may
    // receive it only when B's own grants cover it and the room may know it.
    const inbound = checkFlow(request.labels, {
      kind: 'agent',
      agentId: to.agent.id,
      grantedSystems: heldSystems(to),
      ...(request.contextKey !== undefined ? { contextKey: request.contextKey } : {}),
      readers: request.readers,
    });
    // ADR-0387 — inside a team, sources the member does not hold do not end
    // the consultation: the member is asked with the person's own message,
    // which holds nothing the lead's turn read. Anything else (knowledge from
    // another conversation, a classified field) refuses as before.
    const personMessage =
      !inbound.allowed &&
      inTeam &&
      request.personMessage?.trim() &&
      inbound.violations.every((violation) => violation.reason === 'agent_lacks_grant')
        ? request.personMessage
        : undefined;
    if (!inbound.allowed) {
      deps.audit?.({
        turnId: request.fromTurnId,
        agentSlug: from.agent.slug,
        egress: 'agent',
        target: to.agent.slug,
        allowed: false,
        labels: labelSummary(request.labels),
        violations: violationSummary(inbound),
      });
    }
    if (!inbound.allowed && personMessage === undefined) {
      return {
        ok: false,
        outcome: refused(
          'discretion',
          `this turn holds information ${to.agent.slug} may not receive, so it cannot be consulted here.`,
        ),
      };
    }
    return { ok: true, from, to, grant, channelType, identity: connection.identity, delivery, inTeam, personMessage };
  }

  /**
   * ADR-0387 — may this turn treat `to` as a member of `from`'s own team?
   * Only the direct edge lead → member counts, and only in a turn a person
   * started: not in an unattended run, and not for the instance default agent
   * as lead, which stays on the base modules (ADR-0366). The person, and in a
   * shared room everybody who reads along, must be allowed to use the lead.
   * Everything else keeps ADR-0018 and ADR-0382.
   */
  function mayLeadForSender(
    registry: ConsultRegistry | undefined,
    from: ConsultRegistryEntry,
    sender: RoutedSender,
    to?: ConsultRegistryEntry,
  ): boolean {
    if (turnContext.current()?.mcpUnattended === true) return false;
    // What the two agents themselves decide: the rule the operator routes
    // report as `consultation.ready` (`teamConsultationBlock`).
    const block = teamConsultationBlock({
      lead: from.agent,
      ...(to ? { member: to.agent } : {}),
      instanceDefaultSlug: registry?.instanceDefaultSlug?.(),
    });
    if (block !== undefined) return false;
    return isAvailableTo(from.agent.id, sender);
  }

  /**
   * The room of a turn, for the team rule. A turn without an origin is one
   * person's own only where the channel has no rooms (web chat, API); from
   * any other channel a missing origin says nothing about who reads along,
   * so there is no team (fail closed).
   */
  function teamRoomKind(sender: RoutedSender, origin: TurnOrigin | undefined): 'personal' | 'shared' | 'unknown' {
    if (origin === undefined) return ONE_READER_CHANNELS.has(sender.channelType) ? 'personal' : 'unknown';
    return audienceRoomFor({ origin }, 'reader')?.kind === 'shared' ? 'shared' : 'personal';
  }

  /**
   * A shared room: every person on its roster may use the lead. A roster the
   * channel cannot give, an empty one, or a person it names without an e-mail
   * while the lead is not available to everyone: no team (fail closed).
   */
  async function roomMayUseLead(from: ConsultRegistryEntry, sender: RoutedSender, origin: TurnOrigin | undefined): Promise<boolean> {
    const room = teamRoomKind(sender, origin);
    if (room !== 'shared') return room === 'personal';
    const roster = await turnContext.current()?.chatParticipants?.();
    const people = (roster ?? []).filter((participant) => participant.kind !== 'agent');
    if (people.length === 0) return false;
    return people.every((person) => {
      const address = person.email ?? person.userPrincipalName;
      return isAvailableTo(from.agent.id, {
        channelType: sender.channelType,
        ...(address ? { principal: `user:${address.trim().toLowerCase()}` } : {}),
        // ADR-0389 — a person the lead was given to in this room counts.
        ...(sender.room !== undefined ? { room: sender.room } : {}),
      });
    });
  }

  async function asksOwnTeam(
    registry: ConsultRegistry,
    from: ConsultRegistryEntry,
    to: ConsultRegistryEntry,
    sender: RoutedSender,
    request: ConsultRequest,
  ): Promise<boolean> {
    if (!deps.leadsMember || !mayLeadForSender(registry, from, sender, to)) return false;
    try {
      if (!(await deps.leadsMember(from.agent.id, to.agent.id))) return false;
      return await roomMayUseLead(from, sender, request.origin);
    } catch (err) {
      // Fail closed: without the answer there is no team.
      log(`[consultation] team lookup failed for ${from.agent.slug} → ${to.agent.slug}: ${String(err)}`);
      return false;
    }
  }

  /** What an agent holds for the flow rule: its grants and the base modules. */
  function heldSystems(entry: ConsultRegistryEntry): Set<string> {
    return new Set([...grantedSystems(entry), ...(deps.baseModuleSystems?.() ?? [])]);
  }

  return {
    targetsFor(agentSlug: string): readonly ConsultTarget[] {
      // The snapshot only decides whether `consult` is offered; every call
      // re-checks fresh. Stale → refresh in the background, answer from the
      // last snapshot now (a tool list is built synchronously).
      if (Date.now() - refreshedAt > SNAPSHOT_TTL_MS && !refreshing) {
        refreshing = this.refresh().finally(() => {
          refreshing = undefined;
        });
      }
      const registry = deps.getRegistry();
      // ADR-0382 — per turn: a routed sender sees only colleagues available
      // to it; without one the grant alone decides.
      const sender = currentRoutedSender();
      // ADR-0387 — a lead is offered its own team when a person who may use
      // it asks, whatever the member's own availability and switches.
      const self = registry?.get(agentSlug);
      // In a shared room only when everybody there may use the lead: who is
      // in the team is told to nobody else (item 12). The roster was asked
      // before the turn listed its tools (`teamRoomFor`); no answer, no team.
      const turn = turnContext.current()?.consultation;
      const room = sender !== undefined ? teamRoomKind(sender, turn?.origin) : 'unknown';
      const leads =
        self !== undefined &&
        sender !== undefined &&
        mayLeadForSender(registry, self, sender) &&
        (room === 'personal' || (room === 'shared' && turn?.teamInRoom === true));
      const members = new Set(leads ? leadPairs.filter((pair) => pair.fromSlug === agentSlug).map((pair) => pair.toSlug) : []);
      const granted = pairs.filter((pair) => pair.fromSlug === agentSlug && !members.has(pair.toSlug)).map((pair) => pair.toSlug);
      const targets: ConsultTarget[] = [];
      for (const toSlug of [...granted, ...members]) {
        const entry = registry?.get(toSlug);
        if (!entry || archetypeOmits(entry.agent, 'consultation')) continue;
        if (!members.has(toSlug) && sender !== undefined && !isAvailableTo(entry.agent.id, sender)) continue;
        const description = entry.agent.identityShortDescription?.trim();
        targets.push({
          slug: entry.agent.slug,
          displayName: speakerOf(entry).displayName,
          ...(description ? { description } : {}),
          ...(members.has(toSlug) ? { teamMember: true as const } : {}),
        });
      }
      return targets;
    },

    async teamRoomFor(agentSlug: string, origin: TurnOrigin | undefined): Promise<boolean> {
      const self = deps.getRegistry()?.get(agentSlug);
      const sender = currentRoutedSender();
      if (!self || !sender) return false;
      // Nothing to tell, nothing to ask the channel for.
      if (!leadPairs.some((pair) => pair.fromSlug === agentSlug)) return false;
      try {
        return await roomMayUseLead(self, sender, origin);
      } catch (err) {
        // Fail closed: without the roster the room is not told the team.
        log(`[consultation] roster lookup failed for ${agentSlug}: ${String(err)}`);
        return false;
      }
    },

    async reachableSystemsFor(agentSlug: string): Promise<ReadonlySet<string>> {
      const registry = deps.getRegistry();
      const self = registry?.get(agentSlug);
      if (!registry || !self) return new Set<string>();
      const reachable = heldSystems(self);
      try {
        // Read fresh, like every call: leaving the team ends it at once.
        for (const { lead, member } of (await deps.listLeadPairs?.()) ?? []) {
          if (lead !== agentSlug) continue;
          const entry = registry.get(member);
          if (!entry || entry.agent.status === 'disabled') continue;
          for (const system of grantedSystems(entry)) reachable.add(system);
        }
      } catch (err) {
        // Fail closed: without the answer the agent reaches its own systems only.
        log(`[consultation] team lookup failed for ${agentSlug}: ${String(err)}`);
      }
      return reachable;
    },

    async refresh(): Promise<void> {
      try {
        pairs = await deps.store.listActivePairs();
        leadPairs = ((await deps.listLeadPairs?.()) ?? []).map(({ lead, member }) => ({ fromSlug: lead, toSlug: member }));
        refreshedAt = Date.now();
      } catch (err) {
        refreshedAt = Date.now();
        // Keep the last snapshot: offering is a hint, every call re-checks.
        log(`[consultation] refresh failed, keeping ${String(pairs.length)} pair(s): ${String(err)}`);
      }
    },

    async consult(request: ConsultRequest): Promise<ConsultOutcome> {
      const checked = await check(request);
      if (!checked.ok) {
        log(`[consultation] ${request.fromAgentSlug} → ${request.toAgentSlug} refused: ${checked.outcome.kind === 'refused' ? checked.outcome.reason : ''}`);
        return checked.outcome;
      }
      const { from, to, grant, channelType, identity, delivery, inTeam, personMessage } = checked;
      const fromSpeaker = speakerOf(from);
      const toSpeaker = speakerOf(to);
      const locale = to.agent.identityLanguage ?? undefined;
      const callId = randomUUID();
      const id = `c${String(request.sequence)}`;
      // ADR 0376 — the listed turn of A that asks, stated for B's turn here
      // and never derived afterwards.
      const askedByTurn = currentLiveTurnId();
      const started = await deps.store.startCall({
        id: callId,
        fromAgentId: from.agent.id,
        toAgentId: to.agent.id,
        fromTurnId: request.fromTurnId,
        channelType,
        maxCallsPerDay: grant.maxCallsPerDay,
      });
      if (!started) {
        return refused('day_budget', `you reached today's limit of consultations of ${to.agent.slug}.`);
      }

      // ADR-0387 — inside a team the member's own systems count as covered
      // for the way back: the member reads for the person, and what the lead's
      // model gets of it is decided below (`modelView`).
      const fromSystems = inTeam ? new Set([...heldSystems(from), ...grantedSystems(to)]) : heldSystems(from);
      // Asked with the person's message, B starts with what the conversation
      // itself holds, not with what A's turn read.
      const initialLabels: LabelSet =
        personMessage === undefined
          ? request.labels
          : { ...request.labels, labels: request.labels.labels.filter((l) => l.kind === 'context' && l.key === request.contextKey) };
      const leadReads = deps.leadReadsMemberAnswer ?? LEAD_READS_MEMBER_ANSWER;
      const attempt = async (allowed: ReadonlySet<string>, memoryAccess: 'none' | 'discreet') => {
        const scope: ConsultationRunScope = {
          agentSlug: to.agent.slug,
          fromAgentSlug: from.agent.slug,
          fromTurnId: request.fromTurnId,
          ...(askedByTurn !== undefined ? { askedByTurn } : {}),
          callId,
          allowedPluginIds: allowed,
          memoryAccess,
          initialLabels,
          readers: request.readers,
          result: {},
        };
        const answer = await runColleague(to, scope, request, fromSpeaker, personMessage, inTeam);
        // Fail closed: a run that reported no labels counts as unreadable.
        const labels: LabelSet =
          scope.result.labels ?? { labels: [{ kind: 'context', key: 'unreadable', readers: { kind: 'unknown' } }] };
        const flow = checkFlow(labels, {
          kind: 'agent',
          agentId: from.agent.id,
          grantedSystems: fromSystems,
          ...(request.contextKey !== undefined ? { contextKey: request.contextKey } : {}),
          readers: request.readers,
        });
        const outcome = decideDisclosure({
          contribution: labels,
          requester: request.labels,
          requesterSystems: fromSystems,
          policy: grant.disclosure,
          flow,
        });
        deps.audit?.({
          turnId: request.fromTurnId,
          agentSlug: to.agent.slug,
          egress: 'agent',
          target: from.agent.slug,
          allowed: flow.allowed,
          labels: labelSummary(labels),
          violations: violationSummary(flow),
        });
        const turnId = (answer as { turnId?: unknown }).turnId;
        return {
          answer,
          labels,
          outcome,
          // The masked view exists only when B's shield masked the answer.
          wireAnswer: scope.result.shielded === true ? scope.result.wireAnswer : undefined,
          wireSurrogateFree: scope.result.shielded === true && scope.result.wireSurrogateFree === true,
          toTurnId: typeof turnId === 'string' ? turnId : undefined,
        };
      };

      const failure = (status: 'withheld' | 'failed', outcome: string, toTurnId: string | undefined): Said => ({
        text: failedText(toSpeaker, locale),
        ownText: ownFailedText(locale),
        status: 'failed',
        labels: request.labels,
        ledger: { status, outcome, toTurnId },
      });
      /** A learns only that B can help: nothing of B's labels joins A's turn. */
      const existence = (toTurnId: string | undefined): Said => ({
        text: existenceText(locale),
        status: 'delivered',
        labels: request.labels,
        ledger: { status: 'withheld', outcome: 'existence', toTurnId },
      });

      const ask = async (): Promise<Said> => {
        const envelope = inTeam ? grantedSystems(to) : consultationEnvelope(grant, from, to);
        let run = await attempt(envelope, grant.memoryAccess);
        if (run.outcome.kind === 'none') {
          // Regenerate from permitted context only: no memory and no tools.
          // Without tools the second run cannot repeat a write the first one
          // made, and it sees nothing beyond A's request.
          run = await attempt(new Set<string>(), 'none');
          if (run.outcome.kind !== 'deliver') return failure('withheld', 'none', run.toTurnId);
        }
        if (run.outcome.kind === 'existence') return existence(run.toTurnId);
        if (run.outcome.kind !== 'deliver') return failure('failed', 'undeliverable', run.toTurnId);
        if (isNotColleaguesAnswer(run.answer)) return failure('withheld', 'guard', run.toTurnId);
        // No masked view (B ran without a shield): `redacted` must not become
        // `full`, so A learns only that B can help.
        if (run.outcome.view === 'redacted' && run.wireAnswer === undefined) return existence(run.toTurnId);
        // The contribution carries B's words, not B's AI-disclosure sentence:
        // a web contribution is marked by A's disclosure (spec §5.14), B's own
        // post by the rule of own-identity posts.
        const text =
          run.outcome.view === 'redacted'
            ? (run.wireAnswer ?? '')
            : withoutFoldedAiDisclosure(run.answer.text, run.answer.aiDisclosure);
        if (!text.trim()) return failure('failed', 'empty', run.toTurnId);
        const ledger = { status: 'delivered', outcome: run.outcome.view, toTurnId: run.toTurnId } as const;
        if (inTeam && !leadReads) {
          // The lead's model reads nothing of it, so nothing of B's labels
          // joins its turn.
          return { text, status: 'delivered', labels: request.labels, modelView: { kind: 'withheld' }, ledger };
        }
        // The readable view is B's answer as B's own model wrote it: it never
        // held a value B's shield kept from that model. Without a shield there
        // is no such wording, and A's shield interns the text whole as before.
        // The same when the wording holds a surrogate of B's shield (item 13):
        // a surrogate amount or date reads like a real figure, and the lead
        // would calculate with it.
        const readable = inTeam && run.wireSurrogateFree && run.wireAnswer?.trim() ? run.wireAnswer : undefined;
        return {
          text,
          status: 'delivered',
          // ADR-0387 item 9 — what the member read for a lead that does not
          // hold the system itself stays bound to the team.
          labels: unionLabels(request.labels, inTeam ? readThroughTeam(run.labels, heldSystems(from)) : run.labels),
          ...(readable !== undefined ? { modelView: { kind: 'readable', text: readable } as const } : {}),
          ledger,
        };
      };

      const stopTyping = delivery.startTyping(identity);
      let said: Said;
      try {
        said = await ask();
      } catch (err) {
        const reason = err instanceof ConsultTimeoutError ? 'timeout' : 'error';
        log(`[consultation] ${from.agent.slug} → ${to.agent.slug} ${reason}: ${err instanceof Error ? err.name : 'unknown'}`);
        // A failed run is shown as failed, never dropped (spec §5.4 step 4).
        said = failure('failed', reason, undefined);
      } finally {
        stopTyping();
      }

      // ADR-0379 — B's words go out as B's own message: in the web chat with
      // A's answer, where the UI shows them as B's, elsewhere through B's bot
      // now. A post that fails takes them back entirely: A gets neither the
      // text nor its labels, and the person sees that B could not answer.
      const post = identity.kind === 'channel' ? await delivery.post(identity, toSpeaker, said.ownText ?? said.text) : undefined;
      if (post === 'failed') said = failure('failed', 'undelivered', said.ledger.toTurnId);
      if (post === 'partial') {
        said = { ...failure('failed', 'undelivered_part', said.ledger.toTurnId), text: partialText(toSpeaker, locale) };
      }
      await finishCall(callId, said.ledger);
      return {
        kind: 'answered',
        contribution: { id, speaker: toSpeaker, text: said.text, status: said.status },
        labels: said.labels,
        ...(said.modelView ? { modelView: said.modelView } : {}),
        via: post === 'delivered' ? 'own_message' : 'answer',
      };
    },
  };
}
