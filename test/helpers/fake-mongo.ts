// A minimal in-memory fake of the slice of the MongoDB driver MongoStore uses, so
// tests run MongoStore without a database. It only defines things: importing it
// does nothing, which matters because `node --test` also runs files under test/.
// Filters are shallow equality on plain fields (all MongoStore ever queries with);
// projections are `{f: 0}` (exclude) or `{f: 1}` (include) as MongoStore uses them.
function matches(doc: any, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([k, v]) => doc[k] === v);
}
function project(doc: any, proj?: Record<string, 0 | 1>): any {
  if (!proj) return { ...doc };
  const keys = Object.keys(proj);
  if (keys.every((k) => proj[k] === 0)) {
    const out = { ...doc };
    for (const k of keys) delete out[k];
    return out;
  }
  const out: any = {};
  for (const k of keys) if (k in doc) out[k] = doc[k];
  return out;
}

export class FakeCollection {
  docs: any[] = [];
  created: { key: unknown; options: unknown }[] = [];
  indexList: any[] | Error = [{ name: '_id_', key: { _id: 1 } }];
  dropError?: Error;
  dropped = false;
  find(filter: Record<string, unknown> = {}, opts?: { projection?: Record<string, 0 | 1> }) {
    let rows = this.docs.filter((d) => matches(d, filter)).map((d) => project(d, opts?.projection));
    const cursor = {
      sort: (spec: Record<string, 1 | -1>) => {
        const [[k, dir]] = Object.entries(spec);
        rows = [...rows].sort((a, b) => (a[k] < b[k] ? -dir : a[k] > b[k] ? dir : 0));
        return cursor;
      },
      toArray: async () => rows,
    };
    return cursor;
  }
  async findOne(filter: Record<string, unknown>, opts?: { projection?: Record<string, 0 | 1> }) {
    const d = this.docs.find((x) => matches(x, filter));
    return d ? project(d, opts?.projection) : null;
  }
  async insertOne(doc: any) { this.docs.push({ ...doc }); }
  async insertMany(docs: any[]) { for (const d of docs) this.docs.push({ ...d }); }
  async updateOne(filter: Record<string, unknown>, update: { $set: any; $unset?: Record<string, unknown> }, opts?: { upsert?: boolean }) {
    let d = this.docs.find((x) => matches(x, filter));
    if (d) Object.assign(d, update.$set);
    else if (opts?.upsert) this.docs.push(d = { ...filter, ...update.$set });
    if (d) for (const k of Object.keys(update.$unset ?? {})) delete d[k];
  }
  async updateMany(filter: Record<string, unknown>, update: { $set: any }) {
    for (const d of this.docs.filter((x) => matches(x, filter))) Object.assign(d, update.$set);
  }
  async deleteOne(filter: Record<string, unknown>) {
    const i = this.docs.findIndex((x) => matches(x, filter));
    if (i >= 0) this.docs.splice(i, 1);
  }
  async deleteMany(filter: Record<string, unknown>) { this.docs = this.docs.filter((x) => !matches(x, filter)); }
  async createIndex(key: unknown, options: unknown) { this.created.push({ key, options }); }
  async indexes() { if (this.indexList instanceof Error) throw this.indexList; return this.indexList; }
  async drop() { if (this.dropError) throw this.dropError; this.dropped = true; this.docs = []; }
}

export class FakeClient {
  cols = new Map<string, FakeCollection>();
  connected = false;
  closed = false;
  endSessionCalls = 0;
  hello: any = { setName: 'rs0' };
  sessionId: any = { toString: () => 'sess-1' };
  col(name: string) { if (!this.cols.has(name)) this.cols.set(name, new FakeCollection()); return this.cols.get(name)!; }
  async connect() { this.connected = true; }
  async close() { this.closed = true; }
  db(_name: string) {
    return {
      collection: (n: string) => this.col(n),
      admin: () => ({ command: async () => { if (this.hello instanceof Error) throw this.hello; return this.hello; } }),
    };
  }
  startSession() {
    const self = this;
    return {
      get id() { return self.sessionId; },
      withTransaction: async (fn: () => Promise<void>) => { await fn(); },
      endSession: async () => { self.endSessionCalls++; },
    };
  }
}

