import { envFileName } from '../env.ts';

// `resolved`: a prompt's or a prompt content's body with this environment's workflow
// IDs in place of its references, which n8n reads from a prompt content's live doc.
// Live docs only: a version keeps `body`, as the files wrote it.
export interface Doc { localId: string; name: string; body: unknown; checksum: string; resolved?: unknown; }
export interface ManifestEntry { versionId: string; isActive: boolean; checksum: string; createdAt: string; message?: string; draft?: boolean; }
export interface Session { readonly id: string; }
// What a store backend supports. `promptContents`: the runtime prompt collection
// the n8n load_prompts node reads — only Mongo can serve it, so other backends
// set it false and the engine skips that kind. `backup`: the db export/import port.
export interface StoreCapabilities { promptContents: boolean; backup: boolean; }
export interface Store {
  readonly capabilities: StoreCapabilities;
  // The variable that picks this store's database, named when an environment must
  // move to a database of its own. Absent for the in-memory store.
  readonly databaseSetting?: 'MONGO_DB' | 'SQLITE_PATH';
  getLive(kind: string): Promise<Doc[]>;
  putLive(kind: string, docs: Doc[], session: Session): Promise<void>;
  upsertLive(kind: string, docs: Doc[], session: Session): Promise<void>;
  createSnapshot(kind: string, versionId: string, docs: Doc[], checksum: string, session: Session, message?: string, draft?: boolean): Promise<void>;
  listVersions(kind: string): Promise<ManifestEntry[]>;
  getVersion(kind: string, versionId: string): Promise<Doc[]>;
  markActive(kind: string, versionId: string, session: Session): Promise<void>;
  // Delete a version from history: its manifest entry AND its version docs. Live
  // docs are untouched. Idempotent (dropping a missing version is a no-op).
  dropVersion(kind: string, versionId: string, session: Session): Promise<void>;
  putDefinitions(env: string, kind: string, mapping: Record<string, unknown>, session: Session): Promise<void>;
  getDefinitions(env: string, kind: string): Promise<Record<string, unknown>>;
  // Every environment that has n8n IDs in this database, sorted.
  definitionEnvs(): Promise<string[]>;
  withTransaction<T>(fn: (session: Session) => Promise<T>): Promise<T>;
  // Reconcile indexes and report whether the deployment is a replica set
  // (transactions require one). Idempotent.
  init(): Promise<{ replicaSet: boolean; indexes: string[] }>;
  // Low-level port for `backup db-export|db-import` (mongodb only).
  backupDb(): import('../engine/backup.ts').BackupDb;
  close(): Promise<void>;
}

// One database per environment: n8n reads prompt contents straight from the
// database, and live docs and history are per database, so an environment that
// shares one deploys another environment's prompts and compares against its
// history. A database that holds only other environments' n8n IDs is refused, so a
// new environment is never planned against them. One this environment already
// shares (it was set up that way before) gets a warning, once per database, and
// the plan goes on.
const warned = new WeakSet<Store>();
export async function assertDatabaseForEnv(store: Store, env: string, warn: (message: string) => void = (m) => console.error(`  ⚠ ${m}`)): Promise<void> {
  const envs = await store.definitionEnvs();
  const others = envs.filter((e) => e !== env);
  if (!others.length) return;
  const names = others.map((e) => `"${e}"`).join(', ');
  const fix = store.databaseSetting
    ? `set ${store.databaseSetting} in ${envFileName(env)} to a database of its own`
    : 'give it a database of its own';
  if (!envs.includes(env)) {
    throw new Error(`this database holds the n8n IDs of ${names} and none of "${env}": each environment needs its own database, because n8n reads prompt contents from it and its live docs and history belong to one environment — ${fix}`);
  }
  if (warned.has(store)) return;
  warned.add(store);
  warn(`environment "${env}" shares this database with ${names}: they share prompt contents, live docs and history — ${fix}`);
}
