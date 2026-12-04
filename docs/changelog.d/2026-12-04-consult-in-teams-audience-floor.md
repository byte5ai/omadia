### A consulted agent is bounded by the asking turn's audience, also without memory access

A consultation grant with `memoryAccess: 'none'` (the default) left the consulted agent without
any tool in a one-reader room (web chat, a 1:1 in a messenger). The broker passes the person's
user id to the consulted agent only for `discreet` memory, where recall needs it; the consulted
agent's turn then built its own audience floor for a personal room without an owner, and the
floor refused every tool with `audience unknown (no_provider)`. Seen 2026-12-04 in `idaria-dev`:
"Buchhalter" answered "kein Zugriff auf Odoo" until the grant was switched to `discreet`. A
consultation run now takes the audience floor of the turn that asked (`audienceFloorFor` in
`packages/harness-orchestrator/src/orchestrator.ts`): the consulted agent answers into that
room, so the rights of the people in it bound its tools and its field rights, as ADR-0018
states ("the intersection of … and the audience's rights"). The memory switch decides memory
only. A prohibition on the person in the room still refuses the tool. Two edge cases get stricter: a consultation from a turn without a channel origin used to run without any floor, and one from a group turn without an origin (`discreet` memory) used to see a one-reader room; both now carry the asking turn's floor. Tests:
`test/audienceFloorDefaultOn.test.ts`. No ADR: the behaviour ADR-0018 describes, one sensible fix.
