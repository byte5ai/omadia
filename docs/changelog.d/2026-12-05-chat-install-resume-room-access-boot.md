### Fixed — a resumed Teams chat install goes to the chat, and room access loads before the channels (2026-12-05)

**Chat install on resume.** On idaria.byte5.net (v0.266.0) a pending install of the agent
`ceo` into a Teams group chat was resumed at boot and sent to `POST /teams/<chat-id>/installedApps`;
Graph answered 400 "teamId needs to be a valid GUID" and the agent's Teams status became
`failed` although its bot was in the chat. The boot resume (`index.ts`) and the republish
after an identity edit enqueued only the target id, and the provisioning runner defaulted a
missing kind to `team`. Both now pass the persisted `target_kind`, and the runner itself takes
the identity row's kind when the request names none but the row records the same target
(`installTargetKindOf`). A retry of an agent already in the chat ends `installed`: the
connector reports the existing installation as `already-existed`. An identity left `failed` by
the old behaviour is not resumed at boot; re-run its install from the agent's Teams panel.

**Room access at boot (ADR-0389).** The room access index and the coupled-rooms index start
before the database is up, log one "no database" line and retry every two seconds. The kernel
now awaits one load of both (`ensureLoaded`) before it activates the channels, so a turn in that
gap is no longer refused for a person who has room access. If the database is still missing
then, the kernel says so and the indexes stay fail closed until their retry succeeds.
