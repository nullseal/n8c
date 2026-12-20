// Secret masking for everything n8c prints about a failure: n8n error text, --debug
// output and the final error line.
//
// n8n repeats what it was sent in some error messages (a rejected credential's
// field, a body it could not parse), so key-based redaction alone is not enough:
// the VALUES are registered here as n8c reads them and replaced wherever they show
// up. A value is caught as written and in the forms it takes on the way: trimmed,
// with CRLF and LF swapped, line by line (a PEM key quoted one line at a time),
// JSON-escaped (once and twice, for a JSON body quoted inside an error message) and
// URL-encoded (upper- or lower-case hex, %20 or + for a space).
//
// NOT caught: a value that is base64-encoded (a basic-auth header) or HTML-escaped,
// and a value that n8n cuts short before repeating it. Only the full value, in one
// of the forms above, is recognised.

// Shorter strings are too common to mask without wrecking the text around them.
const MIN_LENGTH = 4;
// A line of a multi-line value is masked on its own only from this length: shorter
// lines ("-----", "}") are not secret by themselves.
const MIN_LINE_LENGTH = 8;
const MASK = '***';

const secrets = new Set<string>();
let searched: string[] | undefined; // every form of every secret; rebuilt after a registration

// A string, or every string inside an object or array (any depth). Other leaves are
// not secrets on their own: masking every "5432" or "true" would only hide context.
export function registerSecret(value: unknown): void {
  walk(value, new WeakSet());
}

function walk(value: unknown, seen: WeakSet<object>): void {
  if (typeof value === 'string') {
    if (value.length >= MIN_LENGTH && !secrets.has(value)) { secrets.add(value); searched = undefined; }
    return;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  for (const v of Object.values(value)) walk(v, seen);
}

// The value as it may appear in text, before any escaping.
function variants(s: string): string[] {
  const out = [s, s.replace(/\r\n/g, '\n'), s.replace(/\r?\n/g, '\r\n')];
  const trimmed = s.trim();
  if (trimmed.length >= MIN_LENGTH) out.push(trimmed);
  for (const line of s.split(/\r?\n/)) if (line.trim().length >= MIN_LINE_LENGTH) out.push(line, line.trim());
  return out;
}

const jsonEscaped = (s: string) => JSON.stringify(s).slice(1, -1);
const lowerHex = (s: string) => s.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase());

function urlEncoded(s: string): string[] {
  let encoded: string;
  // A lone surrogate cannot be percent-encoded (URIError): nothing can send it so.
  try { encoded = encodeURIComponent(s); } catch { return []; }
  const form = new URLSearchParams({ k: s }).toString().slice(2); // + for a space; !'()~ escaped
  return [encoded, encoded.replace(/%20/g, '+'), form].flatMap((e) => [e, lowerHex(e)]);
}

function forms(s: string): string[] {
  return variants(s).flatMap((v) => {
    const once = jsonEscaped(v);
    return [v, once, jsonEscaped(once), ...urlEncoded(v)];
  });
}

function currentForms(): string[] {
  searched ??= [...new Set([...secrets].flatMap(forms))];
  return searched;
}

// Every place any form of any secret occurs, overlapping ones included, is merged
// into stretches and each stretch is replaced whole: where two secrets overlap, or
// one contains another, no part of either is left showing.
export function maskSecrets(text: string): string {
  const spans: [number, number][] = [];
  for (const f of currentForms()) {
    for (let i = text.indexOf(f); i !== -1; i = text.indexOf(f, i + 1)) spans.push([i, i + f.length]);
  }
  if (!spans.length) return text;
  spans.sort((a, b) => a[0] - b[0]);
  let out = '';
  let shown = 0; // text before this index is already in `out`
  let [start, end] = spans[0];
  for (const [s, e] of spans) {
    if (s > end) { out += text.slice(shown, start) + MASK; shown = end; start = s; }
    end = Math.max(end, e);
  }
  return out + text.slice(shown, start) + MASK + text.slice(end);
}
