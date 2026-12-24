import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { overlayPath, loadOverlay, importUrl, isExcluded, applyOverlay, checkOverlay, checkTriggers, nodesOf, findForbidden } from '../src/overlay.ts';

// A stand-in for src/vars.ts: require() throws without the value, like the real one.
function ctx(env = 'prod', values: Record<string, string> = {}) {
  return {
    env,
    vars: {
      require(name: string): string {
        const v = values[name];
        if (v === undefined) throw new Error(`variable ${name} is not set for ${env}`);
        return v;
      },
      optional: (name: string): string | undefined => values[name],
    },
  };
}

// A throwaway project folder holding one overlay file (or none).
async function withOverlay<T>(src: string | null, fn: (cwd: string) => Promise<T>, env = 'prod'): Promise<T> {
  const cwd = mkdtempSync(join(tmpdir(), 'n8c-overlay-'));
  try {
    if (src !== null) writeFileSync(overlayPath(cwd, env), src);
    return await fn(cwd);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

// ---- overlayPath / loadOverlay --------------------------------------------------

test('overlayPath: n8c.overlay.<env>.ts next to n8c.config.json', () => {
  assert.equal(overlayPath(join('proj'), 'prod'), join('proj', 'n8c.overlay.prod.ts'));
  assert.equal(overlayPath(join('proj'), 'staging'), join('proj', 'n8c.overlay.staging.ts'));
});

test('overlayPath: an environment name with "/", "\\" or ".." is refused', async () => {
  for (const env of ['../prod', 'a/b', 'a\\b', '..', 'prod..old']) {
    const message = `environment name ${JSON.stringify(env)} holds "/", "\\" or "..", which could put its overlay file outside the project — use a plain name such as prod`;
    assert.throws(() => overlayPath('proj', env), (e: Error) => { assert.equal(e.message, message); return true; });
    await assert.rejects(loadOverlay('proj', ctx(env)), (e: Error) => { assert.equal(e.message, message); return true; });
  }
});

test('loadOverlay: no file means no overlay', async () => {
  await withOverlay(null, async (cwd) => {
    assert.equal(await loadOverlay(cwd, ctx('prod')), undefined);
  });
});

test('loadOverlay: a project folder that does not exist has no overlay; one that is a file is an error', async () => {
  await withOverlay(null, async (cwd) => {
    assert.equal(await loadOverlay(join(cwd, 'missing'), ctx()), undefined);
    writeFileSync(join(cwd, 'plain'), '');
    await assert.rejects(loadOverlay(join(cwd, 'plain'), ctx()), { code: 'ENOTDIR' });
  });
});

// Compared with the folder's listing, not by opening the name: macOS would open
// N8C.overlay.prod.ts for n8c.overlay.prod.ts, Linux would not.
test('loadOverlay: a file that is almost the overlay is an error naming it and the name expected', async () => {
  for (const found of ['n8c.overlay.prod.js', 'n8c.overlay.prod.mts', 'n8c.overlay.prod.mjs', 'n8c.overlay.prod.cts', 'N8C.overlay.prod.ts', 'n8c.overlay.Prod.ts', 'n8c.overlay.prod.TS']) {
    await withOverlay(null, async (cwd) => {
      writeFileSync(join(cwd, found), "export default { exclude: ['x'] };\n");
      await assert.rejects(loadOverlay(cwd, ctx()), (e: Error) => {
        assert.equal(e.message, `${found}: n8c reads the overlay for prod only from n8c.overlay.prod.ts, so this file would be ignored — rename it`);
        return true;
      });
    });
  }
});

test('loadOverlay: other files, or a near name beside the real file, change nothing', async () => {
  await withOverlay(null, async (cwd) => {
    for (const f of ['n8c.overlay.staging.ts', 'n8c.overlay.prod.ts.bak', 'n8c.overlay.production.ts', 'n8c.config.json']) writeFileSync(join(cwd, f), '');
    assert.equal(await loadOverlay(cwd, ctx()), undefined);
  });
  await withOverlay("export default { exclude: ['real'] };\n", async (cwd) => {
    writeFileSync(join(cwd, 'n8c.overlay.prod.js'), "export default { exclude: ['near'] };\n");
    assert.deepEqual(await loadOverlay(cwd, ctx()), { exclude: ['real'] });
  });
});

test('loadOverlay: a link to the overlay is read; a broken link is an error', async () => {
  await withOverlay(null, async (cwd) => {
    writeFileSync(join(cwd, 'shared.ts'), "export default { exclude: ['linked'] };\n");
    symlinkSync(join(cwd, 'shared.ts'), overlayPath(cwd, 'prod'));
    assert.deepEqual(await loadOverlay(cwd, ctx()), { exclude: ['linked'] });
    symlinkSync(join(cwd, 'gone.ts'), overlayPath(cwd, 'staging'));
    await assert.rejects(loadOverlay(cwd, ctx('staging')),
      /^Error: n8c\.overlay\.staging\.ts: is a link to a file that does not exist, so the overlay would be ignored — fix the link, or remove it$/);
  });
});

test('loadOverlay: reads only the active environment\'s file', async () => {
  await withOverlay("export default { exclude: ['w1'] };\n", async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx('prod')), { exclude: ['w1'] });
    assert.equal(await loadOverlay(cwd, ctx('staging')), undefined);
  });
});

test('loadOverlay: the export may be a value, a function or an async function', async () => {
  await withOverlay("export default { active: { w1: false } };\n", async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx()), { active: { w1: false } });
  });
  await withOverlay("export default ({ env }) => ({ settings: { timezone: env } });\n", async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx()), { settings: { timezone: 'prod' } });
  });
  await withOverlay("export default async ({ vars }) => ({ replace: { 'http://old.example.com': vars.require('API_URL') } });\n", async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx('prod', { API_URL: 'https://api.example.com' })),
      { replace: { 'http://old.example.com': 'https://api.example.com' } });
  });
});

test('loadOverlay: the function receives env and vars', async () => {
  const src = "export default ({ env, vars }) => ({ settings: { timezone: env, errorWorkflow: vars.require('U'), callerIds: vars.optional('NOPE') ?? null } });\n";
  await withOverlay(src, async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx('prod', { U: 'w-err' })),
      { settings: { timezone: 'prod', errorWorkflow: 'w-err', callerIds: null } });
  });
});

test('loadOverlay: an overlay using every key loads as written', async () => {
  const src = `export default ({ env, vars }) => ({
  exclude: ['dev-tools'],
  active: { 'wf-1': false },
  settings: { availableInMCP: false },
  replace: { 'http://old.example.com:6333': vars.require('VECTOR_DB_URL') },
  forbid: ['old.example.com'],
  credentials: { mongo: { name: 'MongoDB prod', data: { connectionString: vars.require('MONGODB_URI') } } },
  nodes: { 'wf-1': { 'Call API': { parameters: { url: vars.require('API_URL') }, credentials: { httpHeaderAuth: 'api-prod' } } } },
  triggers: { 'wf-1': { Hook: 'signIn', Form: 'inactive', Chat: 'open' } },
});
`;
  await withOverlay(src, async (cwd) => {
    const values = { VECTOR_DB_URL: 'http://vectors.example.com:6333', MONGODB_URI: 'mongodb://db.example.com/app', API_URL: 'https://api.example.com' };
    assert.deepEqual(await loadOverlay(cwd, ctx('prod', values)), {
      exclude: ['dev-tools'],
      active: { 'wf-1': false },
      settings: { availableInMCP: false },
      replace: { 'http://old.example.com:6333': 'http://vectors.example.com:6333' },
      forbid: ['old.example.com'],
      credentials: { mongo: { name: 'MongoDB prod', data: { connectionString: 'mongodb://db.example.com/app' } } },
      nodes: { 'wf-1': { 'Call API': { parameters: { url: 'https://api.example.com' }, credentials: { httpHeaderAuth: 'api-prod' } } } },
      triggers: { 'wf-1': { Hook: 'signIn', Form: 'inactive', Chat: 'open' } },
    });
  });
});

test('loadOverlay: a changed file is read again, not served from the module cache', async () => {
  await withOverlay("export default { exclude: ['first'] };\n", async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx()), { exclude: ['first'] });
    writeFileSync(overlayPath(cwd, 'prod'), "export default { exclude: ['second'] };\n");
    assert.deepEqual(await loadOverlay(cwd, ctx()), { exclude: ['second'] });
  });
});

test('importUrl: a file URL with a cache-busting query, valid for a Windows path too', () => {
  const win = importUrl('C:\\work\\proj\\n8c.overlay.prod.ts', { windows: true });
  assert.match(win, /^file:\/\/\/C:\/work\/proj\/n8c\.overlay\.prod\.ts\?t=\d+-\d+$/);
  const posix = importUrl('/work/proj/n8c.overlay.prod.ts', { windows: false });
  assert.match(posix, /^file:\/\/\/work\/proj\/n8c\.overlay\.prod\.ts\?t=\d+-\d+$/);
  assert.notEqual(importUrl('/a.ts'), importUrl('/a.ts'), 'two reads in the same millisecond still differ');
});

test('loadOverlay: an empty or comment-only file is an empty overlay', async () => {
  for (const src of ['', '// nothing differs in prod yet\n/* not yet */\n']) {
    await withOverlay(src, async (cwd) => {
      assert.deepEqual(await loadOverlay(cwd, ctx()), {});
    });
  }
});

// Node loads a file with no import or export as CommonJS, whose default export
// reads as {}: an overlay that would quietly change nothing. What decides is the
// module Node loaded, not the text: a key named export is no export.
test('loadOverlay: a file with code but no export default is an error', async () => {
  for (const src of [
    "const overlay = { exclude: ['dev-tools'] };\n",
    "import type { X } from './n8c.types.ts';\nconst overlay: X = { exclude: [] };\n",
    "module.exports = { exclude: ['dev-tools'] };\n",
    "const s = 'export default';\n",
    'const o = { export: 1 };\n',
    'const o = {\n  export: { default: { exclude: [] } },\n};\n',
    'export const exclude = [];\n',
    // TypeScript erases these, and Node loads what is left as CommonJS: a look for
    // "export default" in the text would let each through as an empty overlay.
    "const overlay = { exclude: ['dev-tools'] };\nexport default interface Overlay { exclude: string[] }\n",
    "type O = { exclude: string[] };\nconst overlay: O = { exclude: ['dev-tools'] };\nexport type { O as default };\n",
    "declare module 'n8c' {\n  export default function overlay(): void;\n}\nconst o = { exclude: ['x'] };\n",
  ]) {
    await withOverlay(src, async (cwd) => {
      await assert.rejects(loadOverlay(cwd, ctx()),
        /^Error: n8c\.overlay\.prod\.ts: has no `export default`, so it would change nothing — export the overlay object, or a function that returns one$/);
    });
  }
  await withOverlay("const o = { exclude: ['x'] };export default o;\n", async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx()), { exclude: ['x'] });
  });
});

test('loadOverlay: an unclosed comment is the syntax error it is, not an empty overlay', async () => {
  await withOverlay("/* export default { exclude: ['dev-tools'] }\n", async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /^Error: n8c\.overlay\.prod\.ts:1: .*comment/i);
  });
});

// In a folder whose package.json says "type": "module", every file is an ES module.
test('loadOverlay: in an ES module folder, an empty file is an empty overlay and code without a default is an error', async () => {
  for (const [src, expected] of [['', {}], ['// nothing yet\n', {}], ["export const exclude = ['x'];\n", null], ['const o = 1;\n', null]] as const) {
    await withOverlay(src, async (cwd) => {
      writeFileSync(join(cwd, 'package.json'), '{ "type": "module" }\n');
      if (expected) assert.deepEqual(await loadOverlay(cwd, ctx()), expected);
      else await assert.rejects(loadOverlay(cwd, ctx()), /has no `export default`/);
    });
  }
});

test('loadOverlay: the default export must be an object', async () => {
  for (const [src, got] of [
    ['export default [];\n', 'an array'],
    ['export default () => undefined;\n', 'undefined'],
    ["export default 'prod';\n", 'string'],
    ['export default null;\n', 'null'],
    ['export default undefined;\n', 'undefined'],
  ]) {
    await withOverlay(src, async (cwd) => {
      await assert.rejects(loadOverlay(cwd, ctx()), (e: Error) => {
        assert.match(e.message, /^n8c\.overlay\.prod\.ts: /);
        assert.match(e.message, /default export must be an object/);
        assert.ok(e.message.includes(`got ${got}`), e.message);
        return true;
      });
    });
  }
});

test('loadOverlay: an unknown key is an error naming it and the nearest valid key', async () => {
  await withOverlay("export default { excludes: ['w1'] };\n", async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()),
      /^Error: n8c\.overlay\.prod\.ts: unknown key "excludes" — did you mean "exclude"\?/);
  });
  await withOverlay("export default { node: {} };\n", async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /unknown key "node" — did you mean "nodes"\?/);
  });
  await withOverlay("export default { credentials: { db: { nmae: 'MongoDB prod' } } };\n", async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /credentials\.db: unknown key "nmae" — did you mean "name"\?/);
  });
  await withOverlay("export default { nodes: { w1: { 'Call API': { parameter: {} } } } };\n", async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /nodes\.w1\["Call API"\]: unknown key "parameter" — did you mean "parameters"\?/);
  });
});

test('loadOverlay: an undefined value is an error naming its path', async () => {
  const cases: [string, RegExp][] = [
    ["({ vars }) => ({ settings: { callerPolicy: vars.optional('POLICY') } })", /settings\.callerPolicy is undefined/],
    ["({ vars }) => ({ replace: { 'http://old.example.com': vars.optional('URL') } })", /replace\["http:\/\/old\.example\.com"\] is undefined/],
    ["({ vars }) => ({ credentials: { db: { data: { uri: vars.optional('URI') } } } })", /credentials\.db\.data\.uri is undefined/],
    ["({ vars }) => ({ nodes: { 'wf-1': { 'Call API': { parameters: { url: vars.optional('U') } } } } })", /nodes\["wf-1"\]\["Call API"\]\.parameters\.url is undefined/],
    ["({ vars }) => ({ exclude: ['w1', vars.optional('X')] })", /exclude\[1\] is undefined/],
    ["() => ({ settings: undefined })", /settings is undefined/],
    ["({ vars }) => ({ replace: { [vars.optional('OLD_HOST')]: 'new.example.com' } })", /replace has a key "undefined"/],
    ["({ vars }) => ({ nodes: { w1: { [vars.optional('NODE')]: { parameters: {} } } } })", /nodes\.w1 has a key "undefined"/],
    ["({ vars }) => ({ [vars.optional('KEY')]: 1 })", /the overlay has a key "undefined"/],
  ];
  for (const [fn, re] of cases) {
    await withOverlay(`export default ${fn};\n`, async (cwd) => {
      await assert.rejects(loadOverlay(cwd, ctx()), (e: Error) => {
        assert.match(e.message, /^n8c\.overlay\.prod\.ts: /);
        assert.match(e.message, re);
        assert.match(e.message, /variable that is not set/);
        return true;
      });
    });
  }
});

// JSON drops or changes these, so the value sent would not be the one written.
test('loadOverlay: a value JSON cannot carry is an error naming its path', async () => {
  const cases: [string, RegExp][] = [
    ["() => ({ settings: { timezone: () => 'UTC' } })", /settings\.timezone is a function, which JSON cannot carry — call it, or give its value$/],
    ["() => ({ credentials: { db: { data: { uri: Promise.resolve('x') } } } })", /credentials\.db\.data\.uri is a promise — an `await` is probably missing$/],
    ["() => ({ replace: { a: Symbol('s') } })", /replace\.a is a symbol, which JSON cannot carry — give a string$/],
    ['() => ({ nodes: { w: { A: { parameters: { n: 10n } } } } })', /nodes\.w\.A\.parameters\.n is a bigint, which JSON cannot carry — give a number or a string$/],
    ['() => ({ nodes: { w: { A: { parameters: { n: NaN } } } } })', /parameters\.n is NaN or Infinity, which JSON sends as null — give a finite number, or null to remove the key$/],
    ['() => ({ nodes: { w: { A: { parameters: { n: [1, -Infinity] } } } } })', /parameters\.n\[1\] is NaN or Infinity/],
    ["() => ({ nodes: { w: { A: { parameters: { url: new URL('https://api.example.com') } } } } })",
      /parameters\.url is an instance of URL, which JSON would not send as it is — give a string or a plain object \(String\(value\) for a URL, value\.toISOString\(\) for a Date\)$/],
    ['() => ({ credentials: { db: { data: { since: new Date(0) } } } })', /credentials\.db\.data\.since is an instance of Date, which/],
    ['() => ({ credentials: { db: { data: new Map() } } })', /credentials\.db\.data is an instance of Map, which/],
    ['() => ({ credentials: { db: { data: Object.create({}) } } })', /credentials\.db\.data is an object that is not plain, which/],
    ['() => ({ credentials: { db: { data: Object.create(Object.create(null)) } } })', /credentials\.db\.data is an object that is not plain, which/],
    ['() => ({ active: { w: false }, bogus: 1n })', /bogus is a bigint/],
  ];
  for (const [fn, re] of cases) {
    await withOverlay(`export default ${fn};\n`, async (cwd) => {
      await assert.rejects(loadOverlay(cwd, ctx()), (e: Error) => {
        assert.match(e.message, /^n8c\.overlay\.prod\.ts: /);
        assert.match(e.message, re);
        return true;
      });
    });
  }
  await withOverlay('export default new Map();\n', async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /default export must be an object \(or a function returning one\), got an instance of Map$/);
  });
  await withOverlay('export default { nodes: Object.create(null) };\n', async (cwd) => {
    assert.deepEqual({ ...(await loadOverlay(cwd, ctx())) }, { nodes: Object.create(null) }, 'an object without a prototype is plain');
  });
});

test('applyOverlay: an overlay that did not come from loadOverlay may not hold values JSON cannot carry', () => {
  assert.throws(() => applyOverlay('workflows', 'wf-1', workflow(), { nodes: { 'wf-1': { 'Call API': { parameters: { at: new Date(0) } } } } }),
    /^Error: overlay: nodes\["wf-1"\]\["Call API"\]\.parameters\.at is an instance of Date/);
});

test('loadOverlay: each key must have its documented shape', async () => {
  const cases: [string, RegExp][] = [
    ["{ exclude: 'w1' }", /exclude must be an array of localIds, got string/],
    ['{ exclude: [1] }', /exclude\[0\] must be a string, got number/],
    ["{ active: { w1: 'no' } }", /active\.w1 must be true or false, got string/],
    ['{ active: [] }', /active must be an object, got an array/],
    ['{ settings: null }', /settings must be an object, got null/],
    ['{ replace: { old: 1 } }', /replace\.old must be a string, got number/],
    ['{ replace: { old: {} } }', /replace\.old must be a string, got an object/],
    ['{ settings: { availableInMcp: false } }', /settings: unknown key "availableInMcp" — did you mean "availableInMCP"\?/],
    ["{ settings: { label: 'prod' } }", /settings: unknown key "label" — did you mean "timezone"\?/],
    ["{ replace: { '': 'x' } }", /replace has an empty key/],
    ["{ forbid: 'old.example.com' }", /forbid must be an array of strings, got string/],
    ["{ forbid: [''] }", /forbid\[0\] is empty/],
    ["{ credentials: { db: 'x' } }", /credentials\.db must be an object, got string/],
    ['{ credentials: { db: { name: 1 } } }', /credentials\.db\.name must be a string, got number/],
    ["{ credentials: { db: { data: 'x' } } }", /credentials\.db\.data must be an object, got string/],
    ['{ nodes: { w1: [] } }', /nodes\.w1 must be an object, got an array/],
    ["{ nodes: { w1: { A: 'x' } } }", /nodes\.w1\.A must be an object, got string/],
    ['{ nodes: { w1: { A: { parameters: [] } } } }', /nodes\.w1\.A\.parameters must be an object, got an array/],
    ['{ nodes: { w1: { A: { credentials: { httpHeaderAuth: 2 } } } } }', /nodes\.w1\.A\.credentials\.httpHeaderAuth must be a credential localId \(a string\), or null to remove the binding, got number/],
    ['{ triggers: [] }', /triggers must be an object, got an array/],
    ["{ triggers: { w1: 'open' } }", /triggers\.w1 must be an object, got string/],
    ['{ triggers: { w1: { Hook: true } } }', /triggers\.w1\.Hook must be "signIn", "inactive" or "open", got boolean$/],
    ["{ triggers: { w1: { Hook: 'signin' } } }", /triggers\.w1\.Hook must be "signIn", "inactive" or "open" — did you mean "signIn"\?$/],
  ];
  for (const [value, re] of cases) {
    await withOverlay(`export default ${value};\n`, async (cwd) => {
      await assert.rejects(loadOverlay(cwd, ctx()), (e: Error) => {
        assert.match(e.message, /^n8c\.overlay\.prod\.ts: /);
        assert.match(e.message, re);
        return true;
      });
    });
  }
});

test('loadOverlay: errors never include the value of a variable', async () => {
  const secret = 's3cr3t-value-123';
  const srcs = [
    "({ vars }) => ({ credentials: { db: { data: 'mongodb://' + vars.require('S') } } })",
    "({ vars }) => ({ active: { w1: vars.require('S') } })",
    "({ vars }) => ({ replace: { old: 7 }, settings: { token: vars.require('S') }, typo: vars.require('S') })",
    "({ vars }) => ({ exclude: [vars.require('S').length] })",
    "({ vars }) => vars.require('S')",
  ];
  for (const fn of srcs) {
    await withOverlay(`export default ${fn};\n`, async (cwd) => {
      await assert.rejects(loadOverlay(cwd, ctx('prod', { S: secret })), (e: Error) => {
        assert.ok(!e.message.includes(secret), e.message);
        return true;
      });
    });
  }
});

test('loadOverlay: an error thrown while evaluating the file names the file', async () => {
  await withOverlay("export default ({ vars }) => ({ settings: { url: vars.require('API_URL') } });\n", async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /^Error: n8c\.overlay\.prod\.ts:1: variable API_URL is not set for prod$/);
  });
  await withOverlay('export default () => { throw 42; };\n', async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /^Error: n8c\.overlay\.prod\.ts: 42$/, 'a value thrown has no stack, so no line');
  });
  await withOverlay("export default () => { const e = new Error('custom failure'); e.stack = 'Error: custom failure'; throw e; };\n", async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /^Error: n8c\.overlay\.prod\.ts: custom failure$/);
  });
  await withOverlay("export default () => {\n  throw new Error('failed in ' + import.meta.filename);\n};\n", async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /^Error: n8c\.overlay\.prod\.ts:2: failed in /, 'the path in a message is not the place');
  });
});

test('loadOverlay: a syntax error names its line', async () => {
  await withOverlay("export default {\n  exclude: [\n};\n", async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /^Error: n8c\.overlay\.prod\.ts:3: \S/);
  });
  await withOverlay('let a = 1;\nlet a = 2;\nexport default {};\n', async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /^Error: n8c\.overlay\.prod\.ts:2: Identifier 'a' has already been declared$/);
  });
  await withOverlay(null, async (cwd) => {
    writeFileSync(join(cwd, 'shared.ts'), "export default {\n  exclude: [\n};\n");
    symlinkSync(join(cwd, 'shared.ts'), overlayPath(cwd, 'prod'));
    await assert.rejects(loadOverlay(cwd, ctx()), /^Error: n8c\.overlay\.prod\.ts:3: /, 'through a link, Node names the real file');
  });
});

// ---- isExcluded ------------------------------------------------------------------

test('isExcluded: only a listed localId, and nothing without an overlay', () => {
  assert.equal(isExcluded(undefined, 'w1'), false);
  assert.equal(isExcluded({}, 'w1'), false);
  assert.equal(isExcluded({ exclude: ['w1', 'cred-dev'] }, 'w1'), true);
  assert.equal(isExcluded({ exclude: ['w1', 'cred-dev'] }, 'cred-dev'), true);
  assert.equal(isExcluded({ exclude: ['w1'] }, 'w2'), false);
});

// ---- applyOverlay ----------------------------------------------------------------

function workflow(): any {
  return {
    name: 'Orders',
    active: true,
    nodes: [
      {
        id: 'n1', name: 'Call API', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, position: [0, 0],
        parameters: { url: 'http://old.example.com:6333/v1', method: 'GET', options: { timeout: 1000, headers: ['a', 'b'] } },
        credentials: { httpHeaderAuth: { id: 'api-dev', name: 'API dev' }, oAuth2Api: { id: 'oauth' } },
        notes: 'n8c@n1',
      },
      {
        id: 'n2', name: 'Shape', type: 'n8n-nodes-base.code', typeVersion: 2, position: [200, 0],
        parameters: { jsCode: "const base = 'http://old.example.com:6333';\nreturn [];" },
      },
    ],
    connections: { 'Call API': { main: [[{ node: 'Shape', type: 'main', index: 0 }]] } },
    settings: { executionOrder: 'v1', callerPolicy: 'workflowsFromSameOwner' },
    meta: { n8cLocalId: 'wf-1' },
    description: 'Calls http://old.example.com:6333\n[n8c-managed]',
  };
}

function credential(): any {
  return { name: 'MongoDB dev', type: 'mongoDb', data: { connectionString: 'mongodb://dev.example.com/app', tls: true } };
}

function prompt(): any {
  return { key: 'support', content: 'Search http://old.example.com:6333 first.', blocks: [{ text: 'old.example.com' }] };
}

function node(body: any, name: string): any {
  return body.nodes.find((n: any) => n.name === name);
}

// Freeze every level, so any write to the input throws (ES modules are strict).
function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object') { for (const x of Object.values(v)) deepFreeze(x); Object.freeze(v); }
  return v;
}

test('applyOverlay: no overlay gives the body back equal, untouched', () => {
  for (const [kind, body] of [['workflows', workflow()], ['credentials', credential()], ['prompts', prompt()]]) {
    const r = applyOverlay(kind, 'x', body, undefined);
    assert.deepEqual(r, { body, replaced: [], touched: false, added: [] });
  }
});

test('applyOverlay: the empty overlay gives the body back equal, untouched', () => {
  for (const [kind, body] of [['workflows', workflow()], ['credentials', credential()], ['prompts', prompt()], ['promptContents', prompt()]]) {
    const r = applyOverlay(kind, 'wf-1', deepFreeze(body), {});
    assert.deepEqual(r.body, body);
    assert.equal(r.touched, false);
    assert.deepEqual(r.replaced, []);
  }
});

test('applyOverlay: a node patch merges objects deeply and keeps what it does not name', () => {
  const r = applyOverlay('workflows', 'wf-1', workflow(), {
    nodes: { 'wf-1': { 'Call API': { parameters: { url: 'https://api.example.com/v1', options: { timeout: 5000 } } } } },
  });
  assert.deepEqual(node(r.body, 'Call API').parameters,
    { url: 'https://api.example.com/v1', method: 'GET', options: { timeout: 5000, headers: ['a', 'b'] } });
  assert.deepEqual(node(r.body, 'Shape'), workflow().nodes[1], 'other nodes are left alone');
  assert.equal(r.touched, true);
});

test('applyOverlay: arrays and plain values replace, they do not merge', () => {
  const r = applyOverlay('workflows', 'wf-1', workflow(), {
    nodes: { 'wf-1': { 'Call API': { parameters: { options: { headers: ['z'] }, method: 'POST' } } } },
  });
  const p = node(r.body, 'Call API').parameters;
  assert.deepEqual(p.options.headers, ['z']);
  assert.equal(p.method, 'POST');
  const back = applyOverlay('workflows', 'wf-1', workflow(), { nodes: { 'wf-1': { 'Call API': { parameters: { options: 'none' } } } } });
  assert.equal(node(back.body, 'Call API').parameters.options, 'none');
});

test('applyOverlay: null removes a key', () => {
  const r = applyOverlay('workflows', 'wf-1', workflow(), {
    nodes: { 'wf-1': { 'Call API': { parameters: { method: null, options: { timeout: null }, absent: null } } } },
  });
  assert.deepEqual(node(r.body, 'Call API').parameters, { url: 'http://old.example.com:6333/v1', options: { headers: ['a', 'b'] } });
});

// Merging would drop what the shared file holds there: { value } over a workflow
// reference given as a plain string loses the string.
test('applyOverlay: an object over an array, a string or another plain value is an error naming the path', () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ method: { verb: 'POST' } }, /^Error: overlay: nodes\["wf-1"\]\["Call API"\]\.parameters\.method: an object would replace a string here and lose it — give a string, or change the shared file$/],
    [{ options: { headers: { a: 1 } } }, /parameters\.options\.headers: an object would replace an array here and lose it — give an array, or change/],
    [{ options: { timeout: { ms: 1 } } }, /parameters\.options\.timeout: an object would replace a number here/],
  ];
  for (const [parameters, re] of cases) {
    assert.throws(() => applyOverlay('workflows', 'wf-1', workflow(), { nodes: { 'wf-1': { 'Call API': { parameters } } } }), re);
  }
  const ref = workflow();
  ref.nodes[1].parameters.workflowId = 'wf-dev';
  assert.throws(() => applyOverlay('workflows', 'wf-1', ref, { nodes: { 'wf-1': { Shape: { parameters: { workflowId: { value: 'wf-prod' } } } } } }),
    /^Error: overlay: nodes\["wf-1"\]\.Shape\.parameters\.workflowId: an object would replace a string here/);
  assert.throws(() => applyOverlay('workflows', 'wf-1', workflow(), { settings: { executionOrder: { v: 1 } } }),
    /^Error: overlay: settings\.executionOrder: an object would replace a string here/);
  const odd = workflow();
  odd.settings = 'v1';
  odd.nodes[1].parameters = ['x'];
  assert.throws(() => applyOverlay('workflows', 'wf-1', odd, { settings: { timezone: 'UTC' } }), /^Error: overlay: settings: an object would replace a string here/);
  assert.throws(() => applyOverlay('workflows', 'wf-1', odd, { nodes: { 'wf-1': { Shape: { parameters: {} } } } }),
    /^Error: overlay: nodes\["wf-1"\]\.Shape\.parameters: an object would replace an array here/);
});

test('applyOverlay: an object over a missing key or null is fine', () => {
  const body = workflow();
  body.nodes[0].parameters.options.agent = null;
  const r = applyOverlay('workflows', 'wf-1', body, {
    nodes: { 'wf-1': { 'Call API': { parameters: { options: { agent: { keepAlive: true }, proxy: { host: 'proxy.example.com' } } } } } },
  });
  assert.deepEqual(node(r.body, 'Call API').parameters.options,
    { timeout: 1000, headers: ['a', 'b'], agent: { keepAlive: true }, proxy: { host: 'proxy.example.com' } });
});

test('applyOverlay: an error in a patch from loadOverlay names the file, and no key made from a variable', async () => {
  const src = "export default ({ vars }) => ({ nodes: { 'wf-1': { 'Call API': { parameters: { method: { [vars.require('V')]: 1 } } } } } });\n";
  await withOverlay(src, async (cwd) => {
    const overlay = await loadOverlay(cwd, ctx('prod', { V: 'verb-secret-1' }));
    assert.throws(() => applyOverlay('workflows', 'wf-1', workflow(), overlay),
      /^Error: n8c\.overlay\.prod\.ts: nodes\["wf-1"\]\["Call API"\]\.parameters\.method: an object would replace a string here/);
  });
});

// A parameter the shared file lacks may be a typo or a default n8n leaves out, so
// it is not an error: the plan shows these paths instead.
test('applyOverlay: added lists each parameter the shared file did not have, by overlay path', () => {
  const r = applyOverlay('workflows', 'wf-1', workflow(), {
    nodes: { 'wf-1': { 'Call API': { parameters: { url: 'https://api.example.com', options: { proxy: { host: 'p.example.com' }, timeout: 5 }, authentication: 'genericCredentialType', absent: null } } } },
    settings: { availableInMCP: false },
  });
  assert.deepEqual(r.added, [
    'nodes["wf-1"]["Call API"].parameters.options.proxy',
    'nodes["wf-1"]["Call API"].parameters.authentication',
    'nodes["wf-1"]["Call API"].parameters.absent',
  ], 'a null for a parameter the shared file lacks removes nothing, so it is listed too');
  const bare = workflow();
  delete bare.nodes[1].parameters;
  assert.deepEqual(applyOverlay('workflows', 'wf-1', bare, { nodes: { 'wf-1': { Shape: { parameters: { mode: 'x' } } } } }).added,
    ['nodes["wf-1"].Shape.parameters'], 'the top-most new key only');
  assert.deepEqual(applyOverlay('workflows', 'wf-1', workflow(), { nodes: { 'wf-1': { Nope: { parameters: { x: 1 } } } } }).added, []);
  assert.deepEqual(applyOverlay('credentials', 'mongo', credential(), { credentials: { mongo: { data: { extra: 1 } } } }).added, []);
});

test('applyOverlay: a null for a setting the shared file lacks is not listed', () => {
  assert.deepEqual(applyOverlay('workflows', 'wf-1', workflow(), { settings: { timezone: null, callerPolicy: null } }).added, []);
});

// The node may go on using the binding the shared file gave it, which points at
// another environment's credential.
test('applyOverlay: added lists a binding for a new type beside a shared binding the overlay left alone', () => {
  const added = (credentials: Record<string, string | null>, name = 'Call API') =>
    applyOverlay('workflows', 'wf-1', workflow(), { nodes: { 'wf-1': { [name]: { credentials } } } }).added;
  assert.deepEqual(added({ openAiApi: 'openai-prod' }), ['nodes["wf-1"]["Call API"].credentials.openAiApi']);
  assert.deepEqual(added({ openAiApi: 'openai-prod', httpHeaderAuth: null }), ['nodes["wf-1"]["Call API"].credentials.openAiApi'], 'oAuth2Api is still the shared one');
  assert.deepEqual(added({ openAiApi: 'openai-prod', httpHeaderAuth: null, oAuth2Api: null }), [], 'nothing shared is left');
  assert.deepEqual(added({ openAiApi: 'openai-prod', httpHeaderAuth: 'api-prod', oAuth2Api: null }), [], 'what is left the overlay set');
  assert.deepEqual(added({ httpHeaderAuth: 'api-prod' }), [], 'a type the node had is not new');
  assert.deepEqual(added({ openAiApi: 'openai-prod' }, 'Shape'), [], 'a node with no binding keeps none');
});

test('applyOverlay: an added key made from a variable shows as [<key>]', async () => {
  const src = "export default ({ vars }) => ({ nodes: { 'wf-1': { 'Call API': { parameters: { [vars.require('H')]: 'x' } } } } });\n";
  await withOverlay(src, async (cwd) => {
    const overlay = await loadOverlay(cwd, ctx('prod', { H: 'x-secret-header' }));
    assert.deepEqual(applyOverlay('workflows', 'wf-1', workflow(), overlay).added, ['nodes["wf-1"]["Call API"].parameters[<key>]']);
  });
});

test('applyOverlay: a patch on a node with no parameters starts from none', () => {
  const body = workflow();
  delete body.nodes[1].parameters;
  const r = applyOverlay('workflows', 'wf-1', body, { nodes: { 'wf-1': { Shape: { parameters: { mode: 'runOnceForEachItem' } } } } });
  assert.deepEqual(node(r.body, 'Shape').parameters, { mode: 'runOnceForEachItem' });
});

test('applyOverlay: an undefined value in a patch is an error naming its path', () => {
  assert.throws(() => applyOverlay('workflows', 'wf-1', workflow(), {
    nodes: { 'wf-1': { 'Call API': { parameters: { options: { proxy: undefined } } } } },
  }), /nodes\["wf-1"\]\["Call API"\]\.parameters\.options\.proxy is undefined — usually a variable that is not set/);
  assert.throws(() => applyOverlay('workflows', 'wf-1', workflow(), { settings: { callerPolicy: undefined } }),
    /^Error: overlay: settings\.callerPolicy is undefined/);
});

test('applyOverlay: node credentials replace the binding for that type and leave other types alone', () => {
  const r = applyOverlay('workflows', 'wf-1', workflow(), {
    nodes: { 'wf-1': { 'Call API': { credentials: { httpHeaderAuth: 'api-prod' } }, Shape: { credentials: { openAiApi: 'openai-prod' } } } },
  });
  assert.deepEqual(node(r.body, 'Call API').credentials, { httpHeaderAuth: { id: 'api-prod' }, oAuth2Api: { id: 'oauth' } });
  assert.deepEqual(node(r.body, 'Shape').credentials, { openAiApi: { id: 'openai-prod' } });
});

test('applyOverlay: null removes a binding, and a node left with none has no credentials', () => {
  const r = applyOverlay('workflows', 'wf-1', workflow(), {
    nodes: { 'wf-1': { 'Call API': { credentials: { oAuth2Api: null, httpHeaderAuth: 'api-prod' } } } },
  });
  assert.deepEqual(node(r.body, 'Call API').credentials, { httpHeaderAuth: { id: 'api-prod' } });
  const none = applyOverlay('workflows', 'wf-1', workflow(), {
    nodes: { 'wf-1': { 'Call API': { credentials: { oAuth2Api: null, httpHeaderAuth: null } } } },
  });
  assert.equal('credentials' in node(none.body, 'Call API'), false);
  const absent = applyOverlay('workflows', 'wf-1', workflow(), { nodes: { 'wf-1': { Shape: { credentials: { openAiApi: null } } } } });
  assert.deepEqual(absent.body, workflow(), 'removing a binding the node lacks adds no credentials');
  assert.equal(absent.touched, false);
});

test('loadOverlay: null for a credential type is allowed', async () => {
  await withOverlay("export default { nodes: { 'wf-1': { 'Call API': { credentials: { oAuth2Api: null } } } } };\n", async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx()), { nodes: { 'wf-1': { 'Call API': { credentials: { oAuth2Api: null } } } } });
  });
});

test('applyOverlay: a node name that is missing or not unique patches nothing (checkOverlay reports it)', () => {
  const twice = workflow();
  twice.nodes[1].name = 'Call API';
  const patch = { nodes: { 'wf-1': { 'Call API': { parameters: { url: 'https://api.example.com' } }, Nope: { parameters: { x: 1 } } } } };
  const r = applyOverlay('workflows', 'wf-1', twice, patch);
  assert.deepEqual(r.body, twice);
  assert.equal(r.touched, false);
  const noNodes = { name: 'Empty', connections: {} };
  assert.deepEqual(applyOverlay('workflows', 'wf-1', noNodes, patch).body, noNodes);
});

test('applyOverlay: settings merge into every workflow, and only workflows', () => {
  const overlay = { settings: { availableInMCP: false, callerPolicy: null, errorWorkflow: 'w-err' } };
  for (const id of ['wf-1', 'wf-2']) {
    const r = applyOverlay('workflows', id, workflow(), overlay);
    assert.deepEqual(r.body.settings, { executionOrder: 'v1', availableInMCP: false, errorWorkflow: 'w-err' });
  }
  const bare = workflow();
  delete bare.settings;
  assert.deepEqual(applyOverlay('workflows', 'wf-3', bare, overlay).body.settings, { availableInMCP: false, errorWorkflow: 'w-err' });
  assert.deepEqual(applyOverlay('credentials', 'wf-1', credential(), overlay).body, credential());
  assert.deepEqual(applyOverlay('prompts', 'wf-1', prompt(), overlay).body, prompt());
});

test('applyOverlay: settings that already hold the values leave the body untouched', () => {
  const r = applyOverlay('workflows', 'wf-1', workflow(), { settings: { executionOrder: 'v1' } });
  assert.deepEqual(r.body, workflow());
  assert.equal(r.touched, false);
});

test('applyOverlay: active sets the flag of the named workflow only', () => {
  const overlay = { active: { 'wf-1': false, 'wf-2': true } };
  assert.equal(applyOverlay('workflows', 'wf-1', workflow(), overlay).body.active, false);
  const off = { ...workflow(), active: false };
  assert.equal(applyOverlay('workflows', 'wf-2', off, overlay).body.active, true);
  const r = applyOverlay('workflows', 'wf-3', workflow(), overlay);
  assert.equal(r.body.active, true);
  assert.equal(r.touched, false);
  assert.deepEqual(applyOverlay('credentials', 'wf-1', credential(), overlay).body, credential());
});

test('applyOverlay: a localId that is also an Object.prototype member reads as absent', () => {
  for (const id of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const overlay = { active: { 'wf-1': false }, nodes: {}, credentials: {} };
    assert.deepEqual(applyOverlay('workflows', id, workflow(), overlay).body, workflow());
    assert.deepEqual(applyOverlay('credentials', id, credential(), overlay).body, credential());
  }
});

test('applyOverlay: credentials change the name and replace data as a whole', () => {
  const overlay = { credentials: { mongo: { name: 'MongoDB prod', data: { connectionString: 'mongodb://db.example.com/app' } } } };
  const r = applyOverlay('credentials', 'mongo', credential(), overlay);
  assert.deepEqual(r.body, { name: 'MongoDB prod', type: 'mongoDb', data: { connectionString: 'mongodb://db.example.com/app' } });
  assert.equal('tls' in r.body.data, false, 'nothing from the shared file is left in data');
  assert.equal(r.touched, true);
  const nameOnly = applyOverlay('credentials', 'mongo', credential(), { credentials: { mongo: { name: 'MongoDB prod' } } });
  assert.deepEqual(nameOnly.body, { ...credential(), name: 'MongoDB prod' });
  const dataOnly = applyOverlay('credentials', 'mongo', credential(), { credentials: { mongo: { data: {} } } });
  assert.deepEqual(dataOnly.body, { ...credential(), data: {} });
  assert.deepEqual(applyOverlay('credentials', 'other', credential(), overlay).body, credential());
  assert.deepEqual(applyOverlay('workflows', 'mongo', workflow(), overlay).body, workflow());
});

test('applyOverlay: the result shares no object or array with the overlay', () => {
  const make = () => ({
    credentials: { mongo: { data: { hosts: ['a.example.com'] } } },
    settings: { callerIds: ['w-a'] },
    nodes: { 'wf-1': { 'Call API': { parameters: { options: { headers: ['x'], retry: { codes: [500] } }, list: [{ v: 1 }] } } } },
  });
  const overlay = make();
  const cred = applyOverlay('credentials', 'mongo', credential(), overlay).body;
  cred.data.hosts.push('b.example.com');
  const wf = applyOverlay('workflows', 'wf-1', workflow(), overlay).body;
  wf.settings.callerIds.push('w-b');
  const p = node(wf, 'Call API').parameters;
  p.options.headers.push('y');
  p.options.retry.codes.push(502);
  p.list[0].v = 2;
  p.list.push({ v: 3 });
  assert.deepEqual(overlay, make());
});

test('applyOverlay: does not change the input body', () => {
  const overlay = {
    nodes: { 'wf-1': { 'Call API': { parameters: { url: 'https://api.example.com', options: { timeout: null } }, credentials: { httpHeaderAuth: 'api-prod' } } } },
    settings: { availableInMCP: false, executionOrder: null },
    active: { 'wf-1': false, mongo: false },
    credentials: { mongo: { name: 'MongoDB prod', data: { connectionString: 'mongodb://db.example.com/app' } } },
    replace: { 'old.example.com': 'new.example.com' },
  };
  for (const [kind, id, make] of [['workflows', 'wf-1', workflow], ['credentials', 'mongo', credential], ['prompts', 'support', prompt]] as const) {
    const input = deepFreeze(make());
    const r = applyOverlay(kind, id, input, overlay);
    assert.deepEqual(input, make());
    assert.equal(r.touched, true);
  }
});

test('applyOverlay: an own "__proto__" key is data, in the body and in a patch', () => {
  const body = JSON.parse('{"name":"w","nodes":[{"name":"A","parameters":{"__proto__":{"keep":1}}}]}');
  const parameters = JSON.parse('{"__proto__":{"polluted":true}}');
  const r = applyOverlay('workflows', 'wf-1', body, { nodes: { 'wf-1': { A: { parameters } } } });
  const p = r.body.nodes[0].parameters;
  assert.equal(Object.getPrototypeOf(p), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(p, '__proto__')?.value, { keep: 1, polluted: true });
  assert.equal(({} as any).polluted, undefined);
  assert.deepEqual(r.added, ['nodes["wf-1"].A.parameters.__proto__.polluted'], 'polluted is new; __proto__ was there');
});

test('applyOverlay: replace changes text in every string value of every kind', () => {
  const overlay = { replace: { 'http://old.example.com:6333': 'https://vectors.example.com' } };
  const wf = applyOverlay('workflows', 'wf-1', workflow(), overlay);
  assert.equal(node(wf.body, 'Call API').parameters.url, 'https://vectors.example.com/v1');
  assert.equal(node(wf.body, 'Shape').parameters.jsCode, "const base = 'https://vectors.example.com';\nreturn [];", 'Code node JavaScript');
  assert.equal(wf.body.description, 'Calls https://vectors.example.com\n[n8c-managed]');
  assert.deepEqual(wf.replaced, ['http://old.example.com:6333']);
  const pr = applyOverlay('prompts', 'support', prompt(), overlay);
  assert.equal(pr.body.content, 'Search https://vectors.example.com first.', 'prompt contents');
  const pc = applyOverlay('promptContents', 'support', prompt(), { replace: { 'old.example.com': 'new.example.com' } });
  assert.deepEqual(pc.body.blocks, [{ text: 'new.example.com' }], 'strings inside arrays');
  const cred = applyOverlay('credentials', 'mongo', credential(), { replace: { 'dev.example.com': 'db.example.com' } });
  assert.equal(cred.body.data.connectionString, 'mongodb://db.example.com/app');
  assert.equal(cred.body.data.tls, true, 'other values are left alone');
});

test('applyOverlay: replace leaves keys, node ids, credential localIds, meta, node names and connections alone', () => {
  const body = workflow();
  body.nodes[0].id = 'old-id';
  body.nodes[0].credentials.httpHeaderAuth.id = 'old-cred';
  body.nodes[0].parameters.options['old-key'] = 'old value';
  body.meta.n8cLocalId = 'old-wf';
  body.nodes[1].name = 'old Shape';
  body.connections['Call API'].main[0][0].node = 'old Shape';
  const r = applyOverlay('workflows', 'wf-1', body, { replace: { old: 'new' } });
  const call = r.body.nodes[0];
  assert.equal(call.id, 'old-id');
  assert.equal(call.credentials.httpHeaderAuth.id, 'old-cred');
  assert.equal(call.credentials.httpHeaderAuth.name, 'API dev');
  assert.deepEqual(Object.keys(call.parameters.options), ['timeout', 'headers', 'old-key']);
  assert.equal(call.parameters.options['old-key'], 'new value');
  assert.deepEqual(r.body.meta, { n8cLocalId: 'old-wf' });
  assert.equal(r.body.nodes[1].name, 'old Shape', 'a node name is also a key in connections');
  assert.equal(r.body.connections['Call API'].main[0][0].node, 'old Shape');
  assert.equal(call.parameters.url, 'http://new.example.com:6333/v1');
  const pr = applyOverlay('prompts', 'p', { key: 'p', content: 'old', meta: { note: 'old' } }, { replace: { old: 'new' } });
  assert.deepEqual(pr.body, { key: 'p', content: 'new', meta: { note: 'old' } }, 'meta in every kind');
});

// What n8n reads as names rather than text, and pinData, which is never sent.
test('applyOverlay: replace leaves node and credential types, group node ids, a prompt\'s key and source, and pinData alone', () => {
  const body = workflow();
  body.nodes[0].type = 'n8n-nodes-old.httpRequest';
  body.nodeGroups = [{ name: 'old group', nodeIds: ['old-1'] }];
  body.pinData = { 'Call API': [{ json: { url: 'old' } }] };
  const r = applyOverlay('workflows', 'wf-1', body, { replace: { old: 'new' } });
  assert.equal(r.body.nodes[0].type, 'n8n-nodes-old.httpRequest');
  assert.deepEqual(r.body.nodeGroups, [{ name: 'new group', nodeIds: ['old-1'] }]);
  assert.deepEqual(r.body.pinData, { 'Call API': [{ json: { url: 'old' } }] });
  const cred = applyOverlay('credentials', 'c', { name: 'x', type: 'oldApi', data: { u: 'old' } }, { replace: { old: 'new' } });
  assert.deepEqual(cred.body, { name: 'x', type: 'oldApi', data: { u: 'new' } });
  for (const kind of ['prompts', 'promptContents']) {
    const pr = applyOverlay(kind, 'p', { key: 'old_key', source: 'old.md', content: 'old' }, { replace: { old: 'new' } });
    assert.deepEqual(pr.body, { key: 'old_key', source: 'old.md', content: 'new' });
  }
  const only = applyOverlay('workflows', 'wf-1', body, { replace: { 'n8n-nodes-old': 'x', 'old-1': 'y' } });
  assert.deepEqual(only.replaced, [], 'a key that matches only there matched nothing');
  assert.equal(only.touched, false);
  const other = applyOverlay('other', 't', { name: 'old', type: 'old', key: 'old', meta: { k: 'old' } }, { replace: { old: 'new' } });
  assert.deepEqual(other.body, { name: 'new', type: 'new', key: 'new', meta: { k: 'old' } }, 'any other kind: only meta');
});

test('applyOverlay: a longer key wins over a shorter one, and replaced text is not searched again', () => {
  const overlay = { replace: { 'old.example.com': 'new.example.com', 'http://old.example.com:6333': 'https://vectors.example.com' } };
  const r = applyOverlay('prompts', 'p', { content: 'http://old.example.com:6333/x and old.example.com' }, overlay);
  assert.equal(r.body.content, 'https://vectors.example.com/x and new.example.com');
  assert.deepEqual(r.replaced, ['old.example.com', 'http://old.example.com:6333'], 'in the overlay\'s order');
  // The longer key is applied first even where a shorter one starts earlier.
  const overlap = applyOverlay('prompts', 'p', { content: 'http://old.example.com:6333' }, { replace: { 'old.example.com': 'A', 'example.com:6333': 'B' } });
  assert.equal(overlap.body.content, 'http://old.B');
  assert.deepEqual(overlap.replaced, ['example.com:6333']);
  const chain = applyOverlay('prompts', 'p', { content: 'ab' }, { replace: { a: 'b', b: 'c' } });
  assert.equal(chain.body.content, 'bc');
  const grow = applyOverlay('prompts', 'p', { content: 'x.example.com' }, { replace: { 'example.com': 'example.com.example.com' } });
  assert.equal(grow.body.content, 'x.example.com.example.com');
});

test('applyOverlay: a replacement is inserted as written, $ patterns included', () => {
  const r = applyOverlay('prompts', 'p', { content: 'pw=old;' }, { replace: { old: "$& $1 $$ $' $`" } });
  assert.equal(r.body.content, "pw=$& $1 $$ $' $`;");
});

test('applyOverlay: replaced lists only the keys that matched this body', () => {
  const overlay = { replace: { 'old.example.com': 'new.example.com', 'never.example.com': 'x' } };
  const r = applyOverlay('workflows', 'wf-1', workflow(), overlay);
  assert.deepEqual(r.replaced, ['old.example.com']);
  const meta = applyOverlay('prompts', 'p', { content: 'none', meta: { url: 'old.example.com' } }, overlay);
  assert.deepEqual(meta.replaced, []);
  assert.equal(meta.touched, false);
});

test('applyOverlay: replace runs last, over what the other rules put in', () => {
  const overlay = {
    nodes: { 'wf-1': { Shape: { parameters: { url: 'http://old.example.com/a' } } } },
    settings: { errorWorkflow: 'http://old.example.com/err' },
    credentials: { mongo: { name: 'old.example.com', data: { uri: 'mongodb://old.example.com' } } },
    replace: { 'old.example.com': 'new.example.com' },
  };
  const wf = applyOverlay('workflows', 'wf-1', workflow(), overlay).body;
  assert.equal(node(wf, 'Shape').parameters.url, 'http://new.example.com/a');
  assert.equal(wf.settings.errorWorkflow, 'http://new.example.com/err');
  const cred = applyOverlay('credentials', 'mongo', credential(), overlay).body;
  assert.deepEqual(cred, { name: 'new.example.com', type: 'mongoDb', data: { uri: 'mongodb://new.example.com' } });
});

// What n8n gets is the body as JSON, so replace must see a URL or a Date as the
// text JSON.stringify makes of it.
test('applyOverlay: a body value with toJSON becomes what would be sent, before patching', () => {
  const body = workflow();
  const p0 = body.nodes[0].parameters;
  p0.url = new URL('http://old.example.com:6333/v1');
  p0.since = new Date(0);
  p0.custom = { toJSON: (key: string) => `key=${key} old.example.com` };
  p0.list = [{ toJSON: (key: string) => `item ${key}` }];
  p0.nested = { toJSON: () => ({ at: new Date(0), url: 'old.example.com' }) };
  const r = applyOverlay('workflows', 'wf-1', body, { replace: { 'old.example.com': 'new.example.com' } });
  const p = node(r.body, 'Call API').parameters;
  assert.equal(p.url, 'http://new.example.com:6333/v1');
  assert.equal(p.since, '1970-01-01T00:00:00.000Z');
  assert.equal(p.custom, 'key=custom new.example.com');
  assert.deepEqual(p.list, ['item 0']);
  assert.deepEqual(p.nested, { at: '1970-01-01T00:00:00.000Z', url: 'new.example.com' });
  assert.ok(p0.url instanceof URL, 'the input is not changed');
  const same = applyOverlay('workflows', 'wf-1', body, {});
  assert.equal(same.touched, false, 'the same JSON is not a change');
  assert.equal(node(same.body, 'Call API').parameters.since, '1970-01-01T00:00:00.000Z');
  assert.equal(applyOverlay('workflows', 'wf-1', body, undefined).body, body, 'no overlay: the body as given');
});

test('applyOverlay: a body that is not an object only gets replace', () => {
  assert.deepEqual(applyOverlay('prompts', 'p', 'old text', { replace: { old: 'new' }, settings: { timezone: 'UTC' } }), { body: 'new text', replaced: ['old'], touched: true, added: [] });
  assert.deepEqual(applyOverlay('workflows', 'wf-1', ['old'], { replace: { old: 'new' }, active: { 'wf-1': false } }).body, ['new']);
  assert.deepEqual(applyOverlay('credentials', 'mongo', null, { credentials: { mongo: { name: 'x' } } }).body, null);
});

// ---- checkOverlay ----------------------------------------------------------------

function tree(over: Record<string, unknown> = {}): any {
  return {
    env: 'prod',
    ids: {
      workflows: ['wf-1', 'wf-2', 'dev-tools'],
      credentials: ['mongo', 'api-dev', 'api-prod', 'cred-dev', 'openai-prod'],
      prompts: ['support'],
      promptContents: ['faq'],
    },
    nodes: {
      'wf-1': [{ name: 'Call API', credentialTypes: ['httpHeaderAuth', 'oAuth2Api'], referenced: false }, { name: 'Shape', credentialTypes: [], referenced: false }],
      'wf-2': [{ name: 'Start', credentialTypes: [], referenced: false }, { name: 'Twin', credentialTypes: [], referenced: false }, { name: 'Twin', credentialTypes: [], referenced: false }],
      'dev-tools': [{ name: 'Debug', credentialTypes: [], referenced: false }],
    },
    credentialType: { mongo: 'mongoDb', 'api-dev': 'httpHeaderAuth', 'api-prod': 'httpHeaderAuth', 'cred-dev': 'oAuth2Api', 'openai-prod': 'openAiApi' },
    replaced: ['http://old.example.com:6333'],
    ...over,
  };
}

test('nodesOf: each node\'s name, credential types, and whether text in the workflow names it', () => {
  assert.deepEqual(nodesOf(workflow()), [
    { name: 'Call API', credentialTypes: ['httpHeaderAuth', 'oAuth2Api'], referenced: false },
    { name: 'Shape', credentialTypes: [], referenced: false },
  ]);
  const used = workflow();
  used.nodes[1].parameters.jsCode = "return $('Call API').all();";
  assert.deepEqual(nodesOf(deepFreeze(used)).map((n) => n.referenced), [true, false], 'node names and connections do not count; the body is only read');
  assert.deepEqual(nodesOf({ name: 'no nodes' }), []);
  assert.deepEqual(nodesOf(null), []);
  assert.deepEqual(nodesOf({ nodes: [null, { id: 'x' }, { name: 'N', credentials: 'odd' }] }), [{ name: 'N', credentialTypes: [], referenced: false }]);
});

test('nodesOf: a name counts as used only between quotes or after $node.', () => {
  const body = (text: string) => ({ nodes: [{ name: 'Set', parameters: {} }, { name: 'Other', parameters: { v: text } }] });
  for (const [text, used] of [
    ['const s = new Set();', false],
    ['Calls the Set node', false],
    ["={{ $('Set').item.json.x }}", true],
    ['={{ $node["Set"].json.x }}', true],
    ['={{ `Set` }}', true],
    ['={{ $node.Set.json.x }}', true],
  ] as const) assert.equal(nodesOf(body(text))[0].referenced, used, text);
});

test('checkOverlay: a sound overlay and the empty overlay have no problems', () => {
  assert.deepEqual(checkOverlay({}, tree()), []);
  assert.deepEqual(checkOverlay({
    exclude: ['dev-tools', 'cred-dev', 'support', 'faq'],
    active: { 'wf-1': false },
    settings: { availableInMCP: false },
    replace: { 'http://old.example.com:6333': 'https://vectors.example.com' },
    forbid: ['old.example.com'],
    credentials: { mongo: { name: 'MongoDB prod', data: { connectionString: 'mongodb://db.example.com/app' } } },
    nodes: { 'wf-1': { 'Call API': { parameters: { url: 'https://api.example.com' }, credentials: { httpHeaderAuth: 'api-prod' } } } },
  }, tree()), []);
});

test('checkOverlay: a localId that does not exist', () => {
  const problems = checkOverlay({
    exclude: ['wf-9', 'support'],
    active: { 'wf-9': true, mongo: false },
    nodes: { 'wf-9': { A: { parameters: {} } } },
    credentials: { mong: { name: 'x' }, 'wf-1': { name: 'y' } },
  }, tree());
  assert.deepEqual(problems, [
    'n8c.overlay.prod.ts: exclude: no workflow, credential, prompt or data table has the localId "wf-9" — did you mean "wf-1"?',
    'n8c.overlay.prod.ts: active["wf-9"]: there is no workflow "wf-9" — did you mean "wf-1"?',
    'n8c.overlay.prod.ts: active.mongo: there is no workflow "mongo" — use a workflow\'s folder name',
    'n8c.overlay.prod.ts: credentials.mong: there is no credential "mong" — did you mean "mongo"?',
    'n8c.overlay.prod.ts: credentials["wf-1"]: there is no credential "wf-1" — check the credential\'s folder name',
    'n8c.overlay.prod.ts: nodes["wf-9"]: there is no workflow "wf-9" — did you mean "wf-1"?',
  ]);
});

test('checkOverlay: a node name that does not exist in that workflow', () => {
  assert.deepEqual(checkOverlay({ nodes: { 'wf-1': { 'Call APi': { parameters: {} }, 'Something else': { parameters: {} } } } }, tree()), [
    'n8c.overlay.prod.ts: nodes["wf-1"]["Call APi"]: workflow "wf-1" has no node "Call APi" — did you mean "Call API"?',
    'n8c.overlay.prod.ts: nodes["wf-1"]["Something else"]: workflow "wf-1" has no node "Something else" — use the name n8n shows on the node',
  ]);
  const unknownNodes = tree({ nodes: {} });
  assert.deepEqual(checkOverlay({ nodes: { 'wf-1': { A: { parameters: {} } } } }, unknownNodes), [
    'n8c.overlay.prod.ts: nodes["wf-1"].A: workflow "wf-1" has no node "A" — use the name n8n shows on the node',
  ]);
});

test('checkOverlay: two nodes with the same name', () => {
  assert.deepEqual(checkOverlay({ nodes: { 'wf-2': { Twin: { parameters: { a: 1 } }, Start: { parameters: {} } } } }, tree()), [
    'n8c.overlay.prod.ts: nodes["wf-2"].Twin: workflow "wf-2" has 2 nodes named "Twin" — rename one, so the patch has a single target',
  ]);
});

test('checkOverlay: a credential localId that does not exist or is excluded', () => {
  const problems = checkOverlay({
    exclude: ['cred-dev'],
    credentials: { 'cred-dev': { name: 'x' } },
    nodes: { 'wf-1': { 'Call API': { credentials: { httpHeaderAuth: 'api-prd', oAuth2Api: 'cred-dev' } } } },
  }, tree());
  assert.deepEqual(problems, [
    'n8c.overlay.prod.ts: credentials["cred-dev"]: credential "cred-dev" is excluded, so it is not deployed — remove one of the two',
    'n8c.overlay.prod.ts: nodes["wf-1"]["Call API"].credentials.httpHeaderAuth: there is no credential "api-prd" — did you mean "api-prod"?',
    'n8c.overlay.prod.ts: nodes["wf-1"]["Call API"].credentials.oAuth2Api: credential "cred-dev" is excluded, so the node would point at nothing — bind a credential this environment deploys',
  ]);
});

// Adding a sign-in is one of the overlay's main uses: `authentication` plus a
// credential on a node that has none in the shared files.
test('checkOverlay: a binding may add a credential type the node does not have yet', () => {
  assert.deepEqual(checkOverlay({
    nodes: { 'wf-1': { Shape: { parameters: { authentication: 'predefinedCredentialType' }, credentials: { openAiApi: 'openai-prod' } } } },
  }, tree()), []);
});

test('checkOverlay: the key of a binding must be the credential\'s own type', () => {
  const problems = checkOverlay({
    nodes: { 'wf-1': { 'Call API': { credentials: { httpHeaderAuht: 'api-prod', oAuth2Api: 'openai-prod' } }, Shape: { credentials: { openAiApi: 'mongo' } } } },
  }, tree());
  assert.deepEqual(problems, [
    'n8c.overlay.prod.ts: nodes["wf-1"]["Call API"].credentials.httpHeaderAuht: credential "api-prod" has type httpHeaderAuth, not httpHeaderAuht — the key must be the credential\'s type',
    'n8c.overlay.prod.ts: nodes["wf-1"]["Call API"].credentials.oAuth2Api: credential "openai-prod" has type openAiApi, not oAuth2Api — the key must be the credential\'s type',
    'n8c.overlay.prod.ts: nodes["wf-1"].Shape.credentials.openAiApi: credential "mongo" has type mongoDb, not openAiApi — the key must be the credential\'s type',
  ]);
  const unknown = tree({ credentialType: {} });
  assert.deepEqual(checkOverlay({ nodes: { 'wf-1': { Shape: { credentials: { openAiApi: 'mongo' } } } } }, unknown), [], 'a type the tree does not know is not checked');
});

test('checkOverlay: null must name a binding the node has', () => {
  const problems = checkOverlay({
    nodes: { 'wf-1': { 'Call API': { credentials: { oAuth2Api: null, httpHeaderAuht: null, openAiApi: null } }, Shape: { credentials: { openAiApi: null } } } },
  }, tree());
  assert.deepEqual(problems, [
    'n8c.overlay.prod.ts: nodes["wf-1"]["Call API"].credentials.httpHeaderAuht: node "Call API" has no httpHeaderAuht credential to remove — did you mean "httpHeaderAuth"?',
    'n8c.overlay.prod.ts: nodes["wf-1"]["Call API"].credentials.openAiApi: node "Call API" has no openAiApi credential to remove — it has httpHeaderAuth, oAuth2Api',
    'n8c.overlay.prod.ts: nodes["wf-1"].Shape.credentials.openAiApi: node "Shape" has no openAiApi credential to remove — it has none',
  ]);
  assert.deepEqual(checkOverlay({ nodes: { 'wf-2': { Twin: { credentials: { x: null } } } } }, tree()), [
    'n8c.overlay.prod.ts: nodes["wf-2"].Twin: workflow "wf-2" has 2 nodes named "Twin" — rename one, so the patch has a single target',
  ]);
});

test('checkOverlay: a missing node still has its credential localIds checked', () => {
  assert.deepEqual(checkOverlay({ nodes: { 'wf-2': { Twin: { credentials: { x: 'nope' } } } } }, tree()), [
    'n8c.overlay.prod.ts: nodes["wf-2"].Twin: workflow "wf-2" has 2 nodes named "Twin" — rename one, so the patch has a single target',
    'n8c.overlay.prod.ts: nodes["wf-2"].Twin.credentials.x: there is no credential "nope" — check the credential\'s folder name',
  ]);
});

test('checkOverlay: active or nodes for an excluded workflow', () => {
  assert.deepEqual(checkOverlay({
    exclude: ['dev-tools'],
    active: { 'dev-tools': true },
    nodes: { 'dev-tools': { Debug: { parameters: {} } } },
  }, tree()), [
    'n8c.overlay.prod.ts: active["dev-tools"]: workflow "dev-tools" is excluded, so it is not deployed — remove one of the two',
    'n8c.overlay.prod.ts: nodes["dev-tools"]: workflow "dev-tools" is excluded, so it is not deployed — remove one of the two',
  ]);
});

test('checkOverlay: a replace key that matched nothing in the whole tree', () => {
  assert.deepEqual(checkOverlay({ replace: { 'http://old.example.com:6333': 'a', 'old.example.org': 'b' } }, tree()), [
    'n8c.overlay.prod.ts: replace["old.example.org"]: matched nothing in what this environment deploys — fix the text, or remove the key',
  ]);
  assert.deepEqual(checkOverlay({ replace: { x: 'y' } }, tree({ replaced: [] })).length, 1);
});

test('checkOverlay: names the overlay file of the tree\'s environment in every message', () => {
  const problems = checkOverlay({
    exclude: ['nope'], active: { nope: true }, credentials: { nope: {} }, replace: { nope: 'x' },
    nodes: { 'wf-1': { nope: {} }, 'wf-2': { Twin: {} }, nope: {} },
  }, tree({ env: 'staging' }));
  assert.equal(problems.length, 7);
  for (const p of problems) assert.match(p, /^n8c\.overlay\.staging\.ts: /);
});

test('checkOverlay: a tree without some kinds has none of their localIds', () => {
  assert.deepEqual(checkOverlay({ exclude: ['support'], credentials: { mongo: {} } }, tree({ ids: {} })), [
    'n8c.overlay.prod.ts: exclude: no workflow, credential, prompt or data table has the localId "support" — check the folder name',
    'n8c.overlay.prod.ts: credentials.mongo: there is no credential "mongo" — check the credential\'s folder name',
  ]);
});

// ---- findForbidden ---------------------------------------------------------------

test('findForbidden: where the text is, by path and node name', () => {
  assert.deepEqual(findForbidden(workflow(), ['old.example.com']), [
    { text: 'old.example.com', path: 'nodes[0].parameters.url', node: 'Call API' },
    { text: 'old.example.com', path: 'nodes[1].parameters.jsCode', node: 'Shape' },
    { text: 'old.example.com', path: 'description' },
  ]);
  assert.deepEqual(findForbidden(prompt(), ['old.example.com']), [
    { text: 'old.example.com', path: 'content' },
    { text: 'old.example.com', path: 'blocks[0].text' },
  ]);
});

test('findForbidden: nothing found, nothing forbidden, or an empty entry gives no hits', () => {
  assert.deepEqual(findForbidden(workflow(), ['gone.example.com']), []);
  assert.deepEqual(findForbidden(workflow(), []), []);
  assert.deepEqual(findForbidden(workflow(), ['']), []);
});

test('findForbidden: each text once per string; several texts in one string each count', () => {
  const body = { content: 'old.example.com, old.example.com and staging.example.com' };
  assert.deepEqual(findForbidden(body, ['old.example.com', 'staging.example.com', 'prod.example.com']), [
    { text: 'old.example.com', path: 'content' },
    { text: 'staging.example.com', path: 'content' },
  ]);
});

test('findForbidden: case does not hide the text, and text is reported as the overlay wrote it', () => {
  assert.deepEqual(findForbidden({ url: 'HTTP://OLD.Example.COM/x' }, ['old.example.com']), [{ text: 'old.example.com', path: 'url' }]);
});

test('findForbidden: never reports the rest of the string', () => {
  const body = { nodes: [{ name: 'Call', parameters: { url: 'https://old.example.com/?token=s3cr3t-tok' } }] };
  const hits = findForbidden(body, ['old.example.com']);
  assert.deepEqual(hits, [{ text: 'old.example.com', path: 'nodes[0].parameters.url', node: 'Call' }]);
  assert.ok(!JSON.stringify(hits).includes('s3cr3t'));
});

test('findForbidden: object keys are searched too, and a key holding the text is never printed', () => {
  const body = {
    'old.example.com?k=s3cr3t': 1,
    nodes: [{ name: 'Call', parameters: { headers: { 'X-old.example.com-k=s3cr3t': { v: 'old.example.com' } } } }],
  };
  const hits = findForbidden(body, ['old.example.com']);
  assert.deepEqual(hits, [
    { text: 'old.example.com', path: '[<key>]' },
    { text: 'old.example.com', path: 'nodes[0].parameters.headers[<key>]', node: 'Call' },
    { text: 'old.example.com', path: 'nodes[0].parameters.headers[<key>].v', node: 'Call' },
  ]);
  assert.ok(!JSON.stringify(hits).includes('s3cr3t'));
});

test('findForbidden: meta, ids and connections are searched, since they are sent too', () => {
  const body = workflow();
  body.nodes[0].parameters.url = 'https://api.example.com';
  body.nodes[1].parameters.jsCode = 'return [];';
  body.description = '';
  body.meta.origin = 'old.example.com';
  body.connections['Call API'].main[0][0].type = 'old.example.com';
  assert.deepEqual(findForbidden(body, ['old.example.com']).map((h) => h.path), ['connections["Call API"].main[0][0].type', 'meta.origin']);
});

test('findForbidden: a node without a name, a body that is a string, and other values', () => {
  assert.deepEqual(findForbidden({ nodes: [{ parameters: { u: 'old.example.com' } }, 'old.example.com'] }, ['old.example.com']), [
    { text: 'old.example.com', path: 'nodes[0].parameters.u' },
    { text: 'old.example.com', path: 'nodes[1]' },
  ]);
  assert.deepEqual(findForbidden('see old.example.com', ['old.example.com']), [{ text: 'old.example.com', path: '(body)' }]);
  assert.deepEqual(findForbidden({ n: 1, b: true, z: null, d: undefined }, ['1', 'true', 'null']), []);
  assert.deepEqual(findForbidden({ list: { nodes: [{ name: 'Nested', u: 'old.example.com' }] } }, ['old.example.com']),
    [{ text: 'old.example.com', path: 'list.nodes[0].u' }], 'only the body\'s own nodes name a node');
});

test('findForbidden: a value with toJSON is searched as what would be sent', () => {
  assert.deepEqual(findForbidden({ url: new URL('http://old.example.com/x'), at: [new Date(0)] }, ['old.example.com', '1970']), [
    { text: 'old.example.com', path: 'url' },
    { text: '1970', path: 'at[0]' },
  ]);
});

// Code and JSON inside a parameter escape what they hold: a regular expression
// writes old\.example\.com, JSON may write http:\/\/, and so may a string twice over.
test('findForbidden: text whose slashes or characters are escaped is found too, in any case', () => {
  const body = {
    regex: 'return /old\\.example\\.com/.test(url);',
    json: '{"url":"http:\\/\\/old.example.com\\/x"}',
    unicode: 'old\\u002eexample\\u002Ecom',
    brace: 'old\\u{2e}example\\x2ecom',
    twice: "new RegExp('old\\\\.example\\\\.com')",
    upper: 'OLD\\.EXAMPLE\\.COM',
    plain: 'nothing here',
  };
  assert.deepEqual(findForbidden(body, ['old.example.com', 'HTTP://old.example.com']), [
    { text: 'old.example.com', path: 'regex' },
    { text: 'old.example.com', path: 'json' },
    { text: 'HTTP://old.example.com', path: 'json' },
    { text: 'old.example.com', path: 'unicode' },
    { text: 'old.example.com', path: 'brace' },
    { text: 'old.example.com', path: 'twice' },
    { text: 'old.example.com', path: 'upper' },
  ]);
  assert.deepEqual(findForbidden({ tab: 'x\\ty' }, ['x\ty']), [{ text: 'x\ty', path: 'tab' }], 'a control escape reads as its character');
  assert.deepEqual(findForbidden({ s: 'no such code point \\u{110000}, a lone \\' }, ['old.example.com']), []);
});

test('findForbidden: an escaped key or node name holding the text is never printed', () => {
  const body = { 'http:\\/\\/old.example.com?k=s3cr3t': 1, nodes: [{ name: 'Fetch old\\.example\\.com', parameters: { u: 'old\\.example\\.com' } }] };
  const hits = findForbidden(body, ['old.example.com']);
  assert.deepEqual(hits, [
    { text: 'old.example.com', path: '[<key>]' },
    { text: 'old.example.com', path: 'nodes[0].name' },
    { text: 'old.example.com', path: 'nodes[0].parameters.u' },
  ]);
  assert.ok(!JSON.stringify(hits).includes('s3cr3t'));
});

test('findForbidden: does not change the body', () => {
  const body = deepFreeze(workflow());
  findForbidden(body, ['old.example.com']);
  assert.deepEqual(body, workflow());
});

test('findForbidden: a node name holding the text is not printed as the node', () => {
  const body = { nodes: [{ name: 'Fetch old.example.com?token=s3cr3t', parameters: { url: 'http://old.example.com' } }] };
  const hits = findForbidden(body, ['old.example.com']);
  assert.deepEqual(hits, [
    { text: 'old.example.com', path: 'nodes[0].name' },
    { text: 'old.example.com', path: 'nodes[0].parameters.url' },
  ]);
  assert.ok(!JSON.stringify(hits).includes('s3cr3t'));
});

// ---- variables in keys -------------------------------------------------------------

test('loadOverlay: a key made from a variable shows as [<key>] in an error', async () => {
  const src = "export default ({ vars }) => ({ replace: { [vars.require('OLD_KEY')]: vars.optional('NEW_KEY') } });\n";
  await withOverlay(src, async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx('prod', { OLD_KEY: 'dev-key-abc123' })), (e: Error) => {
      assert.ok(!e.message.includes('dev-key-abc123'), e.message);
      assert.match(e.message, /^n8c\.overlay\.prod\.ts: replace\[<key>\] is undefined/);
      return true;
    });
  });
  const typo = "export default ({ vars }) => ({ credentials: { ['db-' + vars.require('HOST')]: { nmae: 'x' } } });\n";
  await withOverlay(typo, async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx('prod', { HOST: 'db.example.com' })), /^Error: n8c\.overlay\.prod\.ts: credentials\[<key>\]: unknown key "nmae"/);
  });
});

// The owner typed a key that stands in the file, so it is shown even when it shares
// a few characters with a value (https://, mongodb://, prod); one made from a
// variable is hidden.
test('loadOverlay: a key typed in the file is shown, even when it holds part of a variable\'s value', async () => {
  const typed = "export default ({ vars }) => ({ settings: { timezone: vars.require('E') }, credentials: { 'mongo-prod': { name: 1 } } });\n";
  await withOverlay(typed, async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx('prod', { E: 'prod' })), /^Error: n8c\.overlay\.prod\.ts: credentials\["mongo-prod"\]\.name must be a string, got number$/);
  });
  const made = "export default ({ vars }) => ({ settings: { timezone: vars.require('E') }, credentials: { ['mongo-' + vars.require('E')]: { name: 1 } } });\n";
  await withOverlay(made, async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx('prod', { E: 'prod' })), /^Error: n8c\.overlay\.prod\.ts: credentials\[<key>\]\.name must be a string, got number$/);
  });
});

test('checkOverlay: replace keys typed in the file are shown beside https:// and mongodb:// values', async () => {
  const src = "export default ({ vars }) => ({ replace: { 'https://old.exampel.com': vars.require('URL'), 'mongodb://old.exmple.org': vars.require('DB') } });\n";
  await withOverlay(src, async (cwd) => {
    const overlay = await loadOverlay(cwd, ctx('prod', { URL: 'https://new.example.com', DB: 'mongodb://db.example.com/app' }));
    assert.deepEqual(checkOverlay(overlay!, tree()), [
      'n8c.overlay.prod.ts: replace["https://old.exampel.com"]: matched nothing in what this environment deploys — fix the text, or remove the key',
      'n8c.overlay.prod.ts: replace["mongodb://old.exmple.org"]: matched nothing in what this environment deploys — fix the text, or remove the key',
    ]);
  });
});

// Node names and types come from the shared files, not from a variable; a node
// name is hidden only when it holds a replace key that is hidden.
test('checkOverlay: names from the shared files are shown, unless they hold a hidden key', async () => {
  const t = tree({ nodes: { 'wf-1': [{ name: 'Fetch old.example.com', credentialTypes: [], referenced: true }] }, replaced: ['old.example.com'] });
  const typed = "export default ({ vars }) => ({ replace: { 'old.example.com': vars.require('NEW') } });\n";
  await withOverlay(typed, async (cwd) => {
    const overlay = await loadOverlay(cwd, ctx('prod', { NEW: 'https://new.example.com' }));
    assert.match(checkOverlay(overlay!, t)[0], /^n8c\.overlay\.prod\.ts: replace\["old\.example\.com"\]: node "Fetch old\.example\.com" in workflow "wf-1" holds this text/);
  });
  const made = "export default ({ vars }) => ({ replace: { [vars.require('OLD')]: 'x' } });\n";
  await withOverlay(made, async (cwd) => {
    const overlay = await loadOverlay(cwd, ctx('prod', { OLD: 'old.example.com' }));
    assert.match(checkOverlay(overlay!, t)[0], /^n8c\.overlay\.prod\.ts: replace\[<key>\]: node <hidden> in workflow "wf-1" holds this text/);
  });
  const types = "export default ({ vars }) => ({ nodes: { 'wf-1': { 'Call API': { credentials: { oAuth2Api: vars.require('C') } } } } });\n";
  await withOverlay(types, async (cwd) => {
    const overlay = await loadOverlay(cwd, ctx('prod', { C: 'api-prod' }));
    assert.deepEqual(checkOverlay(overlay!, tree({ ids: { workflows: ['wf-1'], credentials: ['api-prod'] }, credentialType: { 'api-prod': 'httpHeaderAuth' } })), [
      'n8c.overlay.prod.ts: nodes["wf-1"]["Call API"].credentials.oAuth2Api: credential <hidden> has type httpHeaderAuth, not oAuth2Api — the key must be the credential\'s type',
    ]);
  });
});

test('checkOverlay: a localId holding part of a variable\'s value, or a short one, is not printed or guessed at', async () => {
  const src = "export default ({ vars }) => ({ exclude: [vars.require('S').slice(0, 7) + '-x', 'x-' + vars.require('ONE'), vars.require('NEAR')] });\n";
  await withOverlay(src, async (cwd) => {
    const overlay = await loadOverlay(cwd, ctx('prod', { S: 'abcdef-secret-1', ONE: '7', NEAR: 'wf-9' }));
    assert.deepEqual(checkOverlay(overlay!, tree()), [
      'n8c.overlay.prod.ts: exclude: no workflow, credential, prompt or data table has the localId <hidden> — check the folder name',
      'n8c.overlay.prod.ts: exclude: no workflow, credential, prompt or data table has the localId <hidden> — check the folder name',
      'n8c.overlay.prod.ts: exclude: no workflow, credential, prompt or data table has the localId <hidden> — check the folder name',
    ], 'no "did you mean wf-1": it would tell how close the value is');
  });
});

test('checkOverlay: a replace key made from a variable is not printed', async () => {
  const src = "export default ({ vars }) => ({ replace: { [vars.require('OLD_KEY')]: vars.require('NEW_KEY'), 'old.example.org': 'x' } });\n";
  await withOverlay(src, async (cwd) => {
    const overlay = await loadOverlay(cwd, ctx('prod', { OLD_KEY: 'dev-key-abc123', NEW_KEY: 'prod-key-xyz789' }));
    assert.deepEqual(checkOverlay(overlay!, tree()), [
      'n8c.overlay.prod.ts: replace[<key>]: matched nothing in what this environment deploys — fix the text, or remove the key',
      'n8c.overlay.prod.ts: replace["old.example.org"]: matched nothing in what this environment deploys — fix the text, or remove the key',
    ]);
  });
});

test('applyOverlay: an overlay may set settings.timeSavedMode', () => {
  assert.equal((applyOverlay('workflows', 'wf-1', workflow(), { settings: { timeSavedMode: 'dynamic' } }).body as any).settings.timeSavedMode, 'dynamic');
});

test('applyOverlay: checks an overlay that did not come from loadOverlay', () => {
  const cases: [any, RegExp][] = [
    [{ active: { 'wf-1': undefined } }, /^Error: overlay: active\["wf-1"\] is undefined/],
    [{ credentials: { mongo: { data: { a: undefined } } } }, /^Error: overlay: credentials\.mongo\.data\.a is undefined/],
    [{ settings: { list: [1, undefined] } }, /^Error: overlay: settings\.list\[1\] is undefined/],
    [{ replace: { '': 'x' } }, /^Error: overlay: replace has an empty key/],
    [{ setting: {} }, /^Error: overlay: unknown key "setting" — did you mean "settings"\?/],
  ];
  for (const [overlay, re] of cases) assert.throws(() => applyOverlay('workflows', 'wf-1', workflow(), overlay), re);
});

test('checkOverlay: checks the shape of an overlay that did not come from loadOverlay', () => {
  const cases: [any, RegExp][] = [
    [{ setting: {} }, /^Error: overlay: unknown key "setting" — did you mean "settings"\?$/],
    [{ exclude: 'wf-1' }, /^Error: overlay: exclude must be an array of localIds, got string$/],
    [{ nodes: { 'wf-1': { 'Call API': { credentials: { httpHeaderAuth: 1 } } } } }, /^Error: overlay: nodes\["wf-1"\]\["Call API"\]\.credentials\.httpHeaderAuth must be a credential localId/],
    [{ credentials: { mongo: { data: { since: new Date(0) } } } }, /^Error: overlay: credentials\.mongo\.data\.since is an instance of Date/],
  ];
  for (const [overlay, re] of cases) assert.throws(() => checkOverlay(overlay, tree()), re);
});

// replace changes an expression that names the node ($('Fetch old.example.com'))
// but not the name, so the two would part; with nothing naming it, nothing breaks.
test('checkOverlay: a replace key inside a node name is a problem only where text in the workflow names the node', () => {
  const t = tree({
    nodes: {
      'wf-1': [{ name: 'Fetch old.example.com', credentialTypes: [], referenced: true }, { name: 'Note old.example.com', credentialTypes: [], referenced: false }],
      'dev-tools': [{ name: 'Debug old.example.com', credentialTypes: [], referenced: true }],
    },
    replaced: ['old.example.com'],
  });
  assert.deepEqual(checkOverlay({ exclude: ['dev-tools'], replace: { 'old.example.com': 'new.example.com' } }, t), [
    'n8c.overlay.prod.ts: replace["old.example.com"]: node "Fetch old.example.com" in workflow "wf-1" holds this text, and an expression or code there names the node; replace would change that text but not the name — replace a longer text the name does not hold, such as the whole address rather than the host name, or rename the node',
  ]);
});

// Renaming a workflow's or credential's folder changes its localId, so n8c would
// create it on n8n a second time; a prompt's folder can be renamed.
test('checkOverlay: a localId in two kinds is a problem for exclude, which removes it from each', () => {
  const t = tree({ ids: { workflows: ['wf-1', 'shared', 'mixed'], credentials: ['shared', 'mongo'], prompts: ['support', 'mixed'], promptContents: ['support'] } });
  assert.deepEqual(checkOverlay({ exclude: ['shared', 'support', 'mixed', 'wf-1'] }, t), [
    'n8c.overlay.prod.ts: exclude: the localId "shared" is in workflows and credentials, and exclude removes it from each — renaming a folder changes its localId, so n8c would create that one on n8n again, as a new one',
    'n8c.overlay.prod.ts: exclude: the localId "support" is in prompts and promptContents, and exclude removes it from each — rename its folder in prompts or promptContents',
    'n8c.overlay.prod.ts: exclude: the localId "mixed" is in workflows and prompts, and exclude removes it from each — rename its folder in prompts',
  ]);
});

test('loadOverlay: an error the file throws is not shown when it holds part of a variable\'s value, but its type, line and variable are', async () => {
  const cases: [string, Record<string, string>, string][] = [
    ["({ vars }) => {\n  const sa = vars.require('SA');\n  return { credentials: { sa: { data: JSON.parse(sa) } } };\n}", { SA: 'sk-live-abcdef123456' },
      ':3: evaluating it failed (SyntaxError); the message is not shown, because it holds the value of SA'],
    ["({ vars }) => ({ settings: { timezone: BigInt(vars.require('N')) } })", { N: 'tok-abcdef123' },
      ':1: evaluating it failed (SyntaxError); the message is not shown, because it holds the value of N'],
    ["({ vars }) => { throw new Error('bad ' + vars.require('P')); }", { P: 'abc' },
      ':1: evaluating it failed (Error); the message is not shown, because it holds the value of P'],
    ["({ vars }) => { throw vars.require('P'); }", { P: 'abcdefgh' },
      ': evaluating it failed (string); the message is not shown, because it holds the value of P'],
    // A common value hides an error that has nothing to do with it: say what can be said.
    ["({ vars }) => {\n  const on = vars.require('ENABLED') === 'true';\n  throw new TypeError('expected a list, got ' + on);\n}", { ENABLED: 'true' },
      ':3: evaluating it failed (TypeError); the message is not shown, because it holds the value of ENABLED'],
    ["({ vars }) => { vars.require('A'); vars.require('A'); throw new Error(vars.require('A') + vars.require('B') + vars.require('C')); }",
      { A: 'alpha-123456', B: 'beta-1234567', C: 'gamma-123456' },
      ':1: evaluating it failed (Error); the message is not shown, because it holds the value of A, B and C'],
  ];
  for (const [fn, values, rest] of cases) {
    await withOverlay(`export default ${fn};\n`, async (cwd) => {
      await assert.rejects(loadOverlay(cwd, ctx('prod', values)), (e: Error) => {
        assert.equal(e.message, `n8c.overlay.prod.ts${rest}`);
        assert.equal(e.cause, undefined, 'the original error would carry the value');
        return true;
      });
    });
  }
});

test('loadOverlay: a missing variable\'s error is shown whole, even beside other values', async () => {
  const src = "export default ({ vars }) => ({ settings: { timezone: vars.require('ENV_LABEL'), errorWorkflow: vars.require('MISSING') } });\n";
  await withOverlay(src, async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx('prod', { ENV_LABEL: 'prod' })), /^Error: n8c\.overlay\.prod\.ts:1: variable MISSING is not set for prod$/);
  });
});

test('loadOverlay: an error that holds no variable\'s value is shown, with no cause attached', async () => {
  const src = "export default ({ vars }) => { vars.require('REGION'); vars.require('EMPTY'); throw new Error('no such region'); };\n";
  await withOverlay(src, async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx('prod', { REGION: 'eu-west-secret', EMPTY: '' })), (e: Error) => {
      assert.equal(e.message, 'n8c.overlay.prod.ts:1: no such region');
      assert.equal(e.cause, undefined);
      return true;
    });
  });
});

test('loadOverlay: an unknown key made from a variable is not printed', async () => {
  const src = "export default ({ vars }) => ({ credentials: { db: { [vars.require('S')]: 'x' } } });\n";
  await withOverlay(src, async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx('prod', { S: 's3cr3t-value-123' })),
      /^Error: n8c\.overlay\.prod\.ts: credentials\.db: unknown key <hidden> — did you mean "name"\?$/);
  });
});

test('checkOverlay: a localId made from a variable is not printed, whatever its length', async () => {
  const src = `export default ({ vars }) => ({
  exclude: [vars.require('X')],
  credentials: { [vars.require('C')]: { name: 'x' }, [vars.require('D')]: {} },
  nodes: { 'wf-1': { 'Call API': { credentials: { httpHeaderAuth: vars.require('C'), [vars.require('T')]: 'api-prod' } } } },
});
`;
  await withOverlay(src, async (cwd) => {
    const values = { X: 'wf-secret-111', C: 'cred-secret-222', D: 'db', T: 'type-secret-333' };
    const problems = checkOverlay((await loadOverlay(cwd, ctx('prod', values)))!, tree());
    assert.deepEqual(problems, [
      'n8c.overlay.prod.ts: exclude: no workflow, credential, prompt or data table has the localId <hidden> — check the folder name',
      'n8c.overlay.prod.ts: credentials[<key>]: there is no credential <hidden> — check the credential\'s folder name',
      'n8c.overlay.prod.ts: credentials[<key>]: there is no credential <hidden> — check the credential\'s folder name',
      'n8c.overlay.prod.ts: nodes["wf-1"]["Call API"].credentials.httpHeaderAuth: there is no credential <hidden> — check the credential\'s folder name',
      'n8c.overlay.prod.ts: nodes["wf-1"]["Call API"].credentials[<key>]: credential "api-prod" has type httpHeaderAuth, not <hidden> — the key must be the credential\'s type',
    ]);
    for (const p of problems) for (const v of Object.values(values)) assert.ok(!p.includes(`"${v}"`) && !p.includes(` ${v} `), p);
  });
});

// ---- checkTriggers -------------------------------------------------------------

const WEBHOOK = 'n8n-nodes-base.webhook';
const FORM = 'n8n-nodes-base.formTrigger';
const CHAT = '@n8n/n8n-nodes-langchain.chatTrigger';
const MCP = '@n8n/n8n-nodes-langchain.mcpTrigger';

function trigger(name: string, type: string, typeVersion: number, parameters: Record<string, unknown> = {}, credentials?: Record<string, unknown>): any {
  return { name, type, typeVersion, parameters, ...(credentials ? { credentials } : {}) };
}
// Bodies after the overlay, one per workflow this environment deploys.
function deployed(nodes: Record<string, any[]>, active: Record<string, boolean> = {}): Record<string, unknown> {
  return Object.fromEntries(Object.entries(nodes).map(([id, n]) => [id, { name: id, active: active[id] ?? false, nodes: n, connections: {} }]));
}
const triggerTree = (ids: string[]) => tree({ ids: { workflows: ids, credentials: ['basic'], prompts: [], promptContents: [] } });
const PFX = 'n8c.overlay.prod.ts: ';

test('checkTriggers: without a triggers key nothing is checked', () => {
  const wfs = deployed({ hooks: [trigger('Hook', WEBHOOK, 2), trigger('Form', FORM, 1)] }, { hooks: true });
  assert.deepEqual(checkTriggers({}, triggerTree(['hooks']), wfs), []);
});

test('checkTriggers: with the key, even empty, every enabled trigger of a deployed workflow must be listed', () => {
  const wfs = deployed({
    hooks: [trigger('Hook', WEBHOOK, 2), trigger('Form', FORM, 2.6), trigger('Chat', CHAT, 1.5), trigger('MCP', MCP, 2.1),
      { ...trigger('Old hook', WEBHOOK, 2), disabled: true }, trigger('Schedule', 'n8n-nodes-base.scheduleTrigger', 1.2), trigger('Wait', 'n8n-nodes-base.wait', 1.1)],
  });
  assert.deepEqual(checkTriggers({ triggers: {} }, triggerTree(['hooks', 'dev']), wfs), [
    PFX + 'triggers.hooks.Hook: webhook "Hook" in workflow "hooks" is not listed — list it as signIn, inactive or open',
    PFX + 'triggers.hooks.Form: form trigger "Form" in workflow "hooks" is not listed — list it as signIn, inactive or open',
    PFX + 'triggers.hooks.Chat: chat trigger "Chat" in workflow "hooks" is not listed — list it as signIn, inactive or open',
    PFX + 'triggers.hooks.MCP: MCP trigger "MCP" in workflow "hooks" is not listed — list it as signIn, inactive or open',
  ]);
  // An excluded workflow is not deployed, so it is not passed in, and its triggers need no entry.
  assert.deepEqual(checkTriggers({ exclude: ['hooks'], triggers: {} }, triggerTree(['hooks']), {}), []);
});

test('checkTriggers: a listed workflow or node that does not exist, is excluded, or is not such a trigger', () => {
  const wfs = deployed({ hooks: [trigger('Hook', WEBHOOK, 2), trigger('Set', 'n8n-nodes-base.set', 3.4), trigger('Twin', WEBHOOK, 2), trigger('Twin', WEBHOOK, 2)] });
  const problems = checkTriggers({
    exclude: ['dev'],
    triggers: { hoks: { Hook: 'open' }, dev: { Hook: 'open' }, hooks: { Hook: 'open', Hok: 'open', Set: 'open', Twin: 'open' } },
  }, triggerTree(['hooks', 'dev']), wfs);
  assert.deepEqual(problems, [
    PFX + 'triggers.hoks: there is no workflow "hoks" — did you mean "hooks"?',
    PFX + 'triggers.dev: workflow "dev" is excluded, so it is not deployed — remove one of the two',
    PFX + 'triggers.hooks.Hok: workflow "hooks" has no node "Hok" — did you mean "Hook"?',
    PFX + 'triggers.hooks.Set: node "Set" is a n8n-nodes-base.set, not a webhook, form, chat or MCP trigger — remove it from triggers',
    PFX + 'triggers.hooks.Twin: workflow "hooks" has 2 nodes named "Twin" — rename one, so the rule has a single target',
  ]);
});

test('checkTriggers: open asks nothing; inactive asks that the workflow is not active', () => {
  const nodes = { a: [trigger('Hook', WEBHOOK, 2)], b: [trigger('Form', FORM, 2.6)], c: [trigger('Chat', CHAT, 1.5)], d: [trigger('MCP', MCP, 2.1)] };
  const all = (rule: 'open' | 'inactive') => ({ triggers: { a: { Hook: rule }, b: { Form: rule }, c: { Chat: rule }, d: { MCP: rule } } });
  const ids = triggerTree(['a', 'b', 'c', 'd']);
  const active = { a: true, b: true, c: true, d: true };
  assert.deepEqual(checkTriggers(all('open'), ids, deployed(nodes, active)), []);
  assert.deepEqual(checkTriggers(all('inactive'), ids, deployed(nodes)), []);
  assert.deepEqual(checkTriggers(all('inactive'), ids, deployed(nodes, active)), ['a Hook', 'b Form', 'c Chat', 'd MCP'].map((s) => {
    const [wf, node] = s.split(' ');
    return PFX + `triggers.${wf}.${node}: workflow "${wf}" is active, and "${node}" is listed as inactive — set active: { "${wf}": false } in the overlay, or list the trigger as signIn or open`;
  }));
});

test('checkTriggers: inactive goes by what makes n8c activate a workflow, so active: "false" is active', () => {
  const nodes = { a: [trigger('Hook', WEBHOOK, 2)] };
  const overlay = { triggers: { a: { Hook: 'inactive' as const } } };
  for (const value of ['false', 'true', 1]) assert.equal(checkTriggers(overlay, triggerTree(['a']), deployed(nodes, { a: value as any })).length, 1, String(value));
  for (const value of ['', 0, null, undefined]) assert.deepEqual(checkTriggers(overlay, triggerTree(['a']), deployed(nodes, { a: value as any })), [], String(value));
});

// [typeVersion, parameters, credentials, problem after the node's path, or null when it signs in]
type Case = [number, Record<string, unknown>, Record<string, unknown> | undefined, string | null];
const BASIC = { httpBasicAuth: { id: 'basic', name: 'Basic' } };

function signInCases(type: string, cases: Case[]): void {
  cases.forEach(([version, parameters, credentials, problem], i) => {
    const wfs = deployed({ wf: [trigger('T', type, version, parameters, credentials)] });
    const got = checkTriggers({ triggers: { wf: { T: 'signIn' } } }, triggerTree(['wf']), wfs);
    assert.deepEqual(got, problem === null ? [] : [PFX + 'triggers.wf.T: ' + problem], `${type} case ${i}`);
  });
}

const NEXT = 'or list it as inactive or open';

test('checkTriggers: signIn on a webhook', () => {
  signInCases(WEBHOOK, [
    [2, {}, undefined, `webhook "T" has no sign-in: authentication is "none", the default — set it to basicAuth, headerAuth, jwtAuth or n8nOAuth2 in nodes.wf.T.parameters, ${NEXT}`],
    [1, { authentication: 'none' }, undefined, `webhook "T" has no sign-in: authentication is "none" — set it to basicAuth, headerAuth, jwtAuth or n8nOAuth2 in nodes.wf.T.parameters, ${NEXT}`],
    [2.2, { authentication: 'basicAuth' }, BASIC, null],
    [1.1, { authentication: 'headerAuth' }, { httpHeaderAuth: { id: 'h' } }, null],
    [2.1, { authentication: 'jwtAuth' }, { jwtAuth: { id: 'j' } }, null],
    [2, { authentication: 'n8nOAuth2' }, undefined, null],
    [2, { authentication: 'basicAuth' }, undefined, `webhook "T" signs in with basicAuth, which needs an httpBasicAuth credential, and the node has none — bind one in nodes.wf.T.credentials.httpBasicAuth`],
    [2, { authentication: 'headerAuth' }, BASIC, `webhook "T" signs in with headerAuth, which needs an httpHeaderAuth credential, and the node has none — bind one in nodes.wf.T.credentials.httpHeaderAuth`],
    [2, { authentication: 'basicAuth' }, { httpBasicAuth: { id: '' } }, `webhook "T" signs in with basicAuth, which needs an httpBasicAuth credential, and the node has none — bind one in nodes.wf.T.credentials.httpBasicAuth`],
    [2, { authentication: 'digestAuth' }, undefined, `webhook "T" has authentication "digestAuth", which n8c does not know for typeVersion 2 — use basicAuth, headerAuth, jwtAuth or n8nOAuth2, ${NEXT}`],
    [2, { authentication: "={{ 'basicAuth' }}" }, BASIC, `webhook "T" has authentication set by an expression, so n8c cannot tell whether it signs in — give a fixed value, ${NEXT}`],
    [2, { authentication: 7 }, undefined, `webhook "T" has authentication of type number, which n8c does not know — use basicAuth, headerAuth, jwtAuth or n8nOAuth2, ${NEXT}`],
    [3, { authentication: 'basicAuth' }, BASIC, `webhook "T" is typeVersion 3, and n8c knows the sign-in of typeVersion 1, 1.1, 2, 2.1 and 2.2 only — ${NEXT}`],
  ]);
});

test('checkTriggers: signIn on a form trigger', () => {
  signInCases(FORM, [
    [1, {}, undefined, `form trigger "T" is typeVersion 1, which has no sign-in — move it to typeVersion 2 or later in n8n, ${NEXT}`],
    [2, {}, undefined, `form trigger "T" has no sign-in: authentication is "none", the default — set it to basicAuth in nodes.wf.T.parameters, ${NEXT}`],
    [2.5, { authentication: 'basicAuth' }, BASIC, null],
    [2.5, { authentication: 'n8nUserAuth' }, undefined, `form trigger "T" has authentication "n8nUserAuth", which n8c does not know for typeVersion 2.5 — use basicAuth, ${NEXT}`],
    [2.6, { authentication: 'n8nUserAuth' }, undefined, null],
    [2.6, { authentication: 'basicAuth' }, undefined, `form trigger "T" signs in with basicAuth, which needs an httpBasicAuth credential, and the node has none — bind one in nodes.wf.T.credentials.httpBasicAuth`],
    [2.6, {}, undefined, `form trigger "T" has no sign-in: authentication is "none", the default — set it to basicAuth or n8nUserAuth in nodes.wf.T.parameters, ${NEXT}`],
    [2.7, {}, undefined, `form trigger "T" is typeVersion 2.7, and n8c knows the sign-in of typeVersion 1, 2, 2.1, 2.2, 2.3, 2.4, 2.5 and 2.6 only — ${NEXT}`],
  ]);
});

test('checkTriggers: signIn on a chat trigger: not public, or public with a sign-in', () => {
  signInCases(CHAT, [
    [1.5, {}, undefined, null],
    [1, { public: false, authentication: 'none' }, undefined, null],
    [1.5, { public: true }, undefined, `chat trigger "T" has no sign-in: authentication is "none", the default — set it to basicAuth or n8nUserAuth in nodes.wf.T.parameters, or make it not public, ${NEXT}`],
    [1.3, { public: true, authentication: 'basicAuth' }, BASIC, null],
    [1.4, { public: true, authentication: 'n8nUserAuth' }, undefined, null],
    [1.1, { public: true, authentication: 'basicAuth' }, undefined, `chat trigger "T" signs in with basicAuth, which needs an httpBasicAuth credential, and the node has none — bind one in nodes.wf.T.credentials.httpBasicAuth`],
    [1.2, { public: 'yes' }, undefined, `chat trigger "T" has public of type string, so n8c cannot tell who reaches it — set public to true or false, ${NEXT}`],
    [1.6, {}, undefined, `chat trigger "T" is typeVersion 1.6, and n8c knows the sign-in of typeVersion 1, 1.1, 1.2, 1.3, 1.4 and 1.5 only — ${NEXT}`],
  ]);
});

test('checkTriggers: signIn on an MCP trigger', () => {
  signInCases(MCP, [
    [1, {}, undefined, `MCP trigger "T" has no sign-in: authentication is "none", the default — set it to bearerAuth or headerAuth in nodes.wf.T.parameters, ${NEXT}`],
    [1, { authentication: 'bearerAuth' }, { httpBearerAuth: { id: 'b' } }, null],
    [1.1, { authentication: 'headerAuth' }, { httpHeaderAuth: { id: 'h' } }, null],
    [1.1, { authentication: 'n8nOAuth2' }, undefined, `MCP trigger "T" has authentication "n8nOAuth2", which n8c does not know for typeVersion 1.1 — use bearerAuth or headerAuth, ${NEXT}`],
    [2, { authentication: 'n8nOAuth2' }, undefined, null],
    [2.1, { authentication: 'bearerAuth' }, undefined, `MCP trigger "T" signs in with bearerAuth, which needs an httpBearerAuth credential, and the node has none — bind one in nodes.wf.T.credentials.httpBearerAuth`],
    [2.1, {}, undefined, `MCP trigger "T" has no sign-in: authentication is "none", the default — set it to bearerAuth, headerAuth or n8nOAuth2 in nodes.wf.T.parameters, ${NEXT}`],
  ]);
});

test('checkTriggers: a disabled trigger may be listed, and its rule is not checked', () => {
  const wfs = deployed({ wf: [{ ...trigger('T', WEBHOOK, 2), disabled: true }] }, { wf: true });
  assert.deepEqual(checkTriggers({ triggers: { wf: { T: 'signIn' } } }, triggerTree(['wf']), wfs), []);
  assert.deepEqual(checkTriggers({ triggers: { wf: { T: 'inactive' } } }, triggerTree(['wf']), wfs), []);
});

test('checkTriggers: every problem at once, and a node name the shared files hold in an own-key lookup', () => {
  const wfs = deployed({ a: [trigger('constructor', WEBHOOK, 2), trigger('Open', WEBHOOK, 2)], b: [trigger('Form', FORM, 1)] }, { a: true });
  const problems = checkTriggers({ triggers: { a: { constructor: 'inactive' }, b: { Form: 'signIn' } } }, triggerTree(['a', 'b']), wfs);
  assert.deepEqual(problems, [
    PFX + 'triggers.a.constructor: workflow "a" is active, and "constructor" is listed as inactive — set active: { "a": false } in the overlay, or list the trigger as signIn or open',
    PFX + 'triggers.a.Open: webhook "Open" in workflow "a" is not listed — list it as signIn, inactive or open',
    PFX + `triggers.b.Form: form trigger "Form" is typeVersion 1, which has no sign-in — move it to typeVersion 2 or later in n8n, ${NEXT}`,
  ]);
});
