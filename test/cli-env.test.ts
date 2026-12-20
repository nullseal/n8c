import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { buildProgram } from '../src/cli.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const CONNECTION = ['N8N_BASE', 'N8N_API_KEY', 'N8C_CREDENTIAL_ENCRYPTION_KEY', 'MONGO_URI', 'MONGO_DB', 'SQLITE_PATH'];

const origCwd = process.cwd();
let envSnapshot: NodeJS.ProcessEnv;
let cwd: string;

beforeEach(() => {
  envSnapshot = { ...process.env };
  cwd = mkdtempSync(join(tmpdir(), 'n8c-cli-env-'));
  process.chdir(cwd);
  for (const k of CONNECTION) delete process.env[k];
});

afterEach(() => {
  process.chdir(origCwd);
  for (const k of Object.keys(process.env)) if (!(k in envSnapshot)) delete process.env[k];
  for (const [k, v] of Object.entries(envSnapshot)) if (process.env[k] !== v) process.env[k] = v;
  rmSync(cwd, { recursive: true, force: true });
  process.exitCode = undefined;
});

async function runCli(args: string[]): Promise<void> {
  await buildProgram().parseAsync(['node', 'n8c', ...args]);
}
function quiet(t: any) {
  const out: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => { out.push(a.join(' ')); });
  t.mock.method(console, 'error', (...a: unknown[]) => { out.push(a.join(' ')); });
  return out;
}
const write = (f: string, text: string) => writeFileSync(join(cwd, f), text);

test('--allow-shell-env is a global flag', () => {
  assert.ok(buildProgram().options.some((o) => o.long === '--allow-shell-env'));
});

test('-e with no env file: plan fails naming the expected file', async () => {
  write('n8c.config.json', '{}');
  await assert.rejects(runCli(['-e', 'staging', 'plan']), /-e staging: env file \.env\.staging not found/);
});

test('--allow-shell-env lets -e run without an env file, before or after the command', async (t) => {
  quiet(t);
  const n8n = await echoingN8n();
  t.after(() => n8n.close());
  write('n8c.config.json', '{}');
  process.env.SQLITE_PATH = join(cwd, 'ci.sqlite');
  process.env.N8N_BASE = `http://127.0.0.1:${n8n.port}`;
  process.env.N8N_API_KEY = 'k';
  await runCli(['-e', 'ci', '--allow-shell-env', 'init']);
  await runCli(['-e', 'ci', '--allow-shell-env', 'plan']);
  await runCli(['plan', '-e', 'ci', '--allow-shell-env']);
  assert.ok(existsSync(join(cwd, '.states', 'n8c.state.ci.json')));
});

test('-e: a shell variable that disagrees with the env file stops plan, naming it, never its values', async () => {
  write('n8c.config.json', '{}');
  write('.env.staging', 'SQLITE_PATH=staging-file.sqlite\n');
  process.env.SQLITE_PATH = 'shell-file.sqlite';
  await assert.rejects(runCli(['-e', 'staging', 'plan']), (e: any) => {
    assert.match(e.message, /SQLITE_PATH is set in the shell and in \.env\.staging/);
    assert.ok(!e.message.includes('staging-file') && !e.message.includes('shell-file'), e.message);
    return true;
  });
  assert.ok(!existsSync(join(cwd, 'staging-file.sqlite')) && !existsSync(join(cwd, 'shell-file.sqlite')), 'no database was opened');
});

test('-e: plan uses the env file\'s database and n8n', async (t) => {
  quiet(t);
  const n8n = await echoingN8n();
  t.after(() => n8n.close());
  write('n8c.config.json', '{}');
  write('.env.staging', `SQLITE_PATH=staging.sqlite\nN8N_BASE=http://127.0.0.1:${n8n.port}\nN8N_API_KEY=k\n`);
  await runCli(['-e', 'staging', 'init']);
  await runCli(['-e', 'staging', 'plan']);
  assert.ok(existsSync(join(cwd, '.states', 'n8c.state.staging.json')));
  assert.ok(existsSync(join(cwd, 'staging.sqlite')));
});

// --- init follows the same rule ---------------------------------------------------

test('init -e with no env file fails at the database step, after writing the scaffold', async (t) => {
  quiet(t);
  await assert.rejects(runCli(['init', '-e', 'staging']), /env file \.env\.staging not found/);
  assert.ok(existsSync(join(cwd, 'n8c.config.json')));
});

test('init -e --project-only reads no env file', async (t) => {
  quiet(t);
  await runCli(['init', '-e', 'staging', '--project-only']);
});

test('init -e --allow-shell-env takes the database from the shell', async (t) => {
  const out = quiet(t);
  process.env.SQLITE_PATH = join(cwd, 'ci.sqlite');
  await runCli(['init', '-e', 'ci', '--allow-shell-env']);
  assert.match(out.join('\n'), /DB indexes reconciled/);
  assert.ok(existsSync(join(cwd, 'ci.sqlite')));
});

test('init -e takes the database from the env file', async (t) => {
  quiet(t);
  write('.env.staging', 'SQLITE_PATH=staging.sqlite\n');
  await runCli(['init', '-e', 'staging']);
  assert.ok(existsSync(join(cwd, 'staging.sqlite')));
});

test('init -e with a conflicting shell variable fails before touching a database', async (t) => {
  quiet(t);
  write('.env.staging', 'SQLITE_PATH=staging.sqlite\n');
  process.env.SQLITE_PATH = join(cwd, 'shell.sqlite');
  await assert.rejects(runCli(['init', '-e', 'staging']), /SQLITE_PATH is set in the shell and in \.env\.staging/);
  assert.ok(!existsSync(join(cwd, 'staging.sqlite')) && !existsSync(join(cwd, 'shell.sqlite')));
});

test('init -e on mongodb without MONGO_URI still skips the database step', async (t) => {
  const out = quiet(t);
  write('n8c.config.json', JSON.stringify({ database: 'mongodb' }));
  write('.env.staging', 'MONGO_DB=n8c\n');
  await runCli(['init', '-e', 'staging']);
  assert.match(out.join('\n'), /DB setup skipped \(no MONGO_URI configured yet\)/);
});

// --- what the terminal shows: the real CLI in a child process ------------------------

// The child gets this process's environment minus n8c's connection variables, so the
// env file is the only source under -e (and c8 still collects its coverage).
function cli(args: string[]): Promise<{ code: number | null; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of CONNECTION) delete env[k];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (c) => { output += c; });
    child.stderr.on('data', (c) => { output += c; });
    child.on('close', (code) => resolve({ code, output }));
  });
}

// A fake n8n that rejects a credential create with a 400 repeating the body it was sent.
async function echoingN8n(): Promise<{ port: number; close: () => Promise<void>; creates: () => number }> {
  let creates = 0;
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/v1/credentials') {
        creates++;
        res.statusCode = 400;
        return res.end(JSON.stringify({ code: 400, message: `request/body/data is invalid: ${raw}` }));
      }
      res.end(JSON.stringify(req.url!.startsWith('/api/v1/credentials/schema/') ? {} : { data: [] }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { port: (srv.address() as any).port, close: () => new Promise((r) => srv.close(() => r())), creates: () => creates };
}

test('a credential create that n8n rejects with the secret in its answer: the secret is printed nowhere, even with --debug', async (t) => {
  const SECRET = 'e2e-cli-secret-9f3kq';
  const n8n = await echoingN8n();
  t.after(() => n8n.close());
  write('n8c.config.json', JSON.stringify({ root: 'n8c', credentials: { encrypted: false } }));
  write('.env.staging', `SQLITE_PATH=staging.sqlite\nN8N_BASE=http://127.0.0.1:${n8n.port}\nN8N_API_KEY=e2e-api-key\nAPI_TOKEN=${SECRET}\n`);
  const created = await cli(['create', 'credential', '--name=Api', '--type=httpHeaderAuth']);
  assert.equal(created.code, 0, created.output);
  assert.equal((await cli(['-e', 'staging', 'init'])).code, 0);
  const [localId] = readdirSync(join(cwd, 'n8c', 'credentials'));
  assert.match(readFileSync(join(cwd, 'n8c', 'credentials', localId, 'apply.ts'), 'utf8'), /process\.env\.API_TOKEN/);

  const { code, output } = await cli(['-e', 'staging', 'apply', '--force', '--debug']);
  assert.equal(n8n.creates(), 1, 'the create reached n8n');
  assert.equal(code, 1, output);
  assert.match(output, /← 400 .*request\/body\/data is invalid/, 'the debug line shows n8n\'s answer');
  assert.match(output, /failed/, 'the failure is reported');
  assert.match(output, /\*\*\*/, 'the secret is masked where n8n repeated it');
  assert.ok(!output.includes(SECRET), output);
  const states = join(cwd, '.states');
  for (const f of readdirSync(states)) assert.ok(!readFileSync(join(states, f), 'utf8').includes(SECRET), `${f} holds no secret`);
});

test('the final error line masks a registered secret', async () => {
  // A tree file that fails with the API key in its message: nothing in n8c masked it
  // before it reached the top.
  write('n8c.config.json', JSON.stringify({ root: 'n8c', credentials: { encrypted: false } }));
  write('.env.staging', 'SQLITE_PATH=staging.sqlite\nN8N_API_KEY=e2e-final-api-key\n');
  const created = await cli(['create', 'credential', '--name=Boom', '--type=httpHeaderAuth']);
  assert.equal(created.code, 0, created.output);
  assert.equal((await cli(['-e', 'staging', 'init'])).code, 0);
  const [localId] = readdirSync(join(cwd, 'n8c', 'credentials'));
  write(join('n8c', 'credentials', localId, 'apply.ts'), 'throw new Error(`refusing key ${process.env.N8N_API_KEY}`);\n');
  const { code, output } = await cli(['-e', 'staging', 'plan']);
  assert.equal(code, 1, output);
  assert.match(output, /refusing key \*\*\*/);
  assert.ok(!output.includes('e2e-final-api-key'), output);
});

test('the real CLI refuses a conflicting -e before doing anything, and prints no value', async () => {
  write('n8c.config.json', '{}');
  write('.env.production', 'SQLITE_PATH=prod-db-file.sqlite\n');
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of CONNECTION) delete env[k];
  env.SQLITE_PATH = 'staging-db-file.sqlite';
  const { code, output } = await new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, '-e', 'production', 'plan'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let o = '';
    child.stdout.on('data', (c) => { o += c; });
    child.stderr.on('data', (c) => { o += c; });
    child.on('close', (c) => resolve({ code: c, output: o }));
  });
  assert.equal(code, 1);
  assert.match(output, /SQLITE_PATH is set in the shell and in \.env\.production/);
  assert.ok(!output.includes('prod-db-file') && !output.includes('staging-db-file'), output);
});

test('init -e checks the shell-only variables of the configured database', async (t) => {
  quiet(t);
  write('n8c.config.json', JSON.stringify({ database: 'mongodb' }));
  write('.env.prod', 'MONGO_URI=mongodb://prod.example.com\n');
  process.env.MONGO_DB = 'staging_db';
  await assert.rejects(runCli(['init', '-e', 'prod']), /MONGO_DB is set in the shell but not in \.env\.prod/);
});

test('init stops on a config file that is not valid JSON, instead of setting up the default database', async (t) => {
  quiet(t);
  write('n8c.config.json', '{ "database": "mongodb", }');
  await assert.rejects(runCli(['init']), /n8c\.config\.json is not valid JSON/);
  assert.ok(!existsSync(join(cwd, 'n8c.sqlite')), 'no sqlite database made in place of the mongodb one the file names');
});

// --- every command that opens the database follows the -e rule ----------------------

// Each command, and what it does on an empty, initialised sqlite database with a fake
// n8n: undefined = succeeds, a pattern = the command's own error, met only after the
// env check passed and the database was opened.
const COMMANDS: { args: string[]; outcome?: RegExp }[] = [
  { args: ['apply', '--force'] },
  { args: ['list'] },
  { args: ['pull', '-y'] },
  { args: ['types'] },
  { args: ['db', 'export', '-o', 'backup.json'], outcome: /backup is only supported for the mongodb store/ },
  { args: ['db', 'import', 'backup.json'], outcome: /backup is only supported for the mongodb store/ },
  { args: ['restore', 'abc123'], outcome: /no generation matching "abc123"/ },
  { args: ['drop', 'abc123'], outcome: /no generation matching "abc123"/ },
];

for (const { args, outcome } of COMMANDS) {
  const name = args.slice(0, args[0] === 'db' ? 2 : 1).join(' ');
  test(`-e on ${name}: stops without the env file or on a disagreeing shell value, and opens only the file's database`, async (t) => {
    quiet(t);
    const n8n = await echoingN8n();
    t.after(() => n8n.close());
    write('n8c.config.json', '{}');
    write('backup.json', '{}');

    await assert.rejects(runCli(['-e', 'staging', ...args]), /-e staging: env file \.env\.staging not found/);

    write('.env.prod', `SQLITE_PATH=prod.sqlite\nN8N_BASE=http://127.0.0.1:${n8n.port}\nN8N_API_KEY=k\n`);
    await runCli(['-e', 'prod', 'init']);
    const run = runCli(['-e', 'prod', ...args]);
    if (outcome) await assert.rejects(run, outcome); else await run;
    // The default database (n8c.sqlite) was never opened: a wrong pick would have
    // created it, and failed on its missing tables.
    assert.ok(!existsSync(join(cwd, 'n8c.sqlite')), 'the default database was opened');

    process.env.SQLITE_PATH = 'staging.sqlite';
    await assert.rejects(runCli(['-e', 'prod', ...args]), /SQLITE_PATH is set in the shell and in \.env\.prod, with different values/);
    assert.ok(!existsSync(join(cwd, 'staging.sqlite')), 'the shell\'s database was opened');
  });
}

// --allow-shell-env reaches every one of them: under -e it is what lets a command run
// without its env file, on the shell's values (CI).
for (const { args, outcome } of COMMANDS) {
  const name = args.slice(0, args[0] === 'db' ? 2 : 1).join(' ');
  test(`--allow-shell-env on ${name}: -e runs without its env file, on the shell's database`, async (t) => {
    quiet(t);
    const n8n = await echoingN8n();
    t.after(() => n8n.close());
    write('n8c.config.json', '{}');
    write('backup.json', '{}');
    process.env.SQLITE_PATH = join(cwd, 'ci.sqlite');
    process.env.N8N_BASE = `http://127.0.0.1:${n8n.port}`;
    process.env.N8N_API_KEY = 'k';

    await assert.rejects(runCli(['-e', 'ci', ...args]), /-e ci: env file \.env\.ci not found/);
    await runCli(['-e', 'ci', '--allow-shell-env', 'init']);
    const run = runCli(['-e', 'ci', '--allow-shell-env', ...args]);
    if (outcome) await assert.rejects(run, outcome); else await run;
    assert.ok(!existsSync(join(cwd, 'n8c.sqlite')), 'the default database was opened');
  });
}
