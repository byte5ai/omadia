/**
 * Report lines and the JSON report. A line is printed BEFORE the write it
 * describes. Nothing here is handed a secret value: callers pass names,
 * ids and counts only.
 */
export function createReporter({ out = (line) => process.stdout.write(`${line}\n`), apply = false } = {}) {
  const entries = [];
  const warnings = [];
  const operatorActions = [];
  const tag = apply ? 'apply' : 'plan';

  function line(kind, area, message, detail) {
    const entry = { kind, area, message, ...(detail === undefined ? {} : { detail }) };
    entries.push(entry);
    out(`[${kind}] ${area}: ${message}`);
    return entry;
  }

  return {
    apply,
    /** A change, printed before it is made (or instead of it, in a dry run). */
    change: (area, message, detail) => line(tag, area, message, detail),
    /** A planned change in the summary before anything is written. */
    plan: (area, message, detail) => line('plan', area, message, detail),
    info: (area, message, detail) => line('info', area, message, detail),
    warn: (area, message, detail) => {
      warnings.push({ area, message });
      return line('warn', area, message, detail);
    },
    action: (area, message, detail) => {
      operatorActions.push({ area, message, ...(detail === undefined ? {} : { detail }) });
      return line('operator', area, message, detail);
    },
    changes: () => entries.filter((e) => e.kind === 'apply'),
    toJSON: (extra = {}) => ({ mode: apply ? 'apply' : 'dry-run', entries, warnings, operatorActions, ...extra }),
  };
}

/** Thrown for a precondition that stops the run before anything is written. */
export class PreconditionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PreconditionError';
  }
}
