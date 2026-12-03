// /api/v1/operator/turns (ADR 0368) — the turns agents are working on now.
//
//   GET /   { running, recent, linger_ms, generated_at }
//
// `running` are the turns in flight in THIS process, `recent` the ones that
// ended within `linger_ms` (so a reader polling every few seconds also sees a
// short turn). Per turn: the agent, the channel type and conversation id it
// came through, what started it (`origin`, ADR 0376), the asking agent and
// the asking turn of a consultation, and the tools it is waiting for, each
// with the plugin that owns it. Never message text, tool input or output, a
// user id or a principal.

import { Router, type Request, type Response } from 'express';

import {
  LIVE_TURN_LINGER_MS,
  type LiveTurn,
  type LiveTurnOrigin,
  type LiveTurnOriginKind,
  type LiveTurnSnapshot,
} from '@idaria/orchestrator';

/** The prefix the subscription CLI puts in front of an idaria tool's name. */
const CLI_TOOL_PREFIX = 'mcp__idaria__';

export interface OperatorTurnsDeps {
  readonly snapshot: () => LiveTurnSnapshot;
  /** The plugin that registered a tool; `undefined` for a kernel tool. */
  readonly toolOwner: (toolName: string) => string | undefined;
  readonly now?: () => number;
}

interface ToolDto {
  readonly name: string;
  readonly plugin_id: string | null;
}

function toolDto(deps: OperatorTurnsDeps, rawName: string): ToolDto {
  const name = rawName.startsWith(CLI_TOOL_PREFIX) ? rawName.slice(CLI_TOOL_PREFIX.length) : rawName;
  return { name, plugin_id: deps.toolOwner(name) ?? null };
}

/** ADR 0376 — what started the turn; `null` when nothing names it. */
interface OriginDto {
  readonly kind: LiveTurnOriginKind;
  readonly ref: string | null;
}

function originDto(origin: LiveTurnOrigin | undefined): OriginDto | null {
  return origin ? { kind: origin.kind, ref: origin.ref ?? null } : null;
}

function turnDto(deps: OperatorTurnsDeps, turn: LiveTurn): Record<string, unknown> {
  return {
    id: turn.id,
    agent_slug: turn.agentSlug,
    channel_type: turn.channelType ?? null,
    conversation_id: turn.conversationId ?? null,
    asked_by: turn.askedBy ?? null,
    asked_by_turn: turn.askedByTurn ?? null,
    origin: originDto(turn.origin),
    started_at: new Date(turn.startedAt).toISOString(),
    ended_at: turn.endedAt !== undefined ? new Date(turn.endedAt).toISOString() : null,
    tools: turn.tools.map((tool) => ({
      ...toolDto(deps, tool.name),
      started_at: new Date(tool.startedAt).toISOString(),
    })),
    tools_used: turn.toolsUsed.map((name) => toolDto(deps, name)),
  };
}

export function createOperatorTurnsRouter(deps: OperatorTurnsDeps): Router {
  const router = Router();
  router.get('/', (_req: Request, res: Response) => {
    const { running, recent } = deps.snapshot();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      running: running.map((turn) => turnDto(deps, turn)),
      recent: recent.map((turn) => turnDto(deps, turn)),
      linger_ms: LIVE_TURN_LINGER_MS,
      generated_at: new Date((deps.now ?? Date.now)()).toISOString(),
    });
  });
  return router;
}
