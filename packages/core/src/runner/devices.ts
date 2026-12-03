import type { DeviceProvider } from '../devices.js';
import type { DeviceProviderContext, DriverModule } from '../driver.js';
import { ToetsError, packageDocsLink } from '../errors.js';
import { createCommandDeviceProvider, type CommandDevicesOptions } from '../providers/command.js';
import { createExternalDeviceProvider } from '../providers/external.js';
import { DevicePool, resolveDeviceReuse, type DeviceReuse } from '../pool/pool.js';

/** How a target gets its device. Web needs none. */
export type DeviceSelection =
  /** toets boots, snapshots and resets emulators/simulators through the driver package. */
  | 'managed'
  | {
      readonly mode: 'managed';
      /**
       * How long booted devices stay up: `never` (stopped with the worker), `session` (kept for
       * the Playwright session: one CLI run, or a whole UI mode, watch or VS Code session) or
       * `always` (kept after it, for repeated CLI runs). `TOETS_REUSE` overrides it. Default:
       * `never` on CI (`CI` set), `session` elsewhere.
       */
      readonly reuse?: DeviceReuse;
    }
  /** Already running devices: listed here or in `TOETS_DEVICES` (comma separated). */
  | { readonly mode: 'external'; readonly addresses?: readonly string[] }
  /** Shell commands lease and release devices (device farms, lease brokers). */
  | ({ readonly mode: 'command' } & CommandDevicesOptions);

/**
 * Picks the device provider for a target, or `undefined` when the platform needs no device.
 * Without a selection, the driver's own (`managed`) provider is used when it has one. Managed
 * providers get a {@link DevicePool} with the reuse policy in effect (see
 * {@link resolveDeviceReuse}) unless `ctx.pool` is set.
 */
export function selectDeviceProvider(
  selection: DeviceSelection | undefined,
  module: DriverModule,
  driverOptions: Readonly<Record<string, unknown>> = {},
  ctx: DeviceProviderContext = {},
): DeviceProvider | undefined {
  const mode = selection === 'managed' || !selection ? { mode: 'managed' as const } : selection;
  switch (mode.mode) {
    case 'managed': {
      if (!module.createDeviceProvider && !selection) return undefined;
      const pool =
        ctx.pool ??
        new DevicePool({
          platform: module.platform,
          reuse: resolveDeviceReuse('reuse' in mode ? mode.reuse : undefined),
        });
      const provider = module.createDeviceProvider?.(driverOptions, { ...ctx, pool });
      if (!provider) {
        throw new ToetsError(
          'NO_MANAGED_DEVICES',
          `The ${module.platform} driver cannot manage devices.`,
          {
            hint: "Use devices: { mode: 'external' } with running devices, or { mode: 'command' } with lease commands.",
            docs: packageDocsLink('test', 'devices'),
          },
        );
      }
      return provider;
    }
    case 'external':
      return createExternalDeviceProvider(mode.addresses ? { addresses: mode.addresses } : {});
    case 'command': {
      const { mode: _mode, ...opts } = mode;
      return createCommandDeviceProvider(opts);
    }
  }
}
