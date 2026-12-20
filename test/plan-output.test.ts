import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderPlanSplit, renderPlanKept } from '../src/cli.ts';
import { setStyle } from '../src/style.ts';

setStyle(false);

test('renderPlanSplit: one line per side, or one group with no version applied here', () => {
  assert.equal(renderPlanSplit({}), '');
  assert.equal(renderPlanSplit({ split: { baseline: true, files: ['settings.timezone', 'Call API'], n8n: ['connections'] } }),
    '      changes in your files: settings.timezone, Call API\n      changed on n8n: connections');
  assert.equal(renderPlanSplit({ split: { baseline: true, files: [], n8n: ['Set'] } }), '      changed on n8n: Set');
  assert.equal(renderPlanSplit({ split: { baseline: false, changes: ['name'] } }),
    '      no version was applied to this environment yet, so n8c cannot tell which side changed: name');
});

test('renderPlanKept: what n8n keeps, and how to change it', () => {
  assert.equal(renderPlanKept([{ kind: 'workflows', localId: 'w1', name: 'Main', action: 'noop' }]), '');
  assert.equal(renderPlanKept([
    { kind: 'workflows', localId: 'w1', name: 'Main', kept: ['settings.saveManualExecutions'] },
    { kind: 'workflows', localId: 'w2', name: 'Other', kept: ['description', 'nodeGroups'] },
  ]), [
    '',
    '! the files no longer name these, and n8n keeps them on update:',
    '    workflow  [w1]  Main: settings.saveManualExecutions',
    '    workflow  [w2]  Other: description, nodeGroups',
    '  give each a value in the files to change it on n8n.',
  ].join('\n'));
});
