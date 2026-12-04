

Where the team relation lets an agent have several leads (`teams.multipleLeads` in the inventory
wiring, `team_multiple_leads` in the response), a plan may put an agent under another lead: one
team step per missing pair, and a membership an agent has is never removed. Without it a second
lead stays the error `team_two_leads`.
