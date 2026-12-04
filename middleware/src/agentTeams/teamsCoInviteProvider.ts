/**
 * ADR-0386 — the co-invite capability for Microsoft Teams, provided by the
 * kernel itself.
 *
 * On every other channel the plugin runs the agents' bots and brings one in.
 * Teams is the exception ADR-0134 already makes: an agent's Teams app is
 * provisioned by the kernel (`agent_teams_identities`), and installing it
 * into a team or a chat is the last step of that chain, run by the
 * provisioning runner. Bringing a member along is that same step for one more
 * target, so it goes through the same store and the same runner as the
 * operator's "install into a team", and is recorded in the same place
 * (`agent_teams_installs`). Nothing is installed that the operator could not
 * install by hand, and no Graph call is made here.
 *
 * The target is the team the lead was added to (`scopeId`, the team's group
 * id, stated by the Teams plugin) or, for a chat, the conversation itself. A
 * channel conversation without a team id is refused: the kernel does not
 * guess the team from a channel.
 */

import type {
  CoInviteOutcome,
  CoInviteRemoval,
  CoInviteRemovalRequest,
  CoInviteRequest,
  ConversationCoInviteProvider,
} from '@idaria/channel-sdk';

import { isChatTarget, resolveTeamsInstallTarget, type TeamsTargetKind } from '../platform/teamsInstallTarget.js';

export const TEAMS_CHANNEL_TYPE = 'teams';
/** Owner id of the kernel's own registration in the provider registry. */
export const KERNEL_TEAMS_CO_INVITE_OWNER = 'kernel:teams-provisioning';
/** Identity states in which the app is in the tenant catalog and can be installed. */
const INSTALLABLE_STATES: readonly string[] = ['catalog_uploaded', 'installed'];

export interface TeamsCoInviteIdentity {
  readonly agentId: string;
  readonly botSlug: string;
  readonly displayName: string;
  readonly state: string;
  readonly teamId: string | null;
}

export interface TeamsCoInviteDeps {
  readonly now?: () => number;
  /** The agent that owns a Teams bot key (`28:<appId>`); undefined = nobody's. */
  readonly agentIdForBotKey: (channelKey: string) => string | undefined;
  /** Undefined while the Teams identity store or the runner is not there. */
  readonly provisioning: () =>
    | {
        readonly store: {
          getByAgentId(agentId: string): Promise<TeamsCoInviteIdentity | undefined>;
          ensureForAgent(input: {
            readonly agentId: string;
            readonly botSlug: string;
            readonly displayName: string;
            readonly teamId?: string;
            readonly targetKind?: TeamsTargetKind;
          }): Promise<unknown>;
        };
        readonly runner: {
          enqueue(request: {
            readonly agentId: string;
            readonly teamId: string;
            readonly targetKind?: TeamsTargetKind;
          }): Promise<unknown>;
          runningTeamId(agentId: string): string | null;
        };
        /** Absent before migration 0051: one target per agent is all that is recorded. */
        readonly installs?: {
          listForAgent(
            agentId: string,
          ): Promise<
            readonly {
              readonly teamId: string;
              readonly teamsAppId?: string | null;
              readonly targetKind?: TeamsTargetKind;
              readonly installedAt?: Date;
            }[]
          >;
          remove(agentId: string, teamId: string): Promise<boolean>;
        };
        /** The connector's removals, each present only when the installed connector has it. */
        readonly uninstall?: () => {
          readonly fromTeam?: (input: { teamId: string; teamsAppId: string }) => Promise<{ readonly outcome: string }>;
          readonly fromChat?: (input: { chatId: string; teamsAppId: string }) => Promise<{ readonly outcome: string }>;
        };
        /** Walk the identity back when no install is left (as the operator's removal does). */
        readonly clearTeamInstall?: (agentId: string) => Promise<unknown>;
        readonly isProvisionerInstalled: () => boolean;
        readonly supportsChatInstall: () => boolean;
      }
    | undefined;
}

/**
 * How long after an install Graph may still fail to list it. Within this
 * window an `already-absent` answer is not believed.
 */
export const TEAMS_INSTALL_SETTLE_MS = 10 * 60 * 1000;

/** Was the install recorded so recently that Graph may not list it yet? Unknown age = no. */
export function isYoungInstall(installedAt: Date | undefined | null, now: number): boolean {
  return installedAt instanceof Date && now - installedAt.getTime() < TEAMS_INSTALL_SETTLE_MS;
}

/** The connector's `InstallationRemovalUnconfirmedError`, matched by name (it is another package's class). */
export function isRemovalUnconfirmed(err: unknown): boolean {
  return err instanceof Error && err.name === 'InstallationRemovalUnconfirmedError';
}

function failed(detail: string): CoInviteOutcome {
  return { status: 'failed', detail };
}

/** What the runner answered: `installed`, or the reason it was not. */
function runOutcome(result: unknown): CoInviteOutcome {
  const record = (typeof result === 'object' && result !== null ? result : {}) as {
    status?: unknown;
    detail?: unknown;
    reason?: unknown;
  };
  if (record.status === 'installed') return { status: 'invited' };
  const why =
    typeof record.detail === 'string'
      ? record.detail
      : typeof record.reason === 'string'
        ? record.reason
        : 'the provisioning run did not report an install';
  return failed(`Teams install ${record.status === 'rejected' ? 'refused' : 'failed'}: ${why}`);
}

export function createTeamsCoInviteProvider(deps: TeamsCoInviteDeps): ConversationCoInviteProvider {
  return {
    channelType: TEAMS_CHANNEL_TYPE,
    async invite(request: CoInviteRequest): Promise<CoInviteOutcome> {
      const provisioning = deps.provisioning();
      if (!provisioning) return failed('Teams provisioning is not available on this instance');
      const agentId = deps.agentIdForBotKey(request.memberChannelKey);
      if (agentId === undefined) return failed('the bot belongs to no agent');
      const identity = await provisioning.store.getByAgentId(agentId);
      if (!identity) return failed('the agent has no Teams identity');

      // The team the lead was added to, else the chat itself.
      const target = resolveTeamsInstallTarget(request.scopeId ?? request.conversationId);
      if (!target.ok) {
        return failed(
          target.reason === 'channel'
            ? 'the channel did not state the team this conversation belongs to'
            : 'the conversation is neither a team nor a chat an app can be installed into',
        );
      }

      const bound = provisioning.installs
        ? (await provisioning.installs.listForAgent(agentId)).map((entry) => entry.teamId)
        : identity.state === 'installed' && identity.teamId !== null
          ? [identity.teamId]
          : [];
      if (bound.includes(target.id)) return { status: 'already_present' };

      if (!INSTALLABLE_STATES.includes(identity.state)) {
        return {
          status: 'needs_human',
          detail: `the agent's Teams app is not published yet (state "${identity.state}"); finish its Teams identity first`,
        };
      }
      if (!provisioning.isProvisionerInstalled()) {
        return failed('the Microsoft 365 connector that installs Teams apps is not active');
      }
      if (isChatTarget(target.kind) && !provisioning.supportsChatInstall()) {
        return {
          status: 'needs_human',
          detail: 'the Microsoft 365 connector on this instance cannot install an app into a chat; add the agent there by hand',
        };
      }
      // The same two refusals as the operator's install route: without the
      // bindings table a second target would overwrite the record of the
      // first, and the runner carries one target per agent at a time.
      if (!provisioning.installs && identity.state === 'installed' && identity.teamId !== null) {
        return failed('this instance records one Teams target per agent (migration 0051 is missing)');
      }
      const running = provisioning.runner.runningTeamId(agentId);
      if (running !== null && running !== target.id) {
        return failed('another Teams install of this agent is still running; it is tried again when the lead is added again');
      }

      await provisioning.store.ensureForAgent({
        agentId,
        botSlug: identity.botSlug,
        displayName: identity.displayName,
        teamId: target.id,
        targetKind: target.kind,
      });
      return runOutcome(await provisioning.runner.enqueue({ agentId, teamId: target.id, targetKind: target.kind }));
    },

    /**
     * Take the member's app out of the room again, as the operator's
     * `DELETE /operator/agents/:slug/teams/:teamId` does: the Graph removal
     * first, then the binding, then the identity's state when nothing is left.
     */
    async remove(request: CoInviteRemovalRequest): Promise<CoInviteRemoval> {
      const provisioning = deps.provisioning();
      if (!provisioning?.installs) return { status: 'failed', detail: 'Teams installs are not recorded on this instance' };
      const agentId = deps.agentIdForBotKey(request.memberChannelKey);
      if (agentId === undefined) return { status: 'failed', detail: 'the bot belongs to no agent' };
      const target = resolveTeamsInstallTarget(request.scopeId ?? request.conversationId);
      if (!target.ok) return { status: 'failed', detail: 'the room is neither a team nor a chat' };
      const binding = (await provisioning.installs.listForAgent(agentId)).find((entry) => entry.teamId === target.id);
      if (!binding) return { status: 'already_absent' };
      if (!binding.teamsAppId) return { status: 'failed', detail: 'the install carries no Teams app id' };
      const kind = binding.targetKind ?? target.kind;
      const uninstall = provisioning.uninstall?.() ?? {};
      let result: { readonly outcome: string } | undefined;
      try {
        result = isChatTarget(kind)
          ? await uninstall.fromChat?.({ chatId: target.id, teamsAppId: binding.teamsAppId })
          : await uninstall.fromTeam?.({ teamId: target.id, teamsAppId: binding.teamsAppId });
      } catch (err) {
        // The connector (>= 0.13.2) refuses to report a removal Graph did not
        // carry out although it lists the app: nothing was removed, the
        // binding stays, and asking again later may work.
        if (isRemovalUnconfirmed(err)) {
          return { status: 'failed', detail: 'Teams still lists the app but did not remove it; it is still recorded', retryable: true };
        }
        throw err;
      }
      if (!result) {
        return { status: 'failed', detail: 'the Microsoft 365 connector on this instance cannot remove an app; remove the agent there by hand' };
      }
      // Graph lists a fresh install with a delay. "Not there" moments after
      // the kernel installed it is not proof: dropping the binding now would
      // leave an install nobody tracks.
      if (result.outcome === 'already-absent' && isYoungInstall(binding.installedAt, (deps.now ?? Date.now)())) {
        return {
          status: 'failed',
          detail: 'Teams does not list the install yet (it was made moments ago); it is still recorded, remove it again in a few minutes',
          retryable: true,
        };
      }
      await provisioning.installs.remove(agentId, target.id);
      if ((await provisioning.installs.listForAgent(agentId)).length === 0) {
        await provisioning.clearTeamInstall?.(agentId);
      }
      return result.outcome === 'already-absent' ? { status: 'already_absent' } : { status: 'removed' };
    },
  };
}
