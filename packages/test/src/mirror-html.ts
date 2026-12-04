/**
 * The HTML of the mirror page (see `mirror.ts`): a native screen as a web page, so Playwright's
 * trace viewer and UI mode can show it. Pure functions, no browser.
 */
import { normalizeText, type UINode, type UITree } from '@toets/core';
import type { ReplayBindings } from './mirror-replay.js';

/** Tag of every UI tree node in the pseudo-DOM: a custom element has no ARIA role. */
export const NODE_TAG = 'toets-node';

/** Name of the binding the mirror page gets a frame's pseudo-DOM from. */
export const FRAME_BINDING = '__toetsMirrorFrame';

/** Attribute of `<html>` naming the frame shown, which toets reads to take a snapshot. */
export const FRAME_ATTRIBUTE = 'data-toets-frame';

/**
 * The mirror page itself, loaded once per test. `toetsMirror(n)` shows frame `n`: it loads the
 * frame's screenshot (over HTTP, so the trace stores it once) and pseudo-DOM (through a binding,
 * so it is no request in the trace's Network tab), swaps both in, sets {@link FRAME_ATTRIBUTE} to
 * `n` and resolves once they are painted, so a snapshot Playwright takes after it shows the new
 * screen. Frames are numbered in the order they are taken: a frame older than the newest one
 * asked for is never painted, so a late update can not paint over a newer screen. It never
 * rejects: it resolves to `true`, or to why the frame could not be shown.
 *
 * The page also replays the app's console and network (`mirror-replay.ts`): it polls
 * `bindings.events` for events and replays each batch at once, in order, and calls
 * `bindings.done` with each request once its response ended or failed (or it could not be
 * sent). Console entries and page errors come from a script named `app`, so the Console tab shows
 * them as `app:1`.
 */
export function mirrorShell(title: string, bindings: ReplayBindings): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<link rel="icon" href="data:,">
<title>${escapeHtml(title)}</title>
<style>
html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #000; }
.toets-screen { position: absolute; left: 0; top: 0; width: 100%; height: 100%; pointer-events: none; user-select: none; }
.toets-tree { position: absolute; left: 0; top: 0; width: 100%; height: 100%; }
${NODE_TAG} { position: absolute; display: block; box-sizing: border-box; color: transparent; font: 1px/1 sans-serif; white-space: pre; visibility: visible; }
${NODE_TAG}[data-toets-hidden] { visibility: hidden; }
${NODE_TAG}[data-toets-focused] { outline: 2px solid rgba(255, 0, 255, 0.85); outline-offset: -2px; }
</style>
</head>
<body>
<img class="toets-screen" alt="">
<div class="toets-tree"></div>
<script>
let newest = 0;
window.toetsMirror = async (n) => {
  if (n <= newest) return 'a newer frame is shown';
  newest = n;
  const show = async () => {
    const image = new Image();
    image.className = 'toets-screen';
    image.alt = '';
    image.src = '/frames/' + n + '.png';
    const [html] = await Promise.all([
      window.${FRAME_BINDING}(n).then((h) => (typeof h === 'string' ? h : Promise.reject(new Error('frame ' + n + ' is gone')))),
      image.decode(),
    ]);
    if (n !== newest) return 'a newer frame is shown';
    const tree = document.createElement('div');
    tree.className = 'toets-tree';
    tree.innerHTML = html;
    document.querySelector('.toets-screen').replaceWith(image);
    document.querySelector('.toets-tree').replaceWith(tree);
    document.documentElement.setAttribute('${FRAME_ATTRIBUTE}', String(n));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return true;
  };
  const timeout = new Promise((r) => setTimeout(() => r('timed out'), 10000));
  return Promise.race([show(), timeout]).catch((e) => String(e && e.message || e));
};
const replayLog = (0, eval)('(function (level, text) {\\n  console[level](text);\\n})\\n//# sourceURL=app');
const replayError = (0, eval)('(function (name, message, stack) {\\n  const error = new Error(message);\\n  error.name = name;\\n  error.stack = stack;\\n  if (typeof reportError === "function") reportError(error);\\n  else setTimeout(() => { throw error; });\\n})\\n//# sourceURL=app');
const LEVELS = { debug: 'debug', info: 'info', warn: 'warn', error: 'error' };
const bytes = (e) => {
  if (e.body === null) return undefined;
  if (e.bodyEncoding !== 'base64') return new TextEncoder().encode(e.body);
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(e.body);
  const binary = atob(e.body);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
};
const request = (e) => {
  const headers = new Headers();
  for (const [name, value] of e.headers) {
    try { headers.append(name, value); } catch {}
  }
  return new Request(e.url, { method: e.method, headers, body: bytes(e), cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'manual' });
};
(async () => {
  const next = window.${bindings.events};
  const done = window.${bindings.done};
  if (typeof next !== 'function' || typeof done !== 'function') return;
  const report = (id, sent) => { try { done(id, sent).catch(() => {}); } catch {} };
  for (;;) {
    let batch;
    try { batch = await next(); } catch { return; }
    if (!Array.isArray(batch)) return;
    for (const e of batch) {
      try {
        if (e.kind === 'log') replayLog(LEVELS[e.level] || 'log', e.text);
        else if (e.kind === 'error') replayError(e.name, e.message, e.stack);
        else if (e.kind === 'request') {
          let r;
          try { r = request(e); } catch { report(e.id, false); continue; }
          fetch(r).then((res) => res.arrayBuffer()).catch(() => {}).then(() => report(e.id, true));
        }
      } catch {}
    }
  }
})();
</script>
</body>
</html>
`;
}

/**
 * The text a node adds itself, without its children's: DOM text is always the concatenation of
 * descendants, while a UI tree node's `text` already includes its visible children (drivers and
 * `protocolToTree` put the own text first). When the two do not decompose (tvOS: an accessible
 * element's label speaks for its subtree), the children keep their text and the node adds none.
 * @internal
 */
export function ownText(node: UINode): string | null {
  if (!node.visible || !node.text) return null;
  const children = node.children.filter((c) => c.visible && c.text).map((c) => c.text);
  if (!children.length) return node.text;
  const joined = normalizeText(children.join(' '));
  if (!joined || node.text === joined) return null;
  if (node.text.endsWith(` ${joined}`)) return normalizeText(node.text.slice(0, -joined.length));
  return null;
}

const round = (n: number): number => Math.round(n * 100) / 100;

/**
 * The pseudo-DOM of a UI tree: one `<toets-node>` per node, nested like the tree, positioned over
 * the screenshot at its bounds (tree coordinates = CSS pixels of the mirror page). Only what
 * toets selects by becomes something Playwright's locator generator uses: the test ID (in
 * `testIdAttribute`) and the node's own text. State goes in `data-toets-*` attributes, which no
 * generated locator uses; no roles or labels (VISION decision 6).
 *
 * A space separates a node's own text from its children and the children from each other:
 * Playwright's element text concatenates descendants as they are, while a UI tree node's text
 * joins them with spaces, so `getByText('Paper Planes 2025')` finds a card in both.
 * @internal
 */
export function mirrorTree(tree: UITree, testIdAttribute: string): string {
  const out: string[] = [];
  const render = (node: UINode, parent: { x: number; y: number }): void => {
    const b = node.bounds;
    const attrs: string[] = [];
    if (node.testId !== null) attrs.push(`${testIdAttribute}="${escapeHtml(node.testId)}"`);
    if (!node.visible) attrs.push('data-toets-hidden');
    if (node.focused) attrs.push('data-toets-focused');
    if (node.focusable) attrs.push('data-toets-focusable');
    if (node.selected) attrs.push('data-toets-selected');
    if (!node.enabled) attrs.push('data-toets-disabled');
    if (node.busy) attrs.push('data-toets-busy');
    if (node.editable) attrs.push('data-toets-editable');
    if (node.label !== null) attrs.push(`data-toets-label="${escapeHtml(node.label)}"`);
    const style =
      `left:${round(b.x - parent.x)}px;top:${round(b.y - parent.y)}px;` +
      `width:${round(Math.max(0, b.width))}px;height:${round(Math.max(0, b.height))}px`;
    attrs.push(`style="${style}"`);
    out.push(`<${NODE_TAG} ${attrs.join(' ')}>`);
    const text = ownText(node);
    if (text) out.push(escapeHtml(text));
    node.children.forEach((child, i) => {
      if (text || i > 0) out.push(' ');
      render(child, b);
    });
    out.push(`</${NODE_TAG}>`);
  };
  render(tree.root, { x: 0, y: 0 });
  return out.join('');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
