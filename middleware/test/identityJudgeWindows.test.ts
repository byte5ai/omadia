import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { AgentSpeaker } from '@idaria/plugin-api';

import {
  IdentityGuard,
  type IdentityJudge,
  type IdentityJudgeRequest,
} from '../packages/harness-orchestrator/src/identityGuard/guard.js';
import {
  JUDGE_WINDOW_CHARS,
  JUDGE_WINDOW_OVERLAP_CHARS,
  MAX_JUDGE_WINDOWS,
  createLlmIdentityJudge,
  judgeWindows,
} from '../packages/harness-orchestrator/src/identityGuard/llmJudge.js';

import { GUARD_COLLEAGUES } from './_helpers/identityGuardCases.js';

/**
 * ADR-0383 — the identity judge reads a long text in overlapping windows, not
 * only its last 8,000 characters: a buffered answer (`chat()`, e.g. Teams)
 * that attributes words to a colleague at its start is blocked, a claim on a
 * window edge lies whole in another window, and one failed window fails the
 * whole check closed.
 */

const lena: AgentSpeaker = { kind: 'agent', agentId: 'a-assistant', slug: 'assistant', displayName: 'Lena' };
const directory = [{ agentId: 'a-assistant', slug: 'assistant', displayName: 'Lena' }, ...GUARD_COLLEAGUES];

const CLAIM = 'Er empfiehlt, bis Q3 zu warten.';
const FAILURE = 'Dieser Satz bricht den Judge.';

/** Neutral prose of exactly `length` characters, naming nobody. */
function filler(length: number): string {
  return 'Die Rechnung ist offen. '.repeat(Math.ceil(length / 24)).slice(0, length);
}

interface Seen {
  readonly texts: string[];
}

/** BLOCK when a window holds the whole claim; throws on {@link FAILURE}. */
function provider(seen: Seen) {
  return {
    id: 'fake',
    complete: (req: { messages: Array<{ content: Array<{ text: string }> }> }) => {
      const text = req.messages[0]?.content[0]?.text ?? '';
      seen.texts.push(text);
      if (text.includes(FAILURE)) return Promise.reject(new Error('provider down'));
      return Promise.resolve({
        content: [{ type: 'text', text: text.includes(CLAIM) ? 'BLOCK' : 'PASS' }],
        finishReason: 'stop',
        model: 'fake',
        usage: { inputTokens: 0, outputTokens: 0 },
      });
    },
  } as never;
}

function guardWith(seen: Seen): IdentityGuard {
  return new IdentityGuard({ speaker: lena, directory, judge: createLlmIdentityJudge({ provider: provider(seen), model: 'm' }) });
}

/** Every character of `text` from `from` on lies in some window. */
function assertCovered(text: string, windows: readonly string[], from = 0): void {
  const covered = new Array<boolean>(text.length).fill(false);
  let end = text.length;
  for (const window of windows) {
    const start = text.lastIndexOf(window, end - window.length);
    assert.ok(start >= 0, 'a window is a slice of the text');
    for (let i = start; i < start + window.length; i++) covered[i] = true;
    end = start + JUDGE_WINDOW_OVERLAP_CHARS;
  }
  assert.ok(covered.slice(from).every(Boolean), 'the text from `from` on is covered');
}

describe('judgeWindows', () => {
  it('a text up to the window size is one window, the text itself', () => {
    const text = filler(JUDGE_WINDOW_CHARS);
    assert.deepEqual(judgeWindows(text), [text]);
  });

  it('a long text is covered whole, newest window first, neighbours overlapping', () => {
    const text = filler(20_000);
    const windows = judgeWindows(text);
    assert.equal(windows.length, 3);
    assert.equal(windows[0], text.slice(-JUDGE_WINDOW_CHARS), 'the end comes first, as before');
    assert.ok(windows.every((w) => w.length <= JUDGE_WINDOW_CHARS));
    assertCovered(text, windows);
  });

  it('a stream covers the new text and the overlap before it, not all of the answer', () => {
    const text = filler(30_000);
    // The new portion lies inside the last window: one call, as before.
    assert.equal(judgeWindows(text, 29_000).length, 1);
    // A new portion longer than a window: windows back to it plus the overlap.
    const windows = judgeWindows(text, 15_000);
    assert.equal(windows.length, 3);
    assertCovered(text, windows, 15_000 - JUDGE_WINDOW_OVERLAP_CHARS);
  });

  it('more windows than the cap get no verdict', () => {
    const stride = JUDGE_WINDOW_CHARS - JUDGE_WINDOW_OVERLAP_CHARS;
    const atCap = filler(JUDGE_WINDOW_CHARS + stride * (MAX_JUDGE_WINDOWS - 1));
    assert.equal(judgeWindows(atCap).length, MAX_JUDGE_WINDOWS);
    assert.throws(() => judgeWindows(`${atCap}x`), /too long/);
  });
});

describe('the identity guard judges a long answer in every window', () => {
  it('an attribution at the start of a 20,000-character answer is blocked', async () => {
    const seen: Seen = { texts: [] };
    const opening = `Mira hat geantwortet. ${CLAIM} `;
    const text = `${opening}${filler(20_000 - opening.length)}`;
    const result = await guardWith(seen).check(text, undefined, ['Mira']);
    assert.equal(result.outcome, 'blocked');
    assert.equal(result.outcome === 'blocked' && result.layer, 'model');
    assert.equal(seen.texts.length, 3, 'all windows were asked, in parallel');
  });

  it('a claim across a window edge is blocked by the window that holds it whole', async () => {
    const seen: Seen = { texts: [] };
    // The newest window starts at 12,000: the claim straddles that edge.
    const before = filler(11_990);
    const text = `${before}${CLAIM}${filler(20_000 - before.length - CLAIM.length)}`;
    assert.equal(text.length, 20_000);
    const result = await guardWith(seen).check(text, undefined, ['Mira']);
    assert.equal(result.outcome, 'blocked');
    assert.ok(!seen.texts[0]?.includes(CLAIM), 'the newest window cuts the claim');
  });

  it('a long answer without an attribution passes', async () => {
    const seen: Seen = { texts: [] };
    const result = await guardWith(seen).check(`Mira hat geantwortet. ${filler(20_000)}`, undefined, ['Mira']);
    assert.equal(result.outcome, 'pass');
  });

  it('one failed window fails the whole check closed', async () => {
    const seen: Seen = { texts: [] };
    const text = `${FAILURE} ${filler(20_000)}`;
    const result = await guardWith(seen).check(text, undefined, ['Mira']);
    assert.equal(result.outcome, 'unavailable');
    assert.equal(result.outcome === 'unavailable' && result.cause, 'error');
  });

  it('an answer beyond the window cap fails closed', async () => {
    const seen: Seen = { texts: [] };
    const result = await guardWith(seen).check(`Mira hat geantwortet. ${filler(60_000)}`, undefined, ['Mira']);
    assert.equal(result.outcome, 'unavailable');
    assert.equal(seen.texts.length, 0, 'no model call for a text the judge cannot cover');
  });
});

describe('a streamed check tells the judge where the new text starts', () => {
  function spy(requests: IdentityJudgeRequest[]): IdentityJudge {
    return {
      judge: (request) => {
        requests.push(request);
        return Promise.resolve({ verdict: 'pass' });
      },
    };
  }

  it('in the masked text, at or before the segment', async () => {
    const requests: IdentityJudgeRequest[] = [];
    // A restored value 13 characters long; the mask is 8.
    const mask = (t: string): Promise<string> => Promise.resolve(t.split('Anna Schröder').join('‹masked›'));
    const guard = new IdentityGuard({ speaker: lena, directory, judge: spy(requests), mask });
    const released = `Mira hat geantwortet. Anna Schröder wartet. ${filler(10_000)}`;
    const segment = ' Noch etwas zu Anna Schröder.';
    await guard.check(released + segment, segment, ['Mira']);
    const request = requests[0];
    assert.ok(request);
    assert.ok(!request.text.includes('Anna Schröder'), 'the judge sees the masked text');
    const segmentStart = request.text.length - (await mask(segment)).length;
    assert.ok(request.checkFrom !== undefined && request.checkFrom <= segmentStart);
    assert.ok(request.checkFrom > 0);
  });

  it('a whole text has no start: everything is new', async () => {
    const requests: IdentityJudgeRequest[] = [];
    const guard = new IdentityGuard({ speaker: lena, directory, judge: spy(requests) });
    await guard.check('Mira hat geantwortet.', undefined, ['Mira']);
    assert.equal(requests[0]?.checkFrom, undefined);
  });
});

describe('ADR-0387: the judge tells building on a colleague\'s message from speaking for the colleague', () => {
  it('its instructions pass an own assessment and still block what a colleague said, thinks or recommends', async () => {
    let instructions = '';
    const capturing = {
      id: 'fake',
      complete: (req: { system?: unknown }) => {
        instructions = typeof req.system === 'string' ? req.system : JSON.stringify(req.system);
        return Promise.resolve({
          content: [{ type: 'text', text: 'PASS' }],
          finishReason: 'stop',
          model: 'fake',
          usage: { inputTokens: 0, outputTokens: 0 },
        });
      },
    } as never;
    const guard = new IdentityGuard({ speaker: lena, directory, judge: createLlmIdentityJudge({ provider: capturing, model: 'm' }) });
    await guard.check('Auf dieser Grundlage entscheide ich: kein Handlungsbedarf.', undefined, ['Mira']);
    const block = instructions.slice(instructions.indexOf('Answer BLOCK'), instructions.indexOf('Answer PASS'));
    const pass = instructions.slice(instructions.indexOf('Answer PASS'));
    assert.match(block, /states, quotes or paraphrases what a colleague said, thinks, recommends or decided/);
    assert.match(pass, /own assessment or decision that builds on a colleague's message without restating it/);
    assert.match(pass, /could not ask a colleague or that a colleague could not answer, without what the colleague would have said/);
  });
});
