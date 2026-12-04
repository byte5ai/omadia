import type { AgentSpeaker, PluginContext, SystemNotice } from '@idaria/plugin-api';

import type { ChatAgent } from './chatAgent.js';
import { getChatAgent } from './chatAgentService.js';

/**
 * Per-binding channel routing seam (US7).
 *
 * The platform's multi-orchestrator registry builds one *scoped* orchestrator
 * per Agent — each carrying only the domain tools its enabled plugins grant.
 * Inbound channel turns must reach the Agent the operator *bound* to their
 * `(channel_type, channel_key)`, not the shared, fully-tooled `chatAgent`
 * singleton. The orchestrator plugin publishes a {@link ChannelBindingResolver}
 * under {@link CHANNEL_RESOLVER_SERVICE} that does exactly that lookup.
 *
 * A channel adapter that holds a *single* agent across many conversations
 * (Teams, Telegram) must therefore resolve the agent **per turn** — keyed by
 * the conversation's `(channelType, channelKey)` — rather than caching
 * `getChatAgent(ctx)` once at activate(). {@link resolveChatAgentForChannel}
 * is the blessed way to do that: it consults the resolver and degrades to the
 * shared singleton when no binding (and no platform fallback Agent) matches, so
 * deployments without the multi-orchestrator registry behave exactly as before.
 */

/**
 * Service-registry key under which the orchestrator plugin publishes its
 * channel resolver. Stable contract — channels resolve it by this name.
 */
export const CHANNEL_RESOLVER_SERVICE = 'channelResolver';

/**
 * #2055 — `bound`: the turn belongs to this agent. `reject`: no agent answers;
 * {@link ChannelResolveResult.notice} says why, in a `system` notice the
 * sender should get. There is no fallback agent (spec 2042 INV-7).
 */
export type ChannelResolveDecision = 'bound' | 'reject';

/** #2055 — who sent the turn and what they addressed, as far as the channel knows. */
export interface ChannelRouteContext {
  /**
   * The sender as a principal: `turnPrincipal(userRef, origin.principal)` /
   * `channelUserPrincipal(userRef)` from this SDK — the one form for every
   * channel. Without it only agents available to everyone answer, and
   * `/agent` cannot store a selection.
   */
  readonly principal?: string;
  /** An agent slug the sender addressed explicitly. */
  readonly explicitSlug?: string;
  /** Locale for the notice text (`de`, `en`). */
  readonly locale?: string;
  /**
   * ADR-0386 — the conversation the turn happens in. State it when
   * `channelKey` is an agent's own bot: the kernel then knows the room, and a
   * team member that came along with its lead can be addressed there by
   * people who may use the lead.
   */
  readonly conversationId?: string;
  /**
   * ADR-0386 — the room when it is wider than the conversation: the same
   * value the channel states as `scopeId` on its membership events (Teams:
   * the group id of the team). The channel says what its room is.
   */
  readonly scopeId?: string;
}

/** What {@link ChannelBindingResolver.resolve} returns for a lookup. */
export interface ChannelResolveResult {
  readonly decision: ChannelResolveDecision;
  /**
   * The {@link ChatAgent} to hand the turn's text to — ALWAYS present when
   * the platform has a registry, on `reject` too. It handles `/agent <name>`,
   * `/agent` and `/agents` itself (the management layer stores the selection
   * and answers as `system`); on `bound` every other message reaches the
   * agent, on `reject` it is answered with {@link notice} from `system`. A
   * channel just passes the text through.
   */
  readonly chatAgent?: ChatAgent;
  /**
   * `true` iff the key IS the agent's provisioned identity — the bot that
   * was registered to BE this agent — rather than a binding an operator (or
   * the auto-bind sweep) chose for it.
   *
   * Only matters for an adapter that probes MORE THAN ONE key per turn.
   * Teams has two: the conversation the message arrived in, and the bot's own
   * `28:<appId>`. Several provisioned bots can share one group chat, so a hit
   * on the conversation identifies the chat, never the bot — prefer an
   * exclusive hit over any other, no matter which key you probed first.
   *
   * Optional and additive. Older platforms never set it and adapters that
   * ignore it behave exactly as they did before.
   */
  readonly exclusive?: boolean;
  /**
   * #2055 — with `reject`: the `system` notice for the sender (the agent is
   * disabled, deleted or not available to them, or nothing addressed an
   * agent). Post it with speaker `system`, never as an agent's answer.
   */
  readonly notice?: SystemNotice;
  /**
   * #2045 — with `bound`: the agent that will answer, known before the answer
   * (name, avatar), so a channel can show it or acknowledge long work in the
   * agent's own name.
   */
  readonly speaker?: AgentSpeaker;
  /**
   * #2055 — why this agent (or this refusal) was chosen: `identity` (the key
   * IS the agent's own bot), `explicit` (addressed by slug or id),
   * `selection` (the sender's `/agent` choice), `binding` (an operator bound
   * the key) or `default` (the default-agent table). An adapter that probes
   * more than one key per turn prefers a decided match (`identity`,
   * `explicit`, `selection`, `binding`) over `default`, which every key
   * answers alike. Absent on older platforms.
   */
  readonly match?: 'identity' | 'explicit' | 'selection' | 'binding' | 'default';
}

/**
 * Structural view of the orchestrator's `ChannelResolver` — the only surface a
 * channel plugin consumes. Kept structural so the SDK does not take a build
 * dependency on `@idaria/orchestrator`.
 */
export interface ChannelBindingResolver {
  resolve(channelType: string, channelKey: string, context?: ChannelRouteContext): ChannelResolveResult;
  /**
   * #2045 / #2059 — explicit addressing by agent id (a canvas, a UI with an
   * agent picker): that agent, checked like any routing target (enabled,
   * not deleted, available to the sender in this channel), or `reject` with
   * the notice naming it. Never another agent.
   */
  resolveAgent?(
    agentId: string,
    target: { readonly channelType: string; readonly channelKey: string },
    context?: ChannelRouteContext,
  ): ChannelResolveResult;
}

/**
 * Resolve the {@link ChatAgent} bound to a given `(channelType, channelKey)`
 * via the platform {@link CHANNEL_RESOLVER_SERVICE}, falling back to the shared
 * singleton agent ({@link getChatAgent}) only when the resolver service is not
 * published (no multi-orchestrator registry — e.g. a Postgres-less minimal
 * deployment, where the singleton IS the deployment's orchestrator).
 *
 * byte5ai/idaria#1598 — a resolver REJECT (no binding and no platform
 * fallback Agent, or a provisioned bot whose Agent is not servable) returns
 * `undefined`: the turn is refused, never answered by an orchestrator nobody
 * bound to this key.
 *
 * Call this **per turn**. A channel adapter that caches the result at
 * activate() defeats per-binding routing and hot config reloads — the whole
 * point of the seam.
 *
 * Returns `undefined` when the resolver rejects, or when no singleton is
 * available (orchestrator plugin inactive); callers SHOULD surface a clear
 * "no orchestrator for this conversation" message rather than silently
 * dropping the turn.
 *
 * @example
 * // Teams: channelType is constant for the plugin; channelKey is the
 * // conversation id the operator binds in the dashboard.
 * const agent = resolveChatAgentForChannel(ctx, 'teams', conversationId);
 * if (!agent) throw new Error('orchestrator unavailable');
 * const answer = await agent.chat({ userMessage, sessionScope, userId });
 */
export function resolveChatAgentForChannel(
  ctx: PluginContext,
  channelType: string,
  channelKey: string,
  context?: ChannelRouteContext,
): ChatAgent | undefined {
  const resolver = ctx.services.get<ChannelBindingResolver>(
    CHANNEL_RESOLVER_SERVICE,
  );
  if (resolver) {
    const result = resolver.resolve(channelType, channelKey, context);
    // #2055 — on `reject` the agent answers with the `system` notice and
    // handles `/agent`; `undefined` only from an older platform.
    return result.chatAgent;
  }
  return getChatAgent(ctx);
}

/**
 * #2055 — the full routing result for a `(channelType, channelKey)`: the
 * decision, the {@link ChannelResolveResult.notice} of a `reject` and the
 * {@link ChannelResolveResult.speaker} of the agent that will answer — what
 * {@link resolveChatAgentForChannel} drops on the way to the bare ChatAgent.
 *
 * `undefined` when the platform has no {@link CHANNEL_RESOLVER_SERVICE}
 * (no multi-agent registry): the caller then uses the shared singleton, as
 * `resolveChatAgentForChannel` does.
 */
export function resolveChannelRoute(
  ctx: PluginContext,
  channelType: string,
  channelKey: string,
  context?: ChannelRouteContext,
): ChannelResolveResult | undefined {
  return ctx.services
    .get<ChannelBindingResolver>(CHANNEL_RESOLVER_SERVICE)
    ?.resolve(channelType, channelKey, context);
}
