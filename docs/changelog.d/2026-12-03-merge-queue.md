### Tooling — main lands through a merge queue (2026-12-03)

ADR 0381. `ci.yml` runs on `merge_group`, so GitHub's merge queue can test
each group (main plus up to three queued pull requests) before it merges. A
merge group is always the full run (`scope` answers `full`); `admin-ui pin`
never runs there because it holds the admin deploy key and a merge-group run
has secrets, also for fork code. A test holds both: `admin-ui-pin` is the only
job with a secret and stays limited to pull requests from this repository.

Replaces `strict` (branch up to date) and the local landing loop: with `strict`
every merge put all other pull requests behind and cost each another full run
(69 runs for 35 pull requests in the week before). Fork pull requests are
enqueued only after review. The repository's squash title becomes `PR_TITLE`
so the queue's squash subject is the PR title (ADR 0158). The ruleset switch
(require merge queue, required checks in the ruleset, `strict` off) is an
owner action; queue parameters: squash, build concurrency 3, groups of 1–3,
all-green, check timeout 30 minutes.
