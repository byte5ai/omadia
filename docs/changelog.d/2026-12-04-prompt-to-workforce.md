

Where the kernel asks a confirmation before a team opens a member's capabilities to everyone
(`teams.reachConfirmation` in the inventory wiring), a plan marks the steps that will be asked
(`steps[].confirmation`, warning `reach_needs_confirmation`). A step carries `confirmBroadReach`
only when the operator confirmed it (`confirmed_reach` of the plan); a model confirms none.
