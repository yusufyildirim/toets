import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultRunner, tail, type CommandRunner } from './command.js';
import { DOCS, TvosErrorCode, tvosError } from './errors.js';

export interface PrebuiltWdaOptions {
  /** Where built WebDriverAgent bundles are cached. Default `~/Library/Caches/toets/tvos-wda`. */
  readonly cacheDir?: string;
  /** Default 900000 (15 minutes). */
  readonly buildTimeoutMs?: number;
  readonly runner?: CommandRunner;
  readonly log?: (message: string) => void;
  /** WebDriverAgent sources. Default: the copy bundled with the pinned XCUITest driver. */
  readonly projectDir?: string;
}

const PRODUCT = join(
  'Build',
  'Products',
  'Debug-appletvsimulator',
  'WebDriverAgentRunner_tvOS-Runner.app',
);
/** Bumped when the cached bundle layout changes, so stale caches are rebuilt. */
const MARKER = '.toets-complete-2';
const RUNNER_EXECUTABLE = 'WebDriverAgentRunner_tvOS-Runner';
const XCTEST_EXECUTABLE = join(
  'PlugIns',
  'WebDriverAgentRunner_tvOS.xctest',
  'WebDriverAgentRunner_tvOS',
);
const POLL_MS = 1000;

export function defaultWdaCacheDir(): string {
  return join(homedir(), 'Library', 'Caches', 'toets', 'tvos-wda');
}

/** WebDriverAgent sources bundled with the pinned XCUITest driver, and their version. */
export function bundledWda(): { readonly dir: string; readonly version: string } {
  const require = createRequire(import.meta.url);
  const fromDriver = createRequire(require.resolve('appium-xcuitest-driver/package.json'));
  const pkgPath = fromDriver.resolve('appium-webdriveragent/package.json');
  const { version } = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string };
  return { dir: dirname(pkgPath), version };
}

/**
 * Builds WebDriverAgent for the generic tvOS Simulator destination once per WDA version and
 * Xcode build, and returns the runner `.app`. Sessions install this bundle instead of running
 * `xcodebuild test` per session: faster, and it works for simulators in custom device sets,
 * which `xcodebuild -destination id=` cannot see. Parallel workers share one build through a
 * lock directory.
 */
export async function ensurePrebuiltWda(opts: PrebuiltWdaOptions = {}): Promise<string> {
  const runner = opts.runner ?? defaultRunner;
  const log = opts.log ?? (() => {});
  const buildTimeoutMs = opts.buildTimeoutMs ?? 900_000;
  const wda = opts.projectDir ? { dir: opts.projectDir, version: 'custom' } : bundledWda();
  const xcode = await xcodeBuildVersion(runner);
  const dir = join(opts.cacheDir ?? defaultWdaCacheDir(), `wda-${wda.version}-xcode-${xcode}`);
  const app = join(dir, PRODUCT);
  const lock = `${dir}.lock`;
  const done = () => existsSync(join(dir, MARKER)) && existsSync(app);

  await mkdir(dirname(dir), { recursive: true });
  for (;;) {
    if (done()) return app;
    if (await tryLock(lock, buildTimeoutMs)) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  try {
    if (done()) return app;
    log(`Building WebDriverAgent ${wda.version} for tvOS Simulator (one time, cached in ${dir})`);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const res = await runner.run(
      'xcodebuild',
      [
        'build-for-testing',
        '-project',
        join(wda.dir, 'WebDriverAgent.xcodeproj'),
        '-scheme',
        'WebDriverAgentRunner_tvOS',
        '-destination',
        'generic/platform=tvOS Simulator',
        '-derivedDataPath',
        dir,
        'CODE_SIGNING_ALLOWED=NO',
        'COMPILER_INDEX_STORE_ENABLE=NO',
        'GCC_TREAT_WARNINGS_AS_ERRORS=0',
      ],
      { timeoutMs: buildTimeoutMs },
    );
    await writeFile(join(dir, 'build.log'), `${res.stdout}\n${res.stderr}`);
    if (res.exitCode !== 0 || !existsSync(app)) {
      throw tvosError(
        TvosErrorCode.WDA_BUILD_FAILED,
        `Building WebDriverAgent for tvOS Simulator failed (exit ${res.exitCode}):\n${tail(res.stderr || res.stdout)}`,
        {
          hint: `Full log: ${join(dir, 'build.log')}. Check that Xcode with the tvOS platform is installed (\`xcodebuild -downloadPlatform tvOS\`).`,
          docs: DOCS.setup,
        },
      );
    }
    await embedXctestFrameworks(app, runner);
    await writeFile(join(dir, MARKER), new Date().toISOString());
    return app;
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/**
 * Copies the XCTest frameworks the runner links into its `Frameworks` folder and re-signs it.
 *
 * `build-for-testing` leaves them out for simulator destinations: `xcodebuild test` injects them
 * from Xcode's tvOS Simulator platform at launch. A prebuilt runner is launched like an app
 * (`simctl launch`), so without them dyld fails on `@rpath/XCTest.framework` and WDA never
 * starts. Only the runner's transitive `@rpath` dependencies are copied: some of the platform's
 * overlay frameworks share a bundle identifier and the simulator refuses to install them together.
 */
export async function embedXctestFrameworks(app: string, runner: CommandRunner): Promise<void> {
  const platform = await runner.run('xcrun', [
    '--sdk',
    'appletvsimulator',
    '--show-sdk-platform-path',
  ]);
  const platformDir = platform.stdout.trim();
  if (platform.exitCode !== 0 || !platformDir) {
    throw wdaError(`Could not locate the tvOS Simulator platform: ${tail(platform.stderr)}`);
  }
  const searchDirs = [
    join(platformDir, 'Developer', 'Library', 'Frameworks'),
    join(platformDir, 'Developer', 'Library', 'PrivateFrameworks'),
    join(platformDir, 'Developer', 'usr', 'lib'),
  ];
  const frameworksDir = join(app, 'Frameworks');
  await mkdir(frameworksDir, { recursive: true });

  const embedded = new Set<string>();
  const queue = [join(app, RUNNER_EXECUTABLE), join(app, XCTEST_EXECUTABLE)];
  for (let binary = queue.shift(); binary !== undefined; binary = queue.shift()) {
    for (const dep of await rpathDependencies(binary, runner)) {
      // `XCTest.framework/XCTest` -> bundle `XCTest.framework`; `libX.dylib` stays as is.
      const bundle = dep.split('/')[0]!;
      if (embedded.has(bundle)) continue;
      embedded.add(bundle);
      const source = searchDirs.map((d) => join(d, bundle)).find((p) => existsSync(p));
      // Not a platform library: shipped inside the bundle (e.g. WebDriverAgentLib).
      if (!source) continue;
      await cp(source, join(frameworksDir, bundle), { recursive: true, verbatimSymlinks: true });
      queue.push(join(frameworksDir, dep));
    }
  }
  if (!embedded.has('XCTest.framework')) {
    throw wdaError(`${app} does not link XCTest; is it a WebDriverAgent runner?`);
  }

  const sign = await runner.run('codesign', ['--force', '--sign', '-', '--timestamp=none', app]);
  if (sign.exitCode !== 0) {
    throw wdaError(`Signing ${app} failed: ${tail(sign.stderr || sign.stdout)}`);
  }
}

/** `@rpath/...` install names a Mach-O binary links, e.g. `XCTest.framework/XCTest`. */
async function rpathDependencies(binary: string, runner: CommandRunner): Promise<string[]> {
  const res = await runner.run('xcrun', ['otool', '-L', binary]);
  if (res.exitCode !== 0) throw wdaError(`otool -L ${binary} failed: ${tail(res.stderr)}`);
  const deps = new Set<string>();
  for (const line of res.stdout.split('\n')) {
    const name = /^\s+@rpath\/(\S+)/.exec(line)?.[1];
    if (name) deps.add(name);
  }
  return [...deps];
}

function wdaError(message: string) {
  return tvosError(TvosErrorCode.WDA_BUILD_FAILED, message, {
    hint: 'Check that Xcode with the tvOS platform is installed (`xcodebuild -downloadPlatform tvOS`) and selected (`xcode-select -p`).',
    docs: DOCS.setup,
  });
}

/** `Build version 27B52` -> `27B52`. */
export async function xcodeBuildVersion(runner: CommandRunner): Promise<string> {
  const res = await runner.run('xcodebuild', ['-version']);
  const build = /Build version\s+(\S+)/.exec(res.stdout)?.[1];
  if (res.exitCode !== 0 || !build) {
    throw tvosError(TvosErrorCode.WDA_BUILD_FAILED, 'Could not read the Xcode version.', {
      hint: 'Install Xcode and select it with `sudo xcode-select -s /Applications/Xcode.app`.',
      docs: DOCS.setup,
    });
  }
  return build;
}

/** Takes the lock directory; breaks a lock whose owner process died or is older than `staleAfterMs`. */
async function tryLock(lock: string, staleAfterMs: number): Promise<boolean> {
  try {
    await mkdir(lock);
    await writeFile(join(lock, 'owner'), String(process.pid));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if (await isStaleLock(lock, staleAfterMs)) {
      await rm(lock, { recursive: true, force: true });
    }
    return false;
  }
}

async function isStaleLock(lock: string, staleAfterMs: number): Promise<boolean> {
  try {
    const info = await stat(lock);
    if (Date.now() - info.mtimeMs > staleAfterMs) return true;
    const pid = Number(await readFile(join(lock, 'owner'), 'utf8').catch(() => ''));
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  } catch {
    return false;
  }
}
