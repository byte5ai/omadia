/**
 * ADR-0379 — who a turn was routed for: the sender in the one form
 * availability is keyed by (spec 2042 §5.3). `TurnOrigin.principal` is not it
 * (Teams states the Entra object id there and routes by e-mail), so the
 * management layer keeps what it routed by for the turn it hands on.
 */

import { processWideStore } from '../facilitatorAgent.js';
import { runGeneratorInStore } from '../generatorInStore.js';

export interface RoutedSender {
  readonly channelType: string;
  /** Absent: the channel named nobody. */
  readonly principal?: string;
  /**
   * ADR-0389 — the room the turn was routed in, as the router read it
   * (`routeRoomOf`). Room access counts only here. Absent = no room known:
   * nobody has room access in this turn.
   */
  readonly room?: { readonly conversationId?: string; readonly scopeId?: string };
}

const routedSenders = processWideStore<RoutedSender>('idaria.routing.sender');

/** The sender of the routed turn running here; undefined outside one (API, trigger). */
export function currentRoutedSender(): RoutedSender | undefined {
  return routedSenders.getStore();
}

export function runAsRoutedSender<T>(sender: RoutedSender, fn: () => T): T {
  return routedSenders.run(sender, fn);
}

export function runGeneratorAsRoutedSender<T>(sender: RoutedSender, make: () => AsyncIterable<T>): AsyncGenerator<T> {
  return runGeneratorInStore(routedSenders, sender, make);
}
