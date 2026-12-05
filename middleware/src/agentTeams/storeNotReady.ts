/**
 * A kernel store asked before the database is up. The room access and agent
 * team stores are bound to `graphPool` lazily, and their in-memory indexes
 * make a first attempt before the knowledge-graph plugin has published it.
 * That attempt is expected, not a fault: the indexes log it as "waiting for
 * the database" instead of "could not load". The message is the one the
 * stores always threw, so every other caller sees the same error.
 */
export class StoreNotReadyError extends Error {
  constructor(store: string) {
    super(`${store}: no database`);
    this.name = 'StoreNotReadyError';
  }
}

/**
 * The log line of a failed index load and the cause it is deduplicated by.
 * No database yet: "waiting for the database" (a boot step, not a fault);
 * anything else: "could not load …" with the error, as before.
 */
export function indexLoadFailure(tag: string, what: string, err: unknown): { readonly cause: string; readonly line: string } {
  if (err instanceof StoreNotReadyError) {
    return { cause: err.message, line: `[${tag}] waiting for the database before loading ${what}` };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { cause: message, line: `[${tag}] could not load ${what}: ${message}` };
}
