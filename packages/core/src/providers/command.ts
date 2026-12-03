import type { DeviceLease, DeviceProvider, DeviceSpec } from '../devices.js';
import { ToetsError, packageDocsLink } from '../errors.js';
import { processReaper } from '../process/reaper.js';
import { runProcess } from '../process/spawn.js';

export interface CommandDevicesOptions {
  /**
   * Shell command that leases one device and prints JSON on its last stdout line:
   * `{ "address": "emulator-5554", "id"?: "lease-1", "meta"?: { ... }, "environment"?: { ... } }`.
   * `environment` (variables the device must be driven with) lands in `meta.environment`.
   * Receives `TOETS_PLATFORM`, `TOETS_WORKER_INDEX`, `TOETS_PARALLEL_INDEX`, `TOETS_DEVICE_SPEC` (JSON).
   */
  readonly acquire: string;
  /**
   * Shell command that returns the device. Receives the acquire variables plus `TOETS_DEVICE_ID`,
   * `TOETS_DEVICE_ADDRESS` and `TOETS_DEVICE_META` (JSON). Runs at least once per lease, even
   * when the worker is killed: then toets's process reaper runs it. A worker that dies while
   * it runs gets it run again, so make it idempotent.
   */
  readonly release?: string;
  /** Default 600000 (booting a device can take minutes). */
  readonly acquireTimeoutMs?: number;
  /** Default 120000. */
  readonly releaseTimeoutMs?: number;
  readonly cwd?: string;
}

/**
 * Runs a shell command in its own process group: a timeout or an abort stops the shell with
 * everything it started.
 */
async function run(
  command: string,
  env: Record<string, string>,
  timeoutMs: number,
  cwd: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const res = await runProcess(command, [], {
    shell: true,
    env: { ...process.env, ...env },
    timeoutMs,
    ...(cwd ? { cwd } : {}),
    ...(signal ? { signal } : {}),
  });
  if (res.exitCode === 0) return res.stdout;
  throw Object.assign(
    new Error(
      res.timedOut ? `timed out after ${timeoutMs}ms` : `exit ${res.exitCode ?? res.signal}`,
    ),
    { stderr: res.stderr.trim() },
  );
}

function parseLease(stdout: string): {
  address: string;
  id?: string;
  meta?: Record<string, unknown>;
} {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  let value: unknown;
  try {
    value = JSON.parse(line ?? '');
  } catch {
    value = undefined;
  }
  const v = value as
    { address?: unknown; id?: unknown; meta?: unknown; environment?: unknown } | undefined;
  if (!v || typeof v.address !== 'string' || !v.address) {
    throw new ToetsError(
      'DEVICE_COMMAND_OUTPUT',
      `The device acquire command must print JSON with an "address" on its last line; got: ${line ?? '(nothing)'}`,
      {
        hint: 'Print e.g. {"address":"emulator-5554","id":"lease-1"} as the final stdout line.',
        docs: packageDocsLink('test', 'devices'),
      },
    );
  }
  const meta = v.meta && typeof v.meta === 'object' ? (v.meta as Record<string, unknown>) : {};
  const environment = isStringMap(v.environment) ? v.environment : undefined;
  return {
    address: v.address,
    ...(typeof v.id === 'string' ? { id: v.id } : {}),
    meta: environment
      ? { ...meta, environment: { ...(meta.environment as object | undefined), ...environment } }
      : meta,
  };
}

function isStringMap(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === 'string')
  );
}

const commandError = (what: string, command: string, cause: unknown): ToetsError => {
  const stderr = (cause as { stderr?: string }).stderr;
  return new ToetsError(
    'DEVICE_COMMAND_FAILED',
    `The device ${what} command failed (${(cause as Error).message}): ${command}${stderr ? `\n${stderr}` : ''}`,
    {
      hint: 'Run the command by hand with the same TOETS_* variables to debug it.',
      docs: packageDocsLink('test', 'devices'),
      cause,
    },
  );
};

/**
 * `command` device mode: shell commands lease and release devices. Integrates device farms and
 * lease brokers without toets knowing them. Each command runs in its own process group, so a
 * timeout or an aborted acquire (a stopped run) stops what the command started too.
 */
export function createCommandDeviceProvider(opts: CommandDevicesOptions): DeviceProvider {
  const leases = new Set<DeviceLease>();
  return {
    async acquire(spec: DeviceSpec, { workerIndex, parallelIndex, signal }): Promise<DeviceLease> {
      const baseEnv = {
        TOETS_PLATFORM: spec.platform,
        TOETS_WORKER_INDEX: String(workerIndex),
        TOETS_PARALLEL_INDEX: String(parallelIndex),
        TOETS_DEVICE_SPEC: JSON.stringify(spec),
      };
      let stdout: string;
      try {
        stdout = await run(
          opts.acquire,
          baseEnv,
          opts.acquireTimeoutMs ?? 600_000,
          opts.cwd,
          signal,
        );
      } catch (cause) {
        if (signal?.aborted) throw cause;
        throw commandError('acquire', opts.acquire, cause);
      }
      const parsed = parseLease(stdout);
      const meta = parsed.meta ?? {};
      const id = parsed.id ?? parsed.address;
      const releaseCommand = opts.release;
      const releaseTimeoutMs = opts.releaseTimeoutMs ?? 120_000;
      const releaseEnv = {
        ...baseEnv,
        TOETS_DEVICE_ID: id,
        TOETS_DEVICE_ADDRESS: parsed.address,
        TOETS_DEVICE_META: JSON.stringify(meta),
      };
      // Released by the process reaper when this process dies holding the lease.
      const reaped = releaseCommand
        ? processReaper().track({
            kind: 'run',
            command: releaseCommand,
            shell: true,
            env: releaseEnv,
            timeoutMs: releaseTimeoutMs,
            ...(opts.cwd ? { cwd: opts.cwd } : {}),
          })
        : undefined;
      let released: Promise<void> | undefined;
      const lease: DeviceLease = {
        id,
        platform: spec.platform,
        address: parsed.address,
        meta,
        release: () =>
          (released ??= (async () => {
            leases.delete(lease);
            if (!releaseCommand) return;
            try {
              await run(releaseCommand, releaseEnv, releaseTimeoutMs, opts.cwd);
            } catch (cause) {
              throw commandError('release', releaseCommand, cause);
            } finally {
              reaped?.done();
            }
          })()),
      };
      leases.add(lease);
      return lease;
    },
    async dispose() {
      await Promise.allSettled([...leases].map((l) => l.release()));
    },
  };
}
