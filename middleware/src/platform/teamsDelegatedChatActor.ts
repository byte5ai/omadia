/**
 * Who Teams names when an agent is added to or removed from a chat
 * (ADR 0392).
 *
 * Teams writes a system line for every chat install and removal ("… added CEO
 * to the chat") and fills in an actor from the token the call ran on. An
 * app-only token has no user behind it, and Teams then names a chat member of
 * its own choosing — on idaria.byte5.net (2026-12-05) the chat's creator, for
 * a removal she never made. With a delegated token the signed-in
 * administrator is the actor.
 *
 * This module answers one question for both call sites (the provisioning
 * run's install step and the operator's chat uninstall route): is there a
 * delegated access token that may do this, and if so, which one? It NEVER
 * throws and never blocks the install: no sign-in, a sign-in without the
 * scope, a store that cannot be read, a connector older than 0.14.0 — every
 * one of them means "app-only, as before". The connector itself falls back to
 * the app identity when Microsoft refuses the delegated call (the user is not
 * a member of the chat, consent missing, token rejected).
 *
 * The token is the TENANT's single delegated sign-in (#924), not the
 * operator who clicked: Teams names whoever signed in there.
 */

import {
  refreshExpiringDelegatedTokens,
  type DelegatedRefreshProvisioner,
} from './teamsDelegatedRefresh.js';
import type { DelegatedTokenSet } from './teamsDelegatedSignIn.js';

/**
 * The delegated Graph scope a chat install/uninstall needs to run as the
 * signed-in user. The `…AndConsent` variant because agent packages declare
 * resource-specific permissions; mirrors the connector's
 * `CHAT_INSTALL_DELEGATED_SCOPE` (>= 0.14.0).
 */
export const CHAT_INSTALL_DELEGATED_SCOPE =
  'https://graph.microsoft.com/TeamsAppInstallation.ReadWriteAndConsentForChat';

/** Who ran a chat install, as the connector reports it (>= 0.14.0). */
export type ChatInstallActor = 'signed-in-user' | 'application';

/**
 * Does this credential carry the chat-install scope? Entra echoes scopes bare
 * or qualified, so both spellings count, case-insensitively. Only the
 * consent-capable variant counts: the plain one is refused for every agent
 * package.
 */
export function coversDelegatedChatInstall(scopes: readonly string[]): boolean {
  const qualified = CHAT_INSTALL_DELEGATED_SCOPE.toLowerCase();
  const bare = qualified.slice(qualified.lastIndexOf('/') + 1);
  return scopes.some((scope) => {
    const normalised = scope.toLowerCase();
    return normalised === qualified || normalised === bare;
  });
}

export interface DelegatedChatTokenContext {
  /** The tenant's delegated sign-in. Absent → app-only. */
  readonly custody?: {
    read(): Promise<DelegatedTokenSet | undefined>;
    /** Without a write port no refresh happens (see teamsDelegatedRefresh). */
    write?(tokens: DelegatedTokenSet): Promise<void>;
  };
  readonly provisioner: DelegatedRefreshProvisioner;
  readonly now?: () => Date;
  readonly log?: (msg: string) => void;
}

/**
 * The delegated access token a chat install/uninstall should run on, or
 * `undefined` for app-only. Refreshes a spent token first when it can persist
 * the rotation; a failed refresh keeps the stored token (the connector falls
 * back on a 401). Never throws.
 */
export async function delegatedChatAccessToken(
  ctx: DelegatedChatTokenContext,
): Promise<string | undefined> {
  const custody = ctx.custody;
  if (custody === undefined) return undefined;
  let tokens: DelegatedTokenSet | undefined;
  try {
    tokens = await custody.read();
  } catch (err) {
    ctx.log?.(
      `[teams-delegated] could not read the delegated sign-in, chat install runs app-only: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
  if (tokens === undefined || !coversDelegatedChatInstall(tokens.scopes)) {
    return undefined;
  }
  const write = custody.write;
  const current =
    write === undefined
      ? tokens
      : await refreshExpiringDelegatedTokens(
          {
            provisioner: ctx.provisioner,
            custody: { write: (t) => write.call(custody, t) },
            ...(ctx.now !== undefined ? { now: ctx.now } : {}),
            ...(ctx.log !== undefined ? { log: ctx.log } : {}),
          },
          tokens,
        );
  return current.accessToken.length > 0 ? current.accessToken : undefined;
}
