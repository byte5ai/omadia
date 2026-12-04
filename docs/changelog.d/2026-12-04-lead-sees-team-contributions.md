### Added — in the next round a lead sees what its team delivered (ADR-0390, 2026-12-04)

Seen live in a Teams group chat: a lead asked HR, HR answered in its own message, and on the
follow-up the lead's context held the earlier round without that message. It told the person
"you got nothing of the kind from me". A consulted agent answers as itself (ADR-0379), so its
words were never part of the lead's stored turn, and Teams delivers a bot only what mentions it.

The lead's turn now keeps what its model received of each delivered contribution: the readable
wording of a team member, redacted by the lead's shield as in ADR-0387 item 5, or only the fact
that the colleague answered when the model could not read it. It is stored as a property of the
turn (`TurnIngest.colleagueContributions`, plugin-api 1.116.0, no migration), never as part of
the lead's own answer. The context tail of the same conversation shows it under that turn as
the colleague's message. The turn's labels decide as before: the entry is shown only under a
turn whose labels are known, they join the reading turn, and when nobody in the team holds the
member's system any more the turn and the entry are left out (item 9). The identity judge gets
the shown wordings as its reference (item 10). Plugins never read the property: the bounded
graph reads return a turn without it.

Fixed with it: a verifier re-entry replays `consult` without its handler, so the delivered pass
stored its turn without the colleague's labels (source and `viaTeam`). The replay record now
carries them.

Operators notice: no setting, no migration. Existing turns carry no entry; the first round after
the update is the first one a lead remembers this way.
