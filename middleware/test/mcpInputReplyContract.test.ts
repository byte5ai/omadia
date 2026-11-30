/**
 * Issue #544 (W2-1) — the one duplicated constant in this feature.
 *
 * `MCP_INPUT_REPLY_PREFIX` exists twice: once in
 * `harness-orchestrator/src/mcp/pendingMcpInput.ts` (which parses it) and once
 * in the operator UI's MCP input card (which produces it). The operator UI now
 * lives in its own repository, `byte5ai/idaria-admin` (ADR 0364; at the pinned
 * commit the producer is `src/features/workbench/chat-model.ts`), and does not
 * depend on the middleware packages, so it cannot import the constant.
 *
 * A drift between the two is silent and total: the orchestrator would stop
 * recognising card answers, the envelope would land in the chat as literal text,
 * and every parked MCP call would expire unanswered. Nothing would throw. This
 * repository can no longer read the card's source, so the wire value is pinned
 * here as a literal: the admin card must declare exactly this prefix, and a
 * change on either side has to change this literal in the same pin bump
 * (admin-ui.json).
 *
 * The envelope FORMAT is pinned too, not just the prefix — the middleware parser
 * is fed the exact string the card builds.
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';

import { MCP_INPUT_REPLY_PREFIX, parseMcpInputReply } from '@idaria/orchestrator';

/** The prefix the operator UI's card declares (byte5ai/idaria-admin). */
const OPERATOR_UI_PREFIX = '__mcp_input_reply__';

describe('MCP input reply envelope — middleware ↔ operator UI contract (#544 W2-1)', () => {
  it('MUTATION CHECK: the orchestrator parses the prefix the operator UI declares', () => {
    // Changing the orchestrator side alone turns this red — which is the only
    // reason the duplication is acceptable at all.
    assert.equal(MCP_INPUT_REPLY_PREFIX, OPERATOR_UI_PREFIX);
  });

  it("MUTATION CHECK: the orchestrator parses the card's exact envelope format", () => {
    // Reproduces the card's `formatMcpInputReply` verbatim. If the card ever
    // changes its serialization (a different separator, a wrapper object, an
    // extra field), this drifts from the real parser and turns red.
    const wire = `${OPERATOR_UI_PREFIX} ${JSON.stringify({
      correlationId: 'corr-abc',
      inputResponses: { customerNumber: 'K-1234' },
    })}`;
    const parsed = parseMcpInputReply(wire);
    assert.ok(parsed, `the orchestrator could not parse the card's envelope: ${wire}`);
    assert.equal(parsed.correlationId, 'corr-abc');
    assert.deepEqual(parsed.inputResponses, { customerNumber: 'K-1234' });
  });
});
