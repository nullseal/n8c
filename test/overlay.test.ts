import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { overlayPath, loadOverlay, importUrl } from '../src/overlay.ts';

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

test('loadOverlay: no file means no overlay', async () => {
  await withOverlay(null, async (cwd) => {
    assert.equal(await loadOverlay(cwd, ctx('prod')), undefined);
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
  await withOverlay("export default ({ env }) => ({ settings: { label: env } });\n", async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx()), { settings: { label: 'prod' } });
  });
  await withOverlay("export default async ({ vars }) => ({ replace: { 'http://old.example.com': vars.require('API_URL') } });\n", async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx('prod', { API_URL: 'https://api.example.com' })),
      { replace: { 'http://old.example.com': 'https://api.example.com' } });
  });
});

test('loadOverlay: the function receives env and vars', async () => {
  const src = "export default ({ env, vars }) => ({ settings: { env, url: vars.require('U'), maybe: vars.optional('NOPE') ?? null } });\n";
  await withOverlay(src, async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx('prod', { U: 'https://u.example.com' })),
      { settings: { env: 'prod', url: 'https://u.example.com', maybe: null } });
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
  await withOverlay('// nothing differs in prod yet\n', async (cwd) => {
    assert.deepEqual(await loadOverlay(cwd, ctx()), {});
  });
});

test('loadOverlay: the default export must be an object', async () => {
  for (const [src, got] of [
    ['export default [];\n', 'an array'],
    ['export default () => undefined;\n', 'undefined'],
    ["export default 'prod';\n", 'string'],
    ['export default null;\n', 'null'],
    ['export const exclude = [];\n', 'undefined'],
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

test('loadOverlay: each key must have its documented shape', async () => {
  const cases: [string, RegExp][] = [
    ["{ exclude: 'w1' }", /exclude must be an array of localIds, got string/],
    ['{ exclude: [1] }', /exclude\[0\] must be a string, got number/],
    ["{ active: { w1: 'no' } }", /active\.w1 must be true or false, got string/],
    ['{ active: [] }', /active must be an object, got an array/],
    ['{ settings: null }', /settings must be an object, got null/],
    ['{ replace: { old: 1 } }', /replace\.old must be a string, got number/],
    ["{ replace: { '': 'x' } }", /replace has an empty key/],
    ["{ forbid: 'old.example.com' }", /forbid must be an array of strings, got string/],
    ["{ forbid: [''] }", /forbid\[0\] is empty/],
    ["{ credentials: { db: 'x' } }", /credentials\.db must be an object, got string/],
    ['{ credentials: { db: { name: 1 } } }', /credentials\.db\.name must be a string, got number/],
    ["{ credentials: { db: { data: 'x' } } }", /credentials\.db\.data must be an object, got string/],
    ['{ nodes: { w1: [] } }', /nodes\.w1 must be an object, got an array/],
    ["{ nodes: { w1: { A: 'x' } } }", /nodes\.w1\.A must be an object, got string/],
    ['{ nodes: { w1: { A: { parameters: [] } } } }', /nodes\.w1\.A\.parameters must be an object, got an array/],
    ['{ nodes: { w1: { A: { credentials: { httpHeaderAuth: 2 } } } } }', /nodes\.w1\.A\.credentials\.httpHeaderAuth must be a credential localId \(a string\), got number/],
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
    await assert.rejects(loadOverlay(cwd, ctx()), /^Error: n8c\.overlay\.prod\.ts: variable API_URL is not set for prod$/);
  });
  await withOverlay('export default () => { throw 42; };\n', async (cwd) => {
    await assert.rejects(loadOverlay(cwd, ctx()), /^Error: n8c\.overlay\.prod\.ts: 42$/);
  });
});
