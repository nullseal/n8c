import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jsonSchemaToTs, renderTypesFile, fetchCredentialTypes, renderTsconfig } from '../src/engine/types-gen.ts';

test('renderTypesFile: ambient process shim only when asked (it clashes with @types/node)', () => {
  // With @types/node present, `declare global { var process }` fails with TS2403
  // ("Subsequent variable declarations must have the same type"), so the shim is
  // emitted only when the project has no Node types.
  const withShim = renderTypesFile([], { declareProcess: true });
  assert.match(withShim, /declare global/);
  assert.match(withShim, /var process: \{ env: Record<string, string> \};/, 'values are string, not string | undefined');

  const withoutShim = renderTypesFile([], { declareProcess: false });
  assert.ok(!withoutShim.includes('declare global'), 'no shim when @types/node is available');
  assert.ok(!renderTypesFile([]).includes('declare global'), 'off by default');
});

test('renderTsconfig: allows .ts import specifiers and points at the n8c root', () => {
  const cfg = JSON.parse(renderTsconfig('n8c'));
  assert.equal(cfg.compilerOptions.allowImportingTsExtensions, true);
  assert.equal(cfg.compilerOptions.noEmit, true, 'required by allowImportingTsExtensions');
  assert.deepEqual(cfg.include, ['n8c/**/*.ts']);
});

test('jsonSchemaToTs: flat object with required/optional fields', () => {
  const ts = jsonSchemaToTs({
    type: 'object',
    properties: { name: { type: 'string' }, value: { type: 'string' }, url: { type: 'string' } },
    required: ['name', 'value'],
  });
  assert.match(ts, /name: string;/);
  assert.match(ts, /value: string;/);
  assert.match(ts, /url\?: string;/, 'non-required field is optional');
});

test('jsonSchemaToTs: oneOf becomes a union (e.g. mongoDb connectionString | host+port)', () => {
  const ts = jsonSchemaToTs({
    oneOf: [
      { type: 'object', properties: { connectionString: { type: 'string' } }, required: ['connectionString'] },
      { type: 'object', properties: { host: { type: 'string' }, port: { type: 'number' } }, required: ['host', 'port'] },
    ],
  });
  assert.ok(ts.includes('|'), 'union');
  assert.match(ts, /connectionString: string;/);
  assert.match(ts, /port: number;/);
});

test('jsonSchemaToTs: primitives, enums, arrays, and unknown shapes degrade safely', () => {
  assert.equal(jsonSchemaToTs({ type: 'string' }), 'string');
  assert.equal(jsonSchemaToTs({ type: 'integer' }), 'number');
  assert.equal(jsonSchemaToTs({ type: 'boolean' }), 'boolean');
  assert.equal(jsonSchemaToTs({ enum: ['a', 'b'] }), '"a" | "b"');
  assert.equal(jsonSchemaToTs({ type: 'array', items: { type: 'string' } }), 'string[]');
  assert.equal(jsonSchemaToTs({ type: 'object' }), 'Record<string, unknown>', 'no properties → open record');
  assert.equal(jsonSchemaToTs(null), 'unknown');
});

test('jsonSchemaToTs: quotes keys that are not bare identifiers', () => {
  const ts = jsonSchemaToTs({ type: 'object', properties: { 'api-key': { type: 'string' } }, required: ['api-key'] });
  assert.match(ts, /"api-key": string;/);
});

test('fetchCredentialTypes: an unreadable schema degrades to an open record (never throws)', async () => {
  const ctx = { n8n: { getCredentialSchema: async (t: string) => { if (t === 'bad') throw new Error('404'); return { type: 'object', properties: { apiKey: { type: 'string' } }, required: ['apiKey'] }; } } } as any;
  const out = await fetchCredentialTypes(ctx, ['openAiApi', 'bad']);
  assert.deepEqual(out.map((o) => o.type), ['bad', 'openAiApi'], 'sorted, deduped');
  assert.equal(out.find((o) => o.type === 'bad')!.ts, 'Record<string, unknown>');
  assert.match(out.find((o) => o.type === 'openAiApi')!.ts, /apiKey: string;/);
});

test('renderTypesFile: emits CredentialData + entity shapes, and only erasable syntax', () => {
  const file = renderTypesFile([{ type: 'httpHeaderAuth', ts: '{\n    name: string;\n  }' }]);
  assert.match(file, /export interface CredentialData/);
  assert.match(file, /httpHeaderAuth:/);
  assert.match(file, /export type CredentialType = keyof CredentialData;/);
  assert.match(file, /export interface Credential<T extends CredentialType/);
  for (const t of ['Prompt', 'PromptContent', 'Workflow', 'WorkflowNode']) {
    assert.ok(file.includes(`export interface ${t}`), `${t} shape emitted`);
  }
  // types-only: no runtime declarations that would survive type stripping
  assert.ok(!file.includes('export const'), 'no runtime values');
  assert.ok(!file.includes('export function'), 'no runtime functions');
});

test('renderTypesFile: no credential types → open index signature (still compiles)', () => {
  const file = renderTypesFile([]);
  assert.match(file, /\[type: string\]: Record<string, unknown>;/);
});

test('jsonSchemaToTs: allOf becomes an intersection', () => {
  assert.equal(jsonSchemaToTs({ allOf: [{ type: 'string' }, { type: 'number' }] }), 'string & number');
});

test('jsonSchemaToTs: a schema with no usable type or properties falls back to Record<string, unknown>', () => {
  assert.equal(jsonSchemaToTs({ type: 'null' }), 'Record<string, unknown>');
});

test('jsonSchemaToTs: nesting deeper than 4 levels degrades to Record<string, unknown>', () => {
  let schema: any = { type: 'string' };
  for (let i = 0; i < 6; i++) schema = { type: 'array', items: schema };
  assert.equal(jsonSchemaToTs(schema), 'Record<string, unknown>[][][][][]');
});

test('jsonSchemaToTs: an object schema without `required` marks every field optional', () => {
  const ts = jsonSchemaToTs({ type: 'object', properties: { a: { type: 'string' } } });
  assert.match(ts, /a\?: string;/);
});

test('collectFieldDefaults: ignores a missing schema and gives up past 5 levels of nesting', async () => {
  const { collectFieldDefaults } = await import('../src/engine/types-gen.ts');
  assert.deepEqual(collectFieldDefaults(undefined), {});
  let schema: any = { properties: { deep: { default: 'x' } } };
  for (let i = 0; i < 7; i++) schema = { allOf: [schema] };
  assert.deepEqual(collectFieldDefaults(schema), {});
});

test('renderTypesFile: FileContext and EnvOverlay are exactly the types n8c reads the files with', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const ts = (await import('typescript')).default;
  const dir = mkdtempSync(join(tmpdir(), 'n8c-types-'));
  try {
    writeFileSync(join(dir, 'n8c.types.ts'), renderTypesFile([]));
    const own = (file: string) => JSON.stringify(fileURLToPath(new URL(`../src/${file}`, import.meta.url)));
    // Every key required at every depth, so a key missing on one side is a difference.
    writeFileSync(join(dir, 'check.ts'), `
import type { EnvOverlay as GenOverlay, FileContext as GenFiles } from './n8c.types.ts';
import type { EnvOverlay } from ${own('overlay.ts')};
import type { FileContext } from ${own('vars.ts')};
type Deep<T> = T extends (...a: any[]) => any ? T : T extends (infer U)[] ? Deep<U>[] : T extends object ? { [K in keyof T]-?: Deep<T[K]> } : T;
type Same<A, B> = [Deep<A>] extends [Deep<B>] ? ([Deep<B>] extends [Deep<A>] ? true : false) : false;
export const overlay: Same<GenOverlay, EnvOverlay> = true;
export const files: Same<GenFiles, FileContext> = true;
`);
    const program = ts.createProgram([join(dir, 'check.ts')], {
      noEmit: true, strict: true, skipLibCheck: true, allowImportingTsExtensions: true, types: [],
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    });
    const mine = ts.getPreEmitDiagnostics(program).filter((d) => d.file && d.file.fileName.startsWith(dir.replaceAll('\\', '/')));
    assert.deepEqual(mine.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('jsonSchemaToTs: properties plus a top-level allOf if/then/else keep their fields (n8n 2.22 httpHeaderAuth)', () => {
  // n8n 2.22.5 adds the allowedDomains rule as a conditional allOf next to the
  // properties; the fields must come out the same as without it. The conditional
  // requirement itself stays unexpressed.
  const props = {
    name: { type: 'string' },
    value: { type: 'string' },
    useCustomAuth: { type: 'notice' },
    allowedHttpRequestDomains: { type: 'string', enum: ['all', 'domains', 'none'] },
    allowedDomains: { type: 'string' },
  };
  const plain = { additionalProperties: false, type: 'object', properties: props, required: [] };
  const withAllOf = {
    ...plain,
    allOf: [{
      if: { properties: { allowedHttpRequestDomains: { enum: ['domains'] } } },
      then: { allOf: [{ required: ['allowedDomains'] }] },
      else: { allOf: [{ not: { required: ['allowedDomains'] } }] },
    }],
  };
  const out = jsonSchemaToTs(withAllOf);
  assert.equal(out, jsonSchemaToTs(plain));
  assert.match(out, /name\?: string;/);
  assert.match(out, /value\?: string;/);
  assert.match(out, /allowedHttpRequestDomains\?: "all" \| "domains" \| "none";/);
});

test('jsonSchemaToTs: own properties intersect with the allOf parts that do describe a type', () => {
  assert.equal(
    jsonSchemaToTs({ type: 'object', properties: { a: { type: 'string' } }, allOf: [{ type: 'object', properties: { b: { type: 'number' } } }] }),
    '{\n    a?: string;\n  } & {\n      b?: number;\n    }',
  );
});
