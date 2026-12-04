/**
 * ADR-0387 item 13 — "anything but a clear yes": the member's shield vouches
 * that its wording holds no surrogate only when it can restore and count, the
 * text restores to itself, and the count is the number 0.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createPrivacyTurnHandle } from '../../packages/harness-orchestrator/src/privacyHandle.js';

const handle = (service: Record<string, unknown>) =>
  createPrivacyTurnHandle({ service: service as never, sessionId: 's', turnId: 't' });

const restoresToItself = async (_turnId: string, text: string) => text;
const counts = (value: unknown) => async () => value as never;

describe('ADR-0387 item 13: a shield vouches for a surrogate-free wording only with a clear yes', () => {
  it('yes: the text restores to itself and the shield counts zero, reserved shapes included', async () => {
    const asked: unknown[] = [];
    const free = await handle({
      restorePromptPseudonyms: restoresToItself,
      countUnresolvedSurrogates: async (_turnId: string, _text: string, options: unknown) => {
        asked.push(options);
        return 0;
      },
    }).surrogateFree!('68 invoices are open.');
    assert.equal(free, true);
    assert.deepEqual(asked, [{ unreadableLiterals: false, reservedShapes: true }]);
  });

  it('no: a surrogate is restored, or one is counted', async () => {
    const restored = handle({
      restorePromptPseudonyms: async (_turnId: string, text: string) => text.replace('€23357', '€10000'),
      countUnresolvedSurrogates: counts(0),
    });
    assert.equal(await restored.surrogateFree!('over €23357'), false);
    const counted = handle({ restorePromptPseudonyms: restoresToItself, countUnresolvedSurrogates: counts(1) });
    assert.equal(await counted.surrogateFree!('PLATZHALTER-CUSTOM-1'), false);
  });

  it('review N8: a shield without a counter, or a count that is not a number, is no clear yes', async () => {
    const text = '68 invoices are open.';
    assert.equal(await handle({ restorePromptPseudonyms: restoresToItself }).surrogateFree!(text), false, 'no counter');
    assert.equal(await handle({ countUnresolvedSurrogates: counts(0) }).surrogateFree!(text), false, 'cannot restore');
    for (const unreadable of [undefined, null, '0', Number.NaN, {}]) {
      const shield = handle({ restorePromptPseudonyms: restoresToItself, countUnresolvedSurrogates: counts(unreadable) });
      assert.equal(await shield.surrogateFree!(text), false, `count ${String(unreadable)}`);
    }
  });
});
