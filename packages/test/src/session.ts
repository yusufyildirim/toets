/**
 * The toets device session: a Playwright global setup that `defineConfig` runs before any
 * other. Playwright runs global setup once per CLI run and once per UI mode, watch mode or VS
 * Code session, so devices under the `session` reuse policy stay warm across every rerun of
 * that session and are stopped when it ends.
 *
 * @packageDocumentation
 */
import type { FullConfig } from '@playwright/test';
import { startDeviceSession } from '@toets/core/runner';
import type { ToetsProjectConfig } from './config.js';

/** Whether any project runs on a device platform (web needs no device session). */
function hasDeviceProjects(config: FullConfig): boolean {
  return config.projects.some((project) => {
    const toets = (project.use as { toets?: ToetsProjectConfig } | undefined)?.toets;
    return toets !== undefined && toets.platform !== 'web';
  });
}

/**
 * Opens the device session and publishes its id to the workers as `TOETS_SESSION` (workers
 * inherit the runner's environment). The returned teardown stops the session's devices and
 * orphans of sessions that were killed before their teardown, except `always` ones.
 */
export default async function toetsSession(
  config: FullConfig,
): Promise<(() => Promise<void>) | undefined> {
  if (!hasDeviceProjects(config) || process.env.TOETS_SESSION) return undefined;
  const log = (message: string) => {
    if (process.env.TOETS_DEBUG) process.stderr.write(`[toets] ${message}\n`);
  };
  const session = await startDeviceSession({ log });
  process.env.TOETS_SESSION = session.id;
  log(`device session ${session.id} started`);
  return async () => {
    if (process.env.TOETS_SESSION === session.id) delete process.env.TOETS_SESSION;
    await session.end();
    log(`device session ${session.id} ended`);
  };
}
