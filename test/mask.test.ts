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

test('the longest secret is masked first when one secret is the start of another', () => {
  // Registered shortest first: matching in that order would leave "-longer" behind.
  registerSecret('pfx-secret');
  registerSecret('pfx-secret-longer');
  assert.equal(maskSecrets('a pfx-secret-longer b pfx-secret c'), 'a *** b *** c');
});

test('where two secrets overlap in the text, the whole stretch is masked', () => {
  registerSecret('ovl-abcd-1234');
  registerSecret('1234-wxyz-ovl');
  assert.equal(maskSecrets('[ovl-abcd-1234-wxyz-ovl]'), '[***]');
  assert.equal(maskSecrets('[1234-wxyz-ovl] [ovl-abcd-1234]'), '[***] [***]', 'apart, each on its own');
});

test('a value is caught trimmed of the whitespace around it', () => {
  registerSecret('  trim-me-secret \n');
  assert.equal(maskSecrets('token=trim-me-secret;'), 'token=***;');
});

test('a multi-line value is caught with CRLF and LF swapped', () => {
  registerSecret('crlf-line-one\r\ncrlf-line-two');
  registerSecret('lf-line-one\nlf-line-two');
  assert.equal(maskSecrets('a crlf-line-one\ncrlf-line-two b'), 'a *** b');
  assert.equal(maskSecrets('a lf-line-one\r\nlf-line-two b'), 'a *** b');
});

test('each line of a multi-line value is caught on its own, from 8 characters', () => {
  registerSecret('-----BEGIN TEST KEY-----\nMIIEmultiLineBody01\nshort\n-----END TEST KEY-----');
  assert.equal(maskSecrets('n8n quoted MIIEmultiLineBody01 only'), 'n8n quoted *** only');
  assert.equal(maskSecrets('a short word'), 'a short word', 'a line under 8 characters is not masked on its own');
});

test('URL-encoding is caught with lower-case hex and with + for spaces', () => {
  registerSecret('url p@ss/w0rd!');
  assert.equal(maskSecrets(`x=${encodeURIComponent('url p@ss/w0rd!').toLowerCase()}`), 'x=***');
  assert.equal(maskSecrets('x=url+p%40ss%2Fw0rd!'), 'x=***');
  assert.equal(maskSecrets(`x=${new URLSearchParams({ k: 'url p@ss/w0rd!' }).toString().slice(2)}`), 'x=***', 'form-encoded');
});

test('a lone surrogate in a value does not make masking throw', () => {
  registerSecret('lone\uD800surrogate');
  assert.equal(maskSecrets('a lone\uD800surrogate b'), 'a *** b');
  assert.equal(maskSecrets('nothing here'), 'nothing here');
});
