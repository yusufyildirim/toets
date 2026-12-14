/**
 * `@toets/driver-legacy-cdp`: the toets driver for web apps in old or remote Chromium engines
 * (Chrome 47 and later: Tizen, webOS, emulators, remote browser services), over the DevTools
 * Protocol of one page. A `web` platform driver: `platforms.web({ driver:
 * '@toets/driver-legacy-cdp' })`. Browsers come from the project's devices (`external` endpoints
 * or a `command` that leases one) or the `endpoint` option.
 *
 * @packageDocumentation
 */
import type { DriverModule } from '@toets/core';
import { createLegacyCdpDriver } from './driver.js';
import type { LegacyCdpDriverOptions } from './options.js';

export {
  LegacyCdpDriver,
  createLegacyCdpDriver,
  type LegacyCdpDriverContext,
  type LegacyCdpPage,
} from './driver.js';
export {
  type LegacyCdpDriverOptions,
  type LegacyCdpLaunchTransport,
  type LegacyCdpWaitUntil,
  type ResolvedLegacyCdpOptions,
} from './options.js';
export { DEFAULT_KEY_MAP, WEB_KEY_PRESETS, type WebKeyMap, type WebKeySpec } from '@toets/core/web';
export type { LegacyCdpErrorCode } from './errors.js';

/** The legacy CDP driver module (default export), loaded by `@toets/test` for its `driver`. */
const legacyCdpDriverModule: DriverModule<LegacyCdpDriverOptions> = {
  platform: 'web',
  async createDriver(options, ctx) {
    return createLegacyCdpDriver(options, ctx);
  },
};

export default legacyCdpDriverModule;
