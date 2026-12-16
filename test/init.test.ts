import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initProject } from '../src/engine/init.ts';
import { MemoryStore } from '../src/store/memory.ts';

test('initProject scaffolds config, dirs, env template, gitignore', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'n8c-init-'));
  try {
    const touched = initProject(cwd);
    assert.ok(touched.includes('n8c.config.json'));
    // init writes config/.env/gitignore only — no placeholder entity dirs
    assert.ok(!existsSync(join(cwd, 'n8c')), 'no entity dirs scaffolded (create/pull make them lazily)');
    assert.ok(existsSync(join(cwd, '.env')));
    assert.ok(existsSync(join(cwd, '.env.example')));
    assert.match(readFileSync(join(cwd, '.env.example'), 'utf8'), /N8C_CREDENTIAL_ENCRYPTION_KEY=/);
    const gi = readFileSync(join(cwd, '.gitignore'), 'utf8');
    assert.match(gi, /\.env\.\*/);
    assert.match(gi, /^dist\/$/m);
    assert.doesNotMatch(gi, /^n8c\/$/m, 'n8c/ is committed, not ignored');
    assert.match(readFileSync(join(cwd, 'n8c.config.json'), 'utf8'), /"database":\s*"sqlite"/);
    assert.match(readFileSync(join(cwd, 'n8c.config.json'), 'utf8'), /"file":\s*"n8c\.sqlite"/);
    assert.equal(JSON.parse(readFileSync(join(cwd, 'n8c.config.json'), 'utf8')).n8nVersion, '3');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('env template carries no active Mongo vars (sqlite is the default backend)', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'n8c-init-'));
  try {
    initProject(cwd);
    const env = readFileSync(join(cwd, '.env.example'), 'utf8');
    assert.match(env, /^N8N_BASE=$/m);
    assert.match(env, /^# MONGO_URI=$/m, 'Mongo vars are present but commented out');
    assert.doesNotMatch(env, /^MONGO_/m, 'no uncommented MONGO_ var');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('a new project writes workflow references as tokens; an existing config is left as it is', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'n8c-init-'));
  const file = join(cwd, 'n8c.config.json');
  try {
    initProject(cwd);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).workflowRefs, 'token');
    writeFileSync(file, '{"root":"n8c"}');
    initProject(cwd);
    assert.equal(readFileSync(file, 'utf8'), '{"root":"n8c"}');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('initProject is idempotent (second run touches nothing)', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'n8c-init-'));
  try {
    initProject(cwd);
    assert.deepEqual(initProject(cwd), []);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('initProject never clobbers an existing real .env', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'n8c-init-'));
  try {
    writeFileSync(join(cwd, '.env'), 'MONGO_URI=secret-do-not-touch\n');
    initProject(cwd);
    assert.match(readFileSync(join(cwd, '.env'), 'utf8'), /secret-do-not-touch/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('MemoryStore.init reports replica set true (no-op)', async () => {
  const r = await new MemoryStore().init();
  assert.equal(r.replicaSet, true);
});

test('initProject appends missing ignores to an existing .gitignore, keeping what is there', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'n8c-init-'));
  try {
    writeFileSync(join(cwd, '.gitignore'), 'node_modules');
    const touched = initProject(cwd);
    assert.ok(touched.includes('.gitignore'));
    const gi = readFileSync(join(cwd, '.gitignore'), 'utf8');
    assert.ok(gi.startsWith('node_modules\n'), 'existing content kept, newline normalised');
    assert.match(gi, /^dist\/?$/m);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
