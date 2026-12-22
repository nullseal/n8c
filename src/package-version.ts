import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The version in n8c's package.json. This file sits one folder below the package root both as
// source (src/) and built (dist/), so the same relative path finds it in both.
export function packageVersion(): string {
  try { return JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version; }
  catch { return '0.0.0'; }
}
