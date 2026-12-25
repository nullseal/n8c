// The client reads n8n's version from its API definition before its first request. A test
// that answers and counts requests itself wraps its fetch in this: the definition cannot be
// read there, so the client goes on, and the test sees only the requests it is about.
export function noDefinition(send: (url: string, init: any) => any): typeof fetch {
  return (async (url: any, init: any) => (String(url).endsWith('/api/v1/openapi.yml') ? new Response('', { status: 404 }) : send(url, init))) as typeof fetch;
}
