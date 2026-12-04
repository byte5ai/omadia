### Identity judge reads long answers in windows; `consult` offers only available colleagues

The identity guard's judge read only the last 8,000 characters of a text. It now reads a text
over 8,000 characters in overlapping windows (8,000 characters, 2,000 shared), in parallel. One
BLOCK or one window without a verdict withholds the text, and more than 8 windows (about 50,000
characters) get no verdict. A streamed check passes `checkFrom`, so only the new text and its
context are judged (ADR-0383, measurements there). In a turn routed for a sender, `consult` lists
and asks only colleagues available to that sender. A granted colleague the sender may not address
is refused as `not_available` before it runs. That refusal, `unknown_agent` and `archetype` all
answer with the same hidden text, so a refusal does not tell which colleagues exist. Turns without
a sender consult by the grant alone (ADR-0382, supersedes item 3 of ADR-0379).
