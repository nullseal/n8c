import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertDatabaseForEnv, type Store } from '../src/store/store.ts';
import { MemoryStore } from '../src/store/memory.ts';
import { SqliteStore } from '../src/store/sqlite.ts';
import { MongoStore } from '../src/store/mongo.ts';
import { resolveCollections } from '../src/store/collections.ts';
import { FakeClient } from './helpers/fake-mongo.ts';

// Each environment keeps its n8n IDs, live docs and history in a database of its
// own. The check runs the same way on every store; only the setting it names differs.
const stores: Array<[string, () => Promise<Store>, string | undefined]> = [
  ['memory', async () => new MemoryStore(), undefined],
  ['sqlite', async () => { const s = new SqliteStore(':memory:'); await s.init(); return s; }, 'SQLITE_PATH'],
  ['mongo', async () => new MongoStore('mongodb://unused', 'db', resolveCollections({}), new FakeClient() as any), 'MONGO_DB'],
];

for (const [name, make, setting] of stores) {
  test(`${name}: an empty database, or one that holds only this environment, passes without a word`, async () => {
    const s = await make();
    const said: string[] = [];
    await assertDatabaseForEnv(s, 'staging', (m) => said.push(m));
    await s.withTransaction((x) => s.putDefinitions('staging', 'workflows', { a: 'W1' }, x));
    await assertDatabaseForEnv(s, 'staging', (m) => said.push(m));
    assert.deepEqual(said, []);
  });

  test(`${name}: a database that holds only other environments is refused, naming them and the setting to change`, async () => {
    const s = await make();
    await s.withTransaction((x) => s.putDefinitions('default', 'workflows', { a: 'W1' }, x));
    await s.withTransaction((x) => s.putDefinitions('eu', 'credentials', { c: { id: 'C1', name: 'C' } }, x));
    await assert.rejects(assertDatabaseForEnv(s, 'staging', () => {}), (e: Error) => {
      assert.match(e.message, /holds the n8n IDs of "default", "eu" and none of "staging"/);
      if (setting) assert.match(e.message, new RegExp(`set ${setting} in \\.env\\.staging to a database of its own`));
      else assert.match(e.message, /give it a database of its own/);
      return true;
    });
  });

  test(`${name}: an environment that already shares the database is warned once and goes on`, async () => {
    const s = await make();
    await s.withTransaction((x) => s.putDefinitions('default', 'workflows', { a: 'W1' }, x));
    await s.withTransaction((x) => s.putDefinitions('staging', 'workflows', { a: 'W9' }, x));
    const said: string[] = [];
    await assertDatabaseForEnv(s, 'staging', (m) => said.push(m));
    await assertDatabaseForEnv(s, 'staging', (m) => said.push(m));
    assert.equal(said.length, 1);
    assert.match(said[0], /environment "staging" shares this database with "default"/);
    if (setting) assert.match(said[0], new RegExp(`set ${setting} in \\.env\\.staging`));
  });
}

test('mongo: a mapping of the old form, one document per kind, counts only when it holds an ID', async () => {
  for (const [mapping, envs] of [[{}, []], [{ a: 'W1' }, ['default']]] as const) {
    const client = new FakeClient();
    const collections = resolveCollections({});
    const s = new MongoStore('mongodb://unused', 'db', collections, client as any);
    await client.db('db').collection(collections.definitions).insertMany([{ env: 'default', kind: 'workflows', mapping }]);
    assert.deepEqual(await s.definitionEnvs(), envs);
  }
});

test('the default environment names .env, and the warning goes to stderr unless told otherwise', async () => {
  const s = new SqliteStore(':memory:');
  await s.init();
  await s.withTransaction((x) => s.putDefinitions('staging', 'workflows', { a: 'W1' }, x));
  await assert.rejects(assertDatabaseForEnv(s, 'default'), /set SQLITE_PATH in \.env to a database of its own/);
  await s.withTransaction((x) => s.putDefinitions('default', 'workflows', { a: 'W2' }, x));
  const errors: string[] = [];
  const orig = console.error;
  console.error = (m: string) => { errors.push(m); };
  try { await assertDatabaseForEnv(s, 'default'); } finally { console.error = orig; }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /⚠ environment "default" shares this database with "staging"/);
});
