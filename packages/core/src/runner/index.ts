/**
 * `@toets/core/runner`: what a runner needs to bring a target up and down. Shared by
 * `@toets/test` (one target per Playwright worker) and `@toets/mcp` (one per session), so
 * driver loading, device selection, the SDK host and the mock server behave the same in both.
 * Node only. Test authors never import it.
 */
export { selectDeviceProvider, type DeviceSelection } from './devices.js';
export {
  endDeviceSession,
  startDeviceSession,
  type DeviceSession,
  type DeviceSessionOptions,
} from '../pool/pool.js';
export { importUserModule, loadDriverModule } from './load.js';
export {
  mergeRuntimeConfig,
  RunningTarget,
  TARGET_STOP_TIMEOUT_MS,
  type MockServerFactory,
  type PortOption,
  type RuntimeConfig,
  type ServicesConfig,
  type TargetConfig,
  type TargetContext,
  type TargetStopOptions,
} from './target.js';
export { settleFocus } from '../runtime/focus.js';
export { jsString } from '../runtime/locator.js';
export { describeKeyOverride } from '../runtime/remote.js';
