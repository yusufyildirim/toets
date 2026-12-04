import { describe, expect, it } from 'vitest';
import { checkTraces, type JsonReport, type JsonSuite, type TraceZip } from './check-traces.ts';

const mirrored: TraceZip = {
  entries: ['test.trace', 'trace.trace', 'resources/a1.png', 'resources/b2.jpeg'],
  text: (name) =>
    name === 'trace.trace' ? '{"type":"frame-snapshot"}\n{"type":"screencast-frame"}\n' : '',
};
/** A trace without the mirror page: steps and attachments only. */
const stepsOnly: TraceZip = { entries: ['test.trace'], text: () => '{"type":"before"}' };

function report(
  ...tests: {
    project: string;
    status?: string;
    trace?: string;
    warning?: string;
  }[]
): JsonReport {
  const suite: JsonSuite = {
    specs: tests.map((t, i) => ({
      title: `test ${i}`,
      file: 'deep-links.spec.ts',
      tests: [
        {
          projectName: t.project,
          annotations: t.warning ? [{ type: 'warning', description: t.warning }] : [],
          results: [
            {
              status: t.status ?? 'passed',
              attachments: t.trace ? [{ name: 'trace', path: t.trace }] : [],
            },
          ],
        },
      ],
    })),
  };
  return { suites: [{ suites: [suite] }] };
}

const open = (path: string) =>
  path === 'mirrored.zip' ? mirrored : path === 'steps.zip' ? stepsOnly : null;

describe('checkTraces', () => {
  it('passes traces that show the device, per project', () => {
    const { problems, traced } = checkTraces(
      report(
        { project: 'fire-tv', trace: 'mirrored.zip' },
        { project: 'android-tv-blackbox', trace: 'mirrored.zip' },
        { project: 'android-tv-blackbox', status: 'skipped' },
      ),
      open,
    );
    expect(problems).toEqual([]);
    expect(Object.fromEntries(traced)).toEqual({ 'fire-tv': 1, 'android-tv-blackbox': 1 });
  });

  it('fails traces without the mirror page, missing traces and trace warnings', () => {
    const { problems } = checkTraces(
      report(
        { project: 'fire-tv', trace: 'steps.zip' },
        { project: 'fire-tv', trace: 'gone.zip' },
        { project: 'fire-tv' },
        {
          project: 'fire-tv',
          trace: 'mirrored.zip',
          warning: 'trace: the mirror page could not show the screen: it took longer than 5000ms',
        },
        { project: 'fire-tv', trace: 'mirrored.zip', warning: 'video: not recorded' },
      ),
      open,
    );
    expect(problems).toEqual([
      '[fire-tv] deep-links.spec.ts > test 0: the trace has no DOM snapshots, screencast frames, device screenshots (steps.zip)',
      '[fire-tv] deep-links.spec.ts > test 1: no trace',
      '[fire-tv] deep-links.spec.ts > test 2: no trace',
      '[fire-tv] deep-links.spec.ts > test 3: trace: the mirror page could not show the screen: it took longer than 5000ms',
    ]);
  });

  it('fails a project that traced nothing, and an empty report', () => {
    expect(
      checkTraces(report({ project: 'android-tv-blackbox', status: 'skipped' }), open).problems,
    ).toEqual(['[android-tv-blackbox] no test was traced with the mirror page']);
    expect(checkTraces({ suites: [] }, open).problems).toEqual(['the report has no tests']);
  });
});
