import assert from 'node:assert/strict';


import type { ContributionDelivery, PostOutcome } from '../../src/consultation/contributionDelivery.js';

/** The web chat: the colleague is connected, its contribution travels with A's answer. */
export function webPersonaDelivery(): ContributionDelivery {
  return {
    connect: async () => ({ connected: true, identity: { kind: 'web' } }),
    startTyping: () => () => undefined,
    post: async () => assert.fail('a web contribution is never posted by a bot'),
  };
}

export interface PostedContribution {
  readonly slug: string;
  readonly channelKey: string;
  readonly conversationId: string;
  readonly text: string;
}

/** A messenger group with the colleague's own bot in it. `outcome`: what a post comes to. */
export function ownBotDelivery(opts: { readonly outcome?: PostOutcome } = {}): {
  readonly delivery: ContributionDelivery;
  readonly posted: PostedContribution[];
} {
  const posted: PostedContribution[] = [];
  return {
    posted,
    delivery: {
      connect: async () => ({
        connected: true,
        identity: { kind: 'channel', channelType: 'teams', conversationId: '19:sales@thread.v2', channelKey: '28:ben' },
      }),
      startTyping: () => () => undefined,
      post: async ({ channelKey, conversationId }, speaker, text) => {
        if (opts.outcome !== undefined) return opts.outcome;
        posted.push({ slug: speaker.slug, channelKey, conversationId, text });
        return 'delivered';
      },
    },
  };
}
