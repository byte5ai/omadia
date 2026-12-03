# 0378 — The Teams target directory answers a stale list while it renews, and searches ids only for id-like text

## Status

Proposed

- **Date:** 2026-12-03
- **Deciders:** byte5 (owner), kernel maintainers
- **Supersedes:** —

## Context and Problem Statement

`GET /v1/operator/agents/:slug/teams/targets` (#2043 D8) searches the tenant's chats through the M365
connector. On byte5's own instance one chat enumeration takes about two minutes (5,000+ chats,
connector 0.13.1 names every chat). The cache in front of it kept a result for fifteen minutes and
then threw it away: the next search after a quarter of an hour answered `loading` for two minutes
again, although a perfectly usable list had just been in memory. Separately, the search matched the
text against chat and team ids. A meeting chat's id is base64 (`19:meeting_Mzk1ZDI4…`), so ordinary
words ("mit", "nge", "meeting") matched dozens of unrelated, titled meeting chats.

How long may the picker show an old list, and what does a search text match?

## Decision Drivers

- The picker is a convenience over a field the operator can type into; a few minutes of staleness
  cost nothing, two minutes of `loading` cost the dialog.
- One enumeration at a time per instance (Graph throttling, #2043 D14).
- A search result must contain only what the operator can see matches.

## Considered Options

- **A — Stale-while-revalidate:** once a list exists, always answer it; when it is older than the
  TTL, start ONE background renewal. Only the first enumeration after a start is waited for.
- **B — Background refresh on a timer:** enumerate every 15 minutes whether anyone looks or not.
- **C — Longer TTL:** keep the list for hours.

## Decision Outcome

Chosen option: **A**, because it removes every wait but the first after a kernel start without
calling Graph for an idle instance, and the list a user sees is at most one TTL plus one enumeration
old. `refresh=1` still forces a fresh enumeration and waits for it (bounded as before). A failed
renewal keeps the previous list.

Search text matches names (team display name, chat topic, member names). Ids are searched only when
the text looks like an id: it contains `:` or `@` (a chat id or a fragment of one) or is a run of at
least eight hex digits and hyphens (a team's group id).

### Consequences

- 🟢 **Good:** after the first enumeration every search answers at once.
- 🟢 **Good:** a name search returns only chats whose name or members contain it.
- 🔴 **Bad:** a chat created in the last ~15 minutes can be missing from a search until the renewal
  lands; the operator can still paste its id or link, or ask with `refresh=1`.
- ⚪ **Neutral:** a short id fragment without `:`/`@` (e.g. `a1b2`) no longer finds a chat; pasting
  the id itself does.

## Pros and Cons of the Options

### B — Background refresh on a timer

- 🟢 Even the first search after a quiet hour is fresh.
- 🔴 Pages through the whole tenant every 15 minutes for an instance nobody is configuring.

### C — Longer TTL

- 🟢 Trivial.
- 🔴 Still a two-minute wait once the TTL is over; only moves the problem.

## More Information

`middleware/src/services/teamsTargetDirectoryCache.ts` (`createHalf`, `ID_LIKE`), tests in
`middleware/test/teamsTargetDirectoryCache.test.ts`.
