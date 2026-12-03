// The turns agents are working on right now (ADR 0368).
//
// One process-local list, filled by the outermost layer of every agent's chat
// agent (`withAgentTurnExecution`) and read by the operator route
// `GET /api/v1/operator/turns`. It holds where a turn runs and which tools it
// is waiting for: no message text, no tool input or output, no person.
//
// A stream reports its tool calls as events. A non-streamed call (`chat()`,
// the way Teams and Telegram ask) has no events to read, so the loop that
// runs its tools reports them itself (`trackLiveTurnTool`,
// `noteLiveTurnEvent`) to the turn around it.
//
// A turn leaves the list when its call settles or its stream ends, whichever
// way (answer, error, the consumer hanging up). A stream nobody drains and
// nobody closes cannot be seen ending, so a turn older than
// {@link LIVE_TURN_MAX_AGE_MS} is dropped when the list is read.

import { AsyncLocalStorage } from 'node:async_hooks';

import type { ChatStreamEvent, ChatTurnInput } from '@idaria/channel-sdk';
import { channelConversationId } from './channelConversationId.js';
import { currentConsultation } from './consultation/consultationScope.js';
import { WEB_ACCOUNT_CHANNEL_TYPE } from './webAccountOrigin.js';

/** How long an ended turn stays readable, so a reader that asks every few
 *  seconds also sees a turn shorter than its interval. */
export const LIVE_TURN_LINGER_MS = 15_000;
/** A running turn older than this is taken for abandoned and dropped. */
export const LIVE_TURN_MAX_AGE_MS = 60 * 60_000;
/** Ended turns kept at most; the oldest go first. */
const MAX_ENDED = 200;
/** The web chat's type in the routing tables (`WEB_CHANNEL_TYPE` in the chat
 *  route); its turns state the account room's origin type instead. */
const WEB_ROUTING_CHANNEL_TYPE = 'web';

export interface LiveTurnTool {
  readonly name: string;
  readonly startedAt: number;
}

export interface LiveTurn {
  readonly id: string;
  readonly agentSlug: string;
  /** The channel type as the routing tables name it; absent for a turn no
   *  channel started (a routine, a trigger, a workflow step). */
  readonly channelType?: string;
  /** The channel's own id of the conversation, where the turn has one. */
  readonly conversationId?: string;
  /** The agent whose turn asked for this one (a consultation). */
  readonly askedBy?: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  /** Tool calls the turn is waiting for right now. */
  readonly tools: readonly LiveTurnTool[];
  /** Tools the turn has called so far, each name once, in first-call order. */
  readonly toolsUsed: readonly string[];
}

export interface LiveTurnSnapshot {
  readonly running: readonly LiveTurn[];
  /** Ended within {@link LIVE_TURN_LINGER_MS}, newest first. */
  readonly recent: readonly LiveTurn[];
}

export interface LiveTurnStart {
  readonly agentSlug: string;
  readonly channelType?: string;
  readonly conversationId?: string;
  readonly askedBy?: string;
}

/** What the owner of one turn reports. Every method is safe to call after `end`. */
export interface LiveTurnHandle {
  toolStarted(callId: string, name: string): void;
  toolEnded(callId: string): void;
  end(): void;
}

interface Entry {
  readonly id: string;
  readonly start: LiveTurnStart;
  readonly startedAt: number;
  endedAt: number | undefined;
  readonly open: Map<string, LiveTurnTool>;
  readonly used: Set<string>;
}

function view(entry: Entry): LiveTurn {
  return {
    id: entry.id,
    ...entry.start,
    startedAt: entry.startedAt,
    ...(entry.endedAt !== undefined ? { endedAt: entry.endedAt } : {}),
    tools: [...entry.open.values()],
    toolsUsed: [...entry.used],
  };
}

export class LiveTurnRegistry {
  private readonly running = new Map<string, Entry>();
  private ended: Entry[] = [];
  private sequence = 0;

  constructor(private readonly now: () => number = Date.now) {}

  begin(start: LiveTurnStart): LiveTurnHandle {
    this.dropAbandoned();
    this.sequence += 1;
    const entry: Entry = {
      id: `turn-${String(this.sequence)}`,
      start,
      startedAt: this.now(),
      endedAt: undefined,
      open: new Map(),
      used: new Set(),
    };
    this.running.set(entry.id, entry);
    return {
      toolStarted: (callId, name) => {
        if (entry.endedAt !== undefined) return;
        entry.open.set(callId, { name, startedAt: this.now() });
        entry.used.add(name);
      },
      toolEnded: (callId) => {
        entry.open.delete(callId);
      },
      end: () => {
        if (entry.endedAt !== undefined) return;
        this.finish(entry);
      },
    };
  }

  snapshot(): LiveTurnSnapshot {
    const now = this.now();
    this.dropAbandoned();
    this.ended = this.ended.filter((entry) => now - (entry.endedAt ?? 0) <= LIVE_TURN_LINGER_MS);
    return {
      running: [...this.running.values()].map(view),
      recent: this.ended.map(view).reverse(),
    };
  }

  /** Also on every start, so the list stays bounded when nobody reads it. */
  private dropAbandoned(): void {
    const now = this.now();
    for (const entry of [...this.running.values()]) {
      if (now - entry.startedAt > LIVE_TURN_MAX_AGE_MS) this.running.delete(entry.id);
    }
  }

  private finish(entry: Entry): void {
    entry.endedAt = this.now();
    entry.open.clear();
    // A turn dropped as abandoned that ends after all is not listed again.
    if (!this.running.delete(entry.id)) return;
    this.ended = [...this.ended, entry].slice(-MAX_ENDED);
  }
}

const GLOBAL_KEY = Symbol.for('idaria.liveTurns');

/** The process's one list. Kept on `globalThis` so two copies of this module
 *  (a plugin bundling its own) still share it. */
export function liveTurns(): LiveTurnRegistry {
  const holder = globalThis as unknown as Record<symbol, LiveTurnRegistry | undefined>;
  return (holder[GLOBAL_KEY] ??= new LiveTurnRegistry());
}

/** Where a turn runs, read off its input and the execution context around it. */
export function liveTurnStartOf(agentSlug: string, input: ChatTurnInput): LiveTurnStart {
  const stated = input.origin?.channelType.trim().toLowerCase();
  const channelType = stated === WEB_ACCOUNT_CHANNEL_TYPE ? WEB_ROUTING_CHANNEL_TYPE : stated;
  const conversationId = channelConversationId(input);
  // Stated by the consultation broker, never inferred from the execution
  // context around the call: a workflow step started inside another agent's
  // turn inherits that context and is no consultation.
  const consultation = currentConsultation();
  const askedBy = consultation?.agentSlug === agentSlug ? consultation.fromAgentSlug : undefined;
  return {
    agentSlug,
    ...(channelType ? { channelType } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(askedBy !== undefined ? { askedBy } : {}),
  };
}

/**
 * The non-streamed turn the running code belongs to. `undefined` inside a
 * stream and inside a tool call: what runs there is not this turn's own loop.
 */
const ownTurn = new AsyncLocalStorage<LiveTurnHandle | undefined>();

/** Run one call as a listed turn. */
export async function trackLiveTurn<T>(start: LiveTurnStart, work: () => Promise<T>): Promise<T> {
  const handle = liveTurns().begin(start);
  try {
    return await ownTurn.run(handle, work);
  } finally {
    handle.end();
  }
}

/**
 * Run one tool call of a non-streamed turn's loop as a call the turn waits
 * for. Outside such a turn the work runs as it is. A turn the tool starts in
 * turn (a helper, a consultation) does not report to this one.
 */
export async function trackLiveTurnTool<T>(callId: string, name: string, work: () => Promise<T>): Promise<T> {
  const handle = ownTurn.getStore();
  if (handle === undefined) return work();
  handle.toolStarted(callId, name);
  try {
    return await ownTurn.run(undefined, work);
  } finally {
    handle.toolEnded(callId);
  }
}

/** Note the tool call an event of a non-streamed turn's runtime reports. */
export function noteLiveTurnEvent(event: ChatStreamEvent): void {
  const handle = ownTurn.getStore();
  if (handle === undefined) return;
  if (event.type === 'tool_use') handle.toolStarted(event.id, event.name);
  else if (event.type === 'tool_result') handle.toolEnded(event.id);
}

/** Run one stream as a listed turn, noting the tool calls it reports. */
export async function* trackLiveTurnStream(
  start: LiveTurnStart,
  make: () => AsyncGenerator<ChatStreamEvent>,
): AsyncGenerator<ChatStreamEvent> {
  const handle = liveTurns().begin(start);
  // Stepped by hand: a stream inside a non-streamed turn reports to its own
  // entry, never to the turn around it.
  const stream = ownTurn.run(undefined, make);
  try {
    for (;;) {
      const step = await ownTurn.run(undefined, () => stream.next());
      if (step.done) return;
      const event = step.value;
      if (event.type === 'tool_use') handle.toolStarted(event.id, event.name);
      else if (event.type === 'tool_result') handle.toolEnded(event.id);
      yield event;
    }
  } finally {
    try {
      await ownTurn.run(undefined, () => stream.return(undefined));
    } finally {
      handle.end();
    }
  }
}
