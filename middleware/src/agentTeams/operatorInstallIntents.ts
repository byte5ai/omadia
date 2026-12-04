/**
 * ADR-0386 — who asked the kernel to install a lead's app.
 *
 * An operator who installs an agent into a team or chat through the operator
 * route is the person who invited it. The platform does not say so: the
 * `bot_added` it reports afterwards names the installing app, or nobody. The
 * route notes the operator here, and the co-invitation takes the note while
 * that install runs or is recorded, whatever person the channel names
 * (ADR-0389 item 2).
 *
 * In memory and short-lived on purpose: a note that is lost (restart) or too
 * old leaves the inviter unknown, and an unknown inviter only brings the team
 * of a lead that is available to everyone.
 */

/**
 * Provisioning a fresh identity can take minutes before the app arrives. Kept
 * short: the note stands for one install, and whoever takes it must also see
 * that install running or recorded (the bootstrap checks that).
 */
export const OPERATOR_INSTALL_INTENT_TTL_MS = 10 * 60_000;

interface Intent {
  readonly principal: string;
  readonly notedAt: number;
}

export class OperatorInstallIntents {
  private readonly intents = new Map<string, Intent>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = OPERATOR_INSTALL_INTENT_TTL_MS,
  ) {}

  private key(agentId: string, channelType: string, room: string): string {
    return `${channelType}\u0000${agentId}\u0000${room.toLowerCase()}`;
  }

  /** The operator `principal` (`user:<e-mail>`) asked for `agentId` to be installed into `room`. */
  note(agentId: string, channelType: string, room: string, principal: string): void {
    this.prune();
    this.intents.set(this.key(agentId, channelType, room), { principal, notedAt: this.now() });
  }

  /**
   * The operator who asked for this agent in one of these rooms, once: the
   * note is used up, so a later arrival of the same bot is not theirs.
   */
  take(agentId: string, channelType: string, rooms: readonly string[]): string | undefined {
    this.prune();
    for (const room of rooms) {
      const key = this.key(agentId, channelType, room);
      const intent = this.intents.get(key);
      if (!intent) continue;
      this.intents.delete(key);
      return intent.principal;
    }
    return undefined;
  }

  /** The install was refused, failed or undone: nobody invited through it. */
  forget(agentId: string, channelType: string, room: string): void {
    this.intents.delete(this.key(agentId, channelType, room));
  }

  private prune(): void {
    const oldest = this.now() - this.ttlMs;
    for (const [key, intent] of this.intents) {
      if (intent.notedAt < oldest) this.intents.delete(key);
    }
  }
}
