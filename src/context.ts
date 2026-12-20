import { readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { createHash } from 'node:crypto';
import { createStore } from './store/factory.ts';
import { createN8nClient, resolveN8nVersion, type N8nVersion } from './n8n/index.ts';
import { readEnv } from './env.ts';
import { createVars } from './vars.ts';
import { registerSecret } from './mask.ts';
import { entityByKind } from './entities/index.ts';
import type { EntityContext } from './entities/types.ts';

// The settings an `environments.<name>` entry may override. Everything else in
// n8c.config.json is the same for every environment.
const ENV_SETTINGS = ['n8nVersion', 'n8nProjectId'];

// Every entry is validated whichever environment is active: a typo in prod's entry
// fails a staging run too, instead of waiting for the next production deploy.
function envSettings(config: any, env: string): { n8nVersion: N8nVersion; n8nProjectId?: string } {
  // Validated unconditionally: a bad n8nVersion fails every command that builds a project context, even DB-only ones.
  const n8nVersion = resolveN8nVersion(config.n8nVersion);
  const envs = config.environments;
  if (envs === undefined) return { n8nVersion, n8nProjectId: config.n8nProjectId || undefined };
  const isObject = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(envs)) throw new Error('n8c.config.json: "environments" must be an object of environment name → { n8nVersion, n8nProjectId }');
  for (const [name, entry] of Object.entries<any>(envs)) {
    const where = `n8c.config.json: environments.${name}`;
    if (!isObject(entry)) throw new Error(`${where} must be an object with n8nVersion and/or n8nProjectId`);
    for (const k of Object.keys(entry)) {
      if (!ENV_SETTINGS.includes(k)) throw new Error(`${where}.${k} is not a per-environment setting (only n8nVersion and n8nProjectId are): move it to the top level`);
    }
    if ('n8nVersion' in entry) {
      try { resolveN8nVersion(entry.n8nVersion); } catch (e: any) { throw new Error(`${where}.n8nVersion: ${e.message}`); }
    }
    if ('n8nProjectId' in entry && typeof entry.n8nProjectId !== 'string') {
      throw new Error(`${where}.n8nProjectId must be a string: the n8n project ID, or "" for the API key's default project`);
    }
  }
  // hasOwn: an environment named like an Object.prototype key is not an entry.
  const own = Object.hasOwn(envs, env) ? envs[env] : {};
  return {
    n8nVersion: 'n8nVersion' in own ? resolveN8nVersion(own.n8nVersion) : n8nVersion,
    // "" overrides a top-level project with the API key's default one.
    n8nProjectId: ('n8nProjectId' in own ? own.n8nProjectId : config.n8nProjectId) || undefined,
  };
}

// An address with a user part (scheme://user[:password]@…) is a secret as a whole,
// and so are its pieces: everything before the @ that ends the user part, the user
// part, and the password as written and decoded. Any of them may turn up in an error.
// Where the user part ends has two readings, and both are registered: a URL parser's,
// the last @ before the path, query or fragment (so an @ in `?appName=team@ops` is
// not taken for it); and the last @ of all, which finds whole a password holding an
// unencoded /, # or ?, which a parser would take for the start of a path or query.
function registerAddress(address: string | undefined): void {
  const scheme = address?.indexOf('://') ?? -1;
  if (scheme === -1) return;
  const start = scheme + 3;
  const path = /[/?#]/.exec(address!.slice(start));
  const hostEnd = path ? start + path.index : address!.length;
  const ats = new Set([address!.lastIndexOf('@', hostEnd - 1), address!.lastIndexOf('@')]);
  for (const at of ats) {
    if (at < start) continue;
    const userPart = address!.slice(start, at);
    const colon = userPart.indexOf(':');
    const password = colon === -1 ? '' : userPart.slice(colon + 1);
    registerSecret([address, address!.slice(0, at), userPart, password]);
    try { registerSecret(decodeURIComponent(password)); } catch { /* not percent-encoded: registered as written */ }
  }
}

// Registered before anything connects, so even a connection error is masked.
export function registerConnectionSecrets(vars: Record<string, string | undefined>): void {
  registerSecret(vars.N8N_API_KEY);
  registerSecret(vars.N8C_CREDENTIAL_ENCRYPTION_KEY);
  registerAddress(vars.MONGO_URI);
  registerAddress(vars.N8N_BASE);
}

// N8N_BASE's host and port: what a state file or a message may show of the server.
// None when an @ follows the host part: an unencoded / or \\ in a password ends the
// host part early, and what the parser then took for the host is part of the password.
function hostOf(base: string | undefined): string | undefined {
  if (!base) return undefined;
  try {
    const url = new URL(base);
    if ((url.pathname + url.search + url.hash).includes('@')) return undefined;
    return url.host || undefined;
  } catch { return undefined; }
}

// A short sha256 that lets a state file recognise its database without revealing
// where it is. A Mongo address loses its credentials (a rotated password is the
// same database), path and options; hosts are case-insensitive.
function databaseIdOf(database: string, vars: Record<string, string | undefined>, sqliteFile: string | undefined): string {
  const [address, name] = database === 'mongodb'
    ? [String(vars.MONGO_URI).replace(/^([^:/?#]*:\/\/)(?:[^@/?#]*@)?([^/?#]*).*$/s, '$1$2').toLowerCase(), vars.MONGO_DB]
    // The same file createStore opens (see store/factory.ts), written one way.
    : [normalize(vars.SQLITE_PATH || sqliteFile || 'n8c.sqlite'), ''];
  return createHash('sha256').update(JSON.stringify([database, address, name])).digest('hex').slice(0, 16);
}

// n8c.config.json is optional (a fresh folder has none until `n8c init` writes it),
// so a missing file reads as undefined. A file that exists but cannot be used is an
// error: reading it as {} would quietly fall back to the defaults (sqlite, the
// "default" env) and act on another database than the one the file names.
export function readConfig(cwd: string): Record<string, any> | undefined {
  let text: string;
  try {
    // Without a byte-order mark: some Windows editors put one at the start.
    text = readFileSync(join(cwd, 'n8c.config.json'), 'utf8').replace(/^\uFEFF/, '');
  } catch (e: any) {
    if (e?.code === 'ENOENT') return undefined;
    throw new Error(`cannot read n8c.config.json (${e?.code}): check that it is a readable file in the project folder`);
  }
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch (e: any) {
    // Only the position: some of Node's parse messages quote the text around it.
    const at = /\(line \d+ column \d+\)/.exec(String(e?.message))?.[0];
    throw new Error(`n8c.config.json is not valid JSON${at ? ' ' + at : ''}: fix the file, or move it away and run n8c init to write a new one`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('n8c.config.json must hold a JSON object, such as {"database": "sqlite"}');
  }
  return config as Record<string, any>;
}

// Active env = explicit --env flag > config.defaultEnv > "default". An explicit
// flag makes the env file strict (see readEnv); `allowShellEnv` relaxes that for CI.
// `missingDatabase`: for a command that only reads the database, the error to give
// when there is none yet, instead of making an empty one (SQLite).
export async function buildContext(cwd: string, kind: string, envFlag?: string, opts: { allowShellEnv?: boolean; missingDatabase?: string } = {}) {
  const config: any = readConfig(cwd) ?? {};
  const defaultEnv = config.defaultEnv ?? 'default';
  const env = envFlag ?? defaultEnv;
  const settings = envSettings(config, env);
  const database = config.database ?? 'sqlite';
  const strict = envFlag !== undefined && !opts.allowShellEnv;
  const loaded = readEnv(cwd, { name: env, explicit: envFlag !== undefined, allowShellEnv: !!opts.allowShellEnv, database });
  // Publish .env values into process.env BEFORE any entity file is read. A
  // credential's apply.ts references its secret as `process.env.MY_TOKEN`, which is
  // evaluated when that module is imported — without this the value is `undefined`
  // and the secret silently vanishes (`data: {}`), so the change is invisible to
  // `plan` and an apply could push an empty secret. A real shell variable always
  // wins; under an explicit -e readEnv has already refused one that disagrees.
  for (const [k, v] of Object.entries(loaded.fileValues)) if (process.env[k] === undefined) process.env[k] = v;
  const vars = loaded.values;
  registerConnectionSecrets(vars);
  const root = join(cwd, config.root ?? 'n8c');
  const desc = entityByKind[kind];
  const store = await createStore(database, vars, { collectionPrefix: config.collectionPrefix, collections: config.collections, sqlite: config.sqlite }, { missing: opts.missingDatabase });
  const n8n = vars.N8N_BASE ? createN8nClient(settings.n8nVersion, vars.N8N_BASE, vars.N8N_API_KEY ?? '', undefined, settings.n8nProjectId) : undefined;
  const ctx: EntityContext = {
    env,
    encrypted: config.credentials?.encrypted !== false,
    encryptionKey: vars.N8C_CREDENTIAL_ENCRYPTION_KEY,
    n8n,
    getDefinitions: (k: string) => store.getDefinitions(env, k),
    promptContentsEnabled: store.capabilities.promptContents,
    files: { env, vars: createVars(vars, loaded.file, loaded.shellOnly) },
    projectDir: cwd,
    isDefaultEnv: env === defaultEnv,
    shellOnly: strict ? loaded.shellOnly : undefined,
    n8nHost: hostOf(vars.N8N_BASE),
    databaseId: databaseIdOf(database, vars, config.sqlite?.file),
  };
  return { ctx, store, desc, root, env };
}
