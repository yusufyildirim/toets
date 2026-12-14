/** Error codes thrown by the legacy CDP driver. Stable: agents and users branch on them. */
export type LegacyCdpErrorCode =
  /** No DevTools endpoint: no `endpoint` option and no leased device address. */
  | 'LEGACY_CDP_NO_ENDPOINT'
  /** The DevTools endpoint refused the connection, listed no page, or was unreachable for 15 s. */
  | 'LEGACY_CDP_CONNECT_FAILED'
  /** An action (key press, text, editing command, lifecycle event, navigation) was in flight when the connection dropped; it is not sent again. */
  | 'LEGACY_CDP_CONNECTION_LOST'
  /** The page reported a crash; calls fail until the next launch. */
  | 'LEGACY_CDP_PAGE_CRASHED'
  /** The page did not answer a DevTools command in time. */
  | 'LEGACY_CDP_TIMEOUT'
  /** A driver call before `start()` or after `stop()`, or one `stop()` cancelled. */
  | 'LEGACY_CDP_NOT_STARTED'
  /** A script the driver evaluates in the page threw or returned nothing usable. */
  | 'LEGACY_CDP_EVALUATE_FAILED';
