/**
 * ADR-0379 — a consulted agent speaks for itself or is not consulted.
 *
 * Two questions about one consultation of agent B in A's conversation:
 *  - {@link ContributionDelivery.connect}: can B speak there under an identity
 *    of its own? Asked before B runs; a "no" refuses the consultation.
 *  - {@link ContributionDelivery.post}: put B's contribution into the
 *    conversation as B's own message.
 *
 * Connected means one of two things:
 *  - the web chat of a signed-in account: every agent has its own persona
 *    there, the UI shows the contribution as B's own message;
 *  - a group conversation of a channel that posts as a named identity, with
 *    B's OWN bot in it. The channel's shared (default) bot is nobody's own
 *    identity, not even the default agent's: A may be speaking through it.
 *
 * Everything that cannot be shown to be one of these is "not connected".
 */

import type { AgentSpeaker } from '@idaria/plugin-api';
import type { ConversationRoster, TurnOrigin } from '@idaria/channel-sdk';
import { isWebAccountTurn } from '@idaria/orchestrator';

import type { ConversationSendRegistry } from '../channels/conversationSendRegistry.js';
import { markOwnIdentityMessage, type OwnIdentityDisclosure } from '../channels/ownIdentitySend.js';
import type { BotPresenceStore } from '../conductor/botPresenceStore.js';
import { TYPING_REFRESH_MS } from '../conductor/sayService.js';

const TEAMS_CHANNEL_TYPE = 'teams';
const TEAMS_BOT_KEY_PREFIX = '28:';

export type NotConnectedCause =
  /** No conversation people read along in (API, trigger, routine). */
  | 'no_conversation'
  /** A one-to-one chat with the asking agent's bot. */
  | 'direct_conversation'
  /** The channel cannot post as a named identity. */
  | 'channel_without_identities'
  /** B has no bot of its own on this channel. */
  | 'no_own_identity'
  /** B has a bot, but it is not a member of this conversation. */
  | 'not_in_conversation';

/** B's place in the conversation: the web persona, or its own bot. */
export type ColleagueIdentity =
  | { readonly kind: 'web' }
  | {
      readonly kind: 'channel';
      readonly channelType: string;
      readonly conversationId: string;
      readonly channelKey: string;
    };

export type ColleagueConnection =
  | { readonly connected: true; readonly identity: ColleagueIdentity }
  | { readonly connected: false; readonly cause: NotConnectedCause };

export interface ConnectInput {
  /** The colleague that is to be consulted. */
  readonly agentSlug: string;
  readonly origin?: TurnOrigin;
  readonly userId?: string;
  /** A's turn runs without a person in front of it (routine, trigger). */
  readonly unattended: boolean;
}

/** `partial`: the channel split a long text and a later part did not arrive. */
export type PostOutcome = 'delivered' | 'partial' | 'failed';

export interface ContributionDelivery {
  connect(input: ConnectInput): Promise<ColleagueConnection>;
  /** Show that B is composing until the returned stop is called. Best effort. */
  startTyping(identity: ColleagueIdentity): () => void;
  /** Post `text` as B's own message. */
  post(
    identity: Extract<ColleagueIdentity, { kind: 'channel' }>,
    speaker: AgentSpeaker,
    text: string,
  ): Promise<PostOutcome>;
}

export interface ContributionDeliveryDeps {
  readonly providers: Pick<ConversationSendRegistry, 'get'>;
  /** The agent's OWN identity on a channel; never the default bot. */
  readonly identityFor: (agentSlug: string, channelType: string) => { channelKey: string } | undefined;
  /** Which bots hold a reference in a Teams conversation. Absent = none is known. */
  readonly botPresence?: Pick<BotPresenceStore, 'botAppIdsIn'>;
  /** The conversation's roster as the bot `asChannelKey` sees it. */
  readonly getRoster: (
    channelType: string,
    conversationId: string,
    opts: { readonly asChannelKey: string },
  ) => Promise<ConversationRoster | undefined>;
  /** The AI marking of what an agent posts as itself. */
  readonly disclosure?: OwnIdentityDisclosure;
  readonly log?: (message: string) => void;
}

const notConnected = (cause: NotConnectedCause): ColleagueConnection => ({ connected: false, cause });

const TEAMS_THREAD_MARKER = ';messageid=';

/** The channel a Teams thread id belongs to; `undefined` when the id names no thread. */
export function teamsChannelOfThread(conversationId: string): string | undefined {
  const at = conversationId.indexOf(TEAMS_THREAD_MARKER);
  return at > 0 ? conversationId.slice(0, at) : undefined;
}

export function createContributionDelivery(deps: ContributionDeliveryDeps): ContributionDelivery {
  const log = deps.log ?? (() => undefined);

  /**
   * Is the bot in the conversation? Teams' roster lists people only, so its
   * per-bot conversation references decide (ADR-0126). Elsewhere a bot that
   * can read the group's roster as itself is in the group. Any failure is "no".
   */
  async function isInConversation(channelType: string, conversationId: string, channelKey: string): Promise<boolean> {
    if (channelType === TEAMS_CHANNEL_TYPE) {
      const appId = channelKey.trim().toLowerCase().slice(TEAMS_BOT_KEY_PREFIX.length);
      const present = (await deps.botPresence?.botAppIdsIn(conversationId)) ?? [];
      if (present.includes(appId)) return true;
      // A thread of a channel (`<channel>;messageid=<root>`): a bot that is in
      // the channel is in its threads. Teams hands a bot its reference for the
      // channel when the app is added to the team, and the channel plugin posts
      // into a thread from that reference. Without this a colleague that came
      // into a team with its lead (ADR-0386) could not be asked in any thread
      // until somebody had addressed it there.
      const channelId = teamsChannelOfThread(conversationId);
      if (channelId === undefined) return false;
      return ((await deps.botPresence?.botAppIdsIn(channelId)) ?? []).includes(appId);
    }
    const roster = await deps.getRoster(channelType, conversationId, { asChannelKey: channelKey });
    return roster?.conversationType === 'group';
  }

  return {
    async connect({ agentSlug, origin, userId, unattended }) {
      if (!origin) return notConnected('no_conversation');
      if (isWebAccountTurn({ origin, ...(userId !== undefined ? { userId } : {}) })) {
        // A web routine runs in the same one-person room, but its delivery is
        // one message of the asking agent: nobody would see B's.
        return unattended ? notConnected('no_conversation') : { connected: true, identity: { kind: 'web' } };
      }
      const { channelType, channelConversationId: conversationId } = origin;
      if (!conversationId) return notConnected('no_conversation');
      // Unknown counts as direct, as everywhere (`TurnOrigin.conversationType`).
      // Asked before the identity: on some channels a person's private chat has
      // the same id for every bot, so B's bot would "find" a chat of its own.
      if (origin.conversationType !== 'group') return notConnected('direct_conversation');
      if (deps.providers.get(channelType)?.supports?.asChannelKey !== true) {
        return notConnected('channel_without_identities');
      }
      const own = deps.identityFor(agentSlug, channelType);
      if (!own) return notConnected('no_own_identity');
      const present = await isInConversation(channelType, conversationId, own.channelKey).catch((err: unknown) => {
        log(`[consultation] presence of ${agentSlug} in a ${channelType} conversation unknown: ${String(err)}`);
        return false;
      });
      if (!present) return notConnected('not_in_conversation');
      return {
        connected: true,
        identity: { kind: 'channel', channelType, conversationId, channelKey: own.channelKey },
      };
    },

    startTyping(identity) {
      if (identity.kind !== 'channel') return () => undefined;
      const provider = deps.providers.get(identity.channelType);
      if (!provider?.sendTyping) return () => undefined;
      const tick = (): void => {
        void provider
          .sendTyping?.(identity.conversationId, { asChannelKey: identity.channelKey })
          .catch(() => undefined);
      };
      tick();
      const handle = setInterval(tick, TYPING_REFRESH_MS);
      handle.unref?.();
      return () => clearInterval(handle);
    },

    async post(identity, speaker, text) {
      const provider = deps.providers.get(identity.channelType);
      // Only a provider that DECLARED named identities is asked: another one
      // would post B's words through its default bot and report success.
      if (provider?.supports?.asChannelKey !== true) return 'failed';
      const marked = markOwnIdentityMessage(
        deps.disclosure,
        { agentSlug: speaker.slug, channelType: identity.channelType, target: identity.conversationId },
        { text, speaker },
        provider.supports,
      );
      try {
        const outcome = await provider.sendToConversation(identity.conversationId, marked.message, {
          asChannelKey: identity.channelKey,
        });
        if (outcome.outcome === 'delivered') {
          marked.delivered();
          return 'delivered';
        }
        log(`[consultation] contribution of ${speaker.slug} undelivered on ${identity.channelType} (${outcome.code}): ${outcome.message}`);
        // A provider names the message it did post (`messageId` next to
        // `unreachable`, the Teams plugin): the person already has a part.
        if (typeof (outcome as { messageId?: unknown }).messageId === 'string') return 'partial';
      } catch (err) {
        log(`[consultation] contribution of ${speaker.slug} undelivered on ${identity.channelType}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return 'failed';
    },
  };
}

/**
 * The refusal when the colleague is not available to the person who asks: A
 * learns no cause and no way out, and says nothing about it. Who may not
 * address an agent is not told where it is or how to reach it.
 */
export const COLLEAGUE_HIDDEN_MESSAGE =
  'no colleague can be asked in this conversation. Tell the person only that you cannot ask a colleague ' +
  'about this here ("Ich kann hier keinen Kollegen dazu fragen."), in their language. Name no colleague, ' +
  'give no reason and no way to reach one; do not answer in its place.';

/**
 * Why the colleague cannot be asked here, as A gets it: what the cause is and
 * what the person can do about it, so A can say both. Only for a person the
 * colleague is available to ({@link COLLEAGUE_HIDDEN_MESSAGE} otherwise).
 */
export function notConnectedMessage(cause: NotConnectedCause, displayName: string): string {
  const reason: Record<NotConnectedCause, string> = {
    no_conversation: 'this turn runs outside a conversation in which a colleague could answer for itself.',
    direct_conversation:
      `this is a one-to-one chat with you, so ${displayName} cannot answer here in its own name. ` +
      `The person can write to ${displayName} directly, or ask in a group chat that both of you are in.`,
    channel_without_identities:
      `on this channel agents share one identity, so ${displayName} cannot answer here in its own name. ` +
      'The person can ask in the web chat.',
    no_own_identity:
      `${displayName} has no bot of its own on this channel, so it cannot answer here in its own name. ` +
      'An administrator can connect one; in the web chat the question works today.',
    not_in_conversation:
      `${displayName}'s own bot is not in this conversation, so it cannot answer here in its own name. ` +
      `The person can add ${displayName} to this conversation, or write to ${displayName} directly.`,
  };
  return (
    `${displayName} is not connected to this conversation: ${reason[cause]} ` +
    `Tell the person plainly why you did not ask ${displayName} and what they can do; do not answer in its place.`
  );
}
