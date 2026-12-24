import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inlineUnit } from './build/inline.ts';
import { codeOnly } from './build/code-only.ts';
import type { FileContext } from './vars.ts';

// The ONLY fields the n8n Public API accepts on workflow create/update. Anything
// else (id, meta, active, isArchived, tags, versionId, pinData, shared, …) is
// read-only and makes the request 400 — so we whitelist rather than blacklist. (Tags
// have an endpoint of their own: see engine/apply-tags.ts.)
// (per the `workflow` schema, additionalProperties:false; `pinData` is intentionally
// NOT pushed — pins would override production execution.)
export const WRITABLE = ['name', 'description', 'nodes', 'connections', 'settings', 'staticData', 'nodeGroups'] as const;
// n8n's GET returns MORE settings keys than its PUT/POST schema accepts (UI/instance
// extras like binaryMode → 400 "settings must NOT have additional
// properties"). Whitelist exactly the Public-API (1.1.x) workflowSettings keys.
export const WRITABLE_SETTINGS = ['saveExecutionProgress', 'saveManualExecutions', 'saveDataErrorExecution', 'saveDataSuccessExecution', 'executionTimeout', 'executionOrder', 'errorWorkflow', 'timezone', 'callerPolicy', 'callerIds', 'timeSavedMode', 'timeSavedPerExecution', 'redactionPolicy', 'availableInMCP', 'customTelemetryTags'] as const;
// The node schema is additionalProperties:false too — a node key n8n's GET returns
// but its PUT rejects (or the readOnly createdAt/updatedAt) would 400. Strip nodes
// to the API-accepted keys.
export const WRITABLE_NODE = ['id', 'name', 'webhookId', 'disabled', 'notesInFlow', 'notes', 'type', 'typeVersion', 'executeOnce', 'alwaysOutputData', 'retryOnFail', 'maxTries', 'waitBetweenTries', 'continueOnFail', 'onError', 'position', 'parameters', 'credentials', 'customTelemetryTags'] as const;

// True if the (type-stripped) source has real code beyond comments/whitespace.
function hasRealCode(src: string): boolean {
  return src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim().length > 0;
}

// Folder name for a kind (kind === folder, except the camelCase promptContents and
// dataTables, which live under the hyphenated `prompt-contents/` and `data-tables/`).
export function kindDir(kind: string): string {
  return kind === 'promptContents' ? 'prompt-contents' : kind === 'dataTables' ? 'data-tables' : kind;
}

export function entityDir(root: string, kind: string, localId: string): string {
  return join(root, kindDir(kind), localId);
}

export function listEntityIds(root: string, kind: string): string[] {
  const dir = join(root, kindDir(kind));
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory());
}

// A file's default export may be a value or a (possibly async) function, which is
// called with { env, vars }. A caller with no environment (a bare readEntity) gives {}.
type Files = FileContext | Record<string, never>;

async function runApply(file: string, files: Files): Promise<unknown> {
  const mod = await import(pathToFileUrl(file));
  const def = mod.default;
  return typeof def === 'function' ? await def(files) : def;
}

// Import a companion file's default export, or undefined if the file is absent or
// holds only comments, like the stubs `n8c create node` writes. Without a
// package.json saying "type": "module", Node loads a file with no `export` as
// CommonJS, and its default export would read as `{}`: an empty connections or
// credentials object, or a prompt with no key.
// Like apply.ts, the export may be a static value, a function, or an async
// function — a function is called with a context and awaited.
async function optionalImport(file: string, files: Files): Promise<unknown> {
  if (!existsSync(file) || !hasRealCode(readFileSync(file, 'utf8'))) return undefined;
  return runApply(file, files);
}

let importSeq = 0;
function pathToFileUrl(p: string): string {
  // pathToFileURL handles Windows drive letters / backslashes / encoding
  // (cross-platform). Cache-bust with a monotonic counter (not just Date.now())
  // so two reads within the same ms don't return the stale cached module.
  return `${pathToFileURL(p).href}?t=${Date.now()}-${++importSeq}`;
}

export interface EntityPrompt { localId: string; name: string; body: unknown; }
export interface ReadEntityResult { metadata: any; body: unknown; prompts: EntityPrompt[]; }

// Stamped into every workflow description n8c writes, so a workflow's origin is
// visible in the n8n UI. It is n8c's own text, never the operator's — comparisons
// strip it (see stripManagedMarker) so the marker alone never reads as drift.
export const MANAGED_MARKER = '[n8c-managed]';
export function stripManagedMarker(description: unknown): string {
  return typeof description === 'string' ? description.split(MANAGED_MARKER).join('').trim() : '';
}

export async function readEntity(root: string, kind: string, localId: string, codeByNode: Record<string, string> = {}, files: Files = {}): Promise<ReadEntityResult> {
  const dir = entityDir(root, kind, localId);
  const metadata = JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8'));
  const nodesDir = join(dir, 'nodes');
  if (kind === 'workflows' && existsSync(nodesDir)) {
    const nodeIds = readdirSync(nodesDir).filter((n) => statSync(join(nodesDir, n)).isDirectory());
    const idToName: Record<string, string> = {};
    const nodes: any[] = [];
    const prompts: EntityPrompt[] = [];
    const nodeConn: Record<string, unknown> = {}; // raw per-node connection.ts exports
    for (const nid of nodeIds) {
      const nmeta = JSON.parse(readFileSync(join(nodesDir, nid, 'metadata.json'), 'utf8'));
      const params = await runApply(join(nodesDir, nid, 'apply.ts'), files);
      idToName[nid] = nmeta.name;
      const parameters: any = (params && typeof params === 'object') ? params : {};
      // code.ts (reserved) → parameters.jsCode. Dual form:
      //  (a) module: `export default () => \`...\`` / async fn / string  → its value
      //  (b) raw body: real JS/TS with top-level `return` (may import helpers) → type-stripped
      const codeFile = join(nodesDir, nid, 'code.ts');
      if (existsSync(codeFile)) {
        const src = readFileSync(codeFile, 'utf8');
        if (/(^|\n)\s*export\b/.test(codeOnly(src))) {
          const val = await optionalImport(codeFile, files); // imports default, calls if fn
          if (typeof val === 'string' && hasRealCode(val)) parameters.jsCode = val;
        } else {
          const inlined = inlineUnit(join(nodesDir, nid));
          if (hasRealCode(inlined)) parameters.jsCode = inlined.replace(/\s+$/, '');
        }
      }
      if (codeByNode[nid] !== undefined) parameters.jsCode = codeByNode[nid];
      const node: any = { id: nid, name: nmeta.name, type: nmeta.type, typeVersion: nmeta.typeVersion, position: nmeta.position, parameters, notes: 'n8c@' + nid };
      const creds = await optionalImport(join(nodesDir, nid, 'credentials.ts'), files);
      if (creds) {
        node.credentials = {};
        for (const [t, cid] of Object.entries(creds as Record<string, string>)) node.credentials[t] = { id: cid };
      } else if (nmeta.credentials) {
        node.credentials = nmeta.credentials;
      }
      const pr: any = await optionalImport(join(nodesDir, nid, 'prompt.ts'), files);
      if (pr) prompts.push({ localId: pr.key, name: pr.key, body: pr });
      const conn = await optionalImport(join(nodesDir, nid, 'connection.ts'), files);
      if (conn !== undefined) nodeConn[nid] = conn;
      nodes.push(node);
    }
    // Resolve target nodeIds → node names in any connection subtree.
    const resolveConn = (conn: unknown) => JSON.parse(JSON.stringify(conn), (_k, v) =>
      (v && typeof v === 'object' && typeof v.node === 'string' && idToName[v.node]) ? { ...v, node: idToName[v.node] } : v);
    const connections: Record<string, any> = {};
    // (1) workflow metadata.json connections (keyed by nodeId).
    for (const [srcId, conn] of Object.entries(metadata.connections ?? {})) {
      connections[idToName[srcId] ?? srcId] = resolveConn(conn);
    }
    // (2) per-node connection.ts wins for its source node.
    for (const [nid, conn] of Object.entries(nodeConn)) {
      connections[idToName[nid] ?? nid] = resolveConn(conn);
    }
    const { connections: _c, ...rest } = metadata;
    const desc = (metadata.description ?? '').trim();
    const description = desc.includes(MANAGED_MARKER) ? desc : (desc ? desc + '\n' + MANAGED_MARKER : MANAGED_MARKER);
    return { metadata, body: { ...rest, nodes, connections, description }, prompts };
  }
  const body = await runApply(join(dir, 'apply.ts'), files);
  if (kind === 'workflows' && body && typeof body === 'object') {
    const b = body as any;
    // Workflows with no nodes/ dir still get metadata.description passed through
    // to body.description (the n8n workflow field), matching the node branch.
    if (metadata.description !== undefined && b.description === undefined) b.description = metadata.description;
    // Only metadata.json declares tags. In apply.ts they come from a pasted n8n export,
    // whose tags are another n8n's objects: never used.
    if (metadata.tags !== undefined) b.tags = metadata.tags; else delete b.tags;
    // A src/<unit> replaces its target node's code here too, matching the node
    // branch: `pull` and `restore` write this layout, and unit edits must keep deploying.
    if (Array.isArray(b.nodes)) {
      for (const n of b.nodes) if (codeByNode[n.id] !== undefined) n.parameters = { ...n.parameters, jsCode: codeByNode[n.id] };
    }
  }
  return { metadata, body, prompts: [] };
}

// Editor-only type for a leaf entity's apply.ts, from the generated n8c.types.ts.
// The annotation is erasable, so Node still runs the file unchanged.
const LEAF_TYPE: Record<string, string> = { prompts: 'Prompt', promptContents: 'PromptContent' };

export function writeEntity(root: string, kind: string, localId: string, metadata: any, body: unknown): void {
  const dir = entityDir(root, kind, localId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'metadata.json'), JSON.stringify(metadata, null, 2) + '\n');
  // Materialize as a plain function that returns the JSON (the reader awaits the
  // result, so it can be made `async` by hand later if real logic is added).
  const json = JSON.stringify(body, null, 2).replace(/\n/g, '\n  ');
  const t = LEAF_TYPE[kind];
  const head = t ? `import type { ${t} } from '../../n8c.types.ts';\n\n` : '';
  writeFileSync(join(dir, 'apply.ts'), `${head}export default function ()${t ? `: ${t}` : ''} {\n  return ${json};\n}\n`);
}
