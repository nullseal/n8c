// Real data in the hand-installed n8n of the adopt e2e, run INSIDE the container as root with
// the host's own Node.js. It talks to n8n on 127.0.0.1:5678 and works the same whoever runs n8n,
// by hand or n8c ctl, as long as the unit is n8n.service.
//   node data.mjs seed    the owner, an API key, one credential and one workflow that uses it
//   node data.mjs check   the owner signs in, the workflow is unchanged, the API key works and
//                         n8n decrypts the credential to what was stored; exit 1 otherwise
// Secrets come from /root/e2e/markers and are never printed. The facts of the seed stay in
// /root/e2e/facts.json (root, 600).
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chownSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

// `node --test` runs every .mjs under test/ as a test file, with no argument: nothing to do then.
if (process.argv.length < 3) process.exit(0);

const BASE = 'http://127.0.0.1:5678';
const FACTS = '/root/e2e/facts.json';
const EMAIL = 'owner@example.test';
const HEADER = 'X-Hand-Header';
const markers = Object.fromEntries(
  readFileSync('/root/e2e/markers', 'utf8').trim().split('\n').map((l) => l.split('=')),
);

const fail = (why) => {
  console.error(`  FAIL ${why}`);
  process.exit(1);
};
const ok = (what) => console.log(`  ok   ${what}`);

const browserId = randomUUID();
let cookie = '';
let apiKey = '';
// The path and the status only: n8n's error bodies may repeat what was sent.
async function call(method, path, body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (path.startsWith('/rest/')) headers['browser-id'] = browserId;
  if (cookie) headers.cookie = cookie;
  if (apiKey) headers['X-N8N-API-KEY'] = apiKey;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  for (const c of res.headers.getSetCookie()) {
    const m = /^(n8n-auth=[^;]+)/.exec(c);
    if (m) cookie = m[1];
  }
  if (!res.ok) fail(`${method} ${path} -> ${res.status}`);
  return res.json();
}

// What a workflow is, without what n8n changes on its own (dates, version ids).
const shape = (w) => JSON.stringify([w.name, w.nodes, w.connections]);

async function seed() {
  await call('POST', '/rest/owner/setup', {
    email: EMAIL, firstName: 'Hand', lastName: 'Owner', password: markers.ownerPassword,
  });
  if (!cookie) fail('owner setup gave no session cookie');
  const scopes = (await call('GET', '/rest/api-keys/scopes')).data;
  const key = (await call('POST', '/rest/api-keys', { label: 'hand', expiresAt: null, scopes })).data;
  apiKey = key.rawApiKey;
  if (!apiKey) fail('n8n gave no API key');
  const credential = await call('POST', '/api/v1/credentials', {
    name: 'Hand header',
    type: 'httpHeaderAuth',
    data: { name: HEADER, value: markers.credentialValue },
  });
  const workflow = await call('POST', '/api/v1/workflows', {
    name: 'Hand workflow',
    nodes: [
      {
        id: randomUUID(), name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1,
        position: [0, 0], parameters: {},
      },
      {
        id: randomUUID(), name: 'Call', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2,
        position: [220, 0],
        parameters: {
          url: 'https://example.invalid/ping', authentication: 'genericCredentialType',
          genericAuthType: 'httpHeaderAuth', options: {},
        },
        credentials: { httpHeaderAuth: { id: credential.id, name: 'Hand header' } },
      },
    ],
    connections: { Start: { main: [[{ node: 'Call', type: 'main', index: 0 }]] } },
    settings: { executionOrder: 'v1' },
  });
  const stored = await call('GET', `/api/v1/workflows/${workflow.id}`);
  writeFileSync(FACTS, JSON.stringify({
    apiKey, credentialId: credential.id, workflowId: workflow.id, workflow: shape(stored),
  }), { mode: 0o600 });
  ok('owner, API key, credential "Hand header" (httpHeaderAuth) and workflow "Hand workflow"');
}

// The credential as n8n itself decrypts it: its export command, run as the user of the running
// n8n with that process's environment, so it reads the same settings and the same key.
function decrypt(id) {
  const show = (...args) => execFileSync(args[0], args.slice(1), { encoding: 'utf8' }).trim();
  const pid = show('systemctl', 'show', '-P', 'MainPID', 'n8n');
  if (pid === '0') fail('n8n.service has no running process');
  const env = Object.fromEntries(
    readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean)
      .map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]),
  );
  const user = show('ps', '-o', 'user=', '-p', pid);
  const uid = Number(show('id', '-u', user));
  const gid = Number(show('id', '-g', user));
  const dir = mkdtempSync('/tmp/e2e-export-');
  chownSync(dir, uid, gid);
  try {
    const res = spawnSync('n8n', ['export:credentials', `--id=${id}`, '--decrypted', `--output=${dir}/c.json`], {
      cwd: '/', env, uid, gid, encoding: 'utf8', timeout: 180_000,
    });
    if (res.status !== 0) fail(`n8n export:credentials as ${user} exited ${res.status}`);
    return JSON.parse(readFileSync(`${dir}/c.json`, 'utf8'))[0];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function check() {
  const facts = JSON.parse(readFileSync(FACTS, 'utf8'));
  await call('POST', '/rest/login', { emailOrLdapLoginId: EMAIL, password: markers.ownerPassword });
  if (!cookie) fail('sign-in gave no session cookie');
  ok('the owner signs in with the password');
  cookie = '';
  apiKey = facts.apiKey;
  const workflow = await call('GET', `/api/v1/workflows/${facts.workflowId}`);
  if (shape(workflow) !== facts.workflow) fail('the workflow changed');
  ok('the API key works and the workflow is unchanged');
  const credential = decrypt(facts.credentialId);
  if (credential?.data?.name !== HEADER || credential?.data?.value !== markers.credentialValue) {
    fail('the decrypted credential is not what was stored');
  }
  ok('n8n decrypts the credential: header name and secret value as stored');
}

const command = { seed, check }[process.argv[2]];
if (!command) {
  console.error('usage: node data.mjs seed|check');
  process.exit(2);
}
await command();
