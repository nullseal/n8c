import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVars } from '../src/vars.ts';
import { maskSecrets } from '../src/mask.ts';

test('require returns the value', () => {
  const vars = createVars({ REGION: 'eu-west-9' }, '.env.staging');
  assert.equal(vars.require('REGION'), 'eu-west-9');
});

test('require throws for a missing variable, naming the variable and the env file', () => {
  const vars = createVars({}, '.env.staging');
  assert.throws(() => vars.require('API_TOKEN'), (e: any) => {
    assert.match(e.message, /API_TOKEN/);
    assert.match(e.message, /\.env\.staging/);
    assert.match(e.message, /not set/);
    return true;
  });
});

test('require throws for an empty variable, naming the variable and the env file', () => {
  const vars = createVars({ API_TOKEN: '' }, '.env');
  assert.throws(() => vars.require('API_TOKEN'), /API_TOKEN is empty in \.env\b/);
});

test('optional returns the value, and undefined when missing or empty', () => {
  const vars = createVars({ A: 'value-a', EMPTY: '' }, '.env');
  assert.equal(vars.optional('A'), 'value-a');
  assert.equal(vars.optional('EMPTY'), undefined);
  assert.equal(vars.optional('NOPE'), undefined);
});

test('a value read through require is registered as a secret', () => {
  const vars = createVars({ T: 'vars-required-secret' }, '.env');
  assert.equal(maskSecrets('x vars-required-secret'), 'x vars-required-secret', 'not registered before it is read');
  vars.require('T');
  assert.equal(maskSecrets('x vars-required-secret'), 'x ***');
});

test('a value read through optional is registered as a secret', () => {
  const vars = createVars({ T: 'vars-optional-secret' }, '.env');
  vars.optional('T');
  assert.equal(maskSecrets('vars-optional-secret'), '***');
});

test('the error never contains another variable\'s value', () => {
  const vars = createVars({ OTHER: 'other-value-xyz' }, '.env.production');
  assert.throws(() => vars.require('MISSING'), (e: any) => !e.message.includes('other-value-xyz'));
});

// Under an explicit -e without --allow-shell-env a value set only in the shell is not
// this environment's: reading it is an error, never a silent fallback or a silent undefined.
test('require and optional refuse a variable that is set only in the shell', () => {
  const vars = createVars({}, '.env.production', new Set(['STAGING_ONLY']));
  for (const read of [() => vars.require('STAGING_ONLY'), () => vars.optional('STAGING_ONLY')]) {
    assert.throws(read, (e: any) => {
      assert.match(e.message, /STAGING_ONLY is set in the shell but not in \.env\.production/);
      assert.match(e.message, /--allow-shell-env/);
      return true;
    });
  }
});

test('a variable in the file is read even when the shell-only list names others', () => {
  const vars = createVars({ IN_FILE: 'in-file-1' }, '.env.production', new Set(['ELSEWHERE']));
  assert.equal(vars.require('IN_FILE'), 'in-file-1');
  assert.equal(vars.optional('ABSENT'), undefined);
});
