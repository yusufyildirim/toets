/**
 * Checks that the native traces of a run show the device through the mirror page:
 *
 *   node scripts/check-traces.ts test-results/results.json --project=fire-tv --project=...
 *
 * Reads Playwright's JSON report (the e2e config writes it on CI) of a run with `--trace=on`.
 * Every attempt that ran must have a trace in which the mirror page painted a device screen (a
 * DOM snapshot showing a screenshot the trace stores, and the pseudo-DOM) and recorded screencast
 * frames, and no `trace:` warning: a mirror page that could not open or show a screen only warns
 * (traces never fail a test), so without this check CI would not notice. Every project in the
 * report, and every `--project` named, must have traced at least one test: a project whose
 * filter matched no test is missing from the report altogether.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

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
  /** The last attempt's annotations. */
  readonly annotations?: readonly JsonAnnotation[];
  readonly results: readonly JsonResult[];
}
interface JsonResult {
  readonly status: string;
  readonly retry?: number;
  /** This attempt's annotations. */
  readonly annotations?: readonly JsonAnnotation[];
  readonly attachments?: readonly { readonly name: string; readonly path?: string }[];
}
interface JsonAnnotation {
  readonly type: string;
  readonly description?: string;
}

/** A trace zip: its entry names and the text of one entry, which throws why it can not. */
export interface TraceZip {
  readonly entries: readonly string[];
  text(name: string): string;
}

/** What a check found: one line per problem, and the traces checked per project. */
export interface TraceCheck {
  readonly problems: string[];
  readonly traced: Map<string, number>;
}

/**
 * Checks every attempt in `report`. `open` reads a trace zip and throws why it can not; each of
 * `projects` must have traced at least one test.
 */
export function checkTraces(
  report: JsonReport,
  open: (path: string) => TraceZip,
  projects: readonly string[] = [],
): TraceCheck {
  const problems: string[] = [];
  const traced = new Map<string, number>();
  const visit = (suite: JsonSuite) => {
    for (const child of suite.suites ?? []) visit(child);
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        const project = test.projectName;
        if (!traced.has(project)) traced.set(project, 0);
        test.results.forEach((result, i) => {
          if (result.status === 'skipped') return;
          const where = `[${project}] ${spec.file ? `${spec.file} > ` : ''}${spec.title}${result.retry ? ` (retry ${result.retry})` : ''}`;
          // `test.annotations` are the last attempt's: only a report without per-attempt ones
          // falls back to them, for that attempt.
          const annotations =
            result.annotations ?? (i === test.results.length - 1 ? test.annotations : undefined);
          const warnings = (annotations ?? []).filter(
            (a) => a.type === 'warning' && a.description?.startsWith('trace:'),
          );
          for (const w of new Set(warnings.map((a) => a.description))) {
            problems.push(`${where}: ${w}`);
          }
          const attachment = result.attachments?.find((a) => a.name === 'trace');
          if (!attachment) {
            problems.push(`${where}: no trace attached`);
            return;
          }
          if (!attachment.path) {
            problems.push(`${where}: the trace attachment has no file`);
            return;
          }
          let missing: string[];
          try {
            missing = mirrorMissing(open(attachment.path));
          } catch (e) {
            problems.push(`${where}: could not read ${attachment.path}: ${errorMessage(e)}`);
            return;
          }
          if (missing.length) {
            problems.push(`${where}: the trace has no ${missing.join(', ')} (${attachment.path})`);
            return;
          }
          traced.set(project, (traced.get(project) ?? 0) + 1);
        });
      }
    }
  };
  for (const suite of report.suites ?? []) visit(suite);
  if (traced.size === 0 && projects.length === 0) problems.push('the report has no tests');
  for (const project of projects) {
    if (!traced.has(project)) problems.push(`[${project}] ran no test`);
  }
  for (const [project, count] of traced) {
    if (count === 0) problems.push(`[${project}] no test was traced with the mirror page`);
  }
  return { problems, traced };
}

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A screenshot the mirror page shows: `/frames/<n>.png` on its own server. */
const FRAME_PNG = /^\/frames\/\d+\.png$/;

/**
 * What the mirror page should have left in a trace and did not. A painted screen is a DOM
 * snapshot of an image showing a mirror frame whose response the trace stores (its network log
 * maps the frame's URL to a file in the zip), so another image in the trace, such as a failure
 * screenshot attached to the test, does not count. The pseudo-DOM is any `toets-node` element.
 */
function mirrorMissing(zip: TraceZip): string[] {
  const events = (suffix: string) =>
    zip.entries
      .filter((e) => e.endsWith(suffix))
      .flatMap((e) => zip.text(e).split('\n'))
      .flatMap((line): Record<string, unknown>[] => {
        try {
          const event: unknown = JSON.parse(line);
          return event && typeof event === 'object' ? [event as Record<string, unknown>] : [];
        } catch {
          return [];
        }
      });
  const stored = new Set(zip.entries);
  const responses = new Set<string>();
  for (const event of events('.network')) {
    if (event.type !== 'resource-snapshot') continue;
    const snapshot = event.snapshot as
      | {
          request?: { url?: string };
          response?: { content?: { _file?: string; _sha1?: string } };
        }
      | undefined;
    const url = snapshot?.request?.url;
    const content = snapshot?.response?.content;
    // `_file` in newer Playwright, `_sha1` (a file in `resources/`) in older.
    const file = content?._file ?? (content?._sha1 ? `resources/${content._sha1}` : undefined);
    if (url && file && stored.has(file)) responses.add(url);
  }

  const trace = events('.trace');
  let snapshots = false;
  let screen = false;
  let tree = false;
  for (const event of trace) {
    if (event.type !== 'frame-snapshot') continue;
    snapshots = true;
    const snapshot = event.snapshot as { frameUrl?: string; html?: unknown } | undefined;
    // An element is `[tag, attributes, ...children]`; text and references to nodes of an
    // earlier snapshot are skipped.
    const walk = (node: unknown): void => {
      if (!Array.isArray(node) || typeof node[0] !== 'string') return;
      const [tag, attributes, ...children] = node as [string, unknown, ...unknown[]];
      if (tag.toLowerCase() === 'toets-node') tree = true;
      if (tag.toLowerCase() === 'img' && attributes && typeof attributes === 'object') {
        const attrs = attributes as Record<string, unknown>;
        for (const src of [attrs.__playwright_current_src__, attrs.src]) {
          if (typeof src !== 'string') continue;
          const url = URL.parse(src, snapshot?.frameUrl);
          if (url && FRAME_PNG.test(url.pathname) && responses.has(url.href)) screen = true;
        }
      }
      for (const child of children) walk(child);
    };
    walk(snapshot?.html);
  }

  const missing: string[] = [];
  if (!snapshots) missing.push('DOM snapshots');
  else {
    if (!screen) missing.push('painted device screen');
    if (!tree) missing.push('pseudo-DOM');
  }
  if (!trace.some((e) => e.type === 'screencast-frame')) missing.push('screencast frames');
  return missing;
}

/** Runs Info-ZIP `unzip` (on every CI image) and returns its output, or throws why it failed. */
function unzip(args: readonly string[]): string {
  const run = spawnSync('unzip', args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  if (run.error) throw run.error;
  if (run.status !== 0) {
    // Info-ZIP's message, without the line naming the archive, on one line.
    const said = run.stderr
      .split('\n')
      .filter((line) => !/^\[.*\]$/.test(line.trim()))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    const status = run.status === null ? `was killed by ${run.signal}` : `exited ${run.status}`;
    throw new Error(`unzip ${args[0]} ${status}${said ? `: ${said.slice(0, 300)}` : ''}`);
  }
  return run.stdout;
}

/** Reads a trace zip, throwing why it can not. */
function openZip(path: string): TraceZip {
  if (!existsSync(path)) throw new Error('the file does not exist');
  return {
    entries: unzip(['-Z1', path]).split('\n').filter(Boolean),
    text: (name) => unzip(['-p', path, name]),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { project: { type: 'string', multiple: true, default: [] } },
  });
  const [file] = positionals;
  if (!file || positionals.length > 1) {
    console.error(
      'Usage: node scripts/check-traces.ts <playwright-json-report> [--project=<name>]...',
    );
    process.exit(2);
  }
  if (!existsSync(file)) {
    console.error(`No report at ${file}: did the run start? (the e2e config writes it on CI)`);
    process.exit(1);
  }
  const report = JSON.parse(readFileSync(file, 'utf8')) as JsonReport;
  const { problems, traced } = checkTraces(report, openZip, values.project);
  for (const [project, count] of traced) console.log(`${project}: ${count} traces show the device`);
  if (problems.length) {
    for (const p of problems) console.error(`::error title=Native trace::${p}`);
    process.exit(1);
  }
}
