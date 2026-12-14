import {
  KEY_CAPABILITY,
  ToetsError,
  cropPng,
  packageDocsLink,
  type Capability,
  type DeviceLease,
  type Driver,
  type DriverCreateContext,
  type DriverDeepLinks,
  type DriverLaunchOptions,
  type DriverTextInput,
  type ElementSnapshot,
  type Key,
  type LogEntry,
  type PlatformEvent,
  type PressOptions,
  type Selector,
  type SelectorChain,
  type UITree,
} from '@toets/core';
import {
  AGENT_SCRIPT,
  LogBuffer,
  agentExpression,
  keyCapabilities,
  launchUrl,
  translateWebDeepLink,
  type AgentConfig,
  type AgentRequest,
  type AgentResponses,
  type AgentSelector,
  type WebKeySpec,
} from '@toets/core/web';
import { encodeLaunchPayloadParam } from '@toets/protocol';
import { CdpCommandError, type CdpConnection } from './cdp.js';
import { levelOf, remoteObjectText, toMilliseconds } from './logs.js';
import {
  resolveOptions,
  type LegacyCdpDriverOptions,
  type ResolvedLegacyCdpOptions,
} from './options.js';
import { PageSession, type EngineFeatures } from './session.js';

/** Context for {@link createLegacyCdpDriver}; the toets runner passes a full `DriverCreateContext`. */
export type LegacyCdpDriverContext = Partial<Pick<DriverCreateContext, 'app' | 'log'>> & {
  readonly device?: Pick<DeviceLease, 'address' | 'meta'>;
};

/** What {@link LegacyCdpDriver.escapeHatch} returns: the page's DevTools connection. */
export interface LegacyCdpPage {
  /**
   * Sends a DevTools command to the page and resolves with its result. Reconnects first when
   * the connection dropped; a command whose connection drops fails and is not sent again.
   */
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
}

/** Capabilities every legacy CDP driver has, regardless of the key map. Video is not supported. */
const BASE_CAPABILITIES: readonly Capability[] = [
  'key.longpress',
  'tree.hierarchy',
  'screenshot.element',
  'logs',
  'platform.events',
  'text.input',
  'deeplink.launch',
];

const SETUP_DOCS = packageDocsLink('driver-legacy-cdp', 'setup');
const POLL_MS = 100;

/** In page (ES5): the focused text field's kind (through open shadow roots), or `null`. */
const ACTIVE_FIELD = `(function(){var el=document.activeElement;
while(el&&el.shadowRoot&&el.shadowRoot.activeElement)el=el.shadowRoot.activeElement;
if(!el)return null;
if(el.tagName==='INPUT'){var t=['text','search','email','url','tel','password','number'];
return !el.readOnly&&!el.disabled&&t.indexOf(el.type)>=0?'input':null}
if(el.tagName==='TEXTAREA')return !el.readOnly&&!el.disabled?'input':null;
return el.isContentEditable?'editable':null})()`;

/** In page (ES5): emulates a tab going to the background (`hidden`) and back. */
const lifecycle = (state: 'hidden' | 'visible'): string => `(function(state){
function fire(type){var e=document.createEvent('Event');e.initEvent(type,false,false);document.dispatchEvent(e)}
if(state==='hidden'){
Object.defineProperty(document,'visibilityState',{configurable:true,get:function(){return state}});
Object.defineProperty(document,'hidden',{configurable:true,get:function(){return true}});
fire('visibilitychange');fire('freeze')}
else{delete document.visibilityState;delete document.hidden;fire('resume');fire('visibilitychange')}
})(${JSON.stringify(state)})`;

/** In page (ES5, every new document): exposes the encoded payload to the top frame. */
const launchGlobal = (encoded: string): string =>
  `(function(){if(window.top===window)window.__TOETS__=${JSON.stringify(encoded)}})();`;

const ENTER: WebKeySpec = { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' };

/** In page: marks the current document, so a poll can tell it from the next one. */
const STALE_MARK = 'window.__toetsStale = true';
/** In page: what launch polling reads. */
const DOCUMENT_STATE = '[location.href, document.readyState, window.__toetsStale === true]';
/** The engine's own error page: `chrome-error://` (Chrome 60+), `data:...,chromewebdata` before. */
const ENGINE_ERROR_PAGE = /^chrome-error:|^data:text\/html,chromewebdata/;
/** How long releasing a key may take after its press failed. */
const KEY_RELEASE_MS = 2000;

interface EvaluateResult {
  readonly result?: { readonly value?: unknown; readonly description?: string };
  /** Chrome 47. */
  readonly wasThrown?: boolean;
  /** Chrome 56 and later. */
  readonly exceptionDetails?: {
    readonly text?: string;
    readonly exception?: { readonly description?: string };
  };
}

/** The app document's load as the Network domain reports it. */
interface DocumentLoad {
  readonly url: string;
  requestId?: string;
  status?: number;
  failed?: string;
}

/**
 * toets driver for web apps in a Chromium engine driven over the DevTools Protocol of one page:
 * old TV engines (Chrome 47 and later), remote browsers, emulators. It uses only commands
 * Chrome 47 has, and detects newer ones before using them. Reads report the current DOM state
 * immediately and input is trusted key input; waiting, retrying and matching live in the core,
 * like for every driver.
 */
export class LegacyCdpDriver implements Driver {
  readonly platform = 'web' as const;
  readonly capabilities: ReadonlySet<Capability>;

  /**
   * System text entry: characters arrive as `char` key events (`keypress`, `beforeinput`,
   * `input`; no `keydown`/`keyup`), the only text input Chrome 47 has. Selection and deletion use
   * the editing commands `selectAll` and `delete`; `submit` presses Enter.
   */
  readonly text: DriverTextInput = {
    isOpen: async () => (await this.#read<string | null>(ACTIVE_FIELD)) !== null,
    replace: async (_field, text) => {
      await this.#requireField('replace');
      await this.#act("document.execCommand('selectAll')");
      if (text === '') await this.#act("document.execCommand('delete')");
      else await this.#type(text);
    },
    insert: async (text) => {
      await this.#requireField('insert');
      await this.#type(text);
    },
    deleteBackward: async (count) => {
      await this.#requireField('deleteBackward');
      await this.#act(
        `(function(n){for(var i=0;i<n;i++)document.execCommand('delete')})(${count})`,
      );
    },
    submit: async () => {
      await this.#requireField('submit');
      await this.#pressSpec(ENTER, 0);
    },
    close: async () => {},
  };

  /** Browsers have no OS deep links: `launch({ deepLink })` loads the link's page URL. */
  readonly deepLinks: DriverDeepLinks = {
    translate: (link) => translateWebDeepLink(this.#opts.url, link, this.#opts.deepLink),
  };

  readonly #opts: ResolvedLegacyCdpOptions;
  readonly #agentConfig: AgentConfig;
  readonly #log: (message: string) => void;
  readonly #logs = new LogBuffer();
  readonly #origins = new Set<string>();
  #session: PageSession | null = null;
  /** The session `start()` is connecting, so `stop()` can cancel it. */
  #connecting: PageSession | null = null;
  #starting: Promise<void> | null = null;
  /** Init script source the next documents get (launch payload), registered on every connection. */
  #initScript: string | null = null;
  #initScriptAt: { connection: CdpConnection; remove: () => Promise<unknown> } | null = null;
  /** Whether the page should be offline (`network-lost`). */
  #offline = false;
  /**
   * What the browser has applied: `false` on a new connection (emulation ends with the
   * DevTools session), `null` when applying failed and the state is unknown.
   */
  #offlineApplied: boolean | null = false;
  #document: DocumentLoad | null = null;
  /** Newest log timestamp seen; entries a new connection replays up to it are dropped. */
  #lastLogAt = 0;
  #replayUntil = 0;

  constructor(options: ResolvedLegacyCdpOptions, ctx: LegacyCdpDriverContext = {}) {
    this.#opts = options;
    this.#agentConfig = { testIdAttribute: options.testIdAttribute };
    this.#log = ctx.log ?? (() => {});
    this.capabilities = new Set([...keyCapabilities(options.keys), ...BASE_CAPABILITIES]);
  }

  /** Connects to the page. Idempotent. */
  async start(opts?: { readonly signal?: AbortSignal }): Promise<void> {
    if (this.#session) return;
    this.#starting ??= this.#connect(opts?.signal).finally(() => (this.#starting = null));
    await this.#starting;
  }

  /** Closes the connection; the browser and its page stay as they are. Safe to call twice. */
  async stop(): Promise<void> {
    this.#connecting?.close();
    await this.#starting?.catch(() => {});
    this.#session?.close();
    this.#session = null;
  }

  /**
   * Navigates to `about:blank` (terminate), optionally clears data, then loads the app URL with
   * the payload, or the deep link's page URL with the payload in an init script. Polls the
   * document until `waitUntil`, so a connection that drops while the page loads costs nothing.
   */
  async launch(opts: DriverLaunchOptions): Promise<void> {
    const session = this.#require();
    if (session.clearCrash()) {
      // A crashed page runs no scripts: navigate away first, then reset if asked.
      await this.#unload();
      if (opts.clearData) await this.reset();
    } else if (opts.clearData) await this.reset();
    else await this.terminate();
    // A crash can leave the emulation as it was (a failed `network-restored`): apply it again.
    if (this.#offlineApplied !== this.#offline) await this.#applyNetwork();

    const deepLink = opts.deepLink ? (opts.deepLink.data as string) : undefined;
    const viaQuery = this.#opts.launchTransport === 'query' && deepLink === undefined;
    const target = viaQuery
      ? launchUrl(this.#opts.url, opts.payload)
      : (deepLink ?? this.#opts.url.href);
    await this.#setInitScript(
      viaQuery ? null : launchGlobal(encodeLaunchPayloadParam(opts.payload)),
    );

    const shown = deepLink ?? this.#opts.url.href;
    const deadline = Date.now() + this.#opts.launchTimeoutMs;
    await this.#navigate(target, shown, deadline);
    if (!viaQuery && (await this.#read<boolean>('!!window.__TOETS__')) !== true) {
      // The connection changed while the page loaded, before the init script was registered on
      // the new one: load the document once more, now with it. Before PlzNavigate (Chrome 47)
      // the old document answers for a moment after `Page.reload`: mark it, and wait for a
      // document without the mark.
      this.#log('legacy-cdp: the launch payload missed the document; reloading once');
      await this.#evaluate(STALE_MARK, 'idempotent');
      this.#document = { url: target };
      await session.send('Page.reload', {});
      await this.#waitForDocument(target, shown, deadline);
      if ((await this.#read<boolean>('!!window.__TOETS__')) !== true) {
        throw new ToetsError('WEB_LAUNCH_FAILED', `The launch payload did not reach ${shown}.`, {
          hint: 'The init script did not run in the app document. Use `launchTransport: "query"` on this engine.',
          docs: packageDocsLink('driver-legacy-cdp', 'options'),
        });
      }
    }
    this.#log(`legacy-cdp: launched ${shown}`);
  }

  /** Unloads the app by navigating to `about:blank`. */
  async terminate(): Promise<void> {
    let href: string | null = null;
    try {
      href = await this.#read<string>('location.href');
    } catch (error) {
      // A page that can not run scripts (crashed, between documents) navigates all the same.
      if (error instanceof ToetsError && error.code !== 'LEGACY_CDP_EVALUATE_FAILED') throw error;
    }
    if (href === 'about:blank') return;
    await this.#unload();
  }

  /** Navigates to `about:blank` and waits until the page shows it. */
  async #unload(): Promise<void> {
    await this.#require().send('Page.navigate', { url: 'about:blank' });
    const deadline = Date.now() + 10_000;
    // Between documents a read can fail (`LEGACY_CDP_EVALUATE_FAILED`); anything else is real.
    const href = () => this.#read<string>('location.href').catch(unlessEvaluateFailed);
    while ((await href()) !== 'about:blank') {
      if (Date.now() > deadline) {
        throw new ToetsError(
          'WEB_LAUNCH_FAILED',
          'The page did not unload the app (about:blank).',
          {
            hint: 'The engine may be hung; check the device.',
            docs: SETUP_DOCS,
          },
        );
      }
      await delay(POLL_MS);
    }
  }

  /**
   * Terminates the app, then clears cookies and the storage of every origin the app visited:
   * all of it (`Storage.clearDataForOrigin`) on engines that have it (Chrome 56 and later).
   * Older engines clear the HTTP cache and the web storage of the page still loaded (the app,
   * when it ran before); IndexedDB, Cache Storage and service workers survive there.
   */
  async reset(): Promise<void> {
    const session = this.#require();
    const clearsOrigins = session.features.domains.has('Storage');
    if (!clearsOrigins) {
      // Clearing twice is clearing once.
      await this.#evaluate(
        'try{localStorage.clear()}catch(e){}try{sessionStorage.clear()}catch(e){}',
        'idempotent',
      ).catch(() => {});
    }
    await this.terminate();
    await session.send('Network.clearBrowserCookies', {}, { idempotent: true });
    if (clearsOrigins) {
      for (const origin of new Set([this.#opts.url.origin, ...this.#origins])) {
        if (!/^https?:\/\//.test(origin)) continue;
        await session.send(
          'Storage.clearDataForOrigin',
          { origin, storageTypes: 'all' },
          { idempotent: true },
        );
      }
    } else {
      await session.send('Network.clearBrowserCache', {}, { idempotent: true });
    }
    this.#origins.clear();
  }

  async query(chain: SelectorChain): Promise<readonly ElementSnapshot[]> {
    const steps = chain.map(toAgentSelector);
    const result = await this.#agent({ op: 'query', config: this.#agentConfig, chain: steps });
    return result as unknown as readonly ElementSnapshot[];
  }

  async focused(): Promise<ElementSnapshot | null> {
    const result = await this.#agent({ op: 'focused', config: this.#agentConfig });
    return result as unknown as ElementSnapshot | null;
  }

  async tree(): Promise<UITree> {
    const result = await this.#agent({ op: 'tree', config: this.#agentConfig });
    if (result.root === null) {
      throw new ToetsError('WEB_NO_DOCUMENT', 'The page has no document element to read.', {
        hint: 'Launch the app before reading the UI.',
      });
    }
    return result as unknown as UITree;
  }

  /**
   * Presses a key as trusted keyboard input: `rawKeyDown`, a `char` event for keys that produce
   * text, `keyUp`. With `holdMs`, `rawKeyDown` repeats (`autoRepeat`) after `keyRepeat.delayMs`
   * every `keyRepeat.intervalMs`. A press whose connection drops fails and is not sent again.
   */
  async press(key: Key, opts?: PressOptions): Promise<void> {
    const spec = this.#opts.keys[key];
    if (spec === undefined) {
      const capability = KEY_CAPABILITY[key];
      throw new ToetsError('WEB_KEY_UNMAPPED', `Key ${key} has no web key mapping.`, {
        hint: `Map it in the web config, e.g. \`keys: { ${key}: { key: '...', keyCode: 0 } }\`.${
          capability ? ` Tests pressing it should declare \`requires('${capability}')\`.` : ''
        }`,
        docs: packageDocsLink('driver-legacy-cdp', 'keys'),
      });
    }
    await this.#pressSpec(spec, opts?.holdMs ?? 0);
  }

  /** PNG of the viewport (`Page.captureScreenshot`), or of one element cropped out of it. */
  async screenshot(opts?: { readonly element?: ElementSnapshot['ref'] }): Promise<Uint8Array> {
    const session = this.#require();
    const found =
      opts?.element === undefined
        ? undefined
        : await this.#agent({ op: 'bounds', ref: opts.element });
    if (found === null) {
      throw new ToetsError('WEB_STALE_ELEMENT', 'The element is no longer in the document.', {
        hint: 'Element refs are valid only while the element is attached. Locate it again.',
      });
    }
    // Chrome 47 takes no parameters: a PNG of the viewport.
    const { data } = await session.send<{ data: string }>(
      'Page.captureScreenshot',
      {},
      { idempotent: true },
    );
    const png = new Uint8Array(Buffer.from(data, 'base64'));
    return found === undefined ? png : cropPng(png, found.bounds, found.viewport.width);
  }

  async drainLogs(): Promise<readonly LogEntry[]> {
    return this.#logs.drain();
  }

  /**
   * - `network-lost` / `network-restored`: the page goes offline (`Network.emulateNetworkConditions`:
   *   failing requests, `navigator.onLine`, `offline`/`online` events) and back.
   * - `suspend` / `resume`: `document.visibilityState` turns `hidden` with `visibilitychange`
   *   and `freeze`, then back with `resume` and `visibilitychange`, like the web driver.
   */
  async emit(event: PlatformEvent): Promise<void> {
    switch (event) {
      case 'network-lost':
        // Offline only once the browser is: a failed `network-lost` is never recorded, so
        // nothing would restore it, and the next launch must not take the page offline.
        await this.#applyNetwork(true);
        this.#offline = true;
        return;
      case 'network-restored':
        // Online at once: a failed restore (a crashed page) is applied again by the next launch.
        this.#offline = false;
        await this.#applyNetwork(false);
        return;
      case 'suspend':
      case 'resume':
        await this.#act(lifecycle(event === 'suspend' ? 'hidden' : 'visible'));
        return;
    }
  }

  /** Applies `offline` (default {@link #offline}) and records what the browser has; unknown when it failed. */
  async #applyNetwork(offline = this.#offline): Promise<void> {
    this.#offlineApplied = null;
    // Idempotent: setting the same conditions twice is setting them once.
    await this.#require().send('Network.emulateNetworkConditions', networkConditions(offline), {
      idempotent: true,
    });
    this.#offlineApplied = offline;
  }

  /** The page's DevTools connection, for `app.platformOnly('web', (page) => ...)`. */
  escapeHatch(): LegacyCdpPage {
    const session = this.#require();
    return { send: (method, params) => session.send(method, params ?? {}) };
  }

  async #connect(signal: AbortSignal | undefined): Promise<void> {
    const session = new PageSession({
      endpoint: this.#opts.endpoint,
      headers: this.#opts.headers,
      log: this.#log,
      listen: (connection, features) => this.#listen(connection, features),
      onConnect: (connection) => this.#onConnect(connection),
    });
    this.#connecting = session;
    try {
      await session.connect(signal);
    } catch (error) {
      session.close();
      throw error;
    } finally {
      this.#connecting = null;
    }
    this.#session = session;
  }

  /**
   * Sets up a new connection: window focus, and the per-connection state to restore (the init
   * script, network emulation).
   */
  async #onConnect(connection: CdpConnection): Promise<void> {
    // A TV browser's page always has window focus; a page in a headless or background browser
    // does not, and apps waiting for focus events never settle. `bringToFront` focuses its window
    // (focus emulation would too, but breaks navigations right after a renderer crash). Engines
    // without it (before Chrome 58) are TV engines or windows that have focus anyway.
    await connection.send('Page.bringToFront', {}, 10_000).catch((error: unknown) => {
      if (!(error instanceof CdpCommandError)) throw error;
    });
    this.#initScriptAt = null;
    if (this.#initScript !== null) await this.#registerInitScript(connection, this.#initScript);
    // Emulation ends with the DevTools session: a new connection starts online.
    this.#offlineApplied = false;
    if (this.#offline) {
      this.#offlineApplied = null;
      await connection.send('Network.emulateNetworkConditions', networkConditions(true), 10_000);
      this.#offlineApplied = true;
    }
  }

  #listen(connection: CdpConnection, features: EngineFeatures): void {
    this.#replayUntil = this.#lastLogAt;
    const push = (level: LogEntry['level'], message: string, at: unknown): void => {
      const timestamp = toMilliseconds(at);
      if (timestamp !== undefined) {
        // A new connection replays what the page logged before; keep what is new.
        if (timestamp <= this.#replayUntil) return;
        this.#lastLogAt = Math.max(this.#lastLogAt, timestamp);
      }
      this.#logs.push({ level, message, timestamp: timestamp ?? Date.now(), source: 'app' });
    };
    if (features.runtimeLogs) {
      connection.on('Runtime.consoleAPICalled', (p) => {
        const args = Array.isArray(p.args) ? (p.args as unknown[]) : [];
        push(levelOf(p.type), args.map(remoteObjectText).join(' '), p.timestamp);
      });
      connection.on('Runtime.exceptionThrown', (p) => {
        const details = (p.exceptionDetails ?? {}) as EvaluateResult['exceptionDetails'] & {};
        const text = details.exception?.description ?? details.text ?? 'exception';
        push('error', `Uncaught ${text.replace(/^Uncaught /, '')}`, p.timestamp);
      });
      connection.on('Log.entryAdded', (p) => {
        const entry = (p.entry ?? {}) as { level?: unknown; text?: unknown; timestamp?: unknown };
        push(levelOf(entry.level), String(entry.text ?? ''), entry.timestamp);
      });
    } else {
      connection.on('Console.messageAdded', (p) => {
        const message = (p.message ?? {}) as {
          level?: unknown;
          text?: unknown;
          parameters?: unknown;
          timestamp?: unknown;
        };
        // A console call carries its arguments; `text` is only the first.
        const args = Array.isArray(message.parameters) ? (message.parameters as unknown[]) : [];
        const text =
          args.length > 0 ? args.map(remoteObjectText).join(' ') : String(message.text ?? '');
        push(levelOf(message.level), text, message.timestamp);
      });
    }
    connection.on('Page.frameNavigated', (p) => {
      const frame = (p.frame ?? {}) as { parentId?: unknown; url?: unknown };
      if (frame.parentId !== undefined || typeof frame.url !== 'string') return;
      const origin = originOf(frame.url);
      if (origin !== null) this.#origins.add(origin);
    });
    connection.on('Network.requestWillBeSent', (p) => {
      const doc = this.#document;
      const request = (p.request ?? {}) as { url?: unknown };
      if (doc && doc.requestId === undefined && sameDocument(request.url, doc.url)) {
        doc.requestId = String(p.requestId);
      }
    });
    connection.on('Network.responseReceived', (p) => {
      const doc = this.#document;
      if (!doc || p.requestId !== doc.requestId) return;
      const response = (p.response ?? {}) as { status?: unknown };
      if (typeof response.status === 'number') doc.status = response.status;
    });
    connection.on('Network.loadingFailed', (p) => {
      const doc = this.#document;
      if (!doc || p.requestId !== doc.requestId || p.canceled === true) return;
      doc.failed = String(p.errorText ?? 'the request failed');
    });
  }

  async #setInitScript(source: string | null): Promise<void> {
    const registered = this.#initScriptAt;
    this.#initScript = source;
    this.#initScriptAt = null;
    if (registered?.connection.open) await registered.remove().catch(() => {});
    if (source === null) return;
    // On the current connection now; `#onConnect` registers it on later ones.
    const connection = await this.#require().connection();
    // `#onConnect` may have registered it while connecting.
    const registeredOn = (this.#initScriptAt as typeof registered)?.connection;
    if (registeredOn !== connection) {
      await this.#registerInitScript(connection, source);
    }
  }

  async #registerInitScript(connection: CdpConnection, source: string): Promise<void> {
    try {
      const { identifier } = await connection.send<{ identifier: string }>(
        'Page.addScriptToEvaluateOnNewDocument',
        { source },
        10_000,
      );
      this.#initScriptAt = {
        connection,
        remove: () => connection.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }),
      };
    } catch (error) {
      if (!(error instanceof CdpCommandError)) throw error;
      // Before Chrome 61.
      const { identifier } = await connection.send<{ identifier: string }>(
        'Page.addScriptToEvaluateOnLoad',
        { scriptSource: source },
        10_000,
      );
      this.#initScriptAt = {
        connection,
        remove: () => connection.send('Page.removeScriptToEvaluateOnLoad', { identifier }),
      };
    }
  }

  async #navigate(target: string, shown: string, deadline: number): Promise<void> {
    const session = this.#require();
    this.#document = { url: target };
    let result: { errorText?: string };
    try {
      result = await session.send<{ errorText?: string }>('Page.navigate', { url: target });
    } catch (error) {
      if (error instanceof ToetsError) throw error;
      throw launchFailed(`Could not load the app at ${shown}: ${firstLine(error)}`, error);
    }
    if (result.errorText)
      throw launchFailed(`Could not load the app at ${shown}: ${result.errorText}`);
    await this.#waitForDocument(target, shown, deadline);
  }

  /**
   * Polls until the document at `target` reaches `waitUntil`; fails on HTTP and network errors.
   * A document marked stale ({@link STALE_MARK}) is the one before a reload. Reads that fail
   * while documents replace each other (redirects) are retried until the deadline.
   */
  async #waitForDocument(target: string, shown: string, deadline: number): Promise<void> {
    const ready = this.#opts.waitUntil === 'load' ? ['complete'] : ['interactive', 'complete'];
    let at = 'no document yet';
    for (;;) {
      const doc = this.#document;
      if (doc?.failed) throw launchFailed(`Could not load the app at ${shown}: ${doc.failed}`);
      let state: [string, string, boolean] | null = null;
      try {
        state = await this.#read<[string, string, boolean]>(DOCUMENT_STATE);
      } catch (error) {
        if (!(error instanceof ToetsError && error.code === 'LEGACY_CDP_EVALUATE_FAILED'))
          throw error;
        at = `reading it failed: ${error.message}`;
      }
      if (state !== null) {
        const [href, readyState, stale] = state;
        if (ENGINE_ERROR_PAGE.test(href)) {
          throw launchFailed(
            `Could not load the app at ${shown}: the engine shows its error page.`,
          );
        }
        if (href !== 'about:blank' && !stale && ready.includes(readyState)) break;
        at = `at ${href}, ${readyState}${stale ? ', the previous document' : ''}`;
      }
      if (Date.now() > deadline) {
        throw launchFailed(
          `The app at ${shown} did not reach \`${this.#opts.waitUntil}\` in ${this.#opts.launchTimeoutMs} ms (${at}).`,
        );
      }
      await delay(POLL_MS);
    }
    const status = this.#document?.status;
    if (status !== undefined && status >= 400 && /^https?:/.test(target)) {
      if (this.#opts.url.href !== shown) {
        throw new ToetsError(
          'DEEPLINK_UNHANDLED',
          `The deep link page ${shown} answered HTTP ${status}.`,
          {
            hint: 'Serve the app on every route path (a single-page app history fallback), or translate the link to a URL the server serves with `app.web.deepLink`.',
            docs: packageDocsLink('core', 'deep-links'),
          },
        );
      }
      throw launchFailed(`The app URL ${shown} answered HTTP ${status}.`);
    }
  }

  /**
   * One key press, all on one connection: a press never continues on another. When it fails
   * after the key went down, the key is released on that connection if it is still open, and the
   * original error is thrown.
   */
  async #pressSpec(spec: WebKeySpec, holdMs: number): Promise<void> {
    const session = this.#require();
    const events = keyEvents(spec);
    const connection = await session.connection();
    const send = (event: Record<string, unknown>, timeoutMs?: number) =>
      session.send('Input.dispatchKeyEvent', event, {
        on: connection,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    await send(events.down(false));
    try {
      if (events.char) await send(events.char(false));
      if (holdMs > 0) {
        const { delayMs, intervalMs } = this.#opts.keyRepeat;
        const startedAt = performance.now();
        for (let at = delayMs; at < holdMs; at += intervalMs) {
          await delayUntil(startedAt + at);
          await send(events.down(true));
          if (events.char) await send(events.char(true));
        }
        await delayUntil(startedAt + holdMs);
      }
    } catch (error) {
      // Best effort: never reconnect for it, never wait long, never hide why the press failed.
      if (session.usable(connection)) await send(events.up, KEY_RELEASE_MS).catch(() => {});
      throw error;
    }
    await send(events.up);
  }

  /** Types text as `char` events, one per character. */
  async #type(text: string): Promise<void> {
    const session = this.#require();
    for (const ch of text) {
      await session.send('Input.dispatchKeyEvent', { type: 'char', text: ch, unmodifiedText: ch });
    }
  }

  async #requireField(action: string): Promise<void> {
    if ((await this.#read<string | null>(ACTIVE_FIELD)) !== null) return;
    throw new ToetsError(
      'WEB_NO_TEXT_FIELD',
      `Text ${action}: no text field holds focus in the page.`,
      {
        hint: 'Move focus to an input, textarea or contenteditable element first (fill() does).',
        docs: packageDocsLink('core', 'text-input'),
      },
    );
  }

  /** Answers an agent request, installing the agent in the document when it is missing. */
  async #agent<R extends AgentRequest>(req: R): Promise<AgentResponses[R['op']]> {
    const expression = agentExpression(req);
    for (let attempt = 0; attempt < 3; attempt++) {
      const json = await this.#read<string | null>(expression);
      if (typeof json === 'string') return JSON.parse(json) as AgentResponses[R['op']];
      // A new document: install the agent, then ask again. Installing twice installs once.
      await this.#evaluate(`${AGENT_SCRIPT}\n0`, 'idempotent');
    }
    throw new ToetsError(
      'LEGACY_CDP_EVALUATE_FAILED',
      'The in-page agent did not install in the page.',
      {
        hint: 'The page replaced its document on every read, or blocks script evaluation. Check the app logs.',
        docs: SETUP_DOCS,
      },
    );
  }

  /** Reads page state: {@link #evaluate} of an expression that changes nothing. */
  #read<T = unknown>(expression: string): Promise<T> {
    return this.#evaluate<T>(expression, 'idempotent');
  }

  /** Changes the page (editing commands, lifecycle events): {@link #evaluate}, sent once. */
  async #act(expression: string): Promise<void> {
    await this.#evaluate(expression, 'once');
  }

  /**
   * Evaluates an expression synchronously in the page (no `awaitPromise`) and returns its value.
   * `delivery` has no default, so every call says whether running it twice is harmless:
   * `idempotent` is sent again after a dropped connection or a replaced document; `once` fails
   * instead (`LEGACY_CDP_CONNECTION_LOST`, `LEGACY_CDP_EVALUATE_FAILED`), as it may have run.
   */
  async #evaluate<T = unknown>(expression: string, delivery: 'idempotent' | 'once'): Promise<T> {
    const session = this.#require();
    const idempotent = delivery === 'idempotent';
    for (let attempt = 0; ; attempt++) {
      let result: EvaluateResult;
      try {
        result = await session.send<EvaluateResult>(
          'Runtime.evaluate',
          { expression, returnByValue: true },
          { idempotent },
        );
      } catch (error) {
        // The document was replaced mid-read: the new document is the current state, read it.
        const lost = error instanceof CdpCommandError && isContextLost(error.message);
        if (idempotent && attempt === 0 && lost) continue;
        if (error instanceof ToetsError) throw error;
        throw evaluateFailed(delivery, firstLine(error), error);
      }
      if (result.wasThrown === true || result.exceptionDetails !== undefined) {
        const description =
          result.exceptionDetails?.exception?.description ??
          result.exceptionDetails?.text ??
          result.result?.description ??
          'an exception';
        throw evaluateFailed(delivery, firstLine(description));
      }
      return result.result?.value as T;
    }
  }

  #require(): PageSession {
    if (this.#session === null) {
      throw new ToetsError('LEGACY_CDP_NOT_STARTED', 'The legacy CDP driver is not started.', {
        hint: 'Call `start()` first (the toets runner does this once per worker).',
      });
    }
    return this.#session;
  }
}

/**
 * Creates a legacy CDP driver directly (scripts, tools, tests). The toets runner uses the
 * package's default export instead. `options` win over `ctx.app`; the endpoint defaults to
 * `ctx.device`'s address, and its `meta.headers` are merged over `headers` (the lease wins).
 */
export function createLegacyCdpDriver(
  options: LegacyCdpDriverOptions,
  ctx: LegacyCdpDriverContext = {},
): LegacyCdpDriver {
  return new LegacyCdpDriver(resolveOptions(options, ctx.app, ctx.device), ctx);
}

/** Key events for a spec. Never with modifiers or editing commands. */
function keyEvents(spec: WebKeySpec) {
  const base = {
    key: spec.key,
    code: spec.code ?? '',
    windowsVirtualKeyCode: spec.keyCode ?? 0,
    // Chrome 47 reads `keyIdentifier` (`KeyboardEvent.keyIdentifier`), newer engines ignore it.
    keyIdentifier: keyIdentifier(spec),
  };
  const text = spec.text;
  return {
    down: (autoRepeat: boolean) => ({ type: 'rawKeyDown', ...base, autoRepeat }),
    char:
      text === undefined
        ? undefined
        : (autoRepeat: boolean) => ({
            type: 'char',
            ...base,
            text,
            unmodifiedText: text,
            autoRepeat,
          }),
    up: { type: 'keyUp', ...base },
  };
}

const KEY_IDENTIFIERS: Readonly<Record<string, string>> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Enter: 'Enter',
};

function keyIdentifier(spec: WebKeySpec): string {
  const named = KEY_IDENTIFIERS[spec.key];
  if (named) return named;
  const code = spec.keyCode ?? 0;
  return code > 0 ? `U+${code.toString(16).toUpperCase().padStart(4, '0')}` : 'Unidentified';
}

function networkConditions(offline: boolean) {
  return { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
}

function toAgentSelector(step: Selector): AgentSelector {
  if (step.kind !== 'text') return step;
  if (step.value instanceof RegExp) {
    return { kind: 'regex', source: step.value.source, flags: step.value.flags };
  }
  const value = step.value.replace(/\s+/g, ' ').trim();
  const exact = step.exact === true;
  return { kind: 'text', value: exact ? value : value.toLowerCase(), exact };
}

function sameDocument(url: unknown, target: string): boolean {
  return typeof url === 'string' && url.split('#')[0] === target.split('#')[0];
}

function originOf(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/** For `.catch`: `null` for `LEGACY_CDP_EVALUATE_FAILED`, rethrows anything else. */
function unlessEvaluateFailed(error: unknown): null {
  if (error instanceof ToetsError && error.code === 'LEGACY_CDP_EVALUATE_FAILED') return null;
  throw error;
}

function isContextLost(message: string): boolean {
  return /context was destroyed|Cannot find (default )?(execution )?context/i.test(message);
}

function launchFailed(message: string, cause?: unknown): ToetsError {
  return new ToetsError('WEB_LAUNCH_FAILED', message, {
    hint: 'Check that the remote browser reaches the app `url` (a host name or address of this machine, not localhost) and that the server serves it.',
    docs: SETUP_DOCS,
    ...(cause === undefined ? {} : { cause }),
  });
}

function evaluateFailed(
  delivery: 'idempotent' | 'once',
  message: string,
  cause?: unknown,
): ToetsError {
  const what = delivery === 'once' ? 'Changing the page' : 'Reading the page';
  return new ToetsError('LEGACY_CDP_EVALUATE_FAILED', `${what} failed: ${message}`, {
    hint: 'The page may have navigated or crashed; check the app logs.',
    docs: SETUP_DOCS,
    ...(cause === undefined ? {} : { cause }),
  });
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0] ?? message;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function delayUntil(time: number): Promise<void> {
  const ms = time - performance.now();
  if (ms > 0) await delay(ms);
}
