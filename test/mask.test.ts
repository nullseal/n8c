import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerSecret, maskSecrets } from '../src/mask.ts';

// The registry is process-wide and only grows, so every test uses values of its own.

test('maskSecrets replaces a registered value with ***', () => {
  registerSecret('sk-live-alpha-1');
  assert.equal(maskSecrets('token sk-live-alpha-1 rejected'), 'token *** rejected');
});

test('maskSecrets replaces every occurrence', () => {
  registerSecret('beta-secret');
  assert.equal(maskSecrets('beta-secret,beta-secret'), '***,***');
});

test('text without a registered value is returned unchanged', () => {
  assert.equal(maskSecrets('nothing to hide here'), 'nothing to hide here');
});

test('strings shorter than 4 characters are ignored', () => {
  registerSecret('abc');
  registerSecret('');
  assert.equal(maskSecrets('abc stays, so does the empty string'), 'abc stays, so does the empty string');
});

test('a 4-character string is registered', () => {
  registerSecret('q7z!');
  assert.equal(maskSecrets('x q7z! y'), 'x *** y');
});

test('the longest value wins where one secret contains another', () => {
  // Shorter first: a naive in-order replacement would leave "pre-" and "-post" behind.
  registerSecret('gamma');
  registerSecret('pre-gamma-post');
  assert.equal(maskSecrets('a pre-gamma-post b gamma'), 'a *** b ***');
});

test('every string inside an object or array is registered, at any depth', () => {
  registerSecret({ data: { user: 'delta-user', nested: ['delta-pass', { k: 'delta-key' }] }, n: 42, b: true, nil: null, u: undefined });
  assert.equal(maskSecrets('delta-user delta-pass delta-key 42 true'), '*** *** *** 42 true');
});

test('non-string leaves are not registered', () => {
  registerSecret(123456);
  registerSecret(true);
  registerSecret(null);
  registerSecret(undefined);
  assert.equal(maskSecrets('port 123456 true null undefined'), 'port 123456 true null undefined');
});

test('an object that contains itself does not loop', () => {
  const o: any = { v: 'epsilon-cycle' };
  o.self = o;
  o.list = [o];
  registerSecret(o);
  assert.equal(maskSecrets('epsilon-cycle'), '***');
});

test('the value is caught as it appears inside JSON', () => {
  const secret = 'ze"ta\\pass\nword';
  registerSecret(secret);
  const json = JSON.stringify({ message: `bad value ${secret}` });
  assert.ok(!json.includes(secret), 'the JSON form differs from the raw value');
  assert.equal(maskSecrets(json), '{"message":"bad value ***"}');
});

test('the value is caught inside JSON that is itself inside a JSON string', () => {
  const secret = 'eta"quoted';
  registerSecret(secret);
  const twice = JSON.stringify({ message: JSON.stringify({ apiKey: secret }) });
  assert.equal(maskSecrets(twice), JSON.stringify({ message: '{"apiKey":"***"}' }));
});

test('the value is caught URL-encoded', () => {
  const secret = 'theta p@ss/word';
  registerSecret(secret);
  assert.equal(maskSecrets(`mongodb://u:${encodeURIComponent(secret)}@db.example.com`), 'mongodb://u:***@db.example.com');
});

test('regex characters in a value are matched literally', () => {
  registerSecret('io.ta*(+)?');
  assert.equal(maskSecrets('ioXta io.ta*(+)?'), 'ioXta ***');
});

test('a value registered after a mask is caught by the next mask', () => {
  assert.equal(maskSecrets('kappa-late'), 'kappa-late');
  registerSecret('kappa-late');
  assert.equal(maskSecrets('kappa-late'), '***');
});

test('registering the same value twice is harmless', () => {
  registerSecret('lambda-dup');
  registerSecret('lambda-dup');
  assert.equal(maskSecrets('lambda-dup'), '***');
});
