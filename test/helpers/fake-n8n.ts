import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

// An in-memory n8n that answers through a `fetch` function, so tests run the real
// clients (src/n8n/v2.ts, v3.ts) against it, and can run two instances with
// different IDs side by side. It only defines things: importing it does nothing,
// which matters because `node --test` also runs files under test/.
//
// It models the Public API calls n8c deploys with and nothing else: a request it
// has no rule for answers 404 naming the method and path, so a missing rule shows
// up as a failing test instead of a silent pass. Not modelled: projects, sharing
// and transfers (any projectId or shared), folders, the credential schema endpoint,
// and the keys allowed inside nodes, nodeGroups, pinData and settings.customTelemetryTags.

export type FakeN8nVersion = '2.14' | '2.22' | '2.49' | '3.3' | '3.8';
// What becomes of one publication: a publish, or an update of a published workflow.
export interface FakePublication {
  status?: 'published' | 'failed' | 'partial' | 'not_published' | 'in_progress'; // how it ends (default published); in_progress: never
  message?: string;   // why a trigger did not start
  failed?: string[];  // the names of the triggers that did not start (default: all of them)
  previous?: number;  // how many status answers still describe the publication before this one (default 0)
  polls?: number;     // how many answers after those say in_progress (default 1)
}
export type FakeFailure = { status: number; body?: unknown } | 'lost-before' | 'lost-after';

export interface FakeN8n {
  base: string;                       // e.g. https://one.example.com
  fetch: typeof fetch;
  workflows: Map<string, any>;        // full server-side rows
  credentials: Map<string, any>;      // including data, so tests can check what was sent
  tags: Map<string, { id: string; name: string; createdAt: string; updatedAt: string }>;
  dataTables: Map<string, any>;       // { id, name, projectId, columns: [{ id, name, type, index }], rows, … }
  // 3.8: how the next publications of the workflow of that name end, one each, in order.
  // Every other one ends published. Only the status endpoint tells: the publish and the
  // update answer 200, and the workflow lists as published, whatever happens.
  nextPublications(name: string, ...ends: FakePublication[]): void;
  calls: { method: string; path: string; body?: any }[];
  // The next `times` matching calls (default 1; Infinity for all) fail. 'lost-before': throws, nothing happened.
  // 'lost-after': the change is made, then the answer is lost (throws).
  fail(match: { method: string; path: RegExp }, how: FakeFailure, times?: number): void;
}

// 2.49 follows 3.3's rules (checked in n8n's source at tag n8n@2.49.0: the zod
// schemas, settings, nodeGroups, /publish, the error workflow check on update, the
// 409 on deleting a published workflow), except that Cron and Interval still start
// runs. Where a comment below says 3.3, 2.49 does the same unless it says otherwise.
// 3.8 is 3.3 plus GET /workflows/{id}/publication-status (checked live at 3.8.0).
const VERSIONS: FakeN8nVersion[] = ['2.14', '2.22', '2.49', '3.3', '3.8'];
// What n8n states in its openapi.yml, from 2.49.0 on.
const STATED: Partial<Record<FakeN8nVersion, string>> = { '2.49': '2.49.0', '3.3': '3.3.0', '3.8': '3.8.0' };
const PAGE = 100; // n8n's default page size for the Public API lists
const ID_LENGTH = 16; // n8n's IDs are 16-character nanoids
// The keys n8n's workflow schema takes (2.x: additionalProperties false; 3.3: a
// strict object). `description` depends on the version, see descriptionAllowed;
// nodeGroups is 3.3 only.
const WORKFLOW_KEYS = ['name', 'nodes', 'connections', 'settings', 'staticData', 'pinData'];
const WORKFLOW_REQUIRED = ['name', 'nodes', 'connections', 'settings'];
// Marked read-only in the schema, so n8n refuses them by name; 3.3 adds activeVersionId.
const READ_ONLY = ['id', 'active', 'createdAt', 'updatedAt', 'isArchived', 'versionId', 'triggerCount', 'meta', 'tags', 'activeVersion'];
// What each settings key takes, in the order n8n's schema lists them: a type, or the
// strings allowed. Both lines refuse any other key; 3.3 takes more keys than 2.x.
type SettingRule = 'boolean' | 'number' | 'string' | 'string|null' | 'array' | string[];
const SAVE_DATA = ['all', 'none'];
const CALLER_POLICIES = ['any', 'none', 'workflowsFromAList', 'workflowsFromSameOwner'];
const SETTINGS_2X: Record<string, SettingRule> = {
  saveExecutionProgress: 'boolean', saveManualExecutions: 'boolean', saveDataErrorExecution: SAVE_DATA, saveDataSuccessExecution: SAVE_DATA,
  executionTimeout: 'number', errorWorkflow: 'string', timezone: 'string', executionOrder: 'string',
  callerPolicy: CALLER_POLICIES, callerIds: 'string', timeSavedPerExecution: 'number', availableInMCP: 'boolean',
};
const SETTINGS_33: Record<string, SettingRule> = {
  saveExecutionProgress: 'boolean', saveManualExecutions: 'boolean', saveDataErrorExecution: SAVE_DATA, saveDataSuccessExecution: SAVE_DATA,
  executionTimeout: 'number', errorWorkflow: 'string', timezone: 'string', executionOrder: 'string',
  binaryMode: ['separate', 'combined'], engineType: 'string|null', callerPolicy: CALLER_POLICIES, callerIds: 'string',
  timeSavedMode: ['fixed', 'dynamic'], timeSavedPerExecution: 'number', redactionPolicy: ['none', 'non-manual', 'manual-only', 'all'],
  redactCallerExecutions: 'boolean', availableInMCP: 'boolean', customTelemetryTags: 'array', credentialResolverId: 'string',
};
// 3.3 checks these, then drops them before saving.
const SETTINGS_DROPPED = ['binaryMode', 'engineType', 'credentialResolverId'];
// Settings n8n stores only when they differ from its default, 'DEFAULT' meaning the
// default; see removeDefaultValues.
const DEFAULT_SETTINGS = ['errorWorkflow', 'timezone', 'saveDataErrorExecution', 'saveDataSuccessExecution', 'saveManualExecutions', 'saveExecutionProgress'];
// Node types that declare webhooks, so n8n gives each such node a webhookId when it
// is saved without one. n8n asks the node type; the fake knows only these, not the
// service triggers (GitHub's and the like) that declare webhooks too.
const WEBHOOK_TYPES = [
  'n8n-nodes-base.webhook', 'n8n-nodes-base.wait', 'n8n-nodes-base.form', 'n8n-nodes-base.formTrigger',
  '@n8n/n8n-nodes-langchain.chatTrigger', '@n8n/n8n-nodes-langchain.mcpTrigger',
];
const EXECUTE_WORKFLOW = 'n8n-nodes-base.executeWorkflow';
// n8n publishes a workflow only if an enabled node can start it: one whose type has
// a trigger, poll or webhook method. The fake cannot ask node types, so it counts
// the types with webhooks above and any type whose name ends in Trigger (Execute
// Workflow Trigger and Error Trigger included), except the manual ones n8n skips,
// plus the triggers named otherwise that it knows of: IMAP, and on 2.x Cron and
// Interval, which 3.3 no longer has (n8n skips a type it does not know).
const MANUAL_TRIGGERS = ['n8n-nodes-base.manualTrigger', '@n8n/n8n-nodes-langchain.manualChatTrigger'];
const NO_TRIGGER = 'Workflow cannot be activated because it has no trigger node. At least one trigger, webhook, or polling node is required.';
const ERROR_TRIGGER = 'n8n-nodes-base.errorTrigger';

type Reply = { status: number; body?: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });
const badRequest = (message: string): Reply => ({ status: 400, body: { message } });
const notFound = (): Reply => ({ status: 404, body: { message: 'Not Found' } });
// 2.x routes GET /workflows/{id}/{versionId}, so a POST to an action it lacks matches that path.
const postNotAllowed = (): Reply => ({ status: 405, body: { message: 'POST method not allowed' } });
// Projects (and so sharing and transfers) and folders are not modelled: a request
// that needs one is a missing rule, never a silent pass that leaves everything in
// one place.
const notModelled = (things: string, what: string): Reply => ({ status: 404, body: { message: `fake n8n has no rule for ${things} (${what}): it does not model them` } });
const noProjects = (what: string): Reply => notModelled('projects', what);
const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
// How zod names the type it received.
const zodType = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const unrecognized = (keys: string[]) => `Unrecognized key(s) in object: ${keys.map((k) => `'${k}'`).join(', ')}`;

// tagsDisabled: an n8n run with N8N_WORKFLOW_TAGS_DISABLED=true.
export function fakeN8n(opts: { base: string; version: FakeN8nVersion; idPrefix: string; tagsDisabled?: boolean }): FakeN8n {
  if (!VERSIONS.includes(opts.version)) throw new Error(`fake n8n: version "${opts.version}" is not one of ${VERSIONS.join(', ')}`);
  if (!/^[A-Za-z0-9]+$/.test(opts.idPrefix) || opts.idPrefix.length >= ID_LENGTH) {
    throw new Error(`fake n8n: idPrefix "${opts.idPrefix}" must be 1 to ${ID_LENGTH - 1} letters and digits`);
  }
  const base = opts.base.replace(/\/$/, '');
  const workflows = new Map<string, any>();
  const credentials = new Map<string, any>();
  const tags: FakeN8n['tags'] = new Map();
  const dataTables = new Map<string, any>();
  const calls: FakeN8n['calls'] = [];
  // The nodes of every saved version, by versionId: 3.3's error workflow check reads
  // the published version, which can differ from the saved nodes. A copy, so a test
  // that edits a row in place does not rewrite its history.
  const versions = new Map<string, any[]>();
  const saveVersion = (row: any) => versions.set(row.versionId, structuredClone(row.nodes));

  // Sequential, so a test run is repeatable; skips IDs a test put in the maps itself.
  let seq = 0;
  const newId = (): string => {
    const room = ID_LENGTH - opts.idPrefix.length;
    for (;;) {
      const n = (++seq).toString(36);
      if (n.length > room) throw new Error(`fake n8n: idPrefix "${opts.idPrefix}" leaves no room for more IDs; use a shorter one`);
      const id = opts.idPrefix + n.padStart(room, '0');
      if (!workflows.has(id) && !credentials.has(id) && !tags.has(id) && !dataTables.has(id)) return id;
    }
  };
  // Strictly increasing, so every write changes updatedAt even within one millisecond.
  let clock = 0;
  const now = (): string => new Date((clock = Math.max(Date.now(), clock + 1))).toISOString();

  const atLeast = (v: FakeN8nVersion) => VERSIONS.indexOf(opts.version) >= VERSIONS.indexOf(v);
  // 2.14 has no workflow descriptions at all; 2.22 takes one on update only; 3.3 on both.
  const descriptionAllowed = (creating: boolean) => atLeast(creating ? '2.49' : '2.22');

  const readOnly = atLeast('2.49') ? [...READ_ONLY, 'activeVersionId'] : READ_ONLY;
  const allowedKey = (k: string, creating: boolean) =>
    WORKFLOW_KEYS.includes(k) || (k === 'description' && descriptionAllowed(creating)) || (k === 'nodeGroups' && atLeast('2.49'));

  // The same checks n8n's request validator makes, in its order, before any handler runs.
  function checkWorkflowBody(body: unknown, creating: boolean): Reply | undefined {
    if (!isObject(body)) return badRequest('request/body must be object');
    const where = `${creating ? 'POST' : 'PUT'} /api/v1/workflows`;
    // 3.3 takes projectId on create. 2.22's create schema lists it too; the fake
    // still answers it there, as on 2.14, as an unknown key.
    if (creating && atLeast('2.49') && 'projectId' in body) return noProjects(where);
    // shared names projects: 3.3 drops it, 2.x hands it to the database as it is.
    if ('shared' in body) return noProjects(where);
    if (atLeast('2.49') && 'parentFolderId' in body) return notModelled('folders', where);
    for (const k of readOnly) if (k in body) return badRequest(`request/body/${k} is read-only`);
    const unknown = Object.keys(body).filter((k) => !allowedKey(k, creating));
    if (unknown.length) {
      // 2.x validates with OpenAPI, 3.3 with zod, and they word it differently.
      return badRequest(atLeast('2.49') ? `request/body ${unrecognized(unknown)}` : 'request/body must NOT have additional properties');
    }
    for (const k of WORKFLOW_REQUIRED) if (!(k in body)) return badRequest(`request/body must have required property '${k}'`);
    if (!Array.isArray(body.nodes) || !body.nodes.every(isObject)) return badRequest('request/body/nodes must be array of objects');
    const settingsRefused = checkSettings(body.settings);
    if (settingsRefused) return settingsRefused;
    if ('description' in body && typeof body.description !== 'string') {
      return badRequest(`request/body/description Expected string, received ${body.description === null ? 'null' : typeof body.description}`);
    }
    return undefined;
  }
  // What 2.x (ajv) or 3.3 (zod) says of a settings value its rule refuses.
  function settingProblem(value: unknown, rule: SettingRule): string | undefined {
    if (Array.isArray(rule)) {
      if (typeof value === 'string' && rule.includes(value)) return undefined;
      const expected = rule.map((r) => `'${r}'`).join(' | ');
      if (!atLeast('2.49')) return typeof value === 'string' ? `must be equal to one of the allowed values: ${rule.join(', ')}` : 'must be string';
      return typeof value === 'string' ? `Invalid enum value. Expected ${expected}, received '${value}'` : `Expected ${expected}, received ${zodType(value)}`;
    }
    if (rule === 'string|null' && value === null) return undefined;
    const type = rule === 'string|null' ? 'string' : rule;
    if (zodType(value) === type) return undefined;
    return atLeast('2.49') ? `Expected ${type}, received ${zodType(value)}` : `must be ${type}`;
  }
  function checkSettings(settings: unknown): Reply | undefined {
    const at = 'request/body/settings';
    if (!isObject(settings)) return badRequest(atLeast('2.49') ? `${at} Expected object, received ${zodType(settings)}` : `${at} must be object`);
    const rules = atLeast('2.49') ? SETTINGS_33 : SETTINGS_2X;
    const unknown = Object.keys(settings).filter((k) => !Object.hasOwn(rules, k));
    // ajv reports an unknown key before a wrong value; zod reports it after.
    if (unknown.length && !atLeast('2.49')) return badRequest(`${at} must NOT have additional properties`);
    for (const [k, rule] of Object.entries(rules)) {
      const problem = k in settings ? settingProblem(settings[k], rule) : undefined;
      if (problem) return badRequest(`${at}/${k} ${problem}`);
    }
    return unknown.length ? badRequest(`${at} ${unrecognized(unknown)}`) : undefined;
  }
  const keptSettings = (settings: Record<string, any>) =>
    (atLeast('2.49') ? Object.fromEntries(Object.entries(settings).filter(([k]) => !SETTINGS_DROPPED.includes(k))) : settings);

  // n8n's WorkflowHelpers.removeDefaultValues, which an update runs on the merged
  // settings (a create does not): a value at n8n's default is not stored.
  function removeDefaultValues(settings: Record<string, any>): Record<string, any> {
    const out = { ...settings };
    for (const k of DEFAULT_SETTINGS) if (out[k] === 'DEFAULT') delete out[k];
    if (out.executionTimeout === -1) delete out.executionTimeout; // n8n's default timeout
    if (!out.credentialResolverId) delete out.credentialResolverId;
    // 3.3 redacts callers' executions unless told not to, so true is the default.
    if (atLeast('2.49') && out.redactCallerExecutions === true) delete out.redactCallerExecutions;
    return out;
  }

  // What n8n adds to the nodes it saves: an id for a node without one, and a
  // webhookId for a node with webhooks that has none.
  const withServerIds = (nodes: any[]) => nodes.map((n) => ({
    ...n,
    id: n.id || randomUUID(),
    ...(WEBHOOK_TYPES.includes(n.type) && !n.webhookId ? { webhookId: randomUUID() } : {}),
  }));

  // A sub-workflow ID n8n can read without running anything: a string, or a
  // resource locator's { value }, that is not an expression.
  const fixedId = (v: any): string | undefined => {
    const id = typeof v === 'string' ? v : typeof v?.value === 'string' ? v.value : undefined;
    return id && !id.startsWith('=') ? id : undefined;
  };
  const startTypes = [...WEBHOOK_TYPES, 'n8n-nodes-base.emailReadImap', ...(atLeast('3.3') ? [] : ['n8n-nodes-base.cron', 'n8n-nodes-base.interval'])];
  const canStart = (node: any) => node.disabled !== true && !MANUAL_TRIGGERS.includes(node.type)
    && (startTypes.includes(node.type) || String(node.type).endsWith('Trigger'));

  // A fixed workflow ID in settings.errorWorkflow: not '', 'DEFAULT' or an expression.
  const errorWorkflowId = (v: unknown): string | undefined =>
    (typeof v === 'string' && v !== '' && v !== 'DEFAULT' && !v.startsWith('=') ? v : undefined);
  // Whether the target lets another workflow call it. The fake has one project, so
  // workflowsFromSameOwner, n8n's default, always allows the call.
  function callerAllowed(target: any, callerId: string): boolean {
    const { callerPolicy = 'workflowsFromSameOwner', callerIds } = target.settings ?? {};
    if (callerPolicy === 'any' || callerPolicy === 'workflowsFromSameOwner') return true;
    return callerPolicy === 'workflowsFromAList' && typeof callerIds === 'string' && callerIds.split(',').map((id) => id.trim()).includes(callerId);
  }
  // 3.3's check on an update that points settings.errorWorkflow at another fixed
  // workflow, made before anything is saved. A value equal to the stored one is not
  // checked, so a workflow whose handler has since changed can still be saved.
  function errorWorkflowRefusal(row: any, sent: any): Reply | undefined {
    const next = errorWorkflowId(sent?.errorWorkflow);
    if (next === undefined || next === errorWorkflowId(row.settings?.errorWorkflow)) return undefined;
    const target = workflows.get(next);
    if (!target) return badRequest('The selected error workflow does not exist or you do not have access to it.');
    if (target.activeVersionId == null) return badRequest('The selected error workflow has no published version.');
    // A row a test put in the map has no saved versions: its nodes stand in.
    const published = versions.get(target.activeVersionId) ?? target.nodes;
    if (!published.some((n: any) => n.type === ERROR_TRIGGER && n.disabled !== true)) {
      return badRequest('The published version of the selected error workflow has no active Error Trigger node.');
    }
    if (!callerAllowed(target, row.id)) {
      return badRequest('The selected error workflow does not allow this workflow to call it. Update its "This workflow can be called by" setting.');
    }
    return undefined;
  }

  // n8n's checks before publishing, in its order: not archived; a node that can
  // start the workflow; and every enabled Execute Workflow node that loads a fixed
  // workflow from the database calls one that is published, or the workflow
  // itself. One level only. Webhook conflicts and node parameters are not checked.
  function publishRefusal(row: any): Reply | undefined {
    if (row.isArchived) return badRequest('Cannot activate an archived workflow.');
    if (!row.nodes.some(canStart)) return badRequest(NO_TRIGGER);
    const problems: string[] = [];
    for (const node of row.nodes) {
      if (node.type !== EXECUTE_WORKFLOW || node.disabled) continue;
      // Only a source n8n can read as a string, and that is not empty, is skipped.
      const source = node.parameters?.source;
      if (typeof source === 'string' && source !== '' && source !== 'database') continue;
      const target = fixedId(node.parameters?.workflowId);
      if (target === undefined || target === row.id) continue;
      const sub = workflows.get(target);
      if (sub?.activeVersionId == null) problems.push(`Node "${node.name}" references workflow ${target}${sub ? ` ("${sub.name}")` : ''} which is not published`);
    }
    return problems.length ? badRequest(`Cannot publish workflow: ${problems.join('; ')}. Please publish all referenced sub-workflows first.`) : undefined;
  }

  // 3.8 starts the triggers after it has answered, and tells how that went on request.
  // Not modelled: that an unpublish is in_progress for a moment as well.
  const scripted = new Map<string, FakePublication[]>();
  const publications = new Map<string, { versionId: string; before: any; end: FakePublication }>();
  // The status once the last publication is over, or for ever in_progress.
  function ending(row: any): any {
    const none = { status: 'not_published', versionId: null, liveVersionId: null, pendingVersionId: null, errorMessage: null, triggers: [] };
    const last = publications.get(row.id);
    const { status = 'published', message = 'The trigger did not start', failed } = last?.end ?? {};
    if (row.activeVersionId == null || status === 'not_published') return none;
    const versionId = last?.versionId ?? row.activeVersionId; // no publication: a row a test put in the map
    if (status === 'in_progress') return { ...none, status, versionId, pendingVersionId: versionId, liveVersionId: last!.before.liveVersionId, triggers: last!.before.triggers };
    const triggers = (versions.get(versionId) ?? row.nodes).filter(canStart).map((n: any) => {
      const down = status !== 'published' && (failed?.includes(n.name) ?? true);
      return { nodeId: n.id, status: down ? 'failed' : 'activated', errorMessage: down ? message : null };
    });
    const errorMessage = status === 'published' ? null
      : status === 'failed' ? message : `Some triggers failed to activate: ${(failed ?? []).map((n) => `"${n}": ${message}`).join('; ')}`;
    return { status, versionId, liveVersionId: status === 'failed' ? null : versionId, pendingVersionId: null, errorMessage, triggers };
  }
  function publicationStatus(id: string, row: any): Reply {
    // Before 3.7 the path matches GET /workflows/{id}/{versionId}.
    if (!atLeast('3.8')) return { status: 404, body: { message: 'Version not found' } };
    if (!row) return { status: 404, body: { message: `Workflow with ID "${id}" does not exist` } };
    const last = publications.get(id);
    if (last && row.activeVersionId != null) {
      const { previous = 0, polls = 1 } = last.end;
      if (previous > 0) { last.end.previous = previous - 1; return ok(last.before); }
      if (polls > 0) {
        last.end.polls = polls - 1;
        return ok({ ...last.before, status: 'in_progress', versionId: last.versionId, pendingVersionId: last.versionId, errorMessage: null });
      }
    }
    return ok(ending(row));
  }

  // Publishing and unpublishing leave updatedAt as it was, as n8n does.
  function publish(row: any): Reply {
    const refused = publishRefusal(row);
    if (refused) return refused;
    const before = ending(row);
    Object.assign(row, { activeVersionId: row.versionId, active: true });
    publications.set(row.id, { versionId: row.versionId, before, end: { ...scripted.get(row.name)?.shift() } });
    return ok(row);
  }
  function unpublish(row: any): Reply {
    Object.assign(row, { activeVersionId: null, active: false });
    return ok(row);
  }

  // Credentials: the stored row has `data`; no answer ever does.
  const publicCredential = (row: any) => { const { data: _secret, ...rest } = row; return rest; };
  const checkCredentialData = (body: Record<string, any>): Reply | undefined =>
    ('data' in body && !isObject(body.data) ? badRequest('request/body/data must be object') : undefined);
  function createCredential(body: unknown): Reply {
    if (!isObject(body)) return badRequest('request/body must be object');
    // 2.14 ignores projectId here and 2.22 honours it; neither is modelled.
    if ('projectId' in body) return noProjects('POST /api/v1/credentials');
    for (const k of ['name', 'type', 'data']) if (!(k in body)) return badRequest(`request/body must have required property '${k}'`);
    const refused = checkCredentialData(body);
    if (refused) return refused;
    const t = now();
    const row = { id: newId(), name: body.name, type: body.type, data: body.data, createdAt: t, updatedAt: t };
    credentials.set(row.id, row);
    return ok(publicCredential(row));
  }
  // isPartialData merges the given fields into the stored data; without it the
  // given data replaces it. Left out, data is kept.
  function updateCredential(row: any, body: unknown): Reply {
    if (!isObject(body)) return badRequest('request/body must be object');
    const refused = checkCredentialData(body);
    if (refused) return refused;
    if (!row) return notFound();
    if (body.name !== undefined) row.name = body.name;
    if (body.type !== undefined) row.type = body.type;
    if (body.data !== undefined) row.data = body.isPartialData ? { ...row.data, ...body.data } : body.data;
    row.updatedAt = now();
    return ok(publicCredential(row));
  }

  const listed = (row: any) => { const { description: _omitted, ...rest } = row; return rest; };
  // Every answer that holds a workflow holds its tags, unless they are turned off.
  function withTags(reply: Reply | undefined): Reply | undefined {
    const one = (row: any) => {
      const { tags: own = [], ...rest } = row; // a row a test put in the map may have none
      return opts.tagsDisabled ? rest : { ...rest, tags: own };
    };
    if (reply?.status !== 200 || !isObject(reply.body)) return reply;
    const { body } = reply;
    if (Array.isArray(body.data)) return ok({ ...body, data: body.data.map(one) });
    return 'versionId' in body && 'nodes' in body ? ok(one(body)) : reply;
  }
  // n8n answers any refusal of a create with the same 409: a name that is taken, empty or
  // longer than 24 characters (checked live at 2.7.5, 2.50.20, 3.0.0 and 3.8.2).
  function createTag(body: any): Reply {
    const name = String(body?.name).trim();
    if (name === '' || [...name].length > 24 || [...tags.values()].some((t) => t.name === name)) return { status: 409, body: { message: 'Tag already exists' } };
    const t = now();
    const tag = { id: newId(), name, createdAt: t, updatedAt: t };
    tags.set(tag.id, tag);
    return { status: 201, body: tag };
  }
  // Data tables, as answered live by 2.7.5, 2.50.20, 3.0.0 and 3.8.2. The columns of an
  // answer come in no order: `index` gives it. No answer here ever holds rows.
  const TYPES = ['string', 'number', 'boolean', 'date'];
  const publicTable = ({ rows: _rows, ...t }: any) => ({ ...t, columns: [...t.columns].sort((a: any, b: any) => (a.name < b.name ? -1 : 1)) });
  const conflict = (message: string): Reply => ({ status: 409, body: { message } });
  function columnRefusal(c: any): Reply | undefined {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(c?.name ?? '') || c.name.length > 63) return badRequest('Only alphabetical characters and non-leading numbers and underscores are allowed for column names, and the maximum length is 63 characters.');
    if (!TYPES.includes(c.type)) return badRequest(`Invalid option: expected one of ${TYPES.map((t) => `"${t}"`).join('|')}`);
    if (['id', 'createdat', 'updatedat', 'dryrunstate'].includes(c.name.toLowerCase())) return conflict(`Column name "${c.name}" is reserved as a system column name.`);
    return undefined;
  }
  function routeDataTables(method: string, id: string | undefined, action: string | undefined, column: string | undefined, query: URLSearchParams, body: any): Reply | undefined {
    const taken = (name: string, projectId: string) => [...dataTables.values()].some((t) => t.name === name && t.projectId === projectId);
    if (!id) {
      if (method === 'GET') return page([...dataTables.values()].map(publicTable).sort((a, b) => (a.name < b.name ? -1 : 1)), query);
      if (method !== 'POST') return undefined;
      const name = String(body?.name ?? '').trim();
      if (name === '' || name.length > 128) return badRequest('request/body/name is refused');
      const refused = body.columns.map(columnRefusal).find(Boolean);
      if (refused) return refused;
      const lower = body.columns.map((c: any) => c.name.toLowerCase());
      if (new Set(lower).size !== lower.length) return { status: 500, body: { message: 'Internal server error' } };
      // n8n before 2.18 ignores projectId.
      const projectId = (atLeast('2.22') ? body.projectId : undefined) ?? 'personal';
      if (taken(name, projectId)) return conflict(`Data table with name '${name}' already exists in this project`);
      const t = now();
      const table = { id: newId(), name, projectId, createdAt: t, updatedAt: t, rows: [], columns: body.columns.map((c: any, index: number) => ({ id: newId(), name: c.name, type: c.type, index })) };
      dataTables.set(table.id, table);
      return { status: 201, body: publicTable(table) };
    }
    const table = dataTables.get(id);
    if (action === undefined && method === 'PATCH') {
      if (!table) return { status: 404, body: { message: `Could not find the data table: '${id}'` } };
      if (taken(body.name, table.projectId)) return conflict(`Data table with name '${body.name}' already exists in this project`);
      Object.assign(table, { name: body.name, updatedAt: now() });
      return ok(publicTable(table));
    }
    // The column endpoints arrived in 2.19.
    if (action === 'columns' && column === undefined && method === 'POST') {
      if (!atLeast('2.22')) return { status: 404, body: { message: 'not found' } };
      if (!table) return { status: 404, body: { message: `Could not find the data table: '${id}'` } };
      const refused = columnRefusal(body);
      if (refused) return refused;
      if (table.columns.some((c: any) => c.name === body.name)) return conflict(`Data table column with name '${body.name}' already exists in data table '${table.name}'`);
      if (table.columns.some((c: any) => c.name.toLowerCase() === body.name.toLowerCase())) return { status: 500, body: { message: 'Internal server error' } };
      const index = Math.min(body.index ?? table.columns.length, table.columns.length);
      for (const c of table.columns) if (c.index >= index) c.index++;
      const made = { id: newId(), name: body.name, type: body.type, index };
      table.columns.push(made);
      for (const row of table.rows) row[made.name] = null;
      table.updatedAt = now();
      return { status: 201, body: made };
    }
    return undefined;
  }

  // Setting tags changes neither updatedAt nor the version, and an archived workflow takes them.
  function workflowTags(method: string, row: any, body: any): Reply | undefined {
    if (method !== 'GET' && method !== 'PUT') return undefined;
    if (opts.tagsDisabled) return badRequest('Workflow Tags Disabled');
    if (!row) return notFound();
    if (method === 'PUT') {
      const ids = body.map((t: any) => t.id);
      if (new Set(ids).size !== ids.length || ids.some((id: string) => !tags.has(id))) return { status: 404, body: { message: 'Some tags not found' } };
      row.tags = ids.map((id: string) => tags.get(id));
    }
    return ok(row.tags ?? []);
  }

  function page(rows: unknown[], query: URLSearchParams): Reply {
    let start = 0;
    const cursor = query.get('cursor');
    if (cursor !== null) {
      try { start = JSON.parse(Buffer.from(cursor, 'base64url').toString()).offset; } catch { start = NaN; }
      if (!Number.isInteger(start) || start < 0) return badRequest('An invalid cursor was provided');
    }
    const end = start + PAGE;
    return ok({ data: rows.slice(start, end), nextCursor: end < rows.length ? Buffer.from(JSON.stringify({ offset: end })).toString('base64url') : null });
  }

  function createWorkflow(body: any): Reply {
    const refused = checkWorkflowBody(body, true);
    if (refused) return refused;
    const t = now();
    // A new workflow is never published, whatever the body says.
    const row = {
      id: newId(), name: body.name, active: false, activeVersionId: null, isArchived: false,
      nodes: withServerIds(body.nodes), connections: body.connections, settings: keptSettings(body.settings),
      staticData: body.staticData ?? null, pinData: body.pinData ?? null, description: body.description ?? null,
      ...(atLeast('2.49') ? { nodeGroups: body.nodeGroups ?? [] } : {}),
      createdAt: t, updatedAt: t, versionId: randomUUID(), tags: [],
    };
    workflows.set(row.id, row);
    saveVersion(row);
    return ok(row);
  }

  function updateWorkflow(row: any, body: any): Reply {
    const refused = checkWorkflowBody(body, false);
    if (refused) return refused;
    if (!row) return notFound();
    if (row.isArchived) return badRequest('Cannot update an archived workflow.');
    if (atLeast('2.49')) {
      const refused = errorWorkflowRefusal(row, body.settings);
      if (refused) return refused;
    }
    // A new version only when the graph changes, compared as sent, before the
    // server adds node ids: a rename or a settings change keeps the versionId.
    const changed = (k: string) => k in body && !isDeepStrictEqual(body[k], row[k]);
    const newVersion = changed('nodes') || changed('connections') || changed('nodeGroups');
    Object.assign(row, {
      name: body.name, nodes: withServerIds(body.nodes), connections: body.connections,
      // The sent settings are merged into the saved ones, so a key left out is kept.
      settings: removeDefaultValues({ ...row.settings, ...keptSettings(body.settings) }),
      versionId: newVersion ? randomUUID() : row.versionId, updatedAt: now(),
    });
    if (newVersion) saveVersion(row);
    // Left out means unchanged, as in n8n.
    for (const k of ['description', 'staticData', 'pinData', 'nodeGroups']) if (k in body) row[k] = body[k];
    if (row.activeVersionId == null) return ok(row);
    // Saving a published workflow publishes the saved version too, and a refusal
    // leaves the new content saved. 2.x marks the new version published before it
    // checks it, so it stays marked; 3.3 checks first and keeps the old one.
    if (!atLeast('2.49')) Object.assign(row, { activeVersionId: row.versionId, active: true });
    return publish(row);
  }

  function archiveWorkflow(row: any): Reply {
    // Before 2.15 the path matches GET /workflows/{id}/{versionId} instead, so n8n
    // answers 405 whether or not the workflow exists.
    if (!atLeast('2.22')) return postNotAllowed();
    if (!row) return notFound();
    // The Public API archives with skipArchived: archiving again answers the row as it is.
    if (row.isArchived) return ok(row);
    // An archived workflow is never published; n8n saves it as a new version.
    Object.assign(row, { isArchived: true, activeVersionId: null, active: false, versionId: randomUUID(), updatedAt: now() });
    saveVersion(row);
    return ok(row);
  }

  function deleteWorkflow(id: string, row: any): Reply {
    if (!row) return notFound();
    // 3.3 refuses to delete a published workflow; 2.x deletes it.
    if (atLeast('2.49') && row.activeVersionId != null) return { status: 409, body: { message: 'Cannot delete a published workflow. Unpublish it before deleting.' } };
    workflows.delete(id);
    return ok(row);
  }

  // Answers one request, or undefined when there is no rule for it.
  function routeWorkflows(method: string, id: string | undefined, action: string | undefined, query: URLSearchParams, body: unknown): Reply | undefined {
    if (!id) {
      if (method === 'GET') return page([...workflows.values()].map(listed), query);
      if (method === 'POST') return createWorkflow(body);
      return undefined;
    }
    const row = workflows.get(id);
    if (!action) {
      if (method === 'GET') return row ? ok(row) : notFound();
      if (method === 'PUT') return updateWorkflow(row, body);
      if (method === 'DELETE') return deleteWorkflow(id, row);
      return undefined;
    }
    if (method === 'GET' && action === 'publication-status') return publicationStatus(id, row);
    if (action === 'tags') return workflowTags(method, row, body);
    if (method !== 'POST') return undefined;
    // /activate and /deactivate on every version; /publish and /unpublish from 3.x.
    if ((action === 'publish' || action === 'unpublish') && !atLeast('2.49')) return postNotAllowed();
    if (action === 'activate' || action === 'publish') return row ? publish(row) : notFound();
    if (action === 'deactivate' || action === 'unpublish') return row ? unpublish(row) : notFound();
    if (action === 'archive') return archiveWorkflow(row);
    return undefined;
  }

  function routeCredentials(method: string, id: string | undefined, action: string | undefined, query: URLSearchParams, body: unknown): Reply | undefined {
    if (action) return undefined;
    if (!id) {
      if (method === 'GET') return page([...credentials.values()].map(publicCredential), query);
      if (method === 'POST') return createCredential(body);
      return undefined;
    }
    const row = credentials.get(id);
    if (method === 'PATCH') return updateCredential(row, body);
    if (method === 'DELETE') return row && credentials.delete(id) ? ok(publicCredential(row)) : notFound();
    return undefined;
  }

  function route(method: string, path: string, body: unknown): Reply {
    const noRule: Reply = { status: 404, body: { message: `fake n8n has no rule for ${method} ${path}` } };
    const url = new URL(path, 'http://fake');
    if (method === 'GET' && path === '/api/v1/openapi.yml') {
      const stated = STATED[opts.version];
      return ok(`openapi: 3.0.0\ninfo:\n  title: n8n Public API\n  version: 1.1.1\n${stated ? `  x-n8n-version: ${stated}\n` : ''}servers:\n  - url: /api/v1\npaths:\n  /audit: {}\n`);
    }
    const t = url.pathname.match(/^\/api\/v1\/data-tables(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?$/);
    // 2.x validates the query as it was sent (live at 2.14.2).
    if (t && !atLeast('2.49') && url.search.includes(':')) return badRequest("Parameter 'sortBy' must be url encoded. Its value may not contain reserved characters.");
    if (t) return routeDataTables(method, t[1], t[2], t[3], url.searchParams, body) ?? noRule;
    const m = url.pathname.match(/^\/api\/v1\/(workflows|credentials|tags)(?:\/([^/]+))?(?:\/([^/]+))?$/);
    if (!m) return noRule;
    const [, kind, id, action] = m;
    if (url.searchParams.has('projectId')) return noProjects(`${method} ${path}`);
    // The lists take a cursor; nothing takes any other query parameter.
    const isList = method === 'GET' && !id;
    if ([...url.searchParams.keys()].some((k) => !(isList && k === 'cursor'))) return noRule;
    if (kind === 'tags') return !id && method === 'GET' ? page([...tags.values()], url.searchParams) : !id && method === 'POST' ? createTag(body) : noRule;
    const reply = kind === 'workflows' ? withTags(routeWorkflows(method, id, action, url.searchParams, body)) : routeCredentials(method, id, action, url.searchParams, body);
    return reply ?? noRule;
  }

  // Injected failures, used in the order they were given.
  const failures: { method: string; path: RegExp; how: FakeFailure; left: number }[] = [];
  const takeFailure = (method: string, path: string): FakeFailure | undefined => {
    const rule = failures.find((f) => {
      f.path.lastIndex = 0; // a /g or /y pattern keeps state between test() calls
      return f.left > 0 && f.method === method && f.path.test(path);
    });
    if (!rule) return undefined;
    rule.left--;
    return rule.how;
  };
  // What fetch throws when the connection drops: a TypeError with the reason as its cause.
  const lost = (when: string, method: string, path: string) =>
    new TypeError('fetch failed', { cause: Object.assign(new Error(`fake n8n: connection lost ${when} ${method} ${path}`), { code: 'ECONNRESET' }) });

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (typeof input !== 'string' && !(input instanceof URL)) throw new TypeError('fake n8n takes a URL string or URL, not a Request: pass the method and body in the second argument');
    const href = String(input);
    if (!href.startsWith(base + '/')) throw new TypeError(`fake n8n at ${base} was sent a request for ${href}: check which fetch the client was given`);
    const path = href.slice(base.length);
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = init?.body;
    // Parsed twice: what `calls` shows never shares an object with a stored row.
    const parse = () => (typeof raw === 'string' && raw !== '' ? JSON.parse(raw) : undefined);
    const body = parse();
    calls.push(body === undefined ? { method, path } : { method, path, body: parse() });
    const how = takeFailure(method, path);
    if (how === 'lost-before') throw lost('before', method, path);
    let reply: Reply;
    if (how && how !== 'lost-after') reply = { status: how.status, body: how.body ?? { message: `fake n8n: injected ${how.status} for ${method} ${path}` } };
    else reply = route(method, path, body);
    if (how === 'lost-after') throw lost('after', method, path);
    // A text body goes as it is, so a test can give n8n's exact words.
    const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    const empty = [204, 205, 304].includes(reply.status); // Response refuses a body for these
    return new Response(empty ? null : text, { status: reply.status, headers: { 'Content-Type': 'application/json' } });
  };

  return {
    nextPublications: (name, ...ends) => { scripted.set(name, [...(scripted.get(name) ?? []), ...ends]); },
    base, fetch: fakeFetch as typeof fetch, workflows, credentials, tags, dataTables, calls,
    fail(match, how, times = 1) {
      if (!(Number.isInteger(times) || times === Infinity) || times < 1) throw new Error(`fake n8n: fail() times must be a positive whole number or Infinity, not ${times}`);
      const status = (how as any)?.status;
      if (how !== 'lost-before' && how !== 'lost-after' && !(Number.isInteger(status) && status >= 200 && status <= 599)) {
        throw new Error(`fake n8n: fail() takes 'lost-before', 'lost-after' or { status: 200..599 }, not ${JSON.stringify(how)}`);
      }
      failures.push({ method: match.method.toUpperCase(), path: match.path, how, left: times });
    },
  };
}
