/**
 * ADR-0386 — the rooms in which a team member may be addressed by people who
 * may use its lead.
 *
 * A room is the place a lead's bot was added to and the member came along
 * into: the co-invitation record, while it is settled and the team edge still
 * exists. Routing is synchronous and asks on every turn, so the records are
 * held in memory and reloaded after every change the kernel makes itself (a
 * co-invitation, a bot that left, a team edit) and on a timer for changes
 * made elsewhere. A room that is not in the index does not exist: fail closed.
 */

import type { AgentTeamStore, TeamInviteRecord } from './agentTeamStore.js';
import { indexLoadFailure } from './storeNotReady.js';

export interface RoomRef {
  readonly conversationId?: string;
  readonly scopeId?: string;
}

const DEFAULT_REFRESH_MS = 30_000;
/** Until the first successful load (the database comes up after the kernel's bootstrap). */
const BOOT_RETRY_MS = 2_000;

export class CoupledRooms {
  /** `channelType::room::memberAgentId` → the leads the member came along with there. */
  private byMember = new Map<string, ReadonlySet<string>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastError: string | undefined;
  private loaded = false;

  constructor(
    private readonly deps: {
      readonly store: Pick<AgentTeamStore, 'listCoupledRooms'>;
      readonly log?: (message: string) => void;
      readonly refreshMs?: number;
      readonly bootRetryMs?: number;
    },
  ) {}

  private static key(channelType: string, room: string, memberAgentId: string): string {
    return `${channelType}::${room}::${memberAgentId}`;
  }

  /** The room of a record: the container when the platform named one, else the conversation. */
  static roomOf(record: Pick<TeamInviteRecord, 'scopeId' | 'conversationId'>): string {
    return record.scopeId ?? record.conversationId;
  }

  /** Reload from the store. On failure the index is emptied: nobody is let in on stale data. */
  async refresh(): Promise<void> {
    try {
      const next = new Map<string, Set<string>>();
      for (const record of await this.deps.store.listCoupledRooms()) {
        const key = CoupledRooms.key(record.channelType, CoupledRooms.roomOf(record), record.memberAgentId);
        next.set(key, (next.get(key) ?? new Set<string>()).add(record.leadAgentId));
      }
      this.byMember = next;
      this.lastError = undefined;
      if (!this.loaded) this.deps.log?.(`[team-rooms] loaded ${String(next.size)} coupled room entr${next.size === 1 ? 'y' : 'ies'}`);
      this.loaded = true;
    } catch (err) {
      this.byMember = new Map();
      // Said once per cause, not on every tick (no database yet at boot).
      const failure = indexLoadFailure('team-rooms', 'the coupled rooms', err);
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

  /**
   * Reload now and then on a timer. Until the first load succeeds it retries
   * every two seconds, so a restart leaves the rooms closed for moments, not
   * for a whole interval. Returns the stop function.
   */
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

  /** The leads `memberAgentId` came along with into this room; empty = not a coupled room for it. */
  leadsOf(channelType: string, room: RoomRef, memberAgentId: string): readonly string[] {
    const leads = new Set<string>();
    for (const id of [room.scopeId, room.conversationId]) {
      if (id === undefined || id === '') continue;
      for (const lead of this.byMember.get(CoupledRooms.key(channelType, id, memberAgentId)) ?? []) leads.add(lead);
    }
    return [...leads];
  }
}
