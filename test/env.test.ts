import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDotenv, resolveEnvName, listEnvs, loadEnv, readEnv } from '../src/env.ts';

test('parseDotenv skips lines without "=" and strips single quotes only when matched', () => {
  const out = parseDotenv("JUSTAKEY\nS='single quoted'\nD=\"open only\nM='mismatched\"\n");
  assert.deepEqual(out, { S: 'single quoted', D: '"open only', M: '\'mismatched"' });
});

test('loadEnv reads the default file, a named env file, and returns {} for a missing one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'n8c-loadenv-'));
  try {
    writeFileSync(join(dir, '.env'), 'A=default\n');
    writeFileSync(join(dir, '.env.staging'), 'A=staging\n');
    assert.deepEqual(loadEnv(dir, 'default'), { A: 'default' });
    assert.deepEqual(loadEnv(dir, 'staging'), { A: 'staging' });
    assert.deepEqual(loadEnv(dir, 'nope'), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('parseDotenv handles comments, blanks and quotes', () => {
  const out = parseDotenv('# c\n\nA=1\nB="two words"\nC=three\n');
  assert.deepEqual(out, { A: '1', B: 'two words', C: 'three' });
});

test('resolveEnvName precedence', () => {
  assert.equal(resolveEnvName(['--env=prod'], { defaultEnv: 'staging' }), 'prod');
  assert.equal(resolveEnvName([], { defaultEnv: 'staging' }), 'staging');
  assert.equal(resolveEnvName([], {}), 'default');
});

test('listEnvs maps filenames to env names', () => {
  assert.deepEqual(listEnvs(['.env', '.env.staging', '.env.production', 'other.txt']).sort(),
    ['default', 'production', 'staging']);
});

// --- choosing the environment: readEnv ---------------------------------------
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'n8c-readenv-'));
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  return dir;
}
const strict = (name: string) => ({ name, explicit: true, allowShellEnv: false });
const loose = (name: string) => ({ name, explicit: false, allowShellEnv: false });
const allowed = (name: string) => ({ name, explicit: true, allowShellEnv: true });

// No message may carry a value, from either place.
function assertNoValues(message: string, values: string[]): void {
  for (const v of values) assert.ok(!message.includes(v), `message must not contain a value: ${message}`);
}

test('-e: a missing env file is an error naming the expected file, not the folder', () => {
  const dir = project({ '.env': 'A=1\n' });
  try {
    assert.throws(() => readEnv(dir, strict('staging'), {}), (e: any) => {
      assert.match(e.message, /\.env\.staging/);
      assert.match(e.message, /--allow-shell-env/);
      assert.ok(!e.message.includes(dir), 'the project folder is not printed');
      return true;
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('-e default expects .env', () => {
  const dir = project({});
  try { assert.throws(() => readEnv(dir, strict('default'), {}), /\.env\b(?!\.)/); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('-e: the file is the source; a shell that agrees is fine', () => {
  const dir = project({ '.env.staging': 'N8N_BASE=https://staging.example.com\nTOKEN=file-token-1\n' });
  try {
    const env = readEnv(dir, strict('staging'), { N8N_BASE: 'https://staging.example.com', PATH: '/bin' });
    assert.equal(env.file, '.env.staging');
    assert.deepEqual(env.fileValues, { N8N_BASE: 'https://staging.example.com', TOKEN: 'file-token-1' });
    assert.deepEqual(env.values, { N8N_BASE: 'https://staging.example.com', TOKEN: 'file-token-1' });
    assert.deepEqual([...env.shellOnly], ['PATH'], 'a shell-only variable is not this environment\'s');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('-e: a variable set in both places with different values is an error naming it and both places, never the values', () => {
  const dir = project({ '.env.production': 'N8N_BASE=https://prod.example.com\n' });
  try {
    assert.throws(() => readEnv(dir, strict('production'), { N8N_BASE: 'https://staging.example.com' }), (e: any) => {
      assert.match(e.message, /N8N_BASE is set in the shell and in \.env\.production, with different values/);
      assert.match(e.message, /--allow-shell-env/);
      assertNoValues(e.message, ['prod.example.com', 'staging.example.com']);
      return true;
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('-e: every conflicting variable is listed in one error', () => {
  const dir = project({ '.env.production': 'N8N_BASE=https://prod.example.com\nN8N_API_KEY=prod-key-123\nMY_TOKEN=prod-token-456\nSAME=same-value\n' });
  try {
    assert.throws(() => readEnv(dir, strict('production'), {
      N8N_BASE: 'https://staging.example.com', N8N_API_KEY: 'staging-key-789', MY_TOKEN: 'staging-token-000', SAME: 'same-value',
    }), (e: any) => {
      for (const n of ['N8N_BASE', 'N8N_API_KEY', 'MY_TOKEN']) assert.match(e.message, new RegExp(`${n} is set in the shell and in \\.env\\.production`));
      assert.doesNotMatch(e.message, /SAME/, 'an agreeing variable is not a conflict');
      assertNoValues(e.message, ['prod.example.com', 'staging.example.com', 'prod-key-123', 'staging-key-789', 'prod-token-456', 'staging-token-000', 'same-value']);
      return true;
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('-e: an empty shell value against a set file value is a conflict too', () => {
  const dir = project({ '.env.staging': 'N8N_API_KEY=file-key-abc\n' });
  try { assert.throws(() => readEnv(dir, strict('staging'), { N8N_API_KEY: '' }), /N8N_API_KEY is set in the shell and in \.env\.staging/); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

// n8c's own connection variables decide which n8n and which database a command
// touches: one left over in the shell from another environment must not be used.
test('-e: an n8c connection variable set only in the shell is an error, listed with the conflicts', () => {
  const dir = project({ '.env.production': 'N8N_API_KEY=prod-key-123\n' });
  try {
    assert.throws(() => readEnv(dir, strict('production'), {
      N8N_BASE: 'https://staging.example.com', SQLITE_PATH: 'staging.sqlite', N8N_API_KEY: 'staging-key-789', MY_TOKEN: 'shell-only-token',
    }), (e: any) => {
      assert.match(e.message, /N8N_BASE is set in the shell but not in \.env\.production/);
      assert.match(e.message, /SQLITE_PATH is set in the shell but not in \.env\.production/);
      assert.match(e.message, /N8N_API_KEY is set in the shell and in \.env\.production, with different values/);
      assert.doesNotMatch(e.message, /MY_TOKEN/, 'other shell-only variables are not read through n8c\'s own settings');
      assertNoValues(e.message, ['staging.example.com', 'staging.sqlite', 'staging-key-789', 'prod-key-123', 'shell-only-token']);
      return true;
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('without -e: a missing env file is fine and the shell wins', () => {
  const dir = project({ '.env': 'A=file-a\nB=file-b\n' });
  try {
    const missing = readEnv(dir, loose('staging'), { A: 'shell-a' });
    assert.equal(missing.file, '.env.staging');
    assert.deepEqual(missing.fileValues, {});
    assert.deepEqual(missing.values, { A: 'shell-a' });
    const present = readEnv(dir, loose('default'), { A: 'shell-a' });
    assert.deepEqual(present.values, { A: 'shell-a', B: 'file-b' });
    assert.deepEqual(present.fileValues, { A: 'file-a', B: 'file-b' });
    assert.equal(present.shellOnly.size, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--allow-shell-env: with -e the file may be missing and the shell wins a conflict', () => {
  const dir = project({ '.env.production': 'N8N_BASE=https://prod.example.com\nONLY_FILE=from-file\n' });
  try {
    const missing = readEnv(dir, allowed('ci'), { N8N_BASE: 'https://ci.example.com' });
    assert.deepEqual(missing.values, { N8N_BASE: 'https://ci.example.com' });
    const both = readEnv(dir, allowed('production'), { N8N_BASE: 'https://ci.example.com', SQLITE_PATH: 'ci.sqlite' });
    assert.deepEqual(both.values, { N8N_BASE: 'https://ci.example.com', ONLY_FILE: 'from-file', SQLITE_PATH: 'ci.sqlite' });
    assert.equal(both.shellOnly.size, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unreadable env file is an error in every mode, never an empty file', () => {
  const dir = project({});
  mkdirSync(join(dir, '.env.staging')); // a folder where the file should be: EISDIR
  try {
    for (const choice of [strict('staging'), loose('staging'), allowed('staging')]) {
      assert.throws(() => readEnv(dir, choice, {}), (e: any) => {
        assert.match(e.message, /cannot read \.env\.staging \(EISDIR\)/);
        assert.ok(!e.message.includes(dir), 'the project folder is not printed');
        return true;
      });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an env file without read permission is an error', { skip: process.getuid?.() === 0 ? 'root can read any file' : false }, () => {
  const dir = project({ '.env': 'A=1\n' });
  chmodSync(join(dir, '.env'), 0o000);
  try { assert.throws(() => readEnv(dir, loose('default'), {}), /cannot read \.env \(EACCES\)/); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('loadEnv still returns {} for a missing file, but throws for an unreadable one', () => {
  const dir = project({});
  mkdirSync(join(dir, '.env'));
  try {
    assert.deepEqual(loadEnv(dir, 'nope'), {});
    assert.throws(() => loadEnv(dir, 'default'), /cannot read \.env \(EISDIR\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('-e: a shell variable named like an Object.prototype key is still shell-only', () => {
  const dir = project({ '.env.staging': 'A=1\n' });
  try {
    const env = readEnv(dir, strict('staging'), { toString: 'shell-value', constructor: 'shell-value' });
    assert.deepEqual([...env.shellOnly].sort(), ['constructor', 'toString']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- the env file's name must match exactly ------------------------------------------
// On macOS and Windows `.env.PROD` opens `.env.prod`, yet PROD is another environment
// to n8c, with its own n8n IDs: an apply would create everything a second time.

test('an env file whose name differs only in case is an error naming the file that exists, in every mode', () => {
  const dir = project({ '.env.prod': 'A=1\n' });
  try {
    for (const choice of [strict('PROD'), loose('PROD'), allowed('PROD')]) {
      assert.throws(() => readEnv(dir, choice, {}), (e: any) => {
        assert.match(e.message, /reads \.env\.PROD, but the project folder has \.env\.prod: environment names are case-sensitive/);
        assert.match(e.message, /Rename \.env\.prod to \.env\.PROD\./);
        assert.doesNotMatch(e.message, /[Uu]se the name/, 'never suggest renaming the environment: n8c would create everything again');
        return true;
      });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the exact name is read even when a name differing in case also exists', (t) => {
  const dir = project({ '.env.prod': 'A=lower\n' });
  try {
    // Found by trying: where the file system ignores case (macOS, Windows), the two
    // names are one file and this case cannot arise.
    if (existsSync(join(dir, '.env.PROD'))) { t.skip('this file system ignores case'); return; }
    writeFileSync(join(dir, '.env.PROD'), 'A=upper\n');
    assert.deepEqual(readEnv(dir, strict('prod'), {}).values, { A: 'lower' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the default env file must be named .env exactly', () => {
  const dir = project({ '.ENV': 'A=1\n' });
  try { assert.throws(() => readEnv(dir, loose('default'), {}), /^Error: the default environment reads \.env, but the project folder has \.ENV: .*Rename \.ENV to \.env\./s); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the message names where the environment came from: -e, or defaultEnv in n8c.config.json', () => {
  const dir = project({ '.env.Prod': 'A=1\n' });
  try {
    assert.throws(() => readEnv(dir, strict('prod'), {}), /^Error: -e prod reads \.env\.prod, but the project folder has \.env\.Prod: /);
    // A defaultEnv that differs from its file only in case: the file is what to rename,
    // since the environment's name is what its n8n IDs are kept under.
    assert.throws(() => readEnv(dir, loose('prod'), {}), (e: any) => {
      assert.match(e.message, /^defaultEnv "prod" in n8c\.config\.json reads \.env\.prod, but the project folder has \.env\.Prod: /);
      assert.match(e.message, /Rename \.env\.Prod to \.env\.prod\. n8c keeps n8n IDs and state per environment name/);
      return true;
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('with two files differing from the name only in case, the message names both', (t) => {
  const dir = project({ '.env.Prod': 'A=1\n' });
  try {
    if (existsSync(join(dir, '.env.PROD'))) { t.skip('this file system ignores case'); return; }
    writeFileSync(join(dir, '.env.PROD'), 'A=2\n');
    assert.throws(() => readEnv(dir, strict('prod'), {}),
      /has \.env\.P(rod|ROD) and \.env\.P(rod|ROD): environment names are case-sensitive\. Rename the one meant for it to \.env\.prod\./);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- names in another Unicode form ---------------------------------------------------
// "café" can be written as one code point (NFC) or as "e" plus an accent (NFD); macOS
// has stored file names in NFD, while a typed name or a JSON config is usually NFC.

test('an environment name finds its file when the two use different Unicode forms', () => {
  const nfc = 'caf\u00e9', nfd = 'cafe\u0301';
  for (const [fileName, envName] of [[nfd, nfc], [nfc, nfd]]) {
    const dir = project({ [`.env.${fileName}`]: 'A=accented\n' });
    try {
      assert.deepEqual(readEnv(dir, strict(envName), {}).values, { A: 'accented' });
      assert.deepEqual(readEnv(dir, loose(envName), {}).fileValues, { A: 'accented' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a name in another Unicode form that also differs in case is the case error', () => {
  const dir = project({ '.env.CAFE\u0301': 'A=1\n' });
  try { assert.throws(() => readEnv(dir, strict('caf\u00e9'), {}), /but the project folder has \.env\.CAFE\u0301: environment names are case-sensitive/); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a project folder that cannot be listed is an error', { skip: process.getuid?.() === 0 ? 'root can list any folder' : false }, () => {
  const dir = project({ '.env': 'A=1\n' });
  chmodSync(dir, 0o300); // enter and write, but not list
  try { assert.throws(() => readEnv(dir, loose('default'), {}), /cannot list the project folder \(EACCES\)/); }
  finally { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); }
});

// --- shell-only connection variables: only the database in use, never empty ones ---

test('-e on mongodb: MONGO_URI and MONGO_DB set only in the shell are errors, SQLITE_PATH is not', () => {
  const dir = project({ '.env.prod': 'N8N_BASE=https://prod.example.com\n' });
  try {
    assert.throws(() => readEnv(dir, { ...strict('prod'), database: 'mongodb' }, { MONGO_URI: 'mongodb://staging.example.com', MONGO_DB: 'staging_db', SQLITE_PATH: 'x.sqlite' }), (e: any) => {
      assert.match(e.message, /MONGO_URI is set in the shell but not in \.env\.prod/);
      assert.match(e.message, /MONGO_DB is set in the shell but not in \.env\.prod/);
      assert.doesNotMatch(e.message, /SQLITE_PATH/);
      return true;
    });
    readEnv(dir, { ...strict('prod'), database: 'mongodb' }, { SQLITE_PATH: 'x.sqlite' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('-e on sqlite: MONGO_URI set only in the shell is not an error', () => {
  const dir = project({ '.env.prod': 'N8N_BASE=https://prod.example.com\n' });
  try {
    readEnv(dir, { ...strict('prod'), database: 'sqlite' }, { MONGO_URI: 'mongodb://staging.example.com', MONGO_DB: 'staging_db' });
    readEnv(dir, strict('prod'), { MONGO_URI: 'mongodb://staging.example.com' }); // sqlite is the default
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('-e: the encryption key set only in the shell is an error', () => {
  const dir = project({ '.env.prod': 'N8N_BASE=https://prod.example.com\n' });
  try {
    assert.throws(() => readEnv(dir, strict('prod'), { N8C_CREDENTIAL_ENCRYPTION_KEY: 'staging-key-123' }),
      /N8C_CREDENTIAL_ENCRYPTION_KEY is set in the shell but not in \.env\.prod/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('-e: an empty connection variable in the shell is no error, but it is shell-only, like any empty one', () => {
  const dir = project({ '.env.prod': 'N8N_BASE=https://prod.example.com\n' });
  try {
    const env = readEnv(dir, strict('prod'), { N8N_API_KEY: '', SQLITE_PATH: '', OTHER_EMPTY: '', N8N_BASE: 'https://prod.example.com' });
    // A tree file reading one of these under -e prod must fail, not get an empty value.
    assert.deepEqual([...env.shellOnly].sort(), ['N8N_API_KEY', 'OTHER_EMPTY', 'SQLITE_PATH']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('-e with a database n8c does not know checks only n8n\'s variables, whatever its name', () => {
  const dir = project({ '.env.prod': 'N8N_BASE=https://prod.example.com\n' });
  try {
    for (const database of ['postgres', 'toString']) readEnv(dir, { ...strict('prod'), database }, { SQLITE_PATH: 'x.sqlite', MONGO_URI: 'mongodb://x' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
