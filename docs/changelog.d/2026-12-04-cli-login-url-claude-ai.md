### Fixed — the subscription login starts again with Claude CLI 2.1.336 (2026-12-04)

Connecting a Claude subscription under Admin → LLM access failed with
`POST /api/v1/admin/cli-backends/claude/login/start` → 400 with Claude CLI 2.1.336
installed. That CLI prints its sign-in URL as
`https://claude.ai/oauth/authorize?…`; the kernel looked only for
`https://claude.com/…`, found nothing in the output, waited twelve seconds and gave
up, although the CLI was waiting for its code. `cliAuthService` now recognises the
URL on both hosts, `claude.com` and `claude.ai`, and still on no other.
