import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OUTPUT, renderAgentScript } from '../scripts/web-agent.js';
import { AGENT_VERSION, agentExpression } from '../src/web/index.js';

describe('agent script', () => {
  it('is generated from the current agent source', async () => {
    expect(
      readFileSync(OUTPUT, 'utf8') === (await renderAgentScript()),
      'src/web/agent-script.ts is stale: run `pnpm --filter @toets/core agent`',
    ).toBe(true);
  });

  it('calls the installed agent of this version only', () => {
    const expression = agentExpression({
      op: 'focused',
      config: { testIdAttribute: 'data-a\u2028' },
    });
    expect(expression).toContain(`a.v!==${JSON.stringify(AGENT_VERSION)}`);
    expect(expression).toContain('"data-a\\u2028"');
    expect(expression).not.toMatch(/[\u2028\u2029]/);
  });
});
