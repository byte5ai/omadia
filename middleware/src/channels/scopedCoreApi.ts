// CoreApi as ONE channel plugin sees it (#2043).
//
// `createCoreApi` builds a single object for the whole kernel, and every
// method that needs to know the caller takes a `channelId` the caller passes
// itself. That was acceptable while the worst a wrong id could do was a
// mislabelled log line. It is not for what #2043 added: an inbound message
// event is the kernel's authoritative record of who wrote what, and the
// membership event behind the presence check says "this bot is in this
// conversation". A second channel plugin must not be able to state either
// for a channel type it does not serve.
//
// So the channel registry hands each plugin a view of the CoreApi that is
// bound to it: the plugin's own id is stamped on what it emits and registers,
// and anything for a channel type ANOTHER plugin holds is dropped (events) or
// refused (providers).
//
// WHICH PLUGIN HOLDS A CHANNEL TYPE is decided the way every provider
// registry here already decides it: the first plugin that acts for a type
// owns it until it deactivates (`ChannelTypeClaims`). It cannot be read from
// the plugin id: `@idaria/channel-teams` serves `teams`, and the id-derived
// type of that plugin is the id itself. A channel plugin registers its
// providers while it activates, so the real owner holds its type before any
// event flows.
//
// Scope, deliberately narrow: the facilitator surfaces and the membership
// event. Turn handling, routes and the older provider registries keep their
// existing contract; they have their own ownership rules.

import type {
  AgentIdentityProvider,
  ChannelIdentityLinks,
  ChannelReadinessProvider,
  ChatStreamEvent,
  ConversationMembershipEvent,
  ConversationMessageEvent,
  CoreApi,
  ConversationCoInviteProvider,
  DefaultChannelKeyProvider,
  DirectorySource,
  IncomingTurn,
  MeetingSourceProvider,
  SessionEvent,
} from '@idaria/channel-sdk';
import { CHANNEL_TYPE_BY_USER_KIND } from './turnOriginGuard.js';
import type { SessionCapabilitySnapshot } from '@idaria/plugin-api';

/** Which channel plugin acts for which channel type. First claim wins; a
 *  deactivated plugin's claims are released. */
export class ChannelTypeClaims {
  private readonly owners = new Map<string, string>();

  /** `true` when `channelId` holds `channelType` (claiming it if free). */
  claim(channelId: string, channelType: string): boolean {
    const owner = this.owners.get(channelType);
    if (owner === undefined) {
      this.owners.set(channelType, channelId);
      return true;
    }
    return owner === channelId;
  }

  ownerOf(channelType: string): string | undefined {
    return this.owners.get(channelType);
  }

  /** The channel types `channelId` holds, sorted. */
  typesOf(channelId: string): string[] {
    return [...this.owners].filter(([, owner]) => owner === channelId).map(([type]) => type).sort();
  }

  release(channelId: string): void {
    for (const [channelType, owner] of this.owners) {
      if (owner === channelId) this.owners.delete(channelType);
    }
  }
}

export function scopeCoreApiToChannel(
  core: CoreApi,
  channelId: string,
  claims: ChannelTypeClaims,
  log: (message: string) => void = () => undefined,
): CoreApi {
  /** `true` (and logged) when the type belongs to another channel plugin. */
  const foreign = (what: string, stated: unknown): boolean => {
    if (typeof stated === 'string' && stated.length > 0 && claims.claim(channelId, stated)) return false;
    log(
      `[channels] ${channelId} tried to ${what} for channel type '${String(stated)}', which ${
        typeof stated === 'string' && claims.ownerOf(stated) ? `belongs to ${claims.ownerOf(stated)!}` : 'is not a channel type'
      } — ignored`,
    );
    return true;
  };
  const refuse = (what: string, stated: unknown): never => {
    throw new Error(
      `channel '${channelId}' cannot register ${what} for '${String(stated)}': the channel type belongs to '${
        typeof stated === 'string' ? (claims.ownerOf(stated) ?? 'nobody') : 'nobody'
      }'`,
    );
  };

  const scoped: CoreApi = { ...core };

  // ADR-0300 — a directory source is registered under this channel, whatever
  // id the plugin passes, so deactivation drops exactly its own.
  if (core.registerDirectorySource) {
    const register = core.registerDirectorySource.bind(core);
    scoped.registerDirectorySource = (_channelId: string, source: DirectorySource): void => register(channelId, source);
  }

  // #2324 / ADR-0302 — a turn is this channel's own: its id is stamped (the
  // dispatcher reads it for the manifest block and the reserved `api` origin),
  // an origin of another channel's type is dropped, and a sender of another
  // channel's kind is refused before any identity is minted from it.
  if (typeof core.handleTurnStream === 'function') {
    const handleTurnStream = core.handleTurnStream.bind(core);
    scoped.handleTurnStream = (turn: IncomingTurn): AsyncIterable<ChatStreamEvent> => {
      const userKindType = turn?.userRef ? CHANNEL_TYPE_BY_USER_KIND[turn.userRef.kind] : undefined;
      if (userKindType !== undefined && foreign('start a turn as a sender', userKindType)) {
        // eslint-disable-next-line require-yield -- a refused turn yields nothing; the throw is its only event
        return (async function* (): AsyncIterable<ChatStreamEvent> {
          throw new Error(
            `channel '${channelId}' cannot start a turn for a '${turn.userRef.kind}' sender: channel type '${userKindType}' belongs to another channel`,
          );
        })();
      }
      const origin = turn?.metadata?.['origin'] as { channelType?: unknown } | undefined;
      const originType = origin !== null && typeof origin === 'object' ? origin.channelType : undefined;
      const reserved = typeof originType === 'string' && ['http', 'api'].includes(originType.trim().toLowerCase());
      const dropOrigin = originType !== undefined && !reserved && foreign('state a turn origin', originType);
      let metadata = turn?.metadata;
      if (dropOrigin && metadata) {
        const { origin: _dropped, ...rest } = metadata;
        metadata = rest;
      }
      return handleTurnStream({ ...turn, channelId, ...(metadata ? { metadata } : {}) });
    };
  }

  if (core.emitConversationMessage) {
    const emit = core.emitConversationMessage;
    scoped.emitConversationMessage = (event: ConversationMessageEvent): void => {
      if (event === null || typeof event !== 'object' || foreign('emit a message event', event.channelType)) return;
      emit({ ...event, channelId });
    };
  }
  if (core.reportConversationMessage) {
    const report = core.reportConversationMessage;
    // Same rule as `emitConversationMessage`: a channel reports its own
    // messages only, stamped with its own id. A refused or malformed event is
    // not an answer, so the channel starts its turn as usual.
    scoped.reportConversationMessage = (event: ConversationMessageEvent): Promise<{ answeredCard: boolean }> => {
      if (event === null || typeof event !== 'object' || foreign('report a message event', event.channelType)) {
        return Promise.resolve({ answeredCard: false });
      }
      return report({ ...event, channelId });
    };
  }
  if (core.emitSessionEvent) {
    const emit = core.emitSessionEvent;
    scoped.emitSessionEvent = (event: SessionEvent): void => {
      if (event === null || typeof event !== 'object' || foreign('emit a session event', event.channelType)) return;
      emit({ ...event, channelId });
    };
  }
  if (core.emitSessionCapabilities) {
    const emit = core.emitSessionCapabilities;
    scoped.emitSessionCapabilities = (snapshot: SessionCapabilitySnapshot): void => {
      if (
        snapshot === null ||
        typeof snapshot !== 'object' ||
        foreign('report session capabilities', snapshot.channelType)
      ) {
        return;
      }
      emit(snapshot);
    };
  }
  if (core.emitConversationEvent) {
    const emit = core.emitConversationEvent;
    scoped.emitConversationEvent = (event: ConversationMembershipEvent): void => {
      if (event === null || typeof event !== 'object') return;
      // `channelType` is optional on a membership event. A stated one must be
      // the plugin's own; without one the event passes as it always did (it
      // then carries no channel type the presence check could match).
      if (event.channelType !== undefined && foreign('emit a membership event', event.channelType)) return;
      emit({ ...event, channelId });
    };
  }
  if (core.isAllMessagesSubscribed) {
    const ask = core.isAllMessagesSubscribed;
    // A plugin learns about subscriptions of its own channel type only.
    scoped.isAllMessagesSubscribed = (type, conversationId, channelKey): boolean =>
      typeof type === 'string' && claims.claim(channelId, type) && ask(type, conversationId, channelKey);
  }
  if (core.channelIdentityLinks) {
    scoped.channelIdentityLinks = scopeIdentityLinks(core.channelIdentityLinks, (type) =>
      !foreign('link a channel account', type),
    );
  }
  // Provider registrations: stamped with the plugin's own id, and each one is
  // a claim on its channel type. The older registries keep their own
  // first-registrant rule; claiming here keeps the two views in step.
  const claimed = <P extends { channelType: string }>(
    what: string,
    register: ((id: string, provider: P) => void) | undefined,
  ): ((id: string, provider: P) => void) | undefined =>
    register &&
    ((_stated: string, provider: P): void => {
      if (!provider || typeof provider.channelType !== 'string' || !claims.claim(channelId, provider.channelType)) {
        refuse(what, provider?.channelType);
      }
      register(channelId, provider);
    });
  const withClaim = {
    registerReadinessProvider: claimed<ChannelReadinessProvider>('a readiness provider', core.registerReadinessProvider),
    registerMeetingSourceProvider: claimed<MeetingSourceProvider>('a meeting source', core.registerMeetingSourceProvider),
    registerRosterProvider: claimed('a roster provider', core.registerRosterProvider),
    registerTargetedSendProvider: claimed('a targeted-send provider', core.registerTargetedSendProvider),
    registerConversationSendProvider: claimed('a conversation-send provider', core.registerConversationSendProvider),
    registerAgentIdentityProvider: claimed<AgentIdentityProvider>('an agent-identity provider', core.registerAgentIdentityProvider),
    // The default bot is the one unknown bot the Conductor routes to the
    // fallback agent: only the plugin that holds the channel type may name it.
    registerDefaultChannelKeyProvider: claimed<DefaultChannelKeyProvider>(
      'a default-key provider',
      core.registerDefaultChannelKeyProvider,
    ),
    // ADR-0386 — bringing a bot into a conversation is the channel type
    // holder's to do.
    registerCoInviteProvider: claimed<ConversationCoInviteProvider>('a co-invite provider', core.registerCoInviteProvider),
  };
  for (const [name, fn] of Object.entries(withClaim)) {
    if (fn) (scoped as unknown as Record<string, unknown>)[name] = fn;
  }
  return scoped;
}

/**
 * ADR-0225 — a plugin links accounts of its own channel type only. Listing
 * accounts names no channel type and passes through.
 */
function scopeIdentityLinks(
  links: ChannelIdentityLinks,
  owns: (channelType: unknown) => boolean,
): ChannelIdentityLinks {
  const unsupported = { ok: false, reason: 'unsupported_channel' } as const;
  return {
    listLinkableAccounts: (cookie) => links.listLinkableAccounts(cookie),
    offerLink: async (cookie, request) =>
      request && owns(request.channelType) ? links.offerLink(cookie, request) : unsupported,
    redeemLink: async (request) => (request && owns(request.channelType) ? links.redeemLink(request) : unsupported),
    linkOf: async (request) => (request && owns(request.channelType) ? links.linkOf(request) : null),
    unlink: async (cookie, request) =>
      request && owns(request.channelType) ? links.unlink(cookie, request) : unsupported,
  };
}
