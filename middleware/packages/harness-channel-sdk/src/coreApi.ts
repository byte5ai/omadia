import type { RequestHandler, Router } from 'express';

import type { IncomingTurn, ChannelUserRef, PlatformIdentity } from './incoming.js';
import type { ChatStreamEvent } from './streamEvent.js';
import type { ConversationRosterProvider } from './conversationRoster.js';
import type { PeopleDirectoryProvider } from './peopleDirectory.js';
import type { DirectorySource } from './directorySource.js';
import type { ConversationMembershipEvent } from './membershipEvent.js';
import type { TargetedSendProvider } from './targetedSend.js';
import type { ConversationSendProvider } from './conversationSend.js';
import type { AgentIdentityProvider, DefaultChannelKeyProvider } from './agentIdentity.js';
import type { ConversationCoInviteProvider } from './coInvite.js';
import type { ConversationMessageEvent } from './conversationMessage.js';
import type { AttachmentReadResult } from './outgoing.js';
import type { ChannelIdentityLinks } from './channelIdentityLinks.js';
import type {
  ChannelReadinessProvider,
  MeetingSourceProvider,
  SessionEvent,
} from './sessionCapabilities.js';
import type { SessionCapabilitySnapshot } from '@idaria/plugin-api';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Authenticated session identity handed to a {@link ChannelSocketHandler}.
 * The core verifies the session cookie at upgrade time — BEFORE the WebSocket
 * handshake completes — so a handler only ever sees an authenticated peer.
 * Mirrors the kernel's session claims without coupling the SDK to its JWT
 * types. Claims only: the session token itself never reaches a handler.
 */
export interface ChannelSessionClaims {
  /** Stable per-user id within the issuing provider (the session `sub`). */
  subject: string;
  email: string;
  displayName: string;
  /** Provider the session was minted by ('local' | 'entra' | plugin id). */
  provider: string;
  /** idaria-Identity cluster root in the knowledge graph, when resolved. */
  idariaUserId?: string;
  /**
   * When the session that opened this socket expires, Unix epoch seconds. The
   * kernel closes the socket with 4401 at that moment; a handler never has to
   * enforce it and may only use it as a hint (e.g. to tell its client when the
   * socket will end). Optional only for hosts and tests that build claims by
   * hand — the kernel always sets it.
   */
  expiresAt?: number;
}

/**
 * A transport-agnostic WebSocket the core hands to a channel's
 * {@link ChannelSocketHandler}. Deliberately narrow — text frames only (canvas
 * protocol frames are JSON strings); no binary or backpressure API in v1. The
 * kernel owns the concrete `ws` implementation behind it.
 */
export interface ChannelSocket {
  /** Send one text frame. */
  send(data: string): void;
  /**
   * Subscribe to inbound text frames. The kernel delivers a frame only once it
   * has confirmed, shortly before, that the session still stands: when its
   * last check is older than a few seconds (`WS_SESSION_FRAME_RECHECK_MS`,
   * 5 s by default) the frame waits for a new one, and frames keep their
   * order. A revoked session closes the socket instead; a frame that arrives
   * while the session cannot be checked goes to `onRefusedMessage`.
   */
  onMessage(cb: (data: string) => void): void;
  /**
   * Subscribe to inbound frames the kernel withheld from `onMessage` because
   * it could not check the session at that moment (the account lookup failed
   * or timed out). The socket stays open, and the next frame is checked
   * again. Such a frame is not authorised: a handler may tell its client the
   * request did not run, so it can retry, or stop work this socket already
   * started, but must never start, read or change anything because of it.
   * Optional: without a subscriber a withheld frame is dropped.
   */
  onRefusedMessage?(cb: (data: string) => void): void;
  /**
   * Subscribe to socket close. Also fires the moment the kernel ends the
   * socket's session (expiry, revocation, channel deactivation), before the
   * peer has acknowledged the close.
   */
  onClose(cb: () => void): void;
  /** Close the socket (optional close code + reason). */
  close(code?: number, reason?: string): void;
  /**
   * The upgrade request that opened this socket (read-only). The session
   * cookie is removed from `headers.cookie`: handlers get the verified
   * claims, never the token.
   */
  readonly request: {
    url: string;
    headers: Record<string, string | string[] | undefined>;
  };
}

/**
 * Handler a channel registers for a WebSocket path. Invoked once per accepted
 * connection, AFTER the core has authenticated the upgrade — `session` is the
 * verified identity.
 */
export type ChannelSocketHandler = (
  socket: ChannelSocket,
  session: ChannelSessionClaims,
) => void;

/**
 * What channels call on the core. The core hands an instance of this to each
 * `ChannelPlugin.activate(ctx, core)`. Channels use it to drive orchestrator
 * turns, register routes (scoped to the channel so they can be deactivated
 * together), and resolve channel-native user refs to platform identities.
 */
export interface CoreApi {
  /**
   * Drive an orchestrator turn with the user's message. Returns a stream of
   * events the channel adapter translates to native format.
   *
   * Backed by the currently-active orchestrator (the `chatAgent` service). For
   * a folded {@link SemanticAnswer} (one `await`, no event loop) or richer
   * control, resolve the agent directly via `getChatAgent(ctx)` instead.
   */
  handleTurnStream(turn: IncomingTurn): AsyncIterable<ChatStreamEvent>;

  /**
   * Register an HTTP route owned by a specific channel. The core will
   * un-mount it (return 503) when the channel is deactivated, without
   * restarting the Express app.
   */
  registerRoute(
    channelId: string,
    method: HttpMethod,
    path: string,
    handler: RequestHandler,
  ): void;

  /**
   * Register a complete Express Router under a prefix. Useful for channels
   * that ship multiple endpoints (webhook, callback, file-proxy, …). Same
   * active-flag semantics: deactivating the channel makes all routes under
   * this prefix return 503 until re-activated.
   */
  registerRouter(channelId: string, prefix: string, router: Router): void;

  /**
   * Resolve a channel-native user reference to a platform identity. v1 is
   * a passthrough (one PlatformIdentity per ChannelUserRef; no cross-channel
   * merging yet). Slice 2.5 introduces the mapping table.
   */
  resolveIdentity(ref: ChannelUserRef): Promise<PlatformIdentity>;

  /** Channel-scoped logger. Always prefixed with the channel id in output. */
  log(level: LogLevel, message: string, context?: Record<string, unknown>): void;

  /**
   * Register a WebSocket endpoint owned by a channel. The core authenticates
   * the upgrade (session cookie) and rejects unauthenticated peers BEFORE the
   * handshake completes — the handler only ever receives an authenticated
   * socket plus its verified {@link ChannelSessionClaims}. Same active-flag
   * lifecycle as {@link registerRoute}: deactivating the channel rejects new
   * upgrades and closes its live sockets.
   *
   * Inbound frames are capped by the kernel (32 MiB for channel sockets): a
   * frame above the cap closes the socket with code 1009 (message too big).
   * Channel sockets always use session-cookie auth — custom authenticators
   * are a kernel-only capability.
   *
   * The socket lives no longer than the session that opened it. The kernel
   * closes it with **4401** at the session's `exp` (`session.expiresAt`) and
   * with **4403** once the session is revoked (sign-out, password reset,
   * disable, delete) or the identity is no longer authorised — on this
   * replica at once; on any other before the socket's next frame reaches the
   * handler (every frame rides on a session check at most a few seconds
   * old), and within a minute for a socket that sends nothing. From that
   * moment no further frame reaches the handler and `onClose` fires. While
   * the session cannot be checked at all, frames are withheld
   * (`onRefusedMessage`) and the socket stays open. A renewal extends the
   * cookie, not an open socket: the client reconnects with its current
   * cookie. Handlers must not cache authorisation beyond the socket's life,
   * and must not re-implement this check.
   *
   * Optional: present only when the kernel wired a WebSocket registry into
   * `createCoreApi`. Channels MUST feature-detect
   * (`typeof core.registerWebSocket === 'function'`) before using it.
   */
  registerWebSocket?(
    channelId: string,
    path: string,
    handler: ChannelSocketHandler,
  ): void;

  /**
   * #1993 / ADR-0222 — read the bytes of an outgoing attachment
   * (`OutgoingAttachment.url`, `OutgoingFileAttachment.url`) in-process, for a
   * platform that cannot fetch the URL itself (a `localhost` base URL, a
   * private network) or that wants an upload anyway. Works for attachments
   * served under an operator-granted public path of this kernel (diagrams,
   * generated documents); anything else is `not_kernel_attachment` and the
   * channel falls back to the URL. Never throws.
   *
   * Optional — feature-detect (`typeof core.readAttachment === 'function'`).
   * A channel that still fails to deliver shows the user a visible "file
   * could not be delivered" note instead of only logging.
   */
  readAttachment?(url: string): Promise<AttachmentReadResult>;

  /**
   * Register the channel's participant-roster capability (#330 B1). Optional:
   * present only when the kernel wired a roster registry into `createCoreApi`.
   * Channels MUST feature-detect
   * (`typeof core.registerRosterProvider === 'function'`) before using it.
   * Same active-flag lifecycle as routes: the kernel drops the provider when
   * the channel deactivates.
   */
  registerRosterProvider?(channelId: string, provider: ConversationRosterProvider): void;

  /**
   * Register the channel's people-directory capability (Conductor human-step
   * principal resolution: "Eskalation an Teresita Biel" → her routing key).
   * Optional — same feature-detect
   * (`typeof core.registerPeopleDirectoryProvider === 'function'`) and
   * deactivate lifecycle as {@link registerRosterProvider}. One provider per
   * channel type; the first registrant owns it.
   */
  registerPeopleDirectoryProvider?(channelId: string, provider: PeopleDirectoryProvider): void;

  /**
   * ADR-0300 — contribute the people directory of one tenant (Teams: Graph
   * `/users/delta`). The kernel stores the people, runs the sync and
   * deprovisions leavers; the plugin only reads. Optional — feature-detect
   * (`typeof core.registerDirectorySource === 'function'`). One source per
   * `(source, tenantId)`; the first registrant owns it, a foreign registration
   * throws, deactivation drops the plugin's sources.
   */
  registerDirectorySource?(channelId: string, source: DirectorySource): void;

  /**
   * Register the channel's targeted-send (DM one participant) capability
   * (#330 B3). Optional — same feature-detect + deactivate lifecycle as
   * {@link registerRosterProvider}. Principal→user resolution (incl. role
   * fan-out) happens in the kernel; the provider only ever delivers to one
   * already-resolved user.
   */
  registerTargetedSendProvider?(channelId: string, provider: TargetedSendProvider): void;

  /**
   * Emit a conversation-membership event (#330 B2): the agent was invited,
   * members joined/left. Optional — feature-detect. Fire-and-forget from the
   * adapter's perspective; the kernel fans it out to subscribers (e.g. a
   * Facilitator waiting for its `bot_added` handshake trigger).
   */
  emitConversationEvent?(event: ConversationMembershipEvent): void;

  /**
   * Register the channel's conversation-addressed proactive-send capability
   * (#330 C3b — group nudges). Optional — same feature-detect + deactivate
   * lifecycle as {@link registerTargetedSendProvider}.
   */
  registerConversationSendProvider?(channelId: string, provider: ConversationSendProvider): void;

  /**
   * Register the channel's per-agent bots (spec 2042 §5.3): the plugin can run
   * one bot per agent next to its default bot. Optional — same feature-detect
   * + deactivate lifecycle as {@link registerRosterProvider}; one provider per
   * channel type, the first registrant owns it. See {@link AgentIdentityProvider}.
   */
  registerAgentIdentityProvider?(channelId: string, provider: AgentIdentityProvider): void;

  /**
   * Name the channel's own default bot when the plugin registers no
   * {@link AgentIdentityProvider} (Teams). Optional — same feature-detect +
   * deactivate lifecycle as {@link registerRosterProvider}; one provider per
   * channel type. See {@link DefaultChannelKeyProvider}.
   */
  registerDefaultChannelKeyProvider?(channelId: string, provider: DefaultChannelKeyProvider): void;

  /**
   * ADR-0386 — the channel can bring an agent's bot into a conversation
   * another of its bots is in (co-invitation of a team). Optional — same
   * feature-detect + deactivate lifecycle as {@link registerRosterProvider};
   * one provider per channel type. See {@link ConversationCoInviteProvider}.
   */
  registerCoInviteProvider?(channelId: string, provider: ConversationCoInviteProvider): void;

  /**
   * Emit an inbound conversation message (#2043): every human message, edit,
   * deletion, reaction and card answer in a conversation an agent moderates.
   * Optional — feature-detect. Fire-and-forget; the kernel stores the event
   * only when the receiving identity holds a subscription for the
   * conversation and drops it otherwise, so an adapter may emit without
   * asking first.
   */
  emitConversationMessage?(event: ConversationMessageEvent): void;

  /**
   * #2086 — `emitConversationMessage` for an adapter that must know what
   * became of the message. `answeredCard` is `true` when the kernel took it as
   * the typed answer to an open question (a card or poll it posted as plain
   * text) and stored it as a `card_answer`: the adapter then starts NO turn
   * for the message, or the agent would also answer "2". Resolves when the
   * kernel has decided; never rejects. Optional — feature-detect; absent, use
   * `emitConversationMessage` and start the turn as before.
   */
  reportConversationMessage?(event: ConversationMessageEvent): Promise<{ answeredCard: boolean }>;

  /**
   * Does the identity `channelKey` receive EVERY message of this conversation
   * (#2043)? Synchronous and kernel-cached, because the adapter asks it on
   * the hot path to decide whether its mention gate applies. `false` for
   * anything not positively subscribed. Optional — feature-detect; absent
   * means the mention gate always applies.
   */
  isAllMessagesSubscribed?(channelType: string, conversationId: string, channelKey: string): boolean;

  /**
   * #2089 — what the identity `channelKey` is handed of this conversation:
   * `all` (every human message, the mention gate is lifted), `addressed`
   * (emit a message that mentions the bot, replies to one of its messages or
   * answers one of its cards, with `addressedToBot` set for a mention; the
   * ordinary mention turn still runs) or `none`. Synchronous and
   * kernel-cached like `isAllMessagesSubscribed`, which stays `true` exactly
   * for `all`. Optional — feature-detect.
   */
  conversationDelivery?(channelType: string, conversationId: string, channelKey: string): 'all' | 'addressed' | 'none';

  /**
   * Register the channel's readiness check (#2043): installed, may read all
   * messages, can post. Optional — same feature-detect + deactivate lifecycle
   * as {@link registerRosterProvider}.
   */
  registerReadinessProvider?(channelId: string, provider: ChannelReadinessProvider): void;

  /**
   * Register a meeting source (#2077): what a session offers as inputs and
   * outputs. Optional — same lifecycle as {@link registerRosterProvider}.
   */
  registerMeetingSourceProvider?(channelId: string, provider: MeetingSourceProvider): void;

  /**
   * Report that a session's capabilities changed (audio joined, cards became
   * available). Optional — feature-detect. Fire-and-forget.
   */
  emitSessionCapabilities?(snapshot: SessionCapabilitySnapshot): void;

  /**
   * Report a meeting lifecycle event: started, ended, a participant joined or
   * left (#2043). Optional — feature-detect. Fire-and-forget; emit every
   * event, the kernel drops what no subscribed engine listens for.
   */
  emitSessionEvent?(event: SessionEvent): void;

  /**
   * ADR-0225 — link a channel account to an idaria account through the
   * kernel (channel-sdk 0.3.19). Optional — feature-detect; without it a
   * channel must not claim a link ("allowed to chat", never "connected as").
   */
  channelIdentityLinks?: ChannelIdentityLinks;
}
