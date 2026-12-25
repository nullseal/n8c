import { rawMessage } from '../n8n/client.ts';
import { explained, type ApplyRun } from './apply-run.ts';
import type { Resource } from './state.ts';

const noScope = (e: unknown): unknown =>
  explained(e, 'n8n refuses the API key (403) — it needs the scopes tag:list, tag:create and workflowTags:update. Give it those and run `n8c apply` again');

// n8n's tags in one apply. They are found by name and made when n8n has none of that
// name. None is ever renamed or deleted: a workflow outside the project may use it.
export class Tags {
  private readonly run: ApplyRun;
  private ids?: Map<string, string>; // name → n8n's ID, read once
  private refused?: unknown;         // n8n offers no tags to this key: not asked again
  private noCreate?: unknown;        // the key may not make one: existing tags still work
  private off = false;

  constructor(run: ApplyRun) { this.run = run; }

  // Gives workflow `id` exactly these tags.
  async set(row: Resource, id: string, names: string[]): Promise<void> {
    if (this.refused) throw this.refused;
    if (this.off) return;
    try {
      const ids: string[] = [];
      for (const name of names) ids.push(await this.idOf(row, name));
      await this.run.call(row, () => this.run.n8n.setWorkflowTags(id, ids));
    } catch (e: any) {
      if (e?.status === 400 && /Workflow Tags Disabled/.test(rawMessage(e))) {
        this.off = true;
        console.error('  ⚠ workflow tags are turned off on this n8n, so those in the files were not set.');
        return;
      }
      if (e?.status !== 403) throw e;
      this.refused = noScope(e);
      throw this.refused;
    }
  }

  private async idOf(row: Resource, name: string): Promise<string> {
    this.ids ??= await this.list();
    const known = this.ids.get(name);
    if (known !== undefined) return known;
    if (this.noCreate) throw this.noCreate;
    try {
      const made = await this.run.call(row, () => this.run.n8n.createTag(name));
      this.ids.set(name, String(made.id));
    } catch (e: any) {
      if (e?.status === 403) throw this.noCreate = noScope(e);
      if (e?.status !== 409) throw e;
      // Someone else may have made it since the list was read.
      this.ids = await this.list();
      if (!this.ids.has(name)) throw explained(e, `n8n refused to create the tag "${name}": ${e.message}`);
    }
    return this.ids.get(name)!;
  }

  private async list(): Promise<Map<string, string>> {
    try { return new Map((await this.run.n8n.listTags()).map((t) => [t.name, String(t.id)])); }
    catch (e: any) {
      if (e?.status !== 404 && e?.status !== 405) throw e;
      this.refused = explained(e, `this n8n does not offer tags through its API (${e.status})`);
      throw this.refused;
    }
  }
}
