import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildContext } from '../src/context.ts';
import { N8nClientV2 } from '../src/n8n/v2.ts';
import { N8nClientV3 } from '../src/n8n/v3.ts';
import { MongoClient } from 'mongodb';
import { maskSecrets } from '../src/mask.ts';
import { readTree } from '../src/engine/apply.ts';

let cwd: string;
let envSnapshot: NodeJS.ProcessEnv;

beforeEach(() => {
  envSnapshot = { ...process.env };
  cwd = mkdtempSync(join(tmpdir(), 'n8c-ctx-'));
  process.env.SQLITE_PATH = join(cwd, 't.sqlite');
  process.env.N8N_BASE = 'http://127.0.0.1:1';
  process.env.N8N_API_KEY = 'k';
});

afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in envSnapshot)) delete process.env[k];
  for (const [k, v] of Object.entries(envSnapshot)) if (process.env[k] !== v) process.env[k] = v;
  rmSync(cwd, { recursive: true, force: true });
});

function config(c: Record<string, unknown>) {
  writeFileSync(join(cwd, 'n8c.config.json'), JSON.stringify(c));
}

test('no n8nVersion in config -> v3 client', async () => {
  config({});
  const { ctx, store } = await buildContext(cwd, 'workflow');
  try { assert.ok(ctx.n8n instanceof N8nClientV3); } finally { await store.close?.(); }
});

test('n8nVersion "2" -> v2 client, not v3', async () => {
  config({ n8nVersion: '2' });
  const { ctx, store } = await buildContext(cwd, 'workflow');
  try {
    assert.ok(ctx.n8n instanceof N8nClientV2);
    assert.ok(!(ctx.n8n instanceof N8nClientV3));
  } finally { await store.close?.(); }
});

test('n8nVersion 3 (number) -> v3 client', async () => {
  config({ n8nVersion: 3 });
  const { ctx, store } = await buildContext(cwd, 'workflow');
  try { assert.ok(ctx.n8n instanceof N8nClientV3); } finally { await store.close?.(); }
});

test('n8nVersion "1" is a hard error', async () => {
  config({ n8nVersion: '1' });
  await assert.rejects(buildContext(cwd, 'workflow'), /unsupported n8nVersion "1" — n8c supports n8n 2 and 3/);
});

test('n8nVersion "1" errors even with no N8N_BASE set', async () => {
  delete process.env.N8N_BASE;
  config({ n8nVersion: '1' });
  await assert.rejects(buildContext(cwd, 'workflow'), /n8c supports n8n 2 and 3/);
});

// --- environments ------------------------------------------------------------

function envFile(name: string, text: string) {
  writeFileSync(join(cwd, name), text);
}
// Leave the shell holding none of n8c's connection variables, so an explicit -e reads
// them from the env file alone (beforeEach puts three there).
function emptyShell() {
  for (const k of ['SQLITE_PATH', 'N8N_BASE', 'N8N_API_KEY', 'N8C_CREDENTIAL_ENCRYPTION_KEY', 'MONGO_URI', 'MONGO_DB']) delete process.env[k];
}
async function ctxOf(envFlag?: string, opts?: { allowShellEnv?: boolean }) {
  const r = await buildContext(cwd, 'workflow', envFlag, opts);
  await r.store.close?.();
  return r;
}
const projectIdOf = (ctx: any) => ctx.n8n?.projectId;

test('environments.<name>.n8nVersion overrides the top-level n8nVersion for that environment only', async () => {
  config({ n8nVersion: '3', defaultEnv: 'legacy', environments: { legacy: { n8nVersion: '2' } } });
  const legacy = await ctxOf();
  assert.ok(legacy.ctx.n8n instanceof N8nClientV2 && !(legacy.ctx.n8n instanceof N8nClientV3));
  const other = await ctxOf('modern', { allowShellEnv: true });
  assert.ok(other.ctx.n8n instanceof N8nClientV3);
});

test('environments.<name>.n8nProjectId overrides the top-level one; "" means the API key\'s default project', async () => {
  config({ n8nProjectId: 'P-top', environments: { staging: { n8nProjectId: 'P-staging' }, prod: { n8nProjectId: '' } } });
  assert.equal(projectIdOf((await ctxOf()).ctx), 'P-top');
  assert.equal(projectIdOf((await ctxOf('staging', { allowShellEnv: true })).ctx), 'P-staging');
  assert.equal(projectIdOf((await ctxOf('prod', { allowShellEnv: true })).ctx), undefined);
});

test('an environment with no entry uses the top-level settings', async () => {
  config({ n8nVersion: '2', n8nProjectId: 'P-top', environments: { other: { n8nVersion: '3' } } });
  const { ctx } = await ctxOf();
  assert.ok(ctx.n8n instanceof N8nClientV2 && !(ctx.n8n instanceof N8nClientV3));
  assert.equal(projectIdOf(ctx), 'P-top');
});

test('a bad n8nVersion in any environment is an error naming where, even when another one is active', async () => {
  config({ environments: { prod: { n8nVersion: '1' } } });
  await assert.rejects(buildContext(cwd, 'workflow'), /environments\.prod\.n8nVersion: unsupported n8nVersion "1" — n8c supports n8n 2 and 3/);
});

test('n8nProjectId in an environment must be a string', async () => {
  config({ environments: { prod: { n8nProjectId: 42 } } });
  await assert.rejects(buildContext(cwd, 'workflow'), /environments\.prod\.n8nProjectId must be a string/);
});

test('any other key inside an environment is an error naming it', async () => {
  config({ environments: { prod: { n8nVersion: '3', database: 'mongodb' } } });
  await assert.rejects(buildContext(cwd, 'workflow'), (e: any) => {
    assert.match(e.message, /environments\.prod\.database/);
    assert.match(e.message, /n8nVersion and n8nProjectId/);
    return true;
  });
});

test('environments must be an object of objects', async () => {
  for (const bad of [[], 'prod', null]) {
    config({ environments: bad });
    await assert.rejects(buildContext(cwd, 'workflow'), /"environments" must be an object/);
  }
  for (const bad of [[], 'x', null]) {
    config({ environments: { prod: bad } });
    await assert.rejects(buildContext(cwd, 'workflow'), /environments\.prod must be an object/);
  }
});

test('a name that only exists on Object.prototype is not an environment entry', async () => {
  config({ n8nVersion: '2', environments: {} });
  const { ctx } = await ctxOf('constructor', { allowShellEnv: true });
  assert.ok(ctx.n8n instanceof N8nClientV2);
});

// --- choosing the environment through buildContext -----------------------------

test('-e: a missing env file is an error', async () => {
  config({});
  emptyShell();
  await assert.rejects(buildContext(cwd, 'workflow', 'staging'), /env file \.env\.staging not found/);
});

test('-e: a shell value that disagrees with the env file is an error, and nothing is published', async () => {
  config({});
  envFile('.env.staging', 'N8N_BASE=http://127.0.0.1:2\nCTX_NEW_VAR=from-file\n');
  await assert.rejects(buildContext(cwd, 'workflow', 'staging'), /N8N_BASE is set in the shell and in \.env\.staging/);
  assert.equal(process.env.CTX_NEW_VAR, undefined);
});

test('-e: n8c reads its settings from the env file and still publishes it to process.env', async () => {
  config({});
  emptyShell();
  envFile('.env.staging', `SQLITE_PATH=${join(cwd, 's.sqlite')}\nN8N_BASE=https://staging.example.com\nN8N_API_KEY=k\nCTX_TOKEN=tok\n`);
  const { ctx, env } = await ctxOf('staging');
  assert.equal(env, 'staging');
  assert.equal((ctx.n8n as any).baseUrl, 'https://staging.example.com');
  assert.equal(process.env.CTX_TOKEN, 'tok', 'credential files read process.env.X');
});

test('--allow-shell-env: the env file may be missing and the shell wins', async () => {
  config({});
  envFile('.env.ci', 'N8N_BASE=https://file.example.com\n');
  const { ctx } = await ctxOf('ci', { allowShellEnv: true });
  assert.equal((ctx.n8n as any).baseUrl, 'http://127.0.0.1:1');
  await ctxOf('missing', { allowShellEnv: true });
});

test('without -e a missing env file is fine and the shell wins', async () => {
  config({ defaultEnv: 'nowhere' });
  const { ctx, env } = await ctxOf();
  assert.equal(env, 'nowhere');
  assert.equal((ctx.n8n as any).baseUrl, 'http://127.0.0.1:1');
});

// --- what the context carries ----------------------------------------------------

test('ctx.files carries the environment name and its variables', async () => {
  config({});
  emptyShell();
  envFile('.env.staging', `SQLITE_PATH=${join(cwd, 's.sqlite')}\nREGION=eu-test-1\n`);
  const { ctx } = await ctxOf('staging');
  assert.equal(ctx.files?.env, 'staging');
  assert.equal(ctx.files?.vars.require('REGION'), 'eu-test-1');
  assert.throws(() => ctx.files!.vars.require('NOPE'), /NOPE is not set in \.env\.staging/);
});

test('the overlay is read next to n8c.config.json, wherever root is', async () => {
  writeFileSync(join(cwd, 'n8c.overlay.default.ts'), "export default { exclude: ['w1'] };\n");
  for (const at of ['n8c', 'infra/n8c', '.']) {
    config({ root: at });
    mkdirSync(join(cwd, at, 'workflows', 'w1'), { recursive: true });
    writeFileSync(join(cwd, at, 'workflows', 'w1', 'metadata.json'), '{"name":"W"}');
    writeFileSync(join(cwd, at, 'workflows', 'w1', 'apply.ts'), 'export default {};\n');
    const { ctx, root } = await buildContext(cwd, 'workflows');
    const tree = await readTree(root, ctx);
    assert.deepEqual([tree.excluded.workflows, tree.entries.workflows], [['w1'], []], `root ${at}`);
  }
});

test('ctx.files.vars refuses a shell-only variable under -e, and reads it without -e', async () => {
  config({});
  emptyShell();
  process.env.CTX_SHELL_ONLY = 'shell-value';
  envFile('.env.staging', `SQLITE_PATH=${join(cwd, 's.sqlite')}\n`);
  const strict = await ctxOf('staging');
  assert.throws(() => strict.ctx.files!.vars.optional('CTX_SHELL_ONLY'), /set in the shell but not in \.env\.staging/);
  const loose = await ctxOf();
  assert.equal(loose.ctx.files!.vars.optional('CTX_SHELL_ONLY'), 'shell-value');
});

test('isDefaultEnv: the config\'s defaultEnv, or "default" when it has none', async () => {
  config({});
  assert.equal((await ctxOf()).ctx.isDefaultEnv, true);
  assert.equal((await ctxOf('default', { allowShellEnv: true })).ctx.isDefaultEnv, true);
  assert.equal((await ctxOf('staging', { allowShellEnv: true })).ctx.isDefaultEnv, false);
  config({ defaultEnv: 'production' });
  assert.equal((await ctxOf()).ctx.isDefaultEnv, true);
  assert.equal((await ctxOf('production', { allowShellEnv: true })).ctx.isDefaultEnv, true);
  assert.equal((await ctxOf('default', { allowShellEnv: true })).ctx.isDefaultEnv, false);
});

test('n8nHost is N8N_BASE\'s host and port, without credentials or path', async () => {
  config({});
  process.env.N8N_BASE = 'https://someone:pass-word@N8N.Example.com:5678/sub/path?x=1';
  assert.equal((await ctxOf()).ctx.n8nHost, 'n8n.example.com:5678');
  process.env.N8N_BASE = 'not a url';
  assert.equal((await ctxOf()).ctx.n8nHost, undefined);
  process.env.N8N_BASE = 'file:///no/host';
  assert.equal((await ctxOf()).ctx.n8nHost, undefined, 'an empty host is no host');
  delete process.env.N8N_BASE;
  assert.equal((await ctxOf()).ctx.n8nHost, undefined);
});

test('n8nHost: none when an @ follows the host part, which may then be part of a password', async () => {
  config({});
  // An unencoded / or \\ in a password ends the host part early: what a URL parser
  // reads as the host is then the start of the user part.
  for (const base of ['https://someone/pass@n8n.example.com', 'https://someone\\pass@n8n.example.com',
    'https://n8n.example.com/path@x', 'https://n8n.example.com?team=a@b', 'https://n8n.example.com#a@b']) {
    process.env.N8N_BASE = base;
    assert.equal((await ctxOf()).ctx.n8nHost, undefined, base);
  }
  process.env.N8N_BASE = 'https://a@b:c@n8n.example.com/x';
  assert.equal((await ctxOf()).ctx.n8nHost, 'n8n.example.com', 'every @ before the host part is the user part');
  delete process.env.N8N_BASE;
});

test('databaseId is a short hash that tells sqlite files apart without naming them', async () => {
  config({});
  const a = (await ctxOf()).ctx.databaseId!;
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal((await ctxOf()).ctx.databaseId, a, 'stable for the same database');
  process.env.SQLITE_PATH = join(cwd, 'other.sqlite');
  assert.notEqual((await ctxOf()).ctx.databaseId, a);
});

test('databaseId for sqlite follows the config file when SQLITE_PATH is unset', async (t) => {
  delete process.env.SQLITE_PATH;
  const prev = process.cwd();
  process.chdir(cwd); // the store opens a relative file against the working folder
  t.after(() => process.chdir(prev));
  config({ sqlite: { file: 'a.sqlite' } });
  const a = (await ctxOf()).ctx.databaseId;
  assert.equal((await ctxOf()).ctx.databaseId, a);
  config({ sqlite: { file: './a.sqlite' } });
  assert.equal((await ctxOf()).ctx.databaseId, a, 'the same file written another way');
  config({ sqlite: { file: 'b.sqlite' } });
  assert.notEqual((await ctxOf()).ctx.databaseId, a);
  config({});
  assert.match((await ctxOf()).ctx.databaseId!, /^[0-9a-f]{16}$/);
});

function stubMongo(t: any) {
  t.mock.method(MongoClient.prototype, 'connect', async function (this: any) { return this; });
  t.mock.method(MongoClient.prototype, 'close', async () => {});
}

test('databaseId for mongodb ignores credentials and options, but not the hosts or the database name', async (t) => {
  stubMongo(t);
  config({ database: 'mongodb' });
  const id = async (uri: string, db: string) => { process.env.MONGO_URI = uri; process.env.MONGO_DB = db; return (await ctxOf()).ctx.databaseId; };
  const base = await id('mongodb://db1.example.com:27017,db2.example.com:27017/admin?replicaSet=rs0', 'n8c');
  assert.match(base!, /^[0-9a-f]{16}$/);
  assert.equal(await id('mongodb://user:secret-pass@DB1.example.com:27017,db2.example.com:27017/?retryWrites=true', 'n8c'), base);
  assert.notEqual(await id('mongodb://db3.example.com:27017', 'n8c'), base);
  assert.notEqual(await id('mongodb://db1.example.com:27017,db2.example.com:27017', 'n8c_other'), base);
  const srv = await id('mongodb+srv://user:pw@cluster0.example.com', 'n8c');
  assert.notEqual(srv, base);
});

test('the API key and the encryption key are registered as secrets', async () => {
  config({});
  process.env.N8N_API_KEY = 'ctx-api-key-123';
  process.env.N8C_CREDENTIAL_ENCRYPTION_KEY = 'ctx-encryption-key-456';
  await ctxOf();
  assert.equal(maskSecrets('ctx-api-key-123 ctx-encryption-key-456'), '*** ***');
});

test('a database address with a password is registered, with the password on its own', async (t) => {
  stubMongo(t);
  config({ database: 'mongodb' });
  process.env.MONGO_URI = 'mongodb://n8c:ctx%40mongo-pass@db.example.com:27017/admin';
  process.env.MONGO_DB = 'n8c';
  await ctxOf();
  assert.equal(maskSecrets('mongodb://n8c:ctx%40mongo-pass@db.example.com:27017/admin'), '***');
  assert.equal(maskSecrets('auth ctx%40mongo-pass ctx@mongo-pass'), 'auth *** ***', 'as written and decoded');
});

test('a database address without a password is not registered', async (t) => {
  stubMongo(t);
  config({ database: 'mongodb' });
  process.env.MONGO_URI = 'mongodb://ctx-nopass.example.com:27017';
  process.env.MONGO_DB = 'n8c';
  await ctxOf();
  assert.equal(maskSecrets('mongodb://ctx-nopass.example.com:27017'), 'mongodb://ctx-nopass.example.com:27017');
});

test('a password in N8N_BASE is registered too, even one that is not valid percent-encoding', async () => {
  config({});
  process.env.N8N_BASE = 'https://admin:ctx-base%zzpass@n8n.example.com';
  await ctxOf();
  assert.equal(maskSecrets('ctx-base%zzpass'), '***');
});

test('the database address is registered before the store connects, so a connection error is masked', async (t) => {
  let seen: string | undefined;
  t.mock.method(MongoClient.prototype, 'connect', async function () { seen = maskSecrets('failed for ctx-early-pass'); throw new Error('no server'); });
  config({ database: 'mongodb' });
  process.env.MONGO_URI = 'mongodb://u:ctx-early-pass@db.example.com';
  process.env.MONGO_DB = 'n8c';
  await assert.rejects(buildContext(cwd, 'workflow'), /no server/);
  assert.equal(seen, 'failed for ***');
});

test('an address with a user name only is registered, with everything before the @', async () => {
  config({});
  process.env.N8N_BASE = 'https://ctx-user-token-77@n8n.example.com';
  await ctxOf();
  assert.equal(maskSecrets('GET https://ctx-user-token-77@n8n.example.com/api/v1/x'), 'GET ***/api/v1/x');
  assert.equal(maskSecrets('as user ctx-user-token-77'), 'as user ***');
});

test('an address whose password holds an unencoded /, # or ? is registered whole, and up to its last @', async (t) => {
  stubMongo(t);
  config({ database: 'mongodb' });
  process.env.MONGO_URI = 'mongodb://n8c:ctx/pa#ss?wd@db.example.com:27017/admin';
  process.env.MONGO_DB = 'n8c';
  // The driver refuses such an address; it was registered before, so its error is masked.
  await assert.rejects(buildContext(cwd, 'workflow'), /Password contains unescaped characters/);
  assert.equal(maskSecrets('mongodb://n8c:ctx/pa#ss?wd@db.example.com:27017/admin'), '***');
  assert.equal(maskSecrets('connecting to mongodb://n8c:ctx/pa#ss?wd failed'), 'connecting to *** failed');
  assert.equal(maskSecrets('password ctx/pa#ss?wd'), 'password ***');
});

test('-e checks the shell-only variables of the configured database', async (t) => {
  stubMongo(t);
  emptyShell();
  envFile('.env.prod', 'MONGO_URI=mongodb://prod.example.com\n');
  process.env.MONGO_DB = 'staging_db';
  config({ database: 'mongodb' });
  await assert.rejects(buildContext(cwd, 'workflow', 'prod'), /MONGO_DB is set in the shell but not in \.env\.prod/);
  delete process.env.MONGO_DB;
  process.env.MONGO_URI = 'mongodb://staging.example.com';
  envFile('.env.prod', `SQLITE_PATH=${join(cwd, 'p.sqlite')}\n`);
  config({});
  await ctxOf('prod'); // sqlite: MONGO_URI is not read
});

// --- n8c.config.json: only a missing file is ignored ---------------------------------

test('a config file that is not valid JSON is an error naming it, not an empty config', async () => {
  writeFileSync(join(cwd, 'n8c.config.json'), '{ "environments": { "prod": { "n8nVersion": "2" } }, }');
  await assert.rejects(buildContext(cwd, 'workflow'), /n8c\.config\.json is not valid JSON/);
});

test('a config parse error never quotes the file, even where Node\'s message would', async () => {
  for (const text of ['', 'not-json-quoted-a7c3']) {
    writeFileSync(join(cwd, 'n8c.config.json'), text);
    await assert.rejects(buildContext(cwd, 'workflow'), (e: any) => {
      assert.match(e.message, /^n8c\.config\.json is not valid JSON: fix the file/);
      assert.ok(!e.message.includes('a7c3'), e.message);
      return true;
    });
  }
});

test('a config file that does not hold an object is an error', async () => {
  for (const text of ['[]', 'null', '"x"', '3']) {
    writeFileSync(join(cwd, 'n8c.config.json'), text);
    await assert.rejects(buildContext(cwd, 'workflow'), /n8c\.config\.json must hold a JSON object/);
  }
});

test('a config file that cannot be read is an error naming it', async () => {
  mkdirSync(join(cwd, 'n8c.config.json'));
  await assert.rejects(buildContext(cwd, 'workflow'), /cannot read n8c\.config\.json \(EISDIR\)/);
});

// --- names set only in the shell, for a later check of tree files ---------------------

test('ctx.shellOnly names the shell-only variables under an explicit -e, and is absent otherwise', async () => {
  config({});
  emptyShell();
  process.env.CTX_SHELL_NAME = 'v';
  envFile('.env.staging', `SQLITE_PATH=${join(cwd, 's.sqlite')}\nCTX_FILE_NAME=w\n`);
  const strict = (await ctxOf('staging')).ctx.shellOnly!;
  assert.ok(strict.has('CTX_SHELL_NAME'));
  assert.ok(!strict.has('CTX_FILE_NAME') && !strict.has('SQLITE_PATH'));
  process.env.SQLITE_PATH = join(cwd, 's.sqlite');
  assert.equal((await ctxOf('staging', { allowShellEnv: true })).ctx.shellOnly, undefined);
  assert.equal((await ctxOf()).ctx.shellOnly, undefined);
});

test('under -e, a tree file reading a variable that is empty in the shell and absent from the file fails', async () => {
  config({});
  emptyShell();
  process.env.CTX_EMPTY_IN_SHELL = '';
  envFile('.env.staging', `SQLITE_PATH=${join(cwd, 's.sqlite')}\n`);
  const { ctx } = await ctxOf('staging');
  assert.throws(() => ctx.files!.vars.optional('CTX_EMPTY_IN_SHELL'), /CTX_EMPTY_IN_SHELL is set in the shell but not in \.env\.staging/);
});

// --- both readings of an address ------------------------------------------------------
// A URL parser ends the user part at the last @ before the path; an unencoded / # or ?
// in a password moves that point. Both readings are registered, since either may be
// the one an error repeats.

test('a password stays masked on its own when the path or query also holds an @', async (t) => {
  stubMongo(t);
  config({ database: 'mongodb' });
  process.env.MONGO_URI = 'mongodb://n8c:ctx-pw-q1@db.example.com:27017/admin?appName=team@ops';
  process.env.MONGO_DB = 'n8c';
  await buildContext(cwd, 'workflow').catch((e) => assert.doesNotMatch(String(e), /ctx-pw-q1/));
  assert.equal(maskSecrets('Authentication failed for ctx-pw-q1'), 'Authentication failed for ***');
  assert.equal(maskSecrets('connecting to mongodb://n8c:ctx-pw-q1@db.example.com'), 'connecting to ***@db.example.com');
  assert.equal(maskSecrets('mongodb://n8c:ctx-pw-q1@db.example.com:27017/admin?appName=team@ops'), '***');
});

test('both readings hold for an address with spaces or a line end around it', async () => {
  config({});
  process.env.N8N_BASE = '  https://admin:ctx-pw-t2@n8n.example.com/?team=a@b \r\n';
  await ctxOf();
  assert.equal(maskSecrets('user admin, password ctx-pw-t2'), 'user admin, password ***');
  assert.equal(maskSecrets('GET https://admin:ctx-pw-t2@n8n.example.com/?team=a@b'), 'GET ***');
  assert.equal(maskSecrets('GET https://admin:ctx-pw-t2@n8n.example.com/api'), 'GET ***@n8n.example.com/api');
});

test('a config file that starts with a byte-order mark is read', async () => {
  writeFileSync(join(cwd, 'n8c.config.json'), '\uFEFF{ "defaultEnv": "ctx-bom" }');
  const { env } = await buildContext(cwd, 'workflow');
  assert.equal(env, 'ctx-bom');
});
