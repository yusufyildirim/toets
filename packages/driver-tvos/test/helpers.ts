import type {
  CommandResult,
  CommandRunner,
  RunOptions,
  SpawnedProcess,
  SpawnOptions,
} from '../src/command.js';

/** One output stream of a {@link FakeChild}: written text reaches `onLine` line by line. */
class FakeStream {
  private rest = '';
  constructor(private readonly onLine: (line: string) => void) {}
  write(text: string): void {
    const lines = (this.rest + text).split('\n');
    this.rest = lines.pop() ?? '';
    for (const line of lines) this.onLine(line);
  }
}

/** A process the test controls: write to `stdout`/`stderr`, observe signals, `exit()` it. */
export class FakeChild implements SpawnedProcess {
  /** Far above any real pid, so code that signals it can never hit a real process. */
  readonly pid = 2_147_483_001;
  readonly group = { pid: 2_147_483_001, startedAt: Date.now() };
  readonly signals: string[] = [];
  readonly exited: Promise<number | null>;
  readonly stdout: FakeStream;
  readonly stderr: FakeStream;
  private done = false;
  private resolveExit!: (code: number | null) => void;

  constructor(opts: SpawnOptions = {}) {
    this.exited = new Promise((r) => (this.resolveExit = r));
    this.stdout = new FakeStream((line) => opts.onLine?.(line, 'stdout'));
    this.stderr = new FakeStream((line) => opts.onLine?.(line, 'stderr'));
  }

  /** Signals it records but does not exit on (a recorder that never finalizes). */
  ignoreSignals: NodeJS.Signals[] = [];

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    if (this.done) return;
    this.signals.push(signal);
    if (!this.ignoreSignals.includes(signal)) queueMicrotask(() => this.exit(null));
  }

  keep(): void {}

  async stop(opts: { signal?: NodeJS.Signals } = {}): Promise<boolean> {
    if (this.done) return true;
    this.kill(opts.signal ?? 'SIGTERM');
    await this.exited;
    return true;
  }

  exit(code: number | null): void {
    if (this.done) return;
    this.done = true;
    this.resolveExit(code);
  }
}

export interface RecordedCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly opts: RunOptions | undefined;
}

type Responder = (args: readonly string[]) => Partial<CommandResult> | undefined;

/**
 * Scripted {@link CommandRunner}: the first responder whose key is contained in
 * `<command> <args...>` answers; unmatched commands succeed with empty output.
 */
export class FakeRunner implements CommandRunner {
  readonly calls: RecordedCall[] = [];
  readonly spawned: { args: readonly string[]; child: FakeChild }[] = [];
  private readonly responders: [string, Responder][] = [];

  on(key: string, respond: Responder | Partial<CommandResult>): this {
    this.responders.push([key, typeof respond === 'function' ? respond : () => respond]);
    return this;
  }

  /** Like {@link on}, ahead of every responder registered so far. */
  first(key: string, respond: Responder | Partial<CommandResult>): this {
    this.responders.unshift([key, typeof respond === 'function' ? respond : () => respond]);
    return this;
  }

  async run(command: string, args: readonly string[], opts?: RunOptions): Promise<CommandResult> {
    this.calls.push({ command, args, opts });
    const line = [command, ...args].join(' ');
    for (const [key, respond] of this.responders) {
      if (line.includes(key)) {
        const res = respond(args);
        if (res) return { stdout: '', stderr: '', exitCode: 0, ...res };
      }
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  }

  spawn(command: string, args: readonly string[], opts?: SpawnOptions): SpawnedProcess {
    const child = new FakeChild(opts);
    this.spawned.push({ args: [command, ...args], child });
    return child;
  }

  /** Command lines run so far, e.g. `xcrun simctl create ...`. */
  lines(): string[] {
    return this.calls.map((c) => [c.command, ...c.args].join(' '));
  }
}

export const TVOS_RUNTIME = 'com.apple.CoreSimulator.SimRuntime.tvOS-27-2';
export const ATV_1080P = 'com.apple.CoreSimulator.SimDeviceType.Apple-TV-4K-3rd-generation-1080p';
export const ATV_4K = 'com.apple.CoreSimulator.SimDeviceType.Apple-TV-4K-3rd-generation-4K';

export const DEVICE_TYPES_JSON = JSON.stringify({
  devicetypes: [
    {
      name: 'iPhone 17',
      identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
      productFamily: 'iPhone',
    },
    { name: 'Apple TV 4K (3rd generation)', identifier: ATV_4K, productFamily: 'Apple TV' },
    {
      name: 'Apple TV 4K (3rd generation) (at 1080p)',
      identifier: ATV_1080P,
      productFamily: 'Apple TV',
    },
  ],
});

export function runtimesJson(
  runtimes: { version: string; identifier?: string; platform?: string; isAvailable?: boolean }[],
): string {
  return JSON.stringify({
    runtimes: runtimes.map((r) => ({
      identifier:
        r.identifier ?? `com.apple.CoreSimulator.SimRuntime.tvOS-${r.version.replaceAll('.', '-')}`,
      name: `${r.platform ?? 'tvOS'} ${r.version}`,
      version: r.version,
      platform: r.platform ?? 'tvOS',
      isAvailable: r.isAvailable ?? true,
      supportedDeviceTypes: [{ identifier: ATV_4K }, { identifier: ATV_1080P }],
    })),
  });
}

export function devicesJson(
  devices: Record<string, { udid: string; name: string; state: string; isAvailable?: boolean }[]>,
): string {
  return JSON.stringify({ devices });
}
