### Tooling — changelog entries are fragments; the [Unreleased] block is archived (2026-12-03)

ADR 0380. A pull request now records its changelog entry as a file of its own,
`docs/changelog.d/<YYYY-MM-DD>-<slug>.md` (a `###` heading and a paragraph),
instead of a section under `## [Unreleased]` in `docs/CHANGELOG.md`. Of the 35
pull requests merged from 2026-11-29 to 2026-12-03, 33 wrote under the same
heading, and every pair of them conflicted; each resolution cost a full CI run
(69 runs for 35 pull requests). Two new files never conflict.

- `node .github/scripts/generate-changelog.mjs fold` backfills missing tags and
  moves each fragment into the section of the release that shipped it
  (`[Unreleased]` if none yet), then deletes it. Run by hand in a pull request
  labelled `changelog-fold`.
- New CI job `changelog fragment` (not required): fails a malformed fragment
  and a direct edit of `docs/CHANGELOG.md`, warns when code changes without a
  fragment (label `no-changelog`).
- The pin fast path of ADR 0369 now accepts a fragment as the pin bump's
  companion; `docs/CHANGELOG.md` no longer counts as one.
- The 18,270-line `[Unreleased]` block (722 sections, all shipped, v0.143.0 to
  v0.257.0) moved verbatim to
  `docs/changelog-journal-2026-07-06-to-2026-12-03.md`; `backfill` added the
  313 missing version sections. Four generated lines that quote old commit
  subjects with the former product name carry `rebrand-keep` markers.
- AGENTS.md, CONTRIBUTING.md, docs/README.md, the pull request template and
  `docs/upgrading.md` point to the fragments.
