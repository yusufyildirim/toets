import type { LogEntry } from '@toets/core';
import type { ConsoleMessage } from 'playwright-core';

/** Maps a console message type to a log level. */
export function consoleLevel(type: ReturnType<ConsoleMessage['type']>): LogEntry['level'] {
  switch (type) {
    case 'debug':
    case 'trace':
      return 'debug';
    case 'warning':
      return 'warn';
    case 'error':
    case 'assert':
      return 'error';
    default:
      return 'info';
  }
}
