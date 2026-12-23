import { N8nClientBase, rawMessage } from './base.ts';
import { stripManagedMarker } from '../layout.ts';

// For n8n 2.x. Its workflow calls use only endpoints every 2.x release serves:
// POST /activate and /deactivate, and create-then-transfer for a project, for
// workflows and credentials alike (/transfer needs the workflow:move /
// credential:move scope). (/publish, /unpublish and projectId on create arrived
// during 2.x: see v3.ts.) Credential updates and credential listing need later 2.x
// releases (2.4, 2.8): see the README. Archive (2.15) has a fallback below.
// 2.x and 3.x share the draft/publish model, so V3 inherits updateWorkflow and
// listWorkflows from here.

// A workflow or credential n8n just made, handed over before anything else is done
// with it, so its ID can be saved first.
export type OnCreated = (made: { id: string; updatedAt?: string }) => Promise<void>;

// Sends a create. When the answer does not say whether n8n made the item (the
// connection was lost, the request timed out, a 5xx, a body that is not JSON) the
// error says so with `unclear`: sending the create again could make a second one.
// Any other HTTP status is a refusal: nothing was made.
export async function sendCreate<T>(send: () => Promise<T>): Promise<T> {
  try { return await send(); }
  catch (e: any) {
    if (e?.status === undefined || e.status === 408 || e.status >= 500) e.unclear = true;
    throw e;
  }
}

// How the versions of n8n word a settings key they do not know. Those before 2.33,
// which refuse timeSavedMode, do not name the key; later wordings do.
const UNKNOWN_SETTING = /request\/body\/settings (must NOT have additional properties|Unrecognized key(\(s\) in object)?: .*timeSavedMode)/;

export class N8nClientV2 extends N8nClientBase {
  async createWorkflow(body: unknown, onCreated?: OnCreated): Promise<{ id: string }> {
    const created = await this.sendWorkflow('create', body, (b) => sendCreate(() => this.req('POST', '/api/v1/workflows', b)));
    return this.createThenMove('workflow', created, onCreated, (id) => this.deleteWorkflow(id));
  }

  // What n8n does with a workflow's `description` in a body depends on its version:
  // 2.0-2.15 refuse it always, 2.16 takes it, 2.17 to about 2.41 refuse it when
  // creating and take it when updating, later ones take it. They refuse the key in
  // any form (text, "" or null) with 400 "request/body must NOT have additional
  // properties" (live at 2.14.2). n8c sends one for every workflow built from a
  // nodes/ folder (its [n8c-managed] marker), so on that 400 the body is sent again
  // without it, and every later call of the same kind leaves it out up front.
  // settings.timeSavedMode is the same story for n8n before 2.33, which names
  // request/body/settings instead; newer n8n words an unknown settings key in two
  // other ways. One flag is enough: a new workflow's shell has empty settings.
  // An n8n that refuses both reports one per answer. If the request still fails
  // with a key left out, that error propagates.
  readonly descriptionRefused = { create: false, update: false };
  timeSavedModeRefused = false;
  private async sendWorkflow(verb: 'create' | 'update', body: any, send: (body: unknown) => Promise<any>): Promise<any> {
    if (!body || typeof body !== 'object') return send(body);
    const description = 'description' in body;
    const mode = body.settings?.timeSavedMode;
    let noDescription = description && this.descriptionRefused[verb];
    let noMode = mode !== undefined && this.timeSavedModeRefused;
    let result: any;
    for (;;) {
      const out = { ...body };
      if (noDescription) delete out.description;
      if (noMode) { const { timeSavedMode: _, ...settings } = body.settings; out.settings = settings; }
      try {
        result = await send(out);
        break;
      } catch (e: any) {
        if (e?.status !== 400) throw e;
        if (description && !noDescription && /request\/body must NOT have additional properties/.test(rawMessage(e))) noDescription = true;
        else if (mode !== undefined && !noMode && UNKNOWN_SETTING.test(rawMessage(e))) noMode = true;
        else throw e;
      }
    }
    if (noDescription) {
      this.descriptionRefused[verb] = true;
      // The marker alone is n8c's own text: dropping it needs no word.
      if (stripManagedMarker(body.description) !== '') {
        console.error(verb === 'update'
          ? `  ⚠ workflow "${body.name}" was saved without its description: this n8n refuses workflow descriptions (n8n stores them from 2.16 on). The description stays in your files, and \`n8c plan\` does not list it as a change again until you edit it.`
          : `  ⚠ workflow "${body.name}" was created without its description: this n8n refuses one when creating a workflow. Its next update sends it (n8n before 2.16 refuses it there too).`);
      }
    }
    if (noMode) {
      this.timeSavedModeRefused = true;
      // "fixed" is the default: dropping it changes nothing, unless this n8n stores another
      // value. Apply, which knows that, tells it then (markSetting).
      if (mode !== 'fixed') console.error(`  ⚠ workflow "${body.name}" was saved without settings.timeSavedMode: this n8n refuses it (n8n takes it from 2.33 on). The setting stays in your files, and \`n8c plan\` does not list it as a change again.`);
    }
    return result;
  }
  // POST /credentials honors projectId only from 2.18; earlier 2.x silently creates
  // the credential in the API key's personal project. Create, then move, on every 2.x.
  async createCredential(body: unknown, onCreated?: OnCreated): Promise<{ id: string; updatedAt?: string }> {
    return this.createThenMove('credential', await sendCreate(() => this.req('POST', '/api/v1/credentials', body)), onCreated, (id) => this.deleteCredential(id));
  }
  // Whether a new item is first made outside n8nProjectId, where the project's own
  // list does not show it (see createThenMove).
  get createsElsewhere(): boolean { return !!this.projectId; }
  // Early 2.x rejects or ignores projectId in a create body, so a new item is created
  // first, then moved to the configured project. A failed move rolls the create back:
  // that keeps a retried `apply` from creating a second copy and never leaves an
  // orphan silently. `onCreated` gets the new item before the move, so its ID is safe
  // should n8c stop in between; place…() then finishes the move. The error of a
  // failed move says with `removed` whether the new item was deleted again.
  private async createThenMove<T extends { id?: unknown }>(kind: 'workflow' | 'credential', created: T, onCreated: OnCreated | undefined, remove: (id: string) => Promise<unknown>): Promise<T> {
    if (!created?.id) return created;
    await onCreated?.(created as any);
    if (!this.projectId) return created;
    const id = String(created.id);
    try {
      await this.move(kind, id);
    } catch (moveError: any) {
      const what = `Created ${kind} ${id}, but moving it into n8nProjectId ${this.projectId} failed (${moveError?.message}). ${this.moveHint(kind, moveError)}`;
      let message: string;
      let removed = false;
      try {
        await remove(id);
        removed = true;
        message = `${what} The new ${kind} was deleted again, so re-running \`n8c apply\` does not create a second copy.`;
      } catch (removeError: any) {
        message = `${what} Deleting it again also failed (${removeError?.message}): ${kind} ${id} was left in the API key's personal project and must be removed by hand.`;
      }
      throw Object.assign(new Error(message, { cause: moveError }), { status: moveError?.status, removed });
    }
    return created;
  }
  // n8n answers 400 when the item already belongs to the target project (the key's own
  // personal project): there is nothing to move, so that counts as success. A
  // credential's 400 says "…already owning it"; from n8n 2.3 a single workflow's says
  // "…the same destination it already belongs to".
  private async move(kind: 'workflow' | 'credential', id: string): Promise<void> {
    try {
      await (kind === 'workflow' ? this.transferWorkflow(id, this.projectId!) : this.transferCredential(id, this.projectId!));
    } catch (e: any) {
      if (e?.status !== 400 || !/already owning it|same destination it already belongs to/.test(rawMessage(e))) throw e;
    }
  }
  private moveHint(kind: string, e: any): string {
    // 403 is a missing scope; anything else (e.g. 400 for a project that does not exist) is not.
    return e?.status === 403
      ? `The API key most likely lacks the ${kind}:move scope.`
      : `Check that n8nProjectId ${this.projectId} exists and the API key can access it (moving needs the ${kind}:move scope).`;
  }
  // Finishes a create that stopped between making the item and moving it. Nothing to
  // do for an item that is in the project already.
  async placeWorkflow(id: string): Promise<void> { return this.place('workflow', id); }
  async placeCredential(id: string): Promise<void> { return this.place('credential', id); }
  private async place(kind: 'workflow' | 'credential', id: string): Promise<void> {
    if (!this.createsElsewhere) return;
    try { await this.move(kind, id); }
    catch (e: any) {
      throw Object.assign(new Error(`moving ${kind} ${id} into n8nProjectId ${this.projectId} failed (${e?.message}). ${this.moveHint(kind, e)}`, { cause: e }), { status: e?.status });
    }
  }
  async activateWorkflow(id: string): Promise<any> { return this.req('POST', `/api/v1/workflows/${id}/activate`); }
  async deactivateWorkflow(id: string): Promise<any> { return this.req('POST', `/api/v1/workflows/${id}/deactivate`); }

  async updateWorkflow(id: string, body: unknown): Promise<any> {
    try {
      return await this.sendWorkflow('update', body, (b) => super.updateWorkflow(id, b));
    } catch (e: any) {
      // A PUT on a published workflow also re-publishes it. When n8n refuses that
      // publish for a missing permission it still keeps the new version as a draft,
      // so say so, but only when its 403 body names the permission. Any other 403
      // (e.g. no workflow:update: nothing was saved) and every other error pass
      // through as the same object.
      if (e?.status === 403 && /workflow:(activate|publish)/.test(rawMessage(e))) {
        const err: any = new Error(`n8n saved the new version of workflow ${id} as a DRAFT and refused to publish it because the API key lacks the workflow:activate / workflow:publish permission. Grant it and re-run \`n8c apply\` on the SAME saved plan — a fresh \`n8c plan\` compares against n8n's saved draft and will show no change — or, to deploy without publishing, unpublish the workflow in n8n first AND set \`active: false\` in its file, then run \`n8c pull\` to record the version n8n already saved. (${e.message})`, { cause: e });
        err.status = e.status;
        throw err;
      }
      throw e;
    }
  }

  // POST /archive exists only from n8n 2.15. On 2.0-2.14 it answers 405 "POST method
  // not allowed" (the path matches GET /workflows/{id}/{versionId}) whether or not the
  // workflow exists; a 404 is treated the same way. A GET tells the cases apart.
  async archiveWorkflow(id: string): Promise<any> {
    try {
      return await super.archiveWorkflow(id);
    } catch (archiveError: any) {
      if (archiveError?.status !== 404 && archiveError?.status !== 405) throw archiveError;
      // GET /workflows/{id} exists in every 2.x. It 404s too: the workflow is really
      // gone, and a 404 reaches apply, which reads it as "already deleted" (the
      // archive's own 404 when it was one, else the GET's). Any other GET failure
      // propagates as itself, never as the archive error.
      try {
        await this.getWorkflow(id);
      } catch (getError: any) {
        throw getError?.status === 404 && archiveError.status === 404 ? archiveError : getError;
      }
      // The workflow exists, so this n8n has no archive endpoint. DELETE there is a
      // forced, permanent delete; there is nothing softer on those releases.
      let result;
      try {
        result = await this.deleteWorkflow(id);
      } catch (deleteError: any) {
        // The GET just proved the workflow exists, so a DELETE 404 must not reach apply,
        // which reads a 404 as "already deleted". Re-wrap it without that status.
        const err: any = new Error(`workflow ${id} could not be deleted after archive was unavailable: ${deleteError?.message}`, { cause: deleteError });
        err.status = deleteError?.status === 404 ? 502 : deleteError?.status;
        throw err;
      }
      console.error(`  ⚠ workflow ${id} was permanently deleted because this n8n has no archive endpoint (n8n 2.15+ archives instead).`);
      return result;
    }
  }

  // `everywhere`: every workflow the API key can see, whatever n8nProjectId says. A
  // new workflow is not in the project yet when its create stops before the move.
  async listWorkflows(opts: { descriptions?: boolean; everywhere?: boolean } = {}): Promise<any[]> {
    const rows = opts.everywhere ? await this.reqAll('/api/v1/workflows') : await super.listWorkflows(opts);
    // 2.x: `active` is deprecated; activeVersionId is the truth. Normalize so
    // plan/pull never read the deprecated field on 2.x/3.x.
    return rows.map((w: any) => ('activeVersionId' in w ? { ...w, active: w.activeVersionId != null } : w));
  }
}
