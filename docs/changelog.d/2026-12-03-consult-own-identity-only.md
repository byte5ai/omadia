### Feature — a consulted agent answers as itself, or is not consulted (2026-12-03)

ADR 0379 replaces the delivery rule of ADR 0018. `consult` is refused (`not_connected`) unless the
asked agent has an identity of its own in the conversation: its own bot in a group chat, or the web
chat of a signed-in account. The shared bot never counts, and a one-to-one messenger chat has no
consultations. The refusal names the colleague, the reason and the ways out only to a person the
colleague is available to. The answer is the colleague's own message: in a messenger the kernel
posts it through the colleague's bot, in the web chat the operator UI shows it as that agent's
message (until now it showed nothing). `SemanticAnswer.contributions` lists only web contributions
and failures; `renderPlainAnswer` no longer prints "Name: …" blocks.

Identity guard: the bare fact that a colleague answered is no quote any more. After a mention of a
colleague, and for the whole answer after a `consult`, everything goes to the model layer, in
portions of at least 1,500 characters. An answer that mentions a colleague streams less fluently.

plugin-api **1.115.0**, channel-sdk **0.3.24**; chat transcripts keep `contributions`. channel-teams
0.52.0 belongs to it; an older one shows nothing twice. No migration, no new ENV variable.

Operator UI: `admin-ui.json` pins idaria-admin `d0fc488b` (#30): the colleague's own message in the
web chat, and the consultation line on the agents canvas says where it works (web chat only, or the
channels on which the colleague has a bot of its own).
