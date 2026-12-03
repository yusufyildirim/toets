import { devicePaths, readJson, removeFile, toetsStateDir, writeJson } from './state.js';

/**
 * Device changes a driver made and has not undone yet, kept on the host per device. A worker
 * stopped mid-test (UI mode Stop, a crash) leaves them behind on a device that stays warm; the
 * next driver on that device reads {@link pending} on start and undoes each, so it starts from
 * the state toets expects. Drivers mark an entry before making the change and clear it once
 * undone. Entries are driver-defined, e.g. `network-off` or `launch-payload:<bundle id>`.
 *
 * Only the driver holding the device uses its journal; within that process, changes are
 * applied one at a time, in call order. The device pool drops the journal of a device whose
 * stop discards its changes (`WarmDevice.resetsOnStop`).
 */
export class DeviceJournal {
  private readonly path: string;
  private entries: Record<string, unknown> | undefined;
  /** Serializes reads and writes, so concurrent marks and clears never lose an update. */
  private queue: Promise<unknown> = Promise.resolve();

  /** `device`: unique on the machine, the device pool key (`android-tv:emulator-5554`, `tvos:<udid>`). */
  constructor(device: string, stateDir: string = toetsStateDir()) {
    this.path = devicePaths(stateDir, device).journal;
  }

  /** Entries left by earlier drivers (and this one) that are not cleared yet. */
  pending(): Promise<Readonly<Record<string, unknown>>> {
    return this.serial(async () => ({ ...(await this.load()) }));
  }

  /** Records a change before making it, with what undoing it needs. */
  mark(entry: string, value: unknown = true): Promise<void> {
    return this.serial(async () => {
      const entries = { ...(await this.load()), [entry]: value };
      await writeJson(this.path, entries);
      this.entries = entries;
    });
  }

  /** Forgets an entry once its change is undone. */
  clear(entry: string): Promise<void> {
    return this.serial(async () => {
      const entries = { ...(await this.load()) };
      if (!(entry in entries)) return;
      delete entries[entry];
      if (Object.keys(entries).length) await writeJson(this.path, entries);
      else await removeFile(this.path);
      this.entries = entries;
    });
  }

  private async load(): Promise<Record<string, unknown>> {
    this.entries ??= (await readJson<Record<string, unknown>>(this.path)) ?? {};
    return this.entries;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }
}
