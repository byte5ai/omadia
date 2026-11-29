import { InMemoryMemoryStore } from '@idaria/memory';

import { runMemoryStoreConformance } from './memoryStoreConformance.js';

runMemoryStoreConformance(async () => {
  const store = new InMemoryMemoryStore();
  return {
    store,
    cleanup: async () => {
      // Fresh instance per case; nothing to tear down.
    },
  };
}, 'InMemoryMemoryStore');
