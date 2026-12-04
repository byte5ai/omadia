### Fix — a consulted agent addresses the person, not the agent that asked (2026-12-04)

Since ADR 0379 a consulted agent's answer is its own message in the conversation, read by the person
who asked. The request frame still said "write to them directly", and the colleague read "them" as the
asking agent: in the first live check Paul began with "Karen, deinen Resturlaub …". The frame now says
that the answer is read by the person and not by the asking agent, tells the colleague to address
that person and never the asking agent by name, and marks the asking agent's request as such. No
contract change.

Operator UI: `admin-ui.json` pins idaria-admin `616756b5` (#31): in the web chat a short speaker name
("Paul") is no longer painted as "P…".
