import type { LogEntry } from '@toets/core';

/** The toets level of a console type (`warning`, `assert`, ...) or log entry level. */
export function levelOf(type: unknown): LogEntry['level'] {
  switch (type) {
    case 'debug':
    case 'verbose':
    case 'trace':
      return 'debug';
    case 'warning':
    case 'warn':
      return 'warn';
    case 'error':
    case 'assert':
      return 'error';
    default:
      return 'info';
  }
}

/** One console argument (a `Runtime.RemoteObject`) as text. */
export function remoteObjectText(arg: unknown): string {
  if (typeof arg !== 'object' || arg === null) return String(arg);
  const o = arg as {
    value?: unknown;
    unserializableValue?: unknown;
    description?: unknown;
    type?: unknown;
  };
  if ('value' in o)
    return typeof o.value === 'string' ? o.value : (JSON.stringify(o.value) ?? String(o.value));
  if (typeof o.unserializableValue === 'string') return o.unserializableValue;
  if (typeof o.description === 'string') return o.description;
  return String(o.type ?? '');
}

/**
 * A protocol timestamp in epoch milliseconds: `Runtime` and `Log` events use milliseconds,
 * Chrome 47's `Console.messageAdded` seconds. `undefined` when there is none.
 */
export function toMilliseconds(timestamp: unknown): number | undefined {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0)
    return undefined;
  return timestamp < 1e11 ? timestamp * 1000 : timestamp;
}
