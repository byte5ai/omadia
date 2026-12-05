# 0392 — A chat install runs as the signed-in administrator when the sign-in allows it

## Status

Accepted

- **Date:** 2026-12-05
- **Deciders:** owner (Marcel Wege), task delegate
- **Supersedes:** —

## Context and Problem Statement

The kernel installs an agent's Teams app into a group chat, and removes it again, through the
M365 connector (`installToChat` / `uninstallFromChat`, ADR-0134; co-invite and removal of a
lead's team, ADR-0386). Until now both ran on the connector's application identity
(`TeamsAppInstallation.ReadWriteForChat.All`). Teams writes a system line for every install
and removal and names an actor. With an app-only token there is no user, and Teams named a
chat member who had done nothing: on idaria.byte5.net on 2026-12-05 the chat read
"Teresita … removed CEO from the chat" for a removal the operator `mwege` had triggered. The
kernel records the operator; the chat shows somebody else. Which identity should a chat
install run on, so that the line names the person responsible?

## Decision Drivers

- The people in a chat see the system line; it must not blame a member for an action of the
  instance.
- No install may fail where it succeeds today (the app-only path works in every chat).
- Least privilege for delegated Graph scopes; tokens stay in the vault (security-architecture
  §1) and never reach logs or responses.
- The tenant already has exactly one delegated sign-in (the device-code sign-in of the
  catalog upload, #924); a per-operator Microsoft sign-in does not exist.

## Considered Options

- **A — Delegated first, app-only as the fallback.** The tenant's delegated sign-in gains
  `TeamsAppInstallation.ReadWriteAndConsentForChat`; when the stored credential carries it, the
  install and the removal run on that token, and fall back to the app identity when Microsoft
  refuses the user.
- **B — Delegated only.** Chat installs require the delegated scope and the signed-in
  administrator's membership in the chat.
- **C — App-only, and post our own line.** Keep the app identity and have the bot write
  "added by …" into the chat.
- **D — Per-operator Microsoft sign-in.** Every operator signs in to Microsoft; the clicking
  operator is the actor.

## Decision Outcome

Chosen option: **A**.

1. **The scope.** The connector's delegated sign-in asks for
   `TeamsAppInstallation.ReadWriteAndConsentForChat` (admin consent required) in addition to
   `AppCatalog.ReadWrite.All` and `Chat.ReadBasic`; the publisher app declares it. The
   `…AndConsent` variant, because agent packages declare resource-specific permissions and the
   plain variant is refused for them; it covers install and removal, so no second scope.
2. **Who decides.** The kernel's provisioner wrapper (`getTeamsProvisioner`,
   `platform/teamsProvisionerService.ts`) adds the delegated access token to every
   `installToChat` / `uninstallFromChat` call when the stored credential carries the scope
   (`platform/teamsDelegatedChatActor.ts`). One place, so the provisioning run, the operator's
   removal and the ADR-0386 co-invite and removal behave the same. Team installs are untouched.
3. **The fallback.** No sign-in, no scope, an unreadable store, a connector older than 0.14.0:
   app-only, as before. The connector retries app-only when the delegated call answers 401,
   403, 404 or `ResourceSpecificPermissionsMismatch` (the user is not a member of the chat, may
   not consent there, or the token is rejected), and reports `actor`
   (`signed-in-user` | `application`) and `delegatedFallbackReason`. Other errors are thrown
   as before; a removal's lookup stays app-only, only the write Teams reports runs delegated.
4. **The actor is the sign-in, not the clicker.** The token belongs to whoever performed the
   tenant's delegated sign-in. When another operator triggers an install, Teams names the
   signed-in administrator. Accepted: there is one sign-in per tenant by design (#924).
5. **Refresh keeps what was granted.** A refresh asks for the scopes the stored credential
   carries, never the connector's current sign-in set, so widening the set cannot break catalog
   publishing (AADSTS65001) before an administrator consents.
6. **Token handling.** The access token is read from `teamsDelegatedTokenStore` per call,
   refreshed only when the rotation can be persisted, passed to the connector as
   `delegatedAccessToken`, and never logged, stored elsewhere or returned.

### Consequences

- 🟢 **Good:** the chat line names the administrator responsible instead of a bystander,
  wherever that administrator is a member of the chat.
- 🟢 **Good:** nothing breaks before consent: old credentials keep publishing and chat
  installs keep working app-only.
- 🔴 **Bad:** in chats the signed-in administrator is not in, the line still names a member
  (Graph lets a user act only in their own chats). Accepted; the result says `application`.
- 🔴 **Bad:** the signed-in administrator's token gains a write scope over the apps in every
  chat they belong to. Bounded by admin consent and by the user's own memberships.
- 🔴 **Bad:** the same person is named, and consents to the app's resource-specific
  permissions, for installs they did not start: another operator's, and the kernel's own
  co-invites (ADR-0386). Accepted on the owner's wish that the line name "Marcel Wege" or the
  instance rather than a bystander; the setup guide says so.
- 🔴 **Bad:** the publisher app is a public client whose admin consent covers every user;
  with this scope a stolen refresh token or a phished device-code sign-in can install apps
  into that user's chats. Mitigation recommended in the setup guide: "Assignment required" on
  its service principal, only the signing-in administrators assigned.
- ⚪ **Neutral:** that Teams names the delegated user is observed behaviour, not documented by
  Microsoft. Observed on the byte5 tenant on 2026-12-05: a delegated removal with only this
  scope answered 204, and the chat's `teamsAppRemovedEventMessageDetail.initiator` was the
  signed-in administrator; the app-only removals before it in the same chat named a member
  who had done nothing.

## Pros and Cons of the Options

### A — Delegated first, app-only as the fallback

- 🟢 Fixes the attribution where possible, never worse than today.
- 🔴 Two paths per call; the fallback must not hide real errors (only user-specific refusals
  fall back).

### B — Delegated only

- 🟢 One path, always an honest actor.
- 🔴 Installs into chats the administrator is not in would fail; co-invite (ADR-0386) would
  break in most rooms.

### C — App-only plus an own message

- 🟢 No new scope.
- 🔴 Teams' own line still blames a member; a bot message next to it adds noise.

### D — Per-operator Microsoft sign-in

- 🟢 The clicking operator is named.
- 🔴 Every operator needs a Microsoft account in the tenant and a device-code sign-in; a token
  per person to hold and refresh; far larger than the problem.

## More Information

- Connector: `byte5ai/idaria-m365-connector` 0.14.0 (`docs/teams-provisioner.md`, "Chat install
  actor").
- Related: [ADR-0134](0134-agents-own-bots-on-channels.md),
  [ADR-0386](0386-a-leads-team-comes-along-when-its-bot-is-added-to-a-conversation.md),
  [ADR-0300](0300-entra-directory-people-anchor-channel-identities-and-per-person-tokens.md)
  (per-person tokens are channel SSO tokens and are not used here).
