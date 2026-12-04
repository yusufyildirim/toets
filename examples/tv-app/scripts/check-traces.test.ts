import { describe, expect, it } from 'vitest';
import { checkTraces, type JsonReport, type JsonSuite, type TraceZip } from './check-traces.ts';

const ORIGIN = 'http://127.0.0.1:41000';
const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
const pngResponse = (path: string, content: Record<string, string>) => ({
  type: 'resource-snapshot',
  snapshot: { request: { url: `${ORIGIN}${path}` }, response: { content } },
});
/** A DOM snapshot of the mirror page showing `src`, with a pseudo-DOM node unless `tree` is off. */
const frameSnapshot = (src: string, tree = true) => ({
  type: 'frame-snapshot',
  snapshot: {
    frameUrl: `${ORIGIN}/mirror/fire-tv`,
    html: [
      'HTML',
      {},
      [[0, 1]],
      [
        'BODY',
        {},
        ['IMG', { class: 'toets-screen', src }],
        [
          'DIV',
          { class: 'toets-tree' },
          ...(tree ? [['TOETS-NODE', { role: 'button' }, 'Play']] : []),
        ],
      ],
    ],
  },
});
const screencast = { type: 'screencast-frame', file: 'screencast/page@1-1.jpeg' };

/** A trace zip of `files` (entry name to text). */
function zip(files: Record<string, string>): TraceZip {
  return {
    entries: Object.keys(files),
    text: (name) => {
      const text = files[name];
      if (text === undefined) throw new Error(`no ${name}`);
      return text;
    },
  };
}

/** What the mirror page leaves in a trace: a painted frame stored as a resource. */
const mirrored = zip({
  'test.trace': lines({ type: 'before' }),
  'trace.trace': lines(frameSnapshot('/frames/7.png'), screencast),
  'trace.network': lines(pngResponse('/frames/7.png', { _file: 'resources/f7.png' })),
  'resources/f7.png': '',
});
/** As an older Playwright writes it: a `_sha1`, the absolute URL in its own attribute. */
const mirroredSha1 = zip({
  'trace.trace': lines(
    {
      ...frameSnapshot('/frames/3.png'),
      snapshot: {
        frameUrl: `${ORIGIN}/mirror/fire-tv`,
        html: [
          'BODY',
          {},
          ['IMG', { __playwright_current_src__: `${ORIGIN}/frames/3.png` }],
          ['toets-node', {}],
        ],
      },
    },
    screencast,
  ),
  'trace.network': lines(pngResponse('/frames/3.png', { _sha1: 'f3.png' })),
  'resources/f3.png': '',
});
/** Steps and attachments only, with a failure screenshot as a PNG resource. */
const stepsOnly = zip({ 'test.trace': lines({ type: 'before' }), 'resources/fail.png': '' });
/** The mirror page opened but never painted a frame: its first, empty screen. */
const neverPainted = zip({
  'trace.trace': lines(frameSnapshot('', false), screencast),
  'resources/fail.png': '',
});
/** A frame painted whose screenshot the trace does not have. */
const frameNotStored = zip({
  'trace.trace': lines(frameSnapshot('/frames/7.png'), screencast),
  'trace.network': lines(pngResponse('/frames/7.png', { _file: 'resources/f7.png' })),
});
/** A screenshot painted without its pseudo-DOM. */
const noTree = zip({
  'trace.trace': lines(frameSnapshot('/frames/7.png', false), screencast),
  'trace.network': lines(pngResponse('/frames/7.png', { _file: 'resources/f7.png' })),
  'resources/f7.png': '',
});
/** An entry that can not be read. */
const corrupt: TraceZip = {
  entries: ['trace.trace'],
  text: () => {
    throw new Error('unzip -p corrupt.zip trace.trace failed: bad CRC');
  },
};

const zips: Record<string, TraceZip> = {
  'mirrored.zip': mirrored,
  'sha1.zip': mirroredSha1,
  'steps.zip': stepsOnly,
  'never-painted.zip': neverPainted,
  'not-stored.zip': frameNotStored,
  'no-tree.zip': noTree,
  'corrupt.zip': corrupt,
};
const open = (path: string): TraceZip => {
  const found = zips[path];
  if (!found) throw new Error('the file does not exist');
  return found;
};

interface Attempt {
  status?: string;
  trace?: string | null;
  warning?: string;
}

/**
 * A report of one spec per test, of one attempt unless `attempts` are given. `trace: null`
 * attaches a trace without a file; `testWarning` writes a report without per-attempt annotations,
 * the warning on the test (the last attempt's).
 */
function report(
  ...tests: ({ project: string; attempts?: Attempt[]; testWarning?: string } & Attempt)[]
): JsonReport {
  const suite: JsonSuite = {
    specs: tests.map((t, i) => {
      const attempts = t.attempts ?? [t];
      return {
        title: `test ${i}`,
        file: 'deep-links.spec.ts',
        tests: [
          {
            projectName: t.project,
            annotations: t.testWarning ? [{ type: 'warning', description: t.testWarning }] : [],
            results: attempts.map((a, retry) => ({
              status: a.status ?? 'passed',
              retry,
              ...(t.testWarning
                ? {}
                : { annotations: a.warning ? [{ type: 'warning', description: a.warning }] : [] }),
              attachments:
                a.trace === undefined
                  ? []
                  : [{ name: 'trace', ...(a.trace === null ? {} : { path: a.trace }) }],
            })),
          },
        ],
      };
    }),
  };
  return { suites: [{ suites: [suite] }] };
}

const SLOW = 'trace: the mirror page could not show the screen: it took longer than 5000ms';

describe('checkTraces', () => {
  it('passes traces that show the device, per project', () => {
    const { problems, traced } = checkTraces(
      report(
        { project: 'fire-tv', trace: 'mirrored.zip' },
        { project: 'android-tv-blackbox', trace: 'sha1.zip' },
        { project: 'android-tv-blackbox', status: 'skipped' },
      ),
      open,
      ['fire-tv', 'android-tv-blackbox'],
    );
    expect(problems).toEqual([]);
    expect(Object.fromEntries(traced)).toEqual({ 'fire-tv': 1, 'android-tv-blackbox': 1 });
  });

  it('fails traces whose mirror page painted no device screen', () => {
    const { problems } = checkTraces(
      report(
        { project: 'fire-tv', trace: 'steps.zip' },
        { project: 'fire-tv', trace: 'never-painted.zip' },
        { project: 'fire-tv', trace: 'not-stored.zip' },
        { project: 'fire-tv', trace: 'no-tree.zip' },
        { project: 'fire-tv', trace: 'mirrored.zip', warning: 'video: not recorded' },
      ),
      open,
    );
    expect(problems).toEqual([
      '[fire-tv] deep-links.spec.ts > test 0: the trace has no DOM snapshots, screencast frames (steps.zip)',
      '[fire-tv] deep-links.spec.ts > test 1: the trace has no painted device screen, pseudo-DOM (never-painted.zip)',
      '[fire-tv] deep-links.spec.ts > test 2: the trace has no painted device screen (not-stored.zip)',
      '[fire-tv] deep-links.spec.ts > test 3: the trace has no pseudo-DOM (no-tree.zip)',
    ]);
  });

  it('says why a trace could not be checked', () => {
    const { problems } = checkTraces(
      report(
        { project: 'fire-tv' },
        { project: 'fire-tv', trace: null },
        { project: 'fire-tv', trace: 'gone.zip' },
        { project: 'fire-tv', trace: 'corrupt.zip' },
      ),
      open,
    );
    expect(problems).toEqual([
      '[fire-tv] deep-links.spec.ts > test 0: no trace attached',
      '[fire-tv] deep-links.spec.ts > test 1: the trace attachment has no file',
      '[fire-tv] deep-links.spec.ts > test 2: could not read gone.zip: the file does not exist',
      '[fire-tv] deep-links.spec.ts > test 3: could not read corrupt.zip: unzip -p corrupt.zip trace.trace failed: bad CRC',
      '[fire-tv] no test was traced with the mirror page',
    ]);
  });

  it("reports each attempt's own trace warnings", () => {
    const { problems } = checkTraces(
      report({
        project: 'fire-tv',
        attempts: [
          { status: 'failed', trace: 'mirrored.zip' },
          { trace: 'mirrored.zip', warning: SLOW },
        ],
      }),
      open,
    );
    expect(problems).toEqual([`[fire-tv] deep-links.spec.ts > test 0 (retry 1): ${SLOW}`]);
  });

  it("falls back to the test's annotations for the last attempt only", () => {
    const { problems } = checkTraces(
      report({
        project: 'fire-tv',
        testWarning: SLOW,
        attempts: [{ status: 'failed', trace: 'mirrored.zip' }, { trace: 'mirrored.zip' }],
      }),
      open,
    );
    expect(problems).toEqual([`[fire-tv] deep-links.spec.ts > test 0 (retry 1): ${SLOW}`]);
  });

  it('fails a project that traced nothing or ran nothing, and an empty report', () => {
    expect(
      checkTraces(report({ project: 'android-tv-blackbox', status: 'skipped' }), open).problems,
    ).toEqual(['[android-tv-blackbox] no test was traced with the mirror page']);
    expect(
      checkTraces(report({ project: 'fire-tv', trace: 'mirrored.zip' }), open, [
        'fire-tv',
        'android-tv-blackbox',
      ]).problems,
    ).toEqual(['[android-tv-blackbox] ran no test']);
    expect(checkTraces({ suites: [] }, open).problems).toEqual(['the report has no tests']);
    expect(checkTraces({ suites: [] }, open, ['fire-tv']).problems).toEqual([
      '[fire-tv] ran no test',
    ]);
  });
});
