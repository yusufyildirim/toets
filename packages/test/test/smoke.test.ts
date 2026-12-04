/**
 * End-to-end smoke: runs real Playwright Test with `@toets/test` against fake driver modules
 * (test/e2e). Covers config loading, driver module resolution, external devices, the `app`
 * fixture, steps, requires skipping, serial sharing, SDK and mock wiring, matchers, snapshot
 * baselines, failure dumps and the parity matrix.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ParityMatrix } from '../src/reporter.js';
import type { ResultStatus, StepAttachments } from './e2e/smoke-reporter.js';

const here = dirname(new URL(import.meta.url).pathname);
const config = join(here, 'e2e', 'playwright.config.ts');
const cli = join(
  dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')),
  'cli.js',
);
const root = mkdtempSync(join(tmpdir(), 'toets-smoke-'));

afterAll(() => rmSync(root, { recursive: true, force: true }));

interface RunResult {
  status: number | null;
  output: string;
  dir: string;
  /** From the stop (Ctrl+C) until the runner exited, for stopped runs. */
  stopMs?: number;
}

function playwright(dir: string, args: string[], env: Record<string, string> = {}): RunResult {
  const result = spawnSync(process.execPath, [cli, 'test', '-c', config, ...args], {
    cwd: here,
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_OPTIONS: '--conditions=@toets/source',
      TOETS_SMOKE_DIR: join(root, dir),
      // Device sessions and their state stay in the test's directory, away from the machine's.
      TOETS_STATE_DIR: join(root, 'state'),
      CI: '',
      ...env,
    },
    timeout: 120_000,
  });
  return {
    status: result.status,
    output: `${result.stdout}\n${result.stderr}`,
    dir: join(root, dir),
  };
}

/** Runs Playwright and stops it like Ctrl+C once the running test writes `started`. */
async function playwrightStopped(
  dir: string,
  args: string[],
  env: Record<string, string>,
): Promise<RunResult> {
  const out = join(root, dir);
  const child = spawn(process.execPath, [cli, 'test', '-c', config, ...args], {
    cwd: here,
    env: {
      ...process.env,
      NODE_OPTIONS: '--conditions=@toets/source',
      TOETS_SMOKE_DIR: out,
      TOETS_STATE_DIR: join(root, 'state'),
      CI: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr.on('data', (d: Buffer) => (output += d.toString()));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const deadline = Date.now() + 60_000;
  while (!existsSync(join(out, 'started')) && Date.now() < deadline && child.exitCode === null) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!existsSync(join(out, 'started'))) {
    child.kill('SIGKILL');
    await exited;
    throw new Error(`The test never started (exit code ${child.exitCode}):\n${output}`);
  }
  const stoppedAt = Date.now();
  child.kill('SIGINT');
  const status = await exited;
  return { status, output, dir: out, stopMs: Date.now() - stoppedAt };
}

interface JsonAttachment {
  name: string;
  contentType: string;
  body?: string;
  path?: string;
}
interface JsonResult {
  status: string;
  attachments: JsonAttachment[];
  annotations: { type: string; description?: string }[];
  errors: { message?: string }[];
  steps?: JsonStep[];
}
interface JsonStep {
  title: string;
  steps?: JsonStep[];
}
interface JsonTest {
  projectName: string;
  results: JsonResult[];
  annotations: { type: string; description?: string }[];
}
interface JsonSpec {
  title: string;
  tests: JsonTest[];
}
interface JsonSuite {
  title: string;
  specs: JsonSpec[];
  suites?: JsonSuite[];
}

function tests(
  dir: string,
): { title: string; project: string; test: JsonTest; result: JsonResult }[] {
  const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')) as {
    suites: JsonSuite[];
  };
  const out: { title: string; project: string; test: JsonTest; result: JsonResult }[] = [];
  const walk = (suite: JsonSuite, prefix: string[]) => {
    const path = suite.title.endsWith('.ts') ? prefix : [...prefix, suite.title];
    for (const spec of suite.specs) {
      for (const test of spec.tests) {
        out.push({
          title: [...path, spec.title].join(' > '),
          project: test.projectName,
          test,
          result: test.results.at(-1) as JsonResult,
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child, path);
  };
  for (const suite of report.suites) walk(suite, []);
  return out;
}

const stepTitles = (steps: JsonStep[] = []): string[] =>
  steps.flatMap((s) => [s.title, ...stepTitles(s.steps)]);

const stepAttachments = (dir: string): StepAttachments[] =>
  JSON.parse(readFileSync(join(dir, 'steps.json'), 'utf8')) as StepAttachments[];

/** Every file under `dir` whose name matches, recursively (hidden folders included). */
function filesMatching(dir: string, pattern: RegExp): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => pattern.test(f));
}

/** Entry names of a zip (Info-ZIP `unzip`, on every CI image). */
const zipEntries = (zip: string): string[] =>
  spawnSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);

/** Text of one zip entry. */
const zipText = (zip: string, name: string): string =>
  spawnSync('unzip', ['-p', zip, name], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).stdout;

/**
 * Every step a trace records (Playwright API calls and assertions included, which the JSON
 * reporter leaves out), by title path: `press SELECT > Evaluate`.
 */
function tracedSteps(zip: string): string[] {
  const steps = new Map<string, { title: string; parentId?: string }>();
  for (const line of zipText(zip, 'test.trace').split('\n')) {
    if (!line) continue;
    const event = JSON.parse(line) as {
      type: string;
      callId?: string;
      parentId?: string;
      title?: string;
    };
    if (event.type === 'before' && event.callId) {
      steps.set(event.callId, {
        title: event.title ?? '',
        ...(event.parentId ? { parentId: event.parentId } : {}),
      });
    }
  }
  const path = (id: string | undefined): string => {
    const step = id ? steps.get(id) : undefined;
    if (!step) return '';
    const parent = path(step.parentId);
    return parent ? `${parent} > ${step.title}` : step.title;
  };
  return [...steps.keys()].map(path);
}

/** An event of a trace's context recording (`<n>-trace.trace`). */
interface TraceEvent {
  type: string;
  method?: string;
  text?: string;
  messageType?: string;
  time?: number;
  location?: { url: string };
  params?: { error?: { error?: { message: string; stack: string } } };
}

/** A network row of a trace (`<n>-trace.network`): a HAR entry with Playwright's extras. */
interface HarSnapshot {
  time: number;
  _monotonicTime: number;
  request: {
    method: string;
    url: string;
    headers: { name: string; value: string }[];
    postData?: { _file?: string };
  };
  response: {
    status: number;
    headers: { name: string; value: string }[];
    content: { _file?: string };
    _failureText?: string;
  };
}

/** The test steps and API calls a trace records, with their times and groups. */
function traceSteps(
  zip: string,
): { title: string; startTime: number; group?: string; parentId?: string }[] {
  return zipText(zip, 'test.trace')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; title?: string; startTime: number })
    .filter((e) => e.type === 'before')
    .map((e) => ({ ...e, title: e.title ?? '' }));
}

const driverContext = (dir: string, platform: string): unknown =>
  JSON.parse(readFileSync(join(dir, `${platform}-driver-context.json`), 'utf8'));

describe('@toets/test end to end', () => {
  let first: RunResult;
  beforeAll(() => {
    first = playwright('main', ['--update-snapshots=missing']);
  }, 150_000);

  it('passes the suite on both platforms', () => {
    expect(first.status, first.output).toBe(0);
    const statuses = Object.fromEntries(
      tests(first.dir).map((t) => [`${t.project}: ${t.title}`, t.result.status]),
    );
    expect(statuses).toEqual({
      'web: opens details from the rail': 'passed',
      'web: color keys work': 'passed',
      'web: player > toggles playback': 'passed',
      'web: loads home through the mock server': 'passed',
      'web: fast forward': 'passed',
      'web: launches into a state with the SDK': 'passed',
      'web: a serial flow shares one app > step 1: launch and move': 'passed',
      'web: a serial flow shares one app > step 2: still there': 'passed',
      'web: a test after the serial block starts isolated': 'passed',
      'web: home looks right': 'passed',
      'tvos: opens details from the rail': 'passed',
      'tvos: color keys work': 'skipped',
      'tvos: player > toggles playback': 'skipped',
      'tvos: loads home through the mock server': 'skipped',
      'tvos: fast forward': 'passed',
      'tvos: launches into a state with the SDK': 'skipped',
      'tvos: a serial flow shares one app > step 1: launch and move': 'passed',
      'tvos: a serial flow shares one app > step 2: still there': 'passed',
      'tvos: a test after the serial block starts isolated': 'passed',
      'tvos: home looks right': 'passed',
    });
  });

  it('reports every action as a step, with per-step snapshots where configured', () => {
    const web = tests(first.dir).find(
      (t) => t.project === 'web' && t.title === 'opens details from the rail',
    );
    const titles = stepTitles(web?.result.steps);
    expect(titles).toContain('launch');
    expect(titles).toContain("pressUntilFocused RIGHT getByTestId('card_2')");
    expect(titles).toContain('press SELECT');
    // On the step itself (Playwright lists step attachments on the test as well), from a file,
    // and no temporary files left behind.
    const select = stepAttachments(first.dir).find(
      (s) =>
        s.project === 'web' &&
        s.test === 'opens details from the rail' &&
        s.step === 'press SELECT',
    );
    expect(select?.attachments).toEqual([
      { name: 'screenshot', contentType: 'image/png', path: expect.stringMatching(/\.png$/) },
      { name: 'snapshot', contentType: 'text/yaml', path: expect.stringMatching(/\.yaml$/) },
    ]);
    const [png, yaml] = select?.attachments ?? [];
    expect(
      readFileSync(png?.path ?? '')
        .subarray(1, 4)
        .toString(),
    ).toBe('PNG');
    expect(readFileSync(yaml?.path ?? '', 'utf8')).toContain('details_title');
    expect(filesMatching(join(first.dir, 'test-results'), /\.toets-step-/)).toEqual([]);
  });

  it('starts no mirror page while no trace is recorded', () => {
    const tvos = tests(first.dir).filter((t) => t.project === 'tvos');
    const titles = tvos.flatMap((t) => stepTitles(t.result.steps));
    expect(titles).toContain('press SELECT');
    expect(titles).not.toContain('Launch browser');
    expect(titles).not.toContain('Evaluate');
  });

  it("follows Playwright's video and headless options", () => {
    // `retain-on-failure`: every test passed, so no video is kept and none is left behind.
    const videos = tests(first.dir).filter((t) =>
      t.result.attachments.some((a) => a.name === 'video'),
    );
    expect(videos).toEqual([]);
    expect(filesMatching(join(first.dir, 'test-results'), /\.mp4$/)).toEqual([]);
    // Playwright's default `headless: true` reaches the driver.
    expect(driverContext(first.dir, 'web')).toEqual({ headless: true });
  });

  it('never fails a test over a broken recording, and says so', () => {
    // The fake tvOS recorder fails every stop; its tests still pass, with a warning.
    const tvos = tests(first.dir).filter(
      (t) => t.project === 'tvos' && t.result.status === 'passed',
    );
    expect(tvos.length).toBeGreaterThan(0);
    for (const t of tvos) {
      expect(t.result.annotations).toContainEqual({
        type: 'warning',
        description: expect.stringMatching(
          /^video: the recording could not be stopped: The recording at .* is empty\.$/,
        ),
      });
    }
  });

  it('attaches the mock server traffic as a HAR', () => {
    const web = tests(first.dir).find(
      (t) => t.project === 'web' && t.title === 'loads home through the mock server',
    );
    const har = web?.result.attachments.find((a) => a.name === 'toets-network.har');
    expect(har?.contentType).toBe('application/json');
    const body = har?.body ? Buffer.from(har.body, 'base64').toString('utf8') : '';
    expect(JSON.parse(body).log.entries).toHaveLength(1);
  });

  it('flags key overrides on the test', () => {
    const tvos = tests(first.dir).find((t) => t.project === 'tvos' && t.title === 'fast forward');
    expect(tvos?.test.annotations).toContainEqual({
      type: 'toets:key-override',
      description: 'FAST_FORWARD = hold RIGHT 800ms',
    });
    expect(stepTitles(tvos?.result.steps)).toContain(
      'press FAST_FORWARD (override: hold RIGHT 800ms)',
    );
  });

  it('writes the parity matrix', () => {
    const matrix = JSON.parse(readFileSync(join(first.dir, 'parity.json'), 'utf8')) as ParityMatrix;
    expect(matrix.projects).toEqual(['web', 'tvos']);
    const color = matrix.rows.find((r) => r.test === 'navigation.spec.ts > color keys work');
    expect(color?.cells).toEqual({
      web: { status: 'passed' },
      tvos: { status: 'skipped', reason: 'requires key.color: not available on tvos' },
    });
    expect(readFileSync(join(first.dir, 'parity.md'), 'utf8')).toContain(
      '| navigation.spec.ts > fast forward | passed | passed [overrides: FAST_FORWARD = hold RIGHT 800ms] |',
    );
  });

  it('compares against the baselines written by the first run', { timeout: 150_000 }, () => {
    const second = playwright('main', ['specs/snapshots']);
    expect(second.status, second.output).toBe(0);
  });

  it('attaches a failure dump and explains the failure', { timeout: 150_000 }, () => {
    const failed = playwright('fail', ['--project=web', '--headed'], { TOETS_SMOKE_MODE: 'fail' });
    expect(failed.status).toBe(1);
    const [t, thrown] = tests(failed.dir);
    expect(t?.result.status).toBe('failed');
    expect(t?.result.errors[0]?.message).toContain('expect(locator).toBeFocused() failed');
    expect(t?.result.errors[0]?.message).toContain('Focused:  card_1 "Movie 1"');
    const dump = t?.result.attachments.find((a) => a.name === 'toets-failure');
    expect(dump?.path).toMatch(/toets-failure[^/]*\.md$/);
    const text = readFileSync(dump?.path ?? '', 'utf8');
    expect(text).toContain('- last keys: RIGHT');
    expect(text).toContain('- card_1 "Movie 1" [focused]');
    expect(t?.result.attachments.map((a) => a.name)).toContain('toets-screenshot');

    // `retain-on-failure` keeps the failed test's recording, moved next to its results.
    const video = t?.result.attachments.find((a) => a.name === 'video');
    expect(video).toMatchObject({
      contentType: 'video/mp4',
      path: expect.stringMatching(/\/video\.mp4$/),
    });
    expect(readFileSync(video?.path ?? '', 'utf8')).toBe('fake video');
    expect(filesMatching(join(failed.dir, 'test-results', '.toets'), /\.mp4$/)).toEqual([]);
    // `--headed` reaches the driver.
    expect(driverContext(failed.dir, 'web')).toEqual({ headless: false });

    const message = thrown?.result.errors[0]?.message ?? '';
    expect(message).toContain(
      "ToetsError: [ELEMENT_NOT_FOUND] getByTestId('no_such_element') matched no element",
    );
    expect(message).toContain('\nHint: navigateTo aims at the target on screen');
    expect(message).toMatch(
      /\nDocs: reference\/core\/docs\/focus-navigation \(offline: \S*core\/docs\/focus-navigation\.md\)/,
    );
  });

  it('does no failure work for a stopped run', { timeout: 150_000 }, async () => {
    const stopped = await playwrightStopped('interrupt', ['--project=web'], {
      TOETS_SMOKE_MODE: 'interrupt',
    });
    expect(stopped.status, stopped.output).not.toBe(0);
    const statuses = JSON.parse(
      readFileSync(join(stopped.dir, 'statuses.json'), 'utf8'),
    ) as ResultStatus[];
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.status).toBe('interrupted');
    const names = statuses[0]?.attachments;
    expect(names).not.toContain('toets-failure');
    expect(names).not.toContain('toets-screenshot');
    // Like Playwright, `retain-on-failure` keeps the video of a stopped test: it shows what the
    // app was doing when the run was stopped.
    expect(names).toContain('video');
    expect(filesMatching(join(stopped.dir, 'test-results'), /video\.mp4$/)).toHaveLength(1);
  });
});

describe('native traces: the mirror page', () => {
  /** The trace of the run's only test, with its result. */
  function traced(run: RunResult): { result: JsonResult; zip: string; entries: string[] } {
    const [t] = tests(run.dir);
    if (!t) throw new Error(`no test ran:\n${run.output}`);
    const zip = t.result.attachments.find((a) => a.name === 'trace')?.path ?? '';
    expect(zip, run.output).toMatch(/trace\.zip$/);
    return { result: t.result, zip, entries: zipEntries(zip) };
  }

  it('records every action on the device screen with its elements', { timeout: 150_000 }, () => {
    const run = playwright('trace', ['--project=tvos', '--trace=on', '-g', 'opens details']);
    expect(run.status, run.output).toBe(0);
    const { result, zip, entries } = traced(run);
    expect(result.annotations.filter((a) => a.description?.startsWith('trace:'))).toEqual([]);

    // One snapshot-taking call per top-level action, inside it: its before/after snapshots are
    // the screens before and after the action. Nested steps show their parent's.
    const paths = tracedSteps(zip);
    expect(paths).toContain('launch > Evaluate');
    expect(paths).toContain("pressUntilFocused RIGHT getByTestId('card_2') > Evaluate");
    expect(paths).not.toContain(
      "pressUntilFocused RIGHT getByTestId('card_2') > press RIGHT > Evaluate",
    );
    expect(paths).toContain('press SELECT > Evaluate');
    expect(paths).toContain('press BACK > Evaluate');

    // Screenshots are trace resources (stored once); the pseudo-DOM, which carries test IDs and
    // state, is in the snapshots and is no request of its own.
    expect(entries.filter((e) => /^resources\/\w+\.png$/.test(e)).length).toBeGreaterThan(1);
    const rows = entries
      .filter((e) => e.endsWith('.network'))
      .map((e) => zipText(zip, e))
      .join('\n');
    expect(rows).toContain('/frames/1.png');
    expect(rows).not.toMatch(/\/frames\/\d+\.html/);
    const events = entries
      .filter((e) => e.endsWith('.trace'))
      .map((e) => zipText(zip, e))
      .join('\n');
    const snapshots = events.split('\n').filter((e) => e.includes('"type":"frame-snapshot"'));
    expect(snapshots.some((f) => f.includes('"data-testid":"card_2","data-toets-focused"'))).toBe(
      true,
    );
    expect(snapshots.some((f) => /"data-testid":"details_title"[^\]]*\},"Movie 2"/.test(f))).toBe(
      true,
    );
    expect(events).toContain('"type":"screencast-frame"');
    expect(events).toContain('toetsMirror(');
  });

  it(
    "replays the app's console and network at the right place in the timeline",
    { timeout: 150_000 },
    () => {
      const run = playwright('trace-replay', ['--project=tvos', '--trace=on'], {
        TOETS_SMOKE_MODE: 'replay',
      });
      expect(run.status, run.output).toBe(0);
      const { result, zip, entries } = traced(run);
      expect(result.annotations.filter((a) => a.description?.startsWith('trace:'))).toEqual([]);

      const contextTraces = entries.filter((e) => /^\d+-trace\.trace$/.test(e));
      const events = contextTraces
        .flatMap((e) => zipText(zip, e).split('\n'))
        .filter(Boolean)
        .map((line) => JSON.parse(line) as TraceEvent);
      const steps = traceSteps(zip);
      const select = steps.find((s) => s.title === 'press SELECT');
      const back = steps.find((s) => s.title === 'press BACK');
      if (!select || !back) throw new Error(`missing steps: ${steps.map((s) => s.title)}`);

      // Console: the app's entries, from a script named `app`, during the action that logged them.
      const consoleOf = (text: string) =>
        events.find((e) => e.type === 'console' && e.text === text);
      const opened = consoleOf('open details 2');
      expect(opened).toMatchObject({ messageType: 'info', location: { url: 'app' } });
      expect(opened?.time).toBeGreaterThanOrEqual(select.startTime);
      expect(opened?.time).toBeLessThan(back.startTime);
      const leaving = consoleOf('leaving details');
      expect(leaving).toMatchObject({ messageType: 'warning' });
      expect(leaving?.time).toBeGreaterThanOrEqual(back.startTime);
      // An uncaught error is a page error with the app's own stack, between the entries
      // logged around it.
      const pageError = events.find((e) => e.type === 'event' && e.method === 'pageError');
      expect(pageError?.params?.error?.error).toMatchObject({
        message: 'boom',
        stack: expect.stringContaining('    at render (index.bundle:10:3)'),
      });
      const order = events.filter(
        (e) => e === pageError || e.text === 'leaving details' || e.text === 'left details',
      );
      expect(order.map((e) => e.text ?? e.method)).toEqual([
        'leaving details',
        'pageError',
        'left details',
      ]);

      // Network: each exchange as a request of the page, with its duration, status and body.
      const network = entries
        .filter((e) => e.endsWith('.network'))
        .flatMap((e) => zipText(zip, e).split('\n'))
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { snapshot: HarSnapshot }).snapshot);
      const row = (url: string) => network.find((n) => n.request.url === url);
      const details = row('https://api.example.com/v1/details/2?lang=en');
      expect(details?.response.status).toBe(200);
      expect(details?.time).toBeGreaterThanOrEqual(140);
      expect(details?._monotonicTime).toBeGreaterThanOrEqual(select.startTime);
      expect(details?._monotonicTime).toBeLessThan(back.startTime);
      const headers = (h: { name: string; value: string }[] = []) =>
        Object.fromEntries(h.map(({ name, value }) => [name.toLowerCase(), value]));
      expect(headers(details?.request.headers)).toMatchObject({ authorization: 'Bearer fake' });
      expect(headers(details?.request.headers)).not.toHaveProperty('host');
      // The body is decoded: no content-encoding left.
      expect(headers(details?.response.headers)).not.toHaveProperty('content-encoding');
      const file = details?.response.content._file ?? '';
      expect(JSON.parse(zipText(zip, file))).toEqual({ id: '2', title: 'Movie 2' });
      const post = row('https://api.example.com/v1/events');
      expect(post?.request.method).toBe('POST');
      expect(post?.response.status).toBe(204);
      expect(post?.request.postData?._file).toBeTruthy();
      expect(row('https://api.example.com/v1/recommendations')?.response._failureText).toBe(
        'net::ERR_FAILED',
      );
      // Still in flight when the test ended.
      expect(row('https://api.example.com/v1/poll')?.response._failureText).toBe(
        'net::ERR_ABORTED',
      );
      // Answered right before the test ended: complete in the trace all the same.
      const bye = row('https://api.example.com/v1/bye');
      expect(bye?.response.status).toBe(200);
      expect(bye?.response._failureText).toBeUndefined();
      expect(zipText(zip, bye?.response.content._file ?? '')).toBe('see you');
      // The mirror page's own requests: the document and screenshots, no frame fetches.
      expect(network.filter((n) => /\/frames\/\d+\.html$/.test(n.request.url))).toEqual([]);

      // Replaying adds no visible actions and no steps: route calls are in the trace viewer's
      // hidden groups (`route` during the test, `configuration` in fixtures).
      const routeCalls = steps.filter((s) => /request$/.test(s.title));
      expect(routeCalls.length).toBeGreaterThan(0);
      expect(routeCalls.filter((s) => s.group !== 'route' && s.group !== 'configuration')).toEqual(
        [],
      );
      expect(routeCalls.filter((s) => s.group === 'route' && s.parentId)).toEqual([]);
      expect(stepTitles(result.steps).filter((t) => /request/.test(t))).toEqual([]);
    },
  );

  it('shows the screen a failed assertion saw', { timeout: 150_000 }, () => {
    const run = playwright('trace-fail', ['--project=tvos', '--trace=on', '-g', 'focus mismatch'], {
      TOETS_SMOKE_MODE: 'fail',
    });
    expect(run.status).toBe(1);
    const { result, zip } = traced(run);
    expect(result.status).toBe('failed');
    const paths = tracedSteps(zip);
    expect(
      paths.some((p) => /^Expect "toBeFocused" > Evaluate$/.test(p)),
      paths.join('\n'),
    ).toBe(true);
    // The failed assertion already showed the final screen: no second update in teardown.
    expect(paths.filter((p) => p.endsWith('> Evaluate'))).toHaveLength(3);
    // Playwright's error context gets no page snapshot of the mirror page.
    const context = result.attachments.find((a) => a.name === 'error-context');
    if (context?.path) expect(readFileSync(context.path, 'utf8')).not.toContain('Page snapshot');
  });

  it(
    'leaves the trace without it, and says so, when Chromium is missing',
    { timeout: 150_000 },
    () => {
      const browsers = mkdtempSync(join(tmpdir(), 'toets-no-browsers-'));
      try {
        const run = playwright(
          'trace-no-chromium',
          ['--project=tvos', '--trace=on', '-g', 'opens details'],
          { PLAYWRIGHT_BROWSERS_PATH: browsers },
        );
        expect(run.status, run.output).toBe(0);
        const [t] = tests(run.dir);
        expect(t?.result.annotations).toContainEqual({
          type: 'warning',
          description: expect.stringMatching(
            /^trace: no mirror page, Playwright's Chromium is not installed/,
          ),
        });
      } finally {
        rmSync(browsers, { recursive: true, force: true });
      }
    },
  );

  it('stops a traced run quickly', { timeout: 150_000 }, async () => {
    const stopped = await playwrightStopped('trace-interrupt', ['--project=tvos', '--trace=on'], {
      TOETS_SMOKE_MODE: 'interrupt',
    });
    expect(stopped.status, stopped.output).not.toBe(0);
    expect(stopped.stopMs).toBeLessThan(10_000);
    const statuses = JSON.parse(
      readFileSync(join(stopped.dir, 'statuses.json'), 'utf8'),
    ) as ResultStatus[];
    expect(statuses[0]?.status).toBe('interrupted');
  });
});
