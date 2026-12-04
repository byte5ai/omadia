// Co-invitation of an agent's team (ADR-0386).
//
// An agent may lead a team of other agents (ADR-0384). When a person adds the
// lead's bot to a conversation, the kernel asks the channel to bring each
// member's own bot into the same conversation. Whether that is possible is a
// property of the platform, so it is an optional capability of the channel
// plugin: `core.registerCoInviteProvider?.(channelId, provider)`.
//
// The kernel decides WHO is invited (team, availability, own bot); the plugin
// only says what the platform did. A plugin never substitutes another bot
// for the one it was asked about, and it answers `needs_human` instead of
// working around a platform that lets only a person add a bot.
//
// Teams is the exception: its agent apps are provisioned by the kernel, which
// provides the `teams` capability itself. The Teams plugin only states
// `botChannelKey` and `scopeId` on its `bot_added` events.
//
// The kernel learns that a lead was added from `BotAddedEvent.botChannelKey`.
// A channel that does not state it has no co-invitation, with or without a
// provider.

import type { ChannelUserRef } from './incoming.js';
import type { ConversationType } from './conversationRoster.js';

export interface CoInviteRequest {
  readonly conversationId: string;
  readonly conversationType?: ConversationType;
  /** The lead's bot, already in the conversation. Same string as `asChannelKey`. */
  readonly leadChannelKey: string;
  /** The member's bot to bring in. Same string as `asChannelKey`. */
  readonly memberChannelKey: string;
  /**
   * The container the lead was added to when it is wider than the
   * conversation (`BotAddedEvent.scopeId`; Teams: the team's group id).
   */
  readonly scopeId?: string;
  /** The person who added the lead, when the channel reported one. */
  readonly addedBy?: ChannelUserRef;
}

/**
 * What the kernel asks a channel to take out again: the member's bot and the
 * room. The lead that left is named when the kernel still knows its bot; a
 * lead that was deleted since has none, and the removal must not depend on it.
 */
export type CoInviteRemovalRequest = Omit<CoInviteRequest, 'leadChannelKey' | 'addedBy'> & {
  readonly leadChannelKey?: string;
};

/** What the platform did. Returned, never thrown. */
export type CoInviteOutcome =
  /** The member's bot is now in the conversation. */
  | { readonly status: 'invited' }
  /** It was there before the request. */
  | { readonly status: 'already_present' }
  /**
   * The platform lets only a person add this bot here. `inviteUrl` is a link
   * a person can open to do it, when the platform has one. `detail` is
   * operator-readable and carries no secret.
   */
  | { readonly status: 'needs_human'; readonly detail?: string; readonly inviteUrl?: string }
  /** The attempt failed (missing permission, platform error). No secret in `detail`. */
  | { readonly status: 'failed'; readonly detail: string };

/** What the platform did with a request to take a bot out again. Returned, never thrown. */
export type CoInviteRemoval =
  /** The bot is no longer in the room. */
  | { readonly status: 'removed' }
  /** It was not there. */
  | { readonly status: 'already_absent' }
  /** It is still there (no permission, platform error, only a person can). No secret in `detail`. */
  | {
      readonly status: 'failed';
      readonly detail: string;
      /** The platform could not confirm it right now; asking again shortly may succeed. */
      readonly retryable?: boolean;
    };

export interface ConversationCoInviteProvider {
  /** The channel type this provider serves (`slack`, `teams`). */
  readonly channelType: string;
  /**
   * Bring the bot `memberChannelKey` into the conversation the bot
   * `leadChannelKey` is in. Idempotent: a bot that is already a member is
   * `already_present`.
   */
  invite(request: CoInviteRequest): Promise<CoInviteOutcome>;
  /**
   * Optional: take the bot `memberChannelKey` out of the room again. The
   * kernel asks only for a bot its own `invite` brought in, when the lead
   * left. `leadChannelKey` is the lead that left, when its bot is still
   * known. Absent = the channel cannot; the bot stays and the operator reads
   * that.
   */
  remove?(request: CoInviteRemovalRequest): Promise<CoInviteRemoval>;
}
