import { registerSecret } from './mask.ts';

// What a tree file is evaluated with: the environment's name and its variables.
// Values read here are registered as secrets, so they are masked in every error
// and --debug line: n8c cannot tell a token from a region name, so it treats each
// as a secret.
export interface Vars { require(name: string): string; optional(name: string): string | undefined; }
export interface FileContext { env: string; vars: Vars; }

// `values`: this environment's variables. `where`: the env file they belong in,
// named in every error. `shellOnly`: names set only in the shell when the shell does
// not count (an explicit -e without --allow-shell-env). Reading one is an error:
// a silent fallback could use another environment's value, and a silent undefined
// would hide that the shell holds one.
export function createVars(values: Record<string, string | undefined>, where: string, shellOnly: ReadonlySet<string> = new Set()): Vars {
  const read = (name: string): string | undefined => {
    if (shellOnly.has(name)) {
      throw new Error(`variable ${name} is set in the shell but not in ${where}: add it to ${where}, or pass --allow-shell-env to take it from the shell`);
    }
    const value = values[name];
    registerSecret(value);
    return value === '' ? undefined : value;
  };
  return {
    require(name) {
      const value = read(name);
      if (value === undefined) throw new Error(`variable ${name} is ${values[name] === '' ? 'empty' : 'not set'} in ${where}: set it there`);
      return value;
    },
    optional: read,
  };
}
