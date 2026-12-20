import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildProgram } from '../src/cli.ts';
import { renderAgentSection } from '../src/engine/agent-context.ts';
import { MCP_TOOLS } from '../src/mcp/protocol.ts';

// The texts a user or an agent reads about environments say what the commands do:
// these tests keep them from drifting back to "pull always writes files".

const help = (name: string) => buildProgram().commands.find((c) => c.name() === name)!;

test('the help of pull, restore, plan and apply says what holds per environment', () => {
  assert.match(help('pull').description(), /default environment also writes the files.*any other one writes none/);
  assert.match(help('restore').description(), /no file outside the default environment without --force/);
  assert.match(help('plan').description(), /one environment/);
  assert.match(help('apply').description(), /continued by running it again/);
  const destroy = help('plan').options.find((o) => o.long === '--destroy')!;
  assert.match(destroy.description, /read the plan before applying/);
});

test('the agent section tells an agent which environment a plan belongs to and what pull writes', () => {
  const s = renderAgentSection({ database: 'sqlite', promptContents: false, root: 'infra' });
  for (const must of [
    'n8c -e <env> plan | apply',
    'picks the environment',
    'A plan belongs to one environment',
    'n8c.overlay.<env>.ts',
    "vars.require('NAME')",
    '{{n8c:workflow:<localId>}}',
    'rewrites the shared files only in the default environment',
    'it writes no file',
    'infra/workflow-ids.json',
  ]) assert.ok(s.includes(must), `the section says: ${must}`);
  assert.ok(!s.includes('n8c/'), 'a custom root leaves no default root name behind');
});

test('every MCP tool that takes an environment says that a plan belongs to one, and pull and restore say what they write', () => {
  const tool = (name: string) => MCP_TOOLS.find((t) => t.name === name)!;
  for (const t of MCP_TOOLS) assert.match((t.inputSchema.properties as any).env.description, /A plan belongs to one environment/);
  assert.match(tool('n8c_pull').description, /any other environment it writes no file/);
  assert.match(tool('n8c_apply').description, /another environment, n8n or database/);
  assert.match(tool('n8c_restore').description, /other than the default one it writes no file, and apply=true is refused/);
});
