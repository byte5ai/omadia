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
 * Cost: B's model calls are recorded under B's own turn id; the call ledger
 * links it to A's turn.
 */

import { randomUUID } from 'node:crypto';

import type { AgentSpeaker, Contribution } from '@idaria/plugin-api';
import { withoutFoldedAiDisclosure, type ChatTurnInput, type SemanticAnswer } from '@idaria/channel-sdk';
import {
  archetypeOmits,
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
}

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
  readonly audit?: (entry: DiscretionAuditEntry) => void;
  /** Deadline of B's run. Default 120 s. */
  readonly timeoutMs?: number;
  readonly log?: (message: string) => void;
}

export interface ConsultationBroker extends ConsultationPort {
  /** Re-read the offering snapshot (after a grant or switch change, at boot). */
  refresh(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 120_000;
/** How long the offering snapshot is trusted before a background refresh. */
const SNAPSHOT_TTL_MS = 30_000;
/** Channel type of a turn that names none (web chat, API without origin). */
const NO_ORIGIN_CHANNEL = 'web';

class ConsultTimeoutError extends Error {}

/** What B says in the end, and how the call ledger records it. */
interface Said {
  readonly text: string;
  /** What B's own bot posts, when it differs from `text` (a line about B). */
  readonly ownText?: string;
  readonly status: Contribution['status'];
  readonly labels: LabelSet;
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
 * B's answer is read by the person in A's conversation, not by A (ADR-0379).
 * "Write to them" alone let B address A by name ("Karen, deinen Resturlaub …").
 */
function frameRequest(from: AgentSpeaker, request: string): string {
  return (
    `Your colleague ${from.displayName} asks you for a contribution to a conversation with a person. ` +
    `Your answer is posted there as your own message under your name and is read by that person, ` +
    `not by ${from.displayName}. Answer as yourself and address the person who asked, never ` +
    `${from.displayName}; do not introduce yourself as consulted.\n\n` +
    `${from.displayName}'s request:\n` +
    request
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
  let refreshedAt = 0;
  let refreshing: Promise<void> | undefined;

  const refused = (reason: ConsultRefusalReason, message: string): ConsultOutcome => ({
    kind: 'refused',
    reason,
    message,
  });

  const isAvailableTo = (agentId: string, sender: RoutedSender): boolean =>
    deps.isAvailableTo?.(agentId, sender) === true;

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
  ): Promise<SemanticAnswer> {
    const parent = turnContext.current();
    const turn: ChatTurnInput = {
      userMessage: frameRequest(from, request.request),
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
        grant: ConsultationGrant;
        channelType: string;
        identity: ColleagueIdentity;
        delivery: ContributionDelivery;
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
    // routine, API) leaves it to the grant.
    const sender = currentRoutedSender();
    const isAvailable = sender !== undefined && isAvailableTo(to.agent.id, sender);
    if (sender !== undefined && !isAvailable) {
      return { ok: false, outcome: refused('not_available', COLLEAGUE_HIDDEN_MESSAGE) };
    }
    const [fromSwitches, toSwitches, grant] = await Promise.all([
      deps.store.getSwitches(from.agent.id),
      deps.store.getSwitches(to.agent.id),
      deps.store.getGrant(from.agent.id, to.agent.id),
    ]);
    if (!fromSwitches?.mayConsult) {
      return { ok: false, outcome: refused('may_not_consult', 'you are not allowed to consult colleagues.') };
    }
    // ADR-0379 — what a refusal tells about B: an unknown sender learns no
    // name and no cause.
    const refusedAbout = (reason: ConsultRefusalReason, message: string) =>
      ({ ok: false, outcome: refused(reason, isAvailable ? message : COLLEAGUE_HIDDEN_MESSAGE) }) as const;
    if (!toSwitches?.consultable) {
      return refusedAbout('not_consultable', `${to.agent.slug} does not take consultations.`);
    }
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
      grantedSystems: grantedSystems(to),
      ...(request.contextKey !== undefined ? { contextKey: request.contextKey } : {}),
      readers: request.readers,
    });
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
      return {
        ok: false,
        outcome: refused(
          'discretion',
          `this turn holds information ${to.agent.slug} may not receive, so it cannot be consulted here.`,
        ),
      };
    }
    return { ok: true, from, to, grant, channelType, identity: connection.identity, delivery };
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
      const targets: ConsultTarget[] = [];
      for (const pair of pairs) {
        if (pair.fromSlug !== agentSlug) continue;
        const entry = registry?.get(pair.toSlug);
        if (!entry || archetypeOmits(entry.agent, 'consultation')) continue;
        if (sender !== undefined && !isAvailableTo(entry.agent.id, sender)) continue;
        const description = entry.agent.identityShortDescription?.trim();
        targets.push({
          slug: entry.agent.slug,
          displayName: speakerOf(entry).displayName,
          ...(description ? { description } : {}),
        });
      }
      return targets;
    },

    async refresh(): Promise<void> {
      try {
        pairs = await deps.store.listActivePairs();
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
      const { from, to, grant, channelType, identity, delivery } = checked;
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

      const fromSystems = grantedSystems(from);
      const attempt = async (allowed: ReadonlySet<string>, memoryAccess: 'none' | 'discreet') => {
        const scope: ConsultationRunScope = {
          agentSlug: to.agent.slug,
          fromAgentSlug: from.agent.slug,
          fromTurnId: request.fromTurnId,
          ...(askedByTurn !== undefined ? { askedByTurn } : {}),
          callId,
          allowedPluginIds: allowed,
          memoryAccess,
          initialLabels: request.labels,
          readers: request.readers,
          result: {},
        };
        const answer = await runColleague(to, scope, request, fromSpeaker);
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
        const envelope = consultationEnvelope(grant, from, to);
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
        return {
          text,
          status: 'delivered',
          labels: unionLabels(request.labels, run.labels),
          ledger: { status: 'delivered', outcome: run.outcome.view, toTurnId: run.toTurnId },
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
        via: post === 'delivered' ? 'own_message' : 'answer',
      };
    },
  };
}
