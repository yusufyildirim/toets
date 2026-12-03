/**
 * Writes what the JSON reporter leaves out: every step's attachments (`steps.json`) and each
 * result's raw status (`statuses.json`; the JSON reporter reports `interrupted` as `skipped`).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Reporter, TestCase, TestResult, TestStep } from '@playwright/test/reporter';

export interface StepAttachments {
  readonly test: string;
  readonly project: string;
  readonly step: string;
  readonly attachments: readonly { name: string; contentType: string; path?: string }[];
}

export interface ResultStatus {
  readonly test: string;
  readonly status: TestResult['status'];
  readonly attachments: readonly string[];
}

export default class SmokeReporter implements Reporter {
  private readonly steps: StepAttachments[] = [];
  private readonly statuses: ResultStatus[] = [];

  constructor(private readonly options: { outputDir: string }) {}

  onStepEnd(test: TestCase, _result: TestResult, step: TestStep): void {
    if (!step.attachments.length) return;
    this.steps.push({
      test: test.title,
      project: test.parent.project()?.name ?? '',
      step: step.title,
      attachments: step.attachments.map(({ name, contentType, path }) => ({
        name,
        contentType,
        ...(path === undefined ? {} : { path }),
      })),
    });
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    this.statuses.push({
      test: test.title,
      status: result.status,
      attachments: result.attachments.map((a) => a.name),
    });
  }

  onEnd(): void {
    const write = (file: string, data: unknown) =>
      writeFileSync(join(this.options.outputDir, file), JSON.stringify(data, null, 2));
    write('steps.json', this.steps);
    write('statuses.json', this.statuses);
  }
}
