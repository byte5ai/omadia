### Fix — Teams chat picker: no unrelated hits, no second two-minute wait (2026-12-03)

`GET /v1/operator/agents/:slug/teams/targets?q=` matched the search text inside chat and team ids.
Meeting chat ids are base64 (`19:meeting_Mzk1ZDI4…`), so words like „mit“, „nge“ or „meeting“ put
dozens of unrelated, titled meeting chats into the „Bind a conversation“ results (live: 1,393 of
2,000 chats for „meeting“). Ids are now searched only for id-like text (`:`/`@`, or ≥ 8 hex digits
and hyphens). The directory cache also serves an expired list at once and renews it in the
background (stale-while-revalidate, TTL still 15 min; a failed renewal keeps the old list), so only
the first search after a kernel start waits for the ~2-minute chat enumeration. ADR 0378.
