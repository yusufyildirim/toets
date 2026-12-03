import { join } from 'node:path';
import { readJson, removeFile, stateFileName, toetsStateDir, writeJson } from './state.js';

/**
 * Device changes a driver made and has not undone yet, kept on the host per device. A worker
 * stopped mid-test (UI mode Stop, a crash) leaves them behind on a device that stays warm; the
 * next driver on that device reads {@link pending} on start and undoes each, so it starts from
 * the state toets expects. Drivers mark an entry before making the change and clear it once
 * undone. Entries are driver-defined, e.g. `network-off` or `launch-payload`.
 */
export class DeviceJournal {
  private readonly path: string;
  private entries: Record<string, unknown> | undefined;

  /** `device`: unique on the machine, e.g. `android-tv:emulator-5554` or `tvos:<udid>`. */
  constructor(device: string, stateDir: string = toetsStateDir()) {
    this.path = join(stateDir, 'journal', `${stateFileName(device)}.json`);
  }

  /** Entries left by earlier drivers (and this one) that are not cleared yet. */
  async pending(): Promise<Readonly<Record<string, unknown>>> {
    this.entries ??= (await readJson<Record<string, unknown>>(this.path)) ?? {};
    return { ...this.entries };
  }

  /** Records a change before making it, with what undoing it needs. */
  async mark(entry: string, value: unknown = true): Promise<void> {
    const entries = { ...(await this.pending()), [entry]: value };
    this.entries = entries;
    await writeJson(this.path, entries);
  }

  /** Forgets an entry once its change is undone. */
  async clear(entry: string): Promise<void> {
    const entries = { ...(await this.pending()) };
    if (!(entry in entries)) return;
    delete entries[entry];
    this.entries = entries;
    if (Object.keys(entries).length) await writeJson(this.path, entries);
    else await removeFile(this.path);
  }
}
