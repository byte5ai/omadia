/**
 * ADR-0379 — the turn the management layer hands on knows whom it was routed
 * for, buffered and streamed, and nothing outside it does.
 */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { ChatAgent } from '@idaria/channel-sdk';
import { currentRoutedSender, type RoutedSender } from '@idaria/orchestrator';

import { managementChatAgent } from '../packages/harness-orchestrator/src/management/managementChatAgent.js';

it('a routed turn knows its sender in every step', async () => {
  const seen: Array<RoutedSender | undefined> = [];
  const inner = {
    chat: async () => {
      await Promise.resolve();
      seen.push(currentRoutedSender());
      return { text: 'ok' };
    },
    async *chatStream() {
      seen.push(currentRoutedSender());
      yield { type: 'text_delta', text: 'o' };
      seen.push(currentRoutedSender());
      yield { type: 'done', answer: 'ok', toolCalls: 0, iterations: 1 };
    },
  } as unknown as ChatAgent;
  const agent = managementChatAgent(inner, {
    channelType: 'teams',
    conversationKey: '19:chat',
    principal: 'user:anna@example.com',
  });
  const input = { userMessage: 'Hallo' };
  await agent.chat(input);
  for await (const _event of agent.chatStream(input)) assert.equal(currentRoutedSender(), undefined);
  const sender = { channelType: 'teams', principal: 'user:anna@example.com' };
  assert.deepEqual(seen, [sender, sender, sender]);
  assert.equal(currentRoutedSender(), undefined);
});
