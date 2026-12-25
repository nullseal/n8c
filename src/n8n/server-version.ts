import { debugRequest, debugResponse } from '../debug.ts';

// Which n8n this is. From 2.49.0 on n8n states its version in its API definition, which it
// serves without a key. Only the start of the file is read: it is over 1 MB, and the version
// is in `info:`, before `paths:`.

const PATH = '/api/v1/openapi.yml';

// `version` is undefined when the definition states none. The whole answer is undefined when
// the definition could not be read: n8n is still starting (it then answers 200 with the
// editor's HTML page), something else answered, or nothing did.
type Answer = { version?: string } | undefined;

const isDefinition = (text: string): boolean => /^\uFEFF?openapi:/.test(text);
const stated = (text: string): string | undefined => /^ +x-n8n-version: *['"]?(\d[\w.+-]*)['"]? *\r?\n/m.exec(text.split(/^paths:/m)[0])?.[1];

async function read(fetchImpl: typeof fetch, baseUrl: string): Promise<Answer> {
  try {
    debugRequest('GET', PATH);
    const res = await fetchImpl(baseUrl + PATH, { signal: AbortSignal.timeout(10_000) });
    debugResponse(res.status);
    if (res.status !== 200 || !res.body) return undefined;
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of res.body) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length > 'openapi: '.length && !isDefinition(text)) return undefined;
      const version = stated(text);
      if (version !== undefined) return { version };
      if (/^paths:/m.test(text)) return {};
    }
    return undefined; // it ended before `paths:`, so it was cut off
  } catch { return undefined; }
}

// One read per n8n and process, whatever came of it. Kept by the fetch it was read
// through as well: n8c uses one, and each test its own.
const answers = new WeakMap<typeof fetch, Map<string, Promise<Answer>>>();
export function serverVersion(fetchImpl: typeof fetch, baseUrl: string): Promise<Answer> {
  let known = answers.get(fetchImpl);
  if (!known) answers.set(fetchImpl, known = new Map());
  let answer = known.get(baseUrl);
  if (!answer) known.set(baseUrl, answer = read(fetchImpl, baseUrl));
  return answer;
}

// Refuses an n8n before 2.49. One whose version could not be read is not refused: the
// request that follows fails or works by itself.
export async function checkServerVersion(fetchImpl: typeof fetch, baseUrl: string): Promise<void> {
  const answer = await serverVersion(fetchImpl, baseUrl);
  if (!answer) return;
  const [major, minor = 0] = (answer.version ?? '0').split('.').map((n) => parseInt(n, 10));
  if (major > 2 || (major === 2 && minor >= 49)) return;
  const why = answer.version === undefined ? 'it states no version in its API definition, which n8n does from 2.49.0 on' : `it states version ${answer.version}`;
  throw new Error(`n8n at ${new URL(baseUrl).host} is older than 2.49 (${why}): n8c supports n8n 2.49 and later. Upgrade n8n, or use n8c 0.10.0, the last version for older n8n.`);
}
