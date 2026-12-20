import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { buildProgram } from '../../src/cli.ts';
import { envFileName } from '../../src/env.ts';
import { createStore } from '../../src/store/factory.ts';
import type { Store } from '../../src/store/store.ts';
import { fakeN8n, type FakeN8n, type FakeN8nVersion } from './fake-n8n.ts';

// A project folder with two environments, "default" and "prod", each with its own
// SQLite database and its own fake n8n, driven through the CLI in this process. It
// only defines things: importing it does nothing.

export type EnvName = 'default' | 'prod';
const CONNECTION = ['N8N_BASE', 'N8N_API_KEY', 'N8C_CREDENTIAL_ENCRYPTION_KEY', 'MONGO_URI', 'MONGO_DB', 'SQLITE_PATH'];
const SQLITE: Record<EnvName, string> = { default: 'default.sqlite', prod: 'prod.sqlite' };

export interface Workspace {
  dir: string;
  n8n: Record<EnvName, FakeN8n>;
  // Runs n8c and returns what it printed; `fails` returns the error's message instead.
  cli(...args: string[]): Promise<string>;
  fails(...args: string[]): Promise<string>;
  write(file: string, text: string): void;
  read(file: string): string;
  // Every file below `folder`, by path, so two moments can be compared byte for byte.
  files(folder?: string): Record<string, string>;
  // Puts a workflow on an environment's n8n as if it had been made there, and, with a
  // localId, records its ID in that environment's database as an apply would.
  workflow(env: EnvName, id: string, body: any, localId?: string): Promise<any>;
  store<T>(env: EnvName, use: (s: Store) => Promise<T>): Promise<T>;
  // Adds a variable to an environment's env file.
  variable(env: EnvName, name: string, value: string): void;
}

// `versions`: the n8n each environment's fake plays (3.3 when not given).
export async function workspace(t: TestContext, config: Record<string, unknown> = {}, versions: Partial<Record<EnvName, FakeN8nVersion>> = {}): Promise<Workspace> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'n8c-ws-')));
  const before = { cwd: process.cwd(), env: { ...process.env }, exitCode: process.exitCode };
  const restoreEnv = (env: NodeJS.ProcessEnv) => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    for (const [k, v] of Object.entries(env)) if (process.env[k] !== v) process.env[k] = v;
  };
  t.after(() => {
    process.chdir(before.cwd);
    restoreEnv(before.env);
    process.exitCode = before.exitCode;
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  for (const k of CONNECTION) delete process.env[k];

  const n8n: Record<EnvName, FakeN8n> = {
    default: fakeN8n({ base: 'https://def.example.com', version: versions.default ?? '3.3', idPrefix: 'Def' }),
    prod: fakeN8n({ base: 'https://prod.example.com', version: versions.prod ?? '3.3', idPrefix: 'Prod' }),
  };
  t.mock.method(globalThis, 'fetch', (url: string | URL, init?: RequestInit) => {
    const fake = Object.values(n8n).find((f) => String(url).startsWith(f.base + '/'));
    if (!fake) throw new Error(`no fake n8n answers ${url}`);
    return fake.fetch(url, init);
  });
  // What each environment's file holds, so adding a variable never reads a file back.
  const settings: Record<EnvName, string> = { default: '', prod: '' };
  const lines: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => { lines.push(a.join(' ')); });
  t.mock.method(console, 'error', (...a: unknown[]) => { lines.push(a.join(' ')); });

  const w: Workspace = {
    dir, n8n,
    async cli(...args) {
      lines.length = 0;
      // A command publishes its env file in process.env, and the next one may be for
      // another environment, as in another shell.
      const env = { ...process.env };
      try { await buildProgram().parseAsync(['node', 'n8c', ...args]); } finally { restoreEnv(env); }
      return lines.join('\n');
    },
    async fails(...args) {
      try { await w.cli(...args); } catch (e: any) { return String(e.message); }
      throw new Error(`n8c ${args.join(' ')} did not fail:\n${lines.join('\n')}`);
    },
    write(file, text) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); },
    read: (file) => readFileSync(join(dir, file), 'utf8'),
    files(folder = 'n8c') {
      const out: Record<string, string> = {};
      const walk = (rel: string) => {
        for (const name of readdirSync(join(dir, rel)).sort()) {
          const f = `${rel}/${name}`;
          if (statSync(join(dir, f)).isDirectory()) walk(f); else out[f] = readFileSync(join(dir, f), 'utf8');
        }
      };
      walk(folder);
      return out;
    },
    async workflow(env, id, body, localId) {
      const row = {
        id, active: false, activeVersionId: null, isArchived: false, connections: {}, settings: { executionOrder: 'v1' },
        staticData: null, pinData: null, description: null, nodeGroups: [], meta: null,
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', versionId: `v-${id}`, ...structuredClone(body),
      };
      n8n[env].workflows.set(id, row);
      if (localId !== undefined) {
        await w.store(env, async (s) => {
          const defs = await s.getDefinitions(env, 'workflows');
          await s.withTransaction((x) => s.putDefinitions(env, 'workflows', { ...defs, [localId]: id }, x));
        });
      }
      return row;
    },
    async store(env, use) {
      const s = await createStore('sqlite', { SQLITE_PATH: join(dir, SQLITE[env]) } as any, {});
      try { return await use(s); } finally { await s.close(); }
    },
    variable(env, name, value) { settings[env] += `${name}=${value}\n`; w.write(envFileName(env), settings[env]); },
  };

  w.write('n8c.config.json', JSON.stringify({ database: 'sqlite', ...config }, null, 2) + '\n');
  for (const env of ['default', 'prod'] as const) {
    w.variable(env, 'N8N_BASE', n8n[env].base);
    w.variable(env, 'N8N_API_KEY', 'test-key');
    w.variable(env, 'SQLITE_PATH', SQLITE[env]);
    w.variable(env, 'N8C_CREDENTIAL_ENCRYPTION_KEY', 'k'.repeat(32));
    await w.cli(...(env === 'default' ? [] : ['-e', env]), 'init', '--db-only');
  }
  return w;
}

// Nodes and bodies the tests build workflows from.
export const node = (name: string, parameters: any = {}, extra: any = {}) => ({ id: `id-${name}`, name, type: 'n8n-nodes-base.set', typeVersion: 3, position: [0, 0], parameters, ...extra });
export const code = (name: string, jsCode: string) => node(name, { jsCode }, { type: 'n8n-nodes-base.code', typeVersion: 2 });
export const agent = (name: string, systemMessage: string) => node(name, { options: { systemMessage } }, { type: '@n8n/n8n-nodes-langchain.agent', typeVersion: 1 });
// How the n8n editor stores a call: the ID and, next to it, what the list showed for it.
export const call = (name: string, id: string, shown?: string) => node(name, {
  workflowId: { __rl: true, value: id, mode: 'list', ...(shown === undefined ? {} : { cachedResultUrl: `/workflow/${id}`, cachedResultName: shown }) },
}, { type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2 });
