import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function resolveEnvName(argv: string[], config: { defaultEnv?: string }): string {
  const flag = argv.find((a) => a.startsWith('--env='));
  if (flag) return flag.slice('--env='.length);
  return config.defaultEnv ?? 'default';
}

export function listEnvs(files: string[]): string[] {
  const names: string[] = [];
  for (const f of files) {
    if (f === '.env') names.push('default');
    else if (f.startsWith('.env.')) names.push(f.slice('.env.'.length));
  }
  return names;
}

export function envFileName(name: string): string {
  return name === 'default' ? '.env' : `.env.${name}`;
}

// The env file's variables, or undefined when there is no such file. Any other
// failure is an error: an unreadable file is not an empty one, and reading it as
// empty would quietly drop this environment's settings. Only the file's name and
// the error code are printed: the full path would show the user's folders.
//
// The name must match the folder listing exactly. On macOS and Windows `.env.PROD`
// opens `.env.prod`, yet PROD is another environment to n8c, with its own n8n IDs
// and state: an apply would create everything a second time.
function readEnvFile(dir: string, file: string): Record<string, string> | undefined {
  let names: string[];
  try { names = readdirSync(dir); }
  catch (e: any) { throw new Error(`cannot list the project folder (${e.code}) to find ${file}`); }
  if (!names.includes(file)) {
    const near = names.filter((n) => n.toLowerCase() === file.toLowerCase());
    if (near.length) {
      throw new Error(`${file} not found, but ${near.join(' and ')} is: environment names are case-sensitive, and n8c would count this as another environment, with its own n8n IDs. Use the name that matches the file exactly.`);
    }
    return undefined;
  }
  try { return parseDotenv(readFileSync(join(dir, file), 'utf8')); }
  catch (e: any) { throw new Error(`cannot read ${file} (${e.code}): check that it is a readable file in the project folder`); }
}

export function loadEnv(dir: string, name: string): Record<string, string> {
  return readEnvFile(dir, envFileName(name)) ?? {};
}

// The variables that decide which n8n and which database a command touches: n8n's,
// and those of the database in use (another backend's are not read at all).
const N8N_VARIABLES = ['N8N_BASE', 'N8N_API_KEY', 'N8C_CREDENTIAL_ENCRYPTION_KEY'];
const DATABASE_VARIABLES: Record<string, string[]> = { mongodb: ['MONGO_URI', 'MONGO_DB'], sqlite: ['SQLITE_PATH'] };

export interface EnvChoice {
  name: string;
  explicit: boolean;      // chosen with -e
  allowShellEnv: boolean; // --allow-shell-env
  database?: string;      // config `database`; sqlite when absent
}
export interface LoadedEnv {
  file: string;                               // the env file's name, e.g. .env.staging
  fileValues: Record<string, string>;         // what it holds ({} when it is allowed to be missing)
  values: Record<string, string | undefined>; // what n8c reads: its own settings and `vars`
  shellOnly: ReadonlySet<string>;             // set in the shell only, when the shell does not count
}

// An explicit -e is strict: the env file must exist and is the only source. A shell
// variable that disagrees with it, or an n8c connection variable the file does not
// set, is an error, so a production command can never quietly run on a value left
// over in the shell from staging. Every problem is listed at once, by name and
// place, never with a value. --allow-shell-env (meant for CI, where variables come
// from the shell) lifts all of this: the file may be missing and the shell wins.
// Without -e nothing changes: a missing file is fine and the shell wins.
export function readEnv(dir: string, choice: EnvChoice, shell: Record<string, string | undefined> = process.env): LoadedEnv {
  const file = envFileName(choice.name);
  const found = readEnvFile(dir, file);
  if (!choice.explicit || choice.allowShellEnv) {
    return { file, fileValues: found ?? {}, values: { ...found, ...shell }, shellOnly: new Set() };
  }
  if (!found) {
    throw new Error(`-e ${choice.name}: env file ${file} not found in the project folder. Create it, or pass --allow-shell-env to take every variable from the shell (meant for CI).`);
  }
  const problems: string[] = [];
  for (const [k, v] of Object.entries(found)) {
    if (shell[k] !== undefined && shell[k] !== v) problems.push(`${k} is set in the shell and in ${file}, with different values`);
  }
  // An empty shell variable sets nothing: n8c reads an empty value as unset.
  const database = choice.database ?? 'sqlite';
  for (const k of [...N8N_VARIABLES, ...(Object.hasOwn(DATABASE_VARIABLES, database) ? DATABASE_VARIABLES[database] : [])]) {
    if (shell[k] && !Object.hasOwn(found, k)) problems.push(`${k} is set in the shell but not in ${file}`);
  }
  if (problems.length) {
    throw new Error(`-e ${choice.name}: n8c will not choose between the shell and ${file}:\n`
      + problems.map((p) => `  ${p}\n`).join('')
      + `Unset ${problems.length === 1 ? 'it' : 'them'} in the shell or set the same ${problems.length === 1 ? 'value' : 'values'} in ${file}, or pass --allow-shell-env to let the shell win (meant for CI).`);
  }
  const shellOnly = new Set(Object.keys(shell).filter((k) => shell[k] && !Object.hasOwn(found, k)));
  return { file, fileValues: found, values: { ...found }, shellOnly };
}
