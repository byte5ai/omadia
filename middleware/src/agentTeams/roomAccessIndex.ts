/**
 * ADR-0389 item 9 — the one index routing reads room access through.
 *
 * Routing is synchronous and asks on every turn, so the open rows of
 * `conversation_room_access` are held in memory: reloaded after every change
 * the kernel makes itself and every 30 seconds for changes made by another
 * instance, and emptied when a read fails (fail closed: nobody is let in on
 * stale data). The index answers who gave a person the agent in a room; the
 * router checks the giver's own availability on every turn (item 7).
 */

import type { RoomAccessRow, RoomAccessStore } from './roomAccessStore.js';
import { indexLoadFailure } from './storeNotReady.js';

export interface RoomAccessRoom {
  readonly conversationId?: string;
  readonly scopeId?: string;
}

/**
 * Who gave a person the agent in a room. `givenBy` absent: the operator gave
 * it, it rests on nobody. `boundTo`: given by binding this conversation; it
 * counts only while the binding still names the agent (ADR-0389 item 12).
 */
export interface RoomAccessGiver {
  readonly givenBy?: string;
  readonly boundTo?: string;
}

const DEFAULT_REFRESH_MS = 30_000;
/** Until the first successful load (the database comes up after the kernel's bootstrap). */
const BOOT_RETRY_MS = 2_000;

/** The form both sides are compared in: the principal as the routed turn carries it, case-insensitively. */
export function normalizeRoomPrincipal(principal: string): string {
  return principal.trim().toLowerCase();
}

export class RoomAccessIndex {
  /** `channelType::room::agentId::principal` → its givers. */
  private byPerson = new Map<string, readonly RoomAccessGiver[]>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastError: string | undefined;
  private loaded = false;

  constructor(
    private readonly deps: {
      readonly store: Pick<RoomAccessStore, 'listOpen'>;
      readonly log?: (message: string) => void;
      readonly refreshMs?: number;
      readonly bootRetryMs?: number;
    },
  ) {}

  private static key(channelType: string, room: string, agentId: string, principal: string): string {
    return `${channelType}::${room}::${agentId}::${normalizeRoomPrincipal(principal)}`;
  }

  /** The room of a row: the container when the channel named one, else the conversation. */
  static roomOf(row: Pick<RoomAccessRow, 'scopeId' | 'conversationId'>): string {
    return row.scopeId ?? row.conversationId;
  }

  /** Reload from the store. On failure the index is emptied. */
  async refresh(): Promise<void> {
    try {
      const next = new Map<string, RoomAccessGiver[]>();
      for (const row of await this.deps.store.listOpen()) {
        const key = RoomAccessIndex.key(row.channelType, RoomAccessIndex.roomOf(row), row.agentId, row.principal);
        const giver: RoomAccessGiver =
          row.how === 'operator'
            ? {}
            : row.how === 'bound'
              ? { givenBy: row.givenBy, boundTo: row.conversationId }
              : { givenBy: row.givenBy };
        next.set(key, [...(next.get(key) ?? []), giver]);
      }
      this.byPerson = next;
      this.lastError = undefined;
      if (!this.loaded) this.deps.log?.(`[room-access] loaded ${String(next.size)} room access entr${next.size === 1 ? 'y' : 'ies'}`);
      this.loaded = true;
    } catch (err) {
      this.byPerson = new Map();
      const failure = indexLoadFailure('room-access', 'the room access', err);
      if (failure.cause !== this.lastError) this.deps.log?.(failure.line);
      this.lastError = failure.cause;
    }
  }

  /**
   * Load now unless a load already succeeded; true once loaded. The kernel
   * awaits it before the channels take turns: the boot loop retries every
   * two seconds after a first attempt that usually runs before the database
   * is up, and a turn in that gap would find nobody let in (fail closed).
   */
  async ensureLoaded(): Promise<boolean> {
    if (!this.loaded) await this.refresh();
    return this.loaded;
  }

  /** Reload now and on a timer; until the first load succeeds every two seconds. Returns the stop function. */
  start(): () => void {
    let stopped = false;
    const boot = async (): Promise<void> => {
      await this.refresh();
      if (stopped) return;
      if (!this.loaded) {
        const retry = setTimeout(() => void boot(), this.deps.bootRetryMs ?? BOOT_RETRY_MS);
        retry.unref?.();
        return;
      }
      this.timer = setInterval(() => void this.refresh(), this.deps.refreshMs ?? DEFAULT_REFRESH_MS);
      this.timer.unref?.();
    };
    void boot();
    return () => {
      stopped = true;
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
    };
  }

  /** Who gave `principal` the agent in this room; empty = nobody. */
  giversOf(agentId: string, channelType: string, room: RoomAccessRoom, principal: string): readonly RoomAccessGiver[] {
    const givers: RoomAccessGiver[] = [];
    const seen = new Set<string>();
    for (const id of [room.scopeId, room.conversationId]) {
      if (id === undefined || id === '' || seen.has(id)) continue;
      seen.add(id);
      givers.push(...(this.byPerson.get(RoomAccessIndex.key(channelType, id, agentId, principal)) ?? []));
    }
    return givers;
  }
}
