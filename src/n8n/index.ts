export { N8nClient } from './client.ts';

// The config's n8nVersion chooses nothing any more: every n8n that n8c supports is spoken to
// in the same way. Both values stay valid, and the number form (3) as well as the string ("3"):
// all are natural to write in JSON. Anything else is an n8n that n8c does not support.
export function checkN8nVersion(v: unknown): void {
  if (v === undefined || v === null || ['2', '3'].includes(String(v))) return;
  throw new Error(`unsupported n8nVersion "${v}" — write "2" or "3", which mean the same: n8c supports n8n 2.49 and later, and 3.x`);
}
