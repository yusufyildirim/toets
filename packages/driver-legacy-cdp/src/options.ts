import { ToetsError, packageDocsLink, type DeepLinkMapper, type DeviceLease } from '@toets/core';
import { resolveKeyMap, type ResolvedKeyMap, type WebKeyMap } from '@toets/core/web';

/** How the launch payload reaches the app. */
export type LegacyCdpLaunchTransport = 'query' | 'initScript';

/** Document milestone after which `launch()` returns. */
export type LegacyCdpWaitUntil = 'domcontentloaded' | 'load';

/**
 * Options of the legacy CDP driver. Like the web driver's, every field can be set in the app
 * config (`app.web`) or in the platform options (`platforms.web({...})`); platform options win.
 * Options only `@toets/driver-web` knows (`page`, `contextOptions`, ...) are ignored.
 */
export interface LegacyCdpDriverOptions {
  /** URL the browser loads the app from, e.g. `http://192.168.1.20:3000`. Required. */
  readonly url?: string;
  /**
   * The browser's DevTools endpoint: a page WebSocket URL (`ws://host:9222/devtools/page/<id>`)
   * or an HTTP endpoint whose `/json/list` lists the page (`http://host:9222`). Default: the
   * address of the device the project leases (`devices: { mode: 'external' | 'command' }`).
   */
  readonly endpoint?: string;
  /**
   * HTTP headers for the endpoint, e.g. `{ Authorization: `Bearer ${process.env.TOKEN}` }`.
   * A leased device's `meta.headers` are merged over them: for a header both set (in any case),
   * the lease's value is sent. Never logged.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** Attribute holding test IDs. Default `data-testid`. */
  readonly testIdAttribute?: string;
  /** Overrides of the default key map, e.g. `WEB_KEY_PRESETS.tizen` (see the keys docs page). */
  readonly keys?: WebKeyMap;
  /** How the launch payload reaches the app. Default `query` (`?__toets=`). */
  readonly launchTransport?: LegacyCdpLaunchTransport;
  /** Document milestone after which `launch()` returns. Default `load`. */
  readonly waitUntil?: LegacyCdpWaitUntil;
  /** Translates a deep link into the page to load, like the web driver's `deepLink`. */
  readonly deepLink?: DeepLinkMapper<string>;
  /** Key auto-repeat timing during long presses. Default `{ delayMs: 500, intervalMs: 50 }`. */
  readonly keyRepeat?: { readonly delayMs?: number; readonly intervalMs?: number };
  /** How long `launch()` waits for the app document. Default 30 000 ms: TV engines are slow. */
  readonly launchTimeoutMs?: number;
}

/** Fully validated options. */
export interface ResolvedLegacyCdpOptions {
  readonly url: URL;
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly testIdAttribute: string;
  readonly keys: ResolvedKeyMap;
  readonly launchTransport: LegacyCdpLaunchTransport;
  readonly waitUntil: LegacyCdpWaitUntil;
  readonly deepLink: DeepLinkMapper<string> | undefined;
  readonly keyRepeat: { readonly delayMs: number; readonly intervalMs: number };
  readonly launchTimeoutMs: number;
}

const DOCS = packageDocsLink('driver-legacy-cdp', 'options');

function invalid(message: string, hint: string): ToetsError {
  return new ToetsError('WEB_INVALID_CONFIG', message, { hint, docs: DOCS });
}

function optionalString(o: Record<string, unknown>, name: string): string | undefined {
  const v = o[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.trim() === '') {
    throw invalid(`\`${name}\` must be a non-empty string.`, `Fix \`${name}\` in the web config.`);
  }
  return v;
}

function oneOf<T extends string>(
  o: Record<string, unknown>,
  name: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const v = o[name];
  if (v === undefined) return fallback;
  if (!allowed.includes(v as T)) {
    throw invalid(
      `\`${name}\` must be one of ${allowed.join(', ')}.`,
      `Fix \`${name}\` in the web config.`,
    );
  }
  return v as T;
}

function positive(v: unknown, name: string, fallback: number): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    throw invalid(`\`${name}\` must be a positive number of milliseconds.`, `Fix \`${name}\`.`);
  }
  return v;
}

function headersOf(value: unknown, where: string): Record<string, string> {
  if (value === undefined) return {};
  const ok =
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === 'string');
  if (!ok) {
    throw invalid(
      `${where} must map header names to strings.`,
      'Pass e.g. `{ Authorization: `Bearer ${process.env.TOKEN}` }`.',
    );
  }
  return { ...(value as Record<string, string>) };
}

/** `base` with `over` on top; header names compare without case, as in HTTP. */
function mergeHeaders(
  base: Record<string, string>,
  over: Record<string, string>,
): Record<string, string> {
  const names = new Set(Object.keys(over).map((name) => name.toLowerCase()));
  const kept = Object.entries(base).filter(([name]) => !names.has(name.toLowerCase()));
  return { ...Object.fromEntries(kept), ...over };
}

/**
 * Merges the app config and platform options (platform wins), takes the endpoint from the leased
 * device unless set, merges the device's `meta.headers` over `headers` (the lease wins), and
 * validates the result. Throws `ToetsError`
 * (`WEB_INVALID_CONFIG`, `LEGACY_CDP_NO_ENDPOINT`) for anything missing or malformed.
 */
export function resolveOptions(
  options: LegacyCdpDriverOptions,
  app: Readonly<Record<string, unknown>> = {},
  device?: Pick<DeviceLease, 'address' | 'meta'>,
): ResolvedLegacyCdpOptions {
  const merged: Record<string, unknown> = { ...app };
  for (const [k, v] of Object.entries(options)) if (v !== undefined) merged[k] = v;

  const rawUrl = optionalString(merged, 'url');
  if (rawUrl === undefined) {
    throw invalid(
      'The web app URL is missing.',
      "Set `app.web.url` in the toets config to a URL the remote browser reaches, e.g. `{ web: { url: 'http://192.168.1.20:3000' } }`.",
    );
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw invalid(
      `\`url\` is not an absolute URL: ${rawUrl}`,
      'Use a full URL such as `http://192.168.1.20:3000`.',
    );
  }

  const endpoint = optionalString(merged, 'endpoint') ?? device?.address;
  if (endpoint === undefined) {
    throw new ToetsError('LEGACY_CDP_NO_ENDPOINT', 'No DevTools endpoint to drive a browser at.', {
      hint: "List the browsers' endpoints as devices (`devices: { mode: 'external', addresses: ['http://tv-1:9222'] }`), lease them with a `command`, or set `endpoint`.",
      docs: packageDocsLink('driver-legacy-cdp', 'setup'),
    });
  }
  let protocol: string;
  try {
    protocol = new URL(endpoint).protocol;
  } catch {
    protocol = '';
  }
  if (!/^(wss?|https?):$/.test(protocol)) {
    // The endpoint may carry a token: name the option, not the value.
    throw invalid(
      'The DevTools endpoint is no ws(s) or http(s) URL.',
      'Use a page WebSocket URL (`ws://host:9222/devtools/page/<id>`) or the HTTP endpoint (`http://host:9222`).',
    );
  }

  const repeat = (merged.keyRepeat ?? {}) as Record<string, unknown>;
  if (merged.deepLink !== undefined && typeof merged.deepLink !== 'function') {
    throw invalid(
      '`deepLink` must be a function (link: URL) => string.',
      'Set `deepLink: (link) => `/${link.host}${link.pathname}`` in the web app config.',
    );
  }

  return {
    url,
    endpoint,
    headers: mergeHeaders(
      headersOf(merged.headers, '`headers`'),
      headersOf(device?.meta.headers, '`meta.headers` of the leased device'),
    ),
    testIdAttribute: optionalString(merged, 'testIdAttribute') ?? 'data-testid',
    keys: resolveKeyMap(
      merged.keys as WebKeyMap | undefined,
      packageDocsLink('driver-legacy-cdp', 'keys'),
    ),
    launchTransport: oneOf(merged, 'launchTransport', ['query', 'initScript'], 'query'),
    waitUntil: oneOf(merged, 'waitUntil', ['domcontentloaded', 'load'], 'load'),
    deepLink: merged.deepLink as DeepLinkMapper<string> | undefined,
    keyRepeat: {
      delayMs: positive(repeat.delayMs, 'keyRepeat.delayMs', 500),
      intervalMs: positive(repeat.intervalMs, 'keyRepeat.intervalMs', 50),
    },
    launchTimeoutMs: positive(merged.launchTimeoutMs, 'launchTimeoutMs', 30_000),
  };
}
