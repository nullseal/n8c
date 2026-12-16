// Secret masking for everything n8c prints about a failure: n8n error text, --debug
// output and the final error line.
//
// n8n repeats what it was sent in some error messages (a rejected credential's
// field, a body it could not parse), so key-based redaction alone is not enough:
// the VALUES are registered here as n8c reads them and replaced wherever they show
// up. A value is caught as written, JSON-escaped (once and twice, for a JSON body
// quoted inside an error message) and URL-encoded (a password inside an address).

// Shorter strings are too common to mask without wrecking the text around them.
const MIN_LENGTH = 4;
const MASK = '***';

const secrets = new Set<string>();
let pattern: RegExp | undefined; // rebuilt lazily after a registration

// A string, or every string inside an object or array (any depth). Other leaves are
// not secrets on their own: masking every "5432" or "true" would only hide context.
export function registerSecret(value: unknown): void {
  walk(value, new WeakSet());
}

function walk(value: unknown, seen: WeakSet<object>): void {
  if (typeof value === 'string') {
    if (value.length >= MIN_LENGTH && !secrets.has(value)) { secrets.add(value); pattern = undefined; }
    return;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  for (const v of Object.values(value)) walk(v, seen);
}

const jsonEscaped = (s: string) => JSON.stringify(s).slice(1, -1);
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function forms(s: string): string[] {
  const once = jsonEscaped(s);
  return [s, once, jsonEscaped(once), encodeURIComponent(s)];
}

// Every form of every secret in one alternation, longest first: at each position the
// longest match wins, so a secret that contains another is masked whole, and text
// already replaced is never matched again.
function currentPattern(): RegExp | undefined {
  if (!pattern && secrets.size) {
    const all = [...new Set([...secrets].flatMap(forms))].sort((a, b) => b.length - a.length);
    pattern = new RegExp(all.map(escapeRegExp).join('|'), 'g');
  }
  return pattern;
}

export function maskSecrets(text: string): string {
  const re = currentPattern();
  return re ? text.replace(re, MASK) : text;
}
