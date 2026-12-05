### Changed — room access and coupled rooms say "waiting for the database" at boot (2026-12-05)

The first load of the room access index and the coupled-rooms index (ADR-0389, ADR-0386) runs
before the knowledge-graph plugin has published `graphPool`, and logged "could not load …: no
database" on every start, which read like a fault. Both stores now throw `StoreNotReadyError`
(same message as before), and both indexes log `[room-access] waiting for the database before
loading the room access` / `[team-rooms] waiting for the database before loading the coupled
rooms` for it. Any other load failure keeps the "could not load" line. No behaviour change: the
indexes stay fail closed until loaded, and the kernel still loads both before the channels start
(#2471).
