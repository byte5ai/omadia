// The orchestrator a routine runs on (#1598): the agent's own, with its
// plugin grants, emitter and speaker (#2045 / #2046), so a routine's answer
// passes the same identity guard and carries the same speaker.

import type { ChatTurnInput } from '@idaria/channel-sdk';
import {
  emitterOf,
  liveTurnStartOf,
  speakerOf,
  trackLiveTurn,
  type ChatAgentBundle,
} from '@idaria/orchestrator';

import type { OrchestratorLike } from './routineRunner.js';

/** The slug a routine's turn is listed under when it names no agent. */
const STANDARD_AGENT_SLUG = 'default';

/**
 * The routine's view of an agent bundle; `undefined` when there is none.
 *
 * ADR 0368 / ADR 0376: `runTurn` goes to the orchestrator directly, past the
 * agent's chat agent and with it the wrapper that lists every agent turn, so
 * the call is listed here. On the subscription CLI (#1763) the tool loop is
 * the CLI's and the run goes through the chat agent, which lists itself.
 */
export function routineOrchestratorOf(
  bundle: ChatAgentBundle | undefined,
  agentSlug: string | null,
): OrchestratorLike | undefined {
  const raw = bundle?.raw;
  if (!bundle || !raw) return undefined;
  const emitter = emitterOf(bundle.agent);
  const speaker = speakerOf(bundle.agent);
  const listedSlug = speaker?.slug ?? agentSlug ?? STANDARD_AGENT_SLUG;
  return {
    runTurn: (input) => trackLiveTurn(liveTurnStartOf(listedSlug, input), () => raw.runTurn(input)),
    ...(bundle.externalToolLoop ? { chat: (input: ChatTurnInput) => bundle.agent.chat(input) } : {}),
    ...(emitter ? { emitter } : {}),
    ...(speaker ? { speaker } : {}),
  };
}
