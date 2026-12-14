/**
 * `@toets/core/web`: building blocks shared by the web drivers (`@toets/driver-web`,
 * `@toets/driver-legacy-cdp`), so every web driver maps elements, keys and launches the same way.
 *
 * - The in-page agent: {@link pageAgent}, also as an ES5 script ({@link AGENT_SCRIPT}) for
 *   drivers that evaluate code over CDP on engines as old as Chrome 47.
 * - Key maps: {@link DEFAULT_KEY_MAP}, {@link WEB_KEY_PRESETS}, {@link resolveKeyMap}.
 * - Launch URLs and deep links: {@link launchUrl}, {@link translateWebDeepLink}.
 *
 * For driver authors; apps and tests do not need it.
 *
 * @packageDocumentation
 */
import { AGENT_VERSION } from './agent-script.js';
import type { AgentRequest } from './agent.js';

export {
  pageAgent,
  type AgentConfig,
  type AgentNode,
  type AgentRequest,
  type AgentResponses,
  type AgentSelector,
  type AgentSnapshot,
  type AgentTree,
} from './agent.js';
export { AGENT_SCRIPT, AGENT_VERSION } from './agent-script.js';
export {
  DEFAULT_KEY_MAP,
  WEB_KEY_PRESETS,
  keyCapabilities,
  resolveKeyMap,
  type ResolvedKeyMap,
  type WebKeyMap,
  type WebKeySpec,
} from './keys.js';
export { defaultWebDeepLink, launchUrl, translateWebDeepLink } from './launch.js';
export { LogBuffer } from './logs.js';

/**
 * An expression that answers `request` with the installed {@link AGENT_SCRIPT}: the agent's
 * JSON response as a string, or `null` when this version of the agent is not installed in the
 * page (a new document): evaluate {@link AGENT_SCRIPT}, then this again. Synchronous, so it
 * needs no `awaitPromise`.
 */
export function agentExpression(request: AgentRequest): string {
  // U+2028 and U+2029 end string literals before ES2019.
  const req = JSON.stringify(request)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return (
    `(function(){var a=window.__toetsAgent;` +
    `if(!a||a.v!==${JSON.stringify(AGENT_VERSION)})return null;return a.run(${req});})()`
  );
}
