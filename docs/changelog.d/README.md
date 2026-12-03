# Changelog fragments

Every pull request records its changelog entry here, as a file of its own
([ADR-0380](../adr/0380-changelog-entries-are-fragments-folded-by-hand.md)). Never
write under `## [Unreleased]` in `docs/CHANGELOG.md`: two pull requests that do
that always conflict, two new files never do.

## Writing a fragment

- **Name:** `<YYYY-MM-DD>-<slug>.md`, lower case, the date of writing and a slug,
  usually the branch name without its prefix: `2026-12-03-changelog-fragments.md`.
  The pull request number is not known yet, so it is not part of the name.
- **Content:** what used to be one section under `[Unreleased]`: a `###` heading,
  then at least one paragraph that says what changed and why. Deeper headings
  (`####`) are fine, `#` and `##` are not.

```markdown
### Fixed — the Teams target search drops stale entries (2026-12-03)

Why it broke, what changed, what an operator notices. Migration IDs, new ENV
variables, skill versions and secret rotations are named here as before.
```

- One fragment per pull request is the rule; a pull request that makes two
  unrelated changes may bring two.
- A pull request with nothing to record (a typo, a test-only change) sets the
  label `no-changelog`.

## What checks it

The CI job `changelog fragment` (`.github/scripts/changelog-fragments.mjs`, not a
required check) fails a malformed fragment and a direct edit of
`docs/CHANGELOG.md`, and warns when code changes without a fragment. A pin bump
(`admin-ui.json`) with its fragment still takes the fast path of ADR-0369.

## Reading recent changes

The newest files here are the most recent changes, so a new session reads them
first (`ls -r docs/changelog.d | head -20`), then `docs/CHANGELOG.md`.
Entries from 2026-07-06 to 2026-12-03 are in
[`../changelog-journal-2026-07-06-to-2026-12-03.md`](../changelog-journal-2026-07-06-to-2026-12-03.md).

## Folding

From time to time, by hand, in a pull request labelled `changelog-fold`:

```bash
git fetch --tags origin
node .github/scripts/generate-changelog.mjs fold
```

`fold` runs `backfill`, moves every fragment to the top of the section of the
release that shipped it (`[Unreleased]` if no tag contains it yet) and deletes
it. Nothing does that automatically: the organisation does not let GitHub
Actions open pull requests (ADR-0158).
