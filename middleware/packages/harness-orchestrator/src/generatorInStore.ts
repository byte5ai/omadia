import type { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Every step of a stream runs with `value` in `store`: an async generator
 * resumes in its caller's context otherwise.
 */
export async function* runGeneratorInStore<S, T>(
  store: AsyncLocalStorage<S>,
  value: S,
  make: () => AsyncIterable<T>,
): AsyncGenerator<T> {
  const inner = store.run(value, () => make()[Symbol.asyncIterator]());
  let exhausted = false;
  try {
    for (;;) {
      const step = await store.run(value, () => inner.next());
      if (step.done) {
        exhausted = true;
        return;
      }
      yield step.value;
    }
  } finally {
    if (!exhausted && inner.return) {
      await store.run(value, async () => {
        await inner.return?.(undefined);
      });
    }
  }
}
