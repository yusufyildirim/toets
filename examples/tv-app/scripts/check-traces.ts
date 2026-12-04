/**
 * Checks that the native traces of a run show the device through the mirror page:
 *
 *   node scripts/check-traces.ts test-results/results.json
 *
 * Reads Playwright's JSON report (the e2e config writes it on CI) of a run with `--trace=on`.
 * Every test that ran must have a trace with the mirror page's DOM snapshots, screencast frames
 * and device screenshots, and no `trace:` warning: a mirror page that could not open or show a
 * screen only warns (traces never fail a test), so without this check CI would not notice.
 * Every project in the report must have traced at least one test.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The parts of Playwright's JSON report this check reads. */
export interface JsonReport {
  readonly suites?: readonly JsonSuite[];
}
export interface JsonSuite {
  readonly suites?: readonly JsonSuite[];
  readonly specs?: readonly {
    readonly title: string;
    readonly file?: string;
    readonly tests: readonly JsonTest[];
  }[];
}
interface JsonTest {
  readonly projectName: string;
  readonly annotations?: readonly JsonAnnotation[];
  readonly results: readonly {
    readonly status: string;
    readonly retry?: number;
    readonly annotations?: readonly JsonAnnotation[];
    readonly attachments?: readonly { readonly name: string; readonly path?: string }[];
  }[];
}
interface JsonAnnotation {
  readonly type: string;
  readonly description?: string;
}

/** A trace zip: its entry names and the text of one entry. */
export interface TraceZip {
  readonly entries: readonly string[];
  text(name: string): string;
}

/** What a check found: one line per problem, and the traces checked per project. */
export interface TraceCheck {
  readonly problems: string[];
  readonly traced: Map<string, number>;
}

/** Checks every result of `report`; `open` reads a trace zip (`null` when it is missing). */
export function checkTraces(
  report: JsonReport,
  open: (path: string) => TraceZip | null,
): TraceCheck {
  const problems: string[] = [];
  const traced = new Map<string, number>();
  const visit = (suite: JsonSuite) => {
    for (const child of suite.suites ?? []) visit(child);
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        const project = test.projectName;
        if (!traced.has(project)) traced.set(project, 0);
        for (const result of test.results) {
          if (result.status === 'skipped') continue;
          const where = `[${project}] ${spec.file ? `${spec.file} > ` : ''}${spec.title}${result.retry ? ` (retry ${result.retry})` : ''}`;
          const warnings = [...(test.annotations ?? []), ...(result.annotations ?? [])].filter(
            (a) => a.type === 'warning' && a.description?.startsWith('trace:'),
          );
          for (const w of new Set(warnings.map((a) => a.description))) {
            problems.push(`${where}: ${w}`);
          }
          const path = result.attachments?.find((a) => a.name === 'trace')?.path;
          const zip = path ? open(path) : null;
          if (!zip) {
            problems.push(`${where}: no trace`);
            continue;
          }
          const missing = mirrorMissing(zip);
          if (missing.length) {
            problems.push(`${where}: the trace has no ${missing.join(', ')} (${path})`);
            continue;
          }
          traced.set(project, (traced.get(project) ?? 0) + 1);
        }
      }
    }
  };
  for (const suite of report.suites ?? []) visit(suite);
  if (traced.size === 0) problems.push('the report has no tests');
  for (const [project, count] of traced) {
    if (count === 0) problems.push(`[${project}] no test was traced with the mirror page`);
  }
  return { problems, traced };
}

/** What the mirror page should have left in a trace and did not. */
function mirrorMissing(zip: TraceZip): string[] {
  const events = zip.entries
    .filter((e) => e.endsWith('.trace'))
    .map((e) => zip.text(e))
    .join('\n');
  const missing: string[] = [];
  if (!events.includes('"type":"frame-snapshot"')) missing.push('DOM snapshots');
  if (!events.includes('"type":"screencast-frame"')) missing.push('screencast frames');
  if (!zip.entries.some((e) => /^resources\/[^/]+\.png$/.test(e)))
    missing.push('device screenshots');
  return missing;
}

/** Reads a zip with Info-ZIP `unzip` (on every CI image). */
function openZip(path: string): TraceZip | null {
  if (!existsSync(path)) return null;
  const list = spawnSync('unzip', ['-Z1', path], { encoding: 'utf8' });
  if (list.status !== 0) return null;
  return {
    entries: list.stdout.split('\n').filter(Boolean),
    text: (name) =>
      spawnSync('unzip', ['-p', path, name], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 })
        .stdout,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error('Usage: node scripts/check-traces.ts <playwright-json-report>');
    process.exit(2);
  }
  if (!existsSync(file)) {
    console.error(`No report at ${file}: did the run start? (the e2e config writes it on CI)`);
    process.exit(1);
  }
  const report = JSON.parse(readFileSync(file, 'utf8')) as JsonReport;
  const { problems, traced } = checkTraces(report, openZip);
  for (const [project, count] of traced) console.log(`${project}: ${count} traces show the device`);
  if (problems.length) {
    for (const p of problems) console.error(`::error title=Native trace::${p}`);
    process.exit(1);
  }
}
