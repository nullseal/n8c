# n8c

**Version control and a safety net for your n8n — built for the age of AI-edited workflows.**

🔗 **[Website & docs](https://nullseal.github.io/n8c)** · 📦 **[npm](https://www.npmjs.com/package/@nullseal/n8c)** · 🐙 **[GitHub](https://github.com/nullseal/n8c)** · ⚖️ [MIT](LICENSE)

---

AI agents can build and change n8n workflows at incredible speed. They can also silently overwrite a
node, drop a prompt, or break a flow you can't easily reconstruct — and while n8n keeps per-workflow
revisions, there's no diff, no cross-workflow view, and no coherent way to roll a whole instance back
through a pile of history. **n8c is the safety net.** It keeps your n8n **workflows, prompts and
credentials** as code with full version history in a database, deploys them with a Terraform-style
`plan` / `apply` loop, and lets you roll the *entire* instance back to a known-good release in a
single command.

```bash
n8c pull        # snapshot your live n8n → versioned files + DB history
# let an AI (or a teammate) edit the files…
n8c plan        # see exactly what will change vs live — no surprises
n8c apply       # deploy; every apply is a restorable release
n8c restore <release> --apply   # something broke? roll the whole instance back in one command
```

Dependency-light and zero setup: history goes into a single **SQLite** file by default (Node's
built-in `node:sqlite` — no service to run), so the one runtime dependency n8c's own commands need is
[`commander`](https://www.npmjs.com/package/commander). Switch to
[`mongodb`](https://www.npmjs.com/package/mongodb) when you want a shared/team store.
([`n8c ctl`](#server-n8c-ctl), the server tool, also uses `yaml` and `zod`.)

---

## Why n8c

**A safety net for AI-driven automation.** When you let an AI agent loose on your n8n instance, one
bad edit can quietly cost you hours — and hunting through per-workflow history to piece the old state
back together is its own headache. n8c snapshots *every* change and ties each `apply` into a single
coherent **release**, so `n8c restore <release> --apply` returns your whole instance — workflows,
prompts and credentials together — to a point you know was good.

**Secrets your AI never sees.** Credential values come from your `.env` and are resolved from
`process.env` at deploy time — never written to an entity file, never committed to git, never sitting
in the directory an AI agent is working in. All that lives in code is a reference like
`process.env.MY_TOKEN`. The agent can edit your automation without ever touching a real key.

**Encrypted at rest.** Before a credential is stored in the database it's encrypted with AES-256-GCM
(`N8C_CREDENTIAL_ENCRYPTION_KEY`) — never persisted in plaintext unless you opt out with
`credentials.encrypted: false`.

**Build on staging, ship to prod — the same files.** Entities are identified by env-neutral IDs, and
n8c **maps** each environment's real n8n and credential IDs for you. Develop and test against
staging, then run `n8c -e prod apply` on the *exact same files*. Each environment has its own n8n,
its own database and its own env file; what differs (an address, a time zone, a token, a workflow
that exists in production only) lives in a small overlay file, never in a copy of the tree. See
[Deploy to several environments](#deploy-to-several-environments).

**A real plan/apply loop.** `plan` diffs your files against the *live* n8n server and freezes the
actions into a state file; `apply` executes exactly that plan, pushing to n8n *before* recording
success — so a failed deploy never leaves the database claiming it worked. And it's dependency-light:
[`commander`](https://www.npmjs.com/package/commander) on top of built-in SQLite (or
[`mongodb`](https://www.npmjs.com/package/mongodb) if you opt into that backend).

## Requirements

- **Node.js ≥ 22.18** (or ≥ 23.6) — n8c ships TypeScript sources and relies on Node's built-in type
  stripping, which is enabled by default from these versions. See
  [Cross-platform & Node versions](#cross-platform--node-versions).
- **A database** — **SQLite by default**: a single local file, nothing to install or run, via Node's
  built-in `node:sqlite`. Switch to **MongoDB** for a shared/team store or the runtime prompt-content
  feature (a replica set is recommended there so `apply` can snapshot atomically). See
  [Storage backends](#storage-backends).
- **n8n** with the **Public API** enabled on **n8n 2.x or 3.x** (Public API v1) and an API key. Some features need a later 2.x release; see [n8n versions](#n8n-versions).

## Install

```bash
npm install -g @nullseal/n8c
# or, without a global install:
npx @nullseal/n8c --help
```

On the server n8n runs on, [`n8c ctl`](#server-n8c-ctl) uses a server binary instead, which needs no
Node.js.

## Quickstart

```bash
# 1. Scaffold config, .env and .gitignore, and set up the DB.
#    Defaults to SQLite, so this creates ./n8c.sqlite — no service to start.
n8c init

# 2. Fill in .env:  N8N_BASE, N8N_API_KEY,
#    and (if you encrypt credentials) N8C_CREDENTIAL_ENCRYPTION_KEY.

# 3. Import everything from your n8n instance into the DB and onto disk.
n8c pull

# 4. Edit the generated files under n8c/ and commit them to git.

# 5. Preview and deploy.
n8c plan
n8c apply
```

## Concepts

### Entities

Each managed thing lives as a folder of code under the `n8c/` root:

```
n8c/
├── workflows/<localId>/
│   ├── metadata.json        # name, description, tags, …
│   └── apply.ts             # returns the workflow body (nodes/connections/settings)
├── prompts/<localId>/{ metadata.json, apply.ts }
├── prompt-contents/<localId>/{ metadata.json, apply.ts }
├── credentials/<localId>/{ metadata.json, apply.ts }
└── data-tables/<localId>/{ metadata.json, apply.ts }   # name and columns, never rows
```

`apply.ts` default-exports the entity body (a value, or a function returning one, which n8c calls with
`{ env, vars }`: see [Files that depend on the environment](#files-that-depend-on-the-environment--env-vars-)).
Workflows export as readable code — each node a named object, Code-node `jsCode` as a template literal,
connections inline. Next to `n8c.config.json`, an optional `n8c.overlay.<env>.ts` holds what differs in
one environment, and `n8c/workflow-ids.json` maps the default environment's n8n workflow IDs to
`localId`s (both under [Deploy to several environments](#deploy-to-several-environments)).

`localId`s are env-neutral UUIDs, minted by `create` or `pull` — never the n8n ID. The real per-env
n8n ID is resolved from the DB mapping at push time, so the same files deploy anywhere.

### Typed authoring

`n8c types` (also run automatically by `pull`, except with `--no-export`; it creates the `n8c/`
directory if it does not exist yet, so the first pull in a fresh project works) generates
**`n8c/n8c.types.ts`** so your editor knows each entity's shape — and, crucially, each credential's
**real `data` field names**, fetched from your instance via n8n's `GET /credentials/schema/{type}`.
Since n8n never returns credential data, this is the only way to know them; without it a wrong key
is only discovered as a 400 at apply time.

```ts
import type { Credential } from '../../n8c.types.ts';

export default (): Credential<'httpHeaderAuth'> => ({
  name: 'Shopify Admin',
  type: 'httpHeaderAuth',
  data: { name: 'Authorization', value: process.env.MY_TOKEN }, // wrong key → editor error
});
```

The file also exports `FileContext` and `EnvOverlay`, the types of an overlay file.

`import type` and return-type annotations are **erasable**, so Node's type stripping runs these files
unchanged — the types exist purely for your editor. Credential types with alternative field sets come
through as unions (e.g. `mongoDb` → `{ connectionString }` or `{ host, port }`), and a schema n8n
won't serve degrades to `Record<string, unknown>` rather than failing.

It also writes a `tsconfig.json` (if you don't have one) so the `.ts` import specifiers resolve, and —
only when your project has no `@types/node` — a minimal ambient `process.env` so `process.env.MY_TOKEN`
type-checks. That shim is conditional on purpose: declaring it alongside `@types/node` fails with
`TS2403`.

### Two prompt kinds

- **`prompts`** — build-time prompts: the system / user prompts of your agent / LLM nodes, extracted
  by `pull` and versioned as entities of their own. They're **DB-only**: `apply` records them but
  never writes them into nodes — n8n runs the prompt in the workflow's own node, so change it there.
- **`prompt-contents`** — a **runtime** prompt store your workflow reads from the DB at execution
  time. It's a normal managed entity but **DB-only**: `plan` / `apply` never push it to n8n. Its live
  docs are stored flat (`{ key, content | blocks, mode: "live" }`) so a node can read
  `x.json.key` / `x.json.content` directly.

### Database collections

On **MongoDB**, all collections default to `n8c_<name>` and are fully renameable:

| Collection             | Holds |
|------------------------|-------|
| `n8c_workflows`        | live workflow docs + every version, tagged by `versionId` |
| `n8c_prompts`          | live prompt docs + versions |
| `n8c_prompt_contents`  | live runtime-prompt docs + versions |
| `n8c_credentials`      | live credential docs (encrypted) + versions |
| `n8c_data_tables`      | live data-table definitions (name, columns; never rows) + versions |
| `n8c_manifests`        | **only** version metadata — one doc per `{ kind, versionId }` |
| `n8c_definitions`      | per-env `localId → n8nId` mapping, one doc per entity |

Override the prefix or any single name in `n8c.config.json`:

```jsonc
{
  "collectionPrefix": "myapp_",                          // rename all at once
  "collections": { "promptContents": "runtime_prompts" } // …or one at a time
}
```

The **SQLite** backend keeps the same data in four fixed tables in its single file (`live`,
`versions`, `manifests`, `definitions`) and ignores `collectionPrefix` / `collections`.

### Plan / apply

`plan` computes actions against the **live** state (workflows and credentials diffed against the n8n server, prompts against the DB), freezes them into `.states/n8c.state.<env>.json` — including which credential each workflow node is bound to. A plan belongs to one environment, one n8n and one database. If the credential listing fails (an expired API key, or a key without permission), `plan` says so explicitly and falls back to comparing against the local database only.

`apply` executes the frozen plan — pushing to n8n *before* committing the DB. It refuses a stale plan (files changed since `plan`), a plan made for another environment, n8n address or database, one that was already applied completely, and one with a reference that does not resolve. Use `n8c apply --force` to compute a fresh plan and apply it in one step, Terraform-style.

Code-node units under `src/<unit>` are inlined into their target nodes *before* the diff, so `plan` shows exactly the code `apply` will push — an edit that lives only in a unit still plans as a changed workflow. This holds in both workflow layouts, including the single `apply.ts` that `pull` and `restore` write. A unit is your repo's source, not part of any release, so `restore` cannot roll its code back: n8n gets the unit's current code, and `restore` names each node where that differs from the restored code. Restore the unit's source too (e.g. with git) to roll it back.

`apply` needs an n8n connection (`N8N_BASE` + `N8N_API_KEY`) whenever the plan changes a workflow or credential: without one it stops before writing anything, rather than recording a release that was never deployed. `apply` saves its progress after every step (each new n8n ID as soon as n8n returns it, and the state file after every row). If an `apply` fails or is stopped partway, re-run it on the same saved plan: rows it already applied are skipped, a create whose answer was lost is looked up on n8n instead of sent again (nothing is created twice), and only the failed or unreached rows run again. See [Resuming an apply](#resuming-an-apply).

- **Workflow `active` state is managed** — pulled, diffed, and reached via n8n's
  `activate` / `deactivate` endpoints with `"n8nVersion": "2"`, or `publish` / `unpublish` with `"3"`
  (see [n8n versions](#n8n-versions)).
- **Credentials reconcile in place** via `PATCH`, using the server's `updatedAt` as a change token —
  no duplicates; missing-on-server is recreated.
- **`plan --destroy`** plans deletes for everything that has no file, not just workflows. Read the plan before you apply it (see [Limits in 0.8.0](#limits-in-080)). `apply`
  **archives** a live workflow (soft, recoverable; on n8n 2.0 to 2.14, which have no archive endpoint, it is
  deleted permanently instead) but hard-deletes one that's already archived (see
  [Archived workflows](#archived-workflows)), **permanently deletes credentials** from n8n, and
  removes prompts / prompt-contents from the DB's live docs (their history stays).

A workflow is `changed` when any of these differ from the server: a node, the
`active` flag, the workflow `name`, `connections`, `description`, `nodeGroups`, the
[tags](#workflow-tags) its files name, or a `settings` key your files actually set. `plan` names the parts that differ in
parentheses, e.g. `~ workflow  [id]  MKD_ Orders  (name, load_prompts)`.
A workflow whose start an apply could not confirm is listed too, as `(triggers not started)` or
`(start of triggers not confirmed)`, until an apply confirms it
(see [n8n versions](#n8n-versions)).
n8n's workflow list has no `description`, so `plan` and `pull` read each workflow
once more (`GET /workflows/{id}`, 8 at a time) to compare and keep it; `pull` writes
it to the workflow's `metadata.json`. In a workflow without a `nodes/` folder, a
description deleted from the files is left as it is on n8n: set it to `""` to clear it.

Two things are deliberately never a reason to plan an update: `staticData` (n8n's
runtime scratch space, which it rewrites between executions; n8c sends it only when
it creates a workflow, never on an update, so an update cannot rewind live trigger
state) and `settings` keys your files leave unset (n8n fills in its own
defaults, and diffing those would leave every workflow permanently "changed").

`plan` compares exactly what `apply` would send with what n8n has:

- It also names what you took out of the files: a setting, connection or field that the last
  applied version had, the files no longer have, and n8n still has. n8n merges an update into
  what it has, so most settings stay on n8n when a file stops naming them: `plan` lists those
  as `the files no longer name these, and n8n keeps them on update` and does not count them as
  a change. Only `errorWorkflow`, `timezone`, `executionTimeout` and `timeSavedMode` are cleared.
- It leaves out what n8n adds by itself (its default settings, a `webhookId`, an `id` on a node
  that had none, an empty `nodeGroups`) and the cached name and URL of a resource locator.
- Under a changed workflow it separates `changes in your files` from `changed on n8n`, each
  against the version last applied to this environment. With no such version it says so and
  shows one group.
- It warns about a workflow that n8n would refuse to publish: an active workflow whose
  enabled call points at a workflow that is inactive, or excluded in this environment.
- Creating a credential needs its `data`: a plan that would create one without it fails, and
  names the file or the overlay entry to add it to. Updating one without `data` is allowed.

### Renaming a workflow

Rename it in **both** files of the workflow's folder — `metadata.json` (which n8c
displays) and the `name` in `apply.ts` (which is what n8n is sent) — then
`plan` + `apply`. Workflows in the exploded layout (with a `nodes/` directory) build
their body from `metadata.json`, so there is only one place to edit.

`plan` refuses to run while the two disagree, naming both values, rather than
printing the new name and deploying the old one.

### Workflow tags

A workflow's tags are a list of names in its `metadata.json`, in both layouts:

```json
{ "name": "Orders", "tags": ["billing", "nightly"] }
```

| In `metadata.json` | What it means |
|---|---|
| no `tags` | n8c leaves the workflow's tags on n8n alone, and `plan` never lists them. |
| `"tags": ["billing"]` | The workflow has exactly these tags: `apply` adds what is missing and takes the others off. |
| `"tags": []` | The workflow has no tags: `apply` takes all of them off. |

- `plan` lists a difference as `(tags)`, with the names under it: `tags: + billing, - old`.
- `apply` creates a tag that n8n does not have. It **never deletes and never renames a tag on n8n**: a
  workflow outside the project may use it. A tag that no workflow has any more stays in n8n until you
  delete it there. Names are compared exactly, as n8n does: `Billing` and `billing` are two tags.
- When only the tags of a workflow change, `apply` sends the tags alone. The workflow is not sent, so
  n8n does not publish it again.
- `pull` writes the names, sorted. A workflow without tags on n8n gets no `tags` key, unless its file
  names tags already: then the list becomes `[]`.
- A release keeps the tags each workflow had, so `restore <release> --apply` puts them back. Where the
  files named no tags when an `apply` made the release, and name none now, they still name none after the
  restore, and n8n's tags stay. A release made before n8c handled tags says nothing about them, and leaves
  the tags in the files and on n8n.
- Where only the tags differ, `pull` and `restore` change the list in `metadata.json` and no other file,
  also in a folder written by hand or one that reads `vars`. A `pull` adds no list to a folder written by
  hand that has none: it reports the difference.
- A tag name has 1 to 24 characters and no space at either end: `plan` refuses any other.
- `replace` and `forbid` of the [overlay](#the-overlay-what-differs-in-one-environment) also reach
  tag names. Only `metadata.json` declares tags: a `tags` that `apply.ts` returns is ignored.

Tags work with every n8n 2.x and 3.x, without a paid license. The API key needs the scopes `tag:list`,
`tag:create` and `workflowTags:update`. When n8n refuses the tags (403, or 404 where its API has none),
the workflows whose tags change are still deployed, and their rows fail with a message that says so; every
other workflow is not affected. On an n8n with tags turned off (`N8N_WORKFLOW_TAGS_DISABLED`), `plan` and
`apply` print a warning and leave them out.

n8n does not change a workflow's `updatedAt` when its tags change, so `apply` does not notice tags that
someone changed on n8n after the plan was made: it sets those of the files.

### Data tables

n8c keeps the **definition** of n8n's data tables: the name and the columns. `pull` writes one folder per
table, and `apply` creates and extends tables from it:

```ts
// n8c/data-tables/<localId>/apply.ts — metadata.json holds the same name
export default function () {
  return {
    name: 'Orders',
    columns: [{ name: 'sku', type: 'string' }, { name: 'qty', type: 'number' }], // or boolean, date
  };
}
```

**n8c does not back up rows.** It never reads, writes, stores or shows a row of a data table, and a
release holds none. Back up n8n's own database for them.

What `apply` does with a difference between the files and n8n:

| Difference | What happens | The rows |
|---|---|---|
| n8n has no such table | It is created, empty. | |
| a new column in the files | It is added, after the column before it in the files. | stay; the new column is empty |
| another table name in the files | The table is renamed. | stay |
| a column on n8n that the files do not name | It stays, and `plan` says so. n8c never deletes a column. | stay |
| another type for a column | `plan` stops: n8n cannot change a type, and only deleting the column would do it. | stay |
| a table without a folder | It stays on n8n, also with `--destroy`. n8c never deletes a table. | stay |
| another order of columns | No difference. | stay |

- **Renaming a column:** rename it in n8n first (n8n keeps its values), then in the files. A column renamed
  in the files alone is a new one to n8c: `apply` would add it, empty, next to the old one.
- **Which table is meant:** files know a table by its name. The n8n ID is per environment, in the database:
  `pull` records it, and `apply` when it creates a table or finds one that n8n already has under that name
  (`plan` shows `found on n8n by its name`). From then on the ID counts, which is how a rename is possible.
  With `n8nProjectId`, only tables of that project count. Without it, two tables of one name in two
  projects stop the plan.
- **In workflows,** a node names a table by its ID, which differs in every environment. Write
  `{{n8c:dataTable:<localId>}}` as the `value` of the node's `dataTableId`, in a Data table node, its tool,
  and the Evaluation nodes. It becomes this environment's ID, also that of a table created in the same
  `apply`. `pull` writes these tokens in every file it writes, whatever
  [`workflowRefs`](#referring-to-other-workflows) says. A file that is in step with n8n is not rewritten, and
  `n8c refs convert` does not convert table IDs: write the token there by hand. A raw ID is sent as it is, and `plan` warns when this
  n8n has no table with that ID. In any other place, such as a Code node, a table token is an error.
- n8n's **By name** mode in a node is left alone. n8n looks for a table whose name *contains* the text and
  takes the one changed last, so a token is safer.
- `restore` brings definitions back, never rows. With `--apply`, a table that was deleted since is created
  again, empty; columns and tables added since stay.
- `replace` of the overlay reaches a table's name and not its columns; `exclude` and `forbid` work as for
  every other kind.

Data tables need **n8n 2.7 or later**. (`pull`, and `apply` without `--force` or `--no-verify`, need 2.8 as before: see
[n8n versions](#n8n-versions).) Adding a column needs 2.19 (before that the row fails, and says to add it
in n8n), and creating a table in `n8nProjectId` needs 2.18. The API key needs the scopes `dataTable:list`,
`dataTable:create`, `dataTable:update` and `dataTableColumn:create`. On an older n8n, or with a key that may not
list tables, a project without data tables is not affected; one that has them gets a warning in `plan`, its
tables are left out, and the rest deploys. A workflow that names a table with no ID here then stops the plan.
Before it changes a table, `apply` reads it again and does only what is still missing, so data tables are
not part of the [stale-plan check](#stale-plan-protection). An update of a table that is gone by then fails.

### Archived workflows

`plan` never updates a workflow that is archived on n8n — the API rejects it. If an
archived workflow still has a local file whose content differs, `plan` skips it and
prints a line naming it; unarchive it in n8n to let the change apply. An archived
workflow whose local file you deleted is still removable: `plan --destroy` plans a
hard delete for it (a live workflow is archived instead, which is recoverable; on n8n 2.0 to 2.14 it is deleted permanently).

Removing a file-less workflow therefore takes two rounds, by design: the first
`--destroy` archives it, and because n8n keeps listing archived workflows, `plan`
still reports it — labelled `(already archived on n8n)` so you can tell it apart
from a destroy that did nothing. A second `--destroy` deletes it for good. This
works whether or not n8c ever deployed the workflow: a workflow created in the
n8n UI has no entry in n8c's mapping, so the delete targets the n8n id `plan`
recorded.

### Stale-plan protection

`apply` first checks that the plan belongs here: the environment, the n8n address and the database
must be those it was made for, and a plan from an older n8c, which does not record them, is refused.
Then it verifies twice before it writes anything:

1. **Files** — the plan is rejected if any entity file changed since `plan` ran. A workflow that
   the overlay starts to exclude makes a saved plan stale too.
2. **Instance** — n8n is re-read, and `apply` stops if a workflow or credential
   *this plan writes* was modified or deleted on n8n in the meantime.

Only entities in the plan are checked, so unrelated activity on a shared instance
never blocks you. Use `--no-verify` to skip step 2; `--force` (plan + apply in one
step) is always fresh and skips it automatically.

Drift detection is a best-effort safety net: it relies on n8n's `updatedAt` timestamp
changing when an entity is edited. If a change does not bump that timestamp, it will
go undetected — strictly better than no checking, but not a guarantee of safety.

If n8n cannot be reached, `apply` stops rather than applying unverified.

#### Resolving drift

When `apply` blocks because n8n changed since your plan, pick a side:

- **Keep your files** (overwrite what changed on n8n): re-run `n8c plan`, review
  the diff — it now shows the n8n-side edits being overwritten — then `n8c apply`.
- **Keep n8n's version** (take the server's edits): `n8c pull` to import them into
  your files, then re-apply your own change on top and `n8c plan` again.

There is no force-my-side shortcut on purpose: the second `plan` is where you see
what you'd be destroying. (`--no-verify` exists but skips that safety, not the work.)

### Agents & MCP

Two commands make a repo agent-native:

`n8c init --agents` writes (or refreshes) a marker-delimited section in `AGENTS.md` telling
any AI agent how to work this repo: the pull → edit → plan → apply loop, the entity
layout, and the rules (no literal secrets, don't touch ids, re-plan on drift), and for several
environments: `-e` picks the environment, a plan belongs to one environment, differences go in the
overlay, and `pull` does not rewrite the shared files outside the default environment. Your
own content outside the `<!-- n8c:start -->` / `<!-- n8c:end -->` markers is never
touched — and if the marker pair itself is malformed (torn, doubled, or out of
order), `n8c init --agents` refuses with a clear error rather than guessing where your
content ends.

`n8c mcp` starts an MCP (stdio) server exposing the loop as tools — `n8c_pull`,
`n8c_plan`, `n8c_apply`, `n8c_list`, `n8c_restore` — for Claude Code, Cursor, or any
MCP client. Register it as a stdio server with command `n8c` and args `["mcp"]`.
Every tool takes an optional `env`, the same as `-e`: a plan made for one environment is applied
with the same one. `n8c_pull` writes no files outside the default environment, and `n8c_restore` writes
none either (the tools never pass `--force`). Each tool call spawns the real CLI (with `--pipe`), so the drift gate and archived-
workflow rules apply exactly as they do in a terminal, and calls are handled
strictly in order. `drop` and the gate-bypass flags (`--force`, `--no-verify`) are
deliberately not exposed — an agent that hits the drift gate should re-plan, not
override it. One deletion path IS exposed, by design: `n8c_plan` accepts
`destroy: true` (same as `--destroy` in a terminal), so a plan+apply over MCP can
still delete server-only entities whose files were removed.

### Pull & versioning

`pull` captures the current reality and leaves you with a clean baseline — running `plan` right
after a `pull` should report **no changes**. In the default environment it **overwrites and prunes**
files under the `n8c/` root to mirror n8n, so it asks for a **`[y/N]` confirmation first** (skipped
when there's nothing to overwrite); pass **`-y` / `--yes`** to bypass it in CI or scripts, or
`--no-export` to pull into the DB only. In any other environment it writes no file (see
[`pull` and `restore` outside the default environment](#pull-and-restore-outside-the-default-environment)).
When it does write:

- **One pull = one generation**, exactly like an apply: every kind is snapshotted under the *same*
  generation id and marked active, so the timelines never fragment. If nothing differs from the
  active generation, no new one is created (an unchanged re-pull adds nothing). A kind with nothing
  in it (no credentials, say) is never snapshotted: if it was always empty it counts as unchanged, and
  if it just became empty that pull creates one generation, after which it is unchanged again.
- It writes files that **mirror the pulled set exactly**: an entity directory whose id is no longer
  in the pulled set is removed, so orphaned dirs from earlier pulls never linger as phantom
  "create" entries in `plan`. The exceptions: a kind that pulls **nothing** keeps its directories
  (if you emptied a kind on purpose, delete its folder yourself); folders that the environment's
  overlay excludes are never written or removed; and a file that already gives what n8n has stays
  as it is, byte for byte, as do files that read `env`, `vars` or `process.env`, or that the overlay changes
  (those are reported, and `--force` writes them).
- For node-extracted **prompts** (DB-only, `plan` diffs them against the DB), the pulled set is also
  adopted as the live baseline — otherwise `plan` right after `pull` would show every extracted
  prompt as new. This only writes `n8c_prompts`, never the runtime `prompt-content` registry.

Version reads are **backward compatible**: a version written under an older on-disk/DB layout is
still readable, so a change to how versions are stored never orphans existing history. `n8c list`
shows newest-first.

### Releases & rollback

**One `apply` = one release.** When an `apply` changes anything, *every* kind is snapshotted under a
single shared **generation** version id — even kinds that didn't change. So the version timelines
stay aligned across workflows, prompts, credentials and prompt-content: a given generation id names
the exact state of *all* of them at that deploy.

**A "version" *is* a generation.** You never apply or roll back a single resource, so n8c has no
per-kind version view. `n8c list` shows each generation as its **hash + message**, followed by an
indented row of what that release contains — every kind with its own checksum. Newest first, `*`
marks the active one:

```
* 17257ffa: update abc
    credential b5051dc0 · prompt-content e1910a56 · prompt 0fde0b6a · workflow 17257ffa
  bfb2bb9d: initial release
    credential 91a2c3d4 · prompt-content 7c1e5f20 · prompt 3ab90d11 · workflow 5e33a1c8
```

The leading **generation hash** is what you pass around — git-style, any unique prefix works:
`n8c restore 17257ffa`, `n8c drop bfb2bb9d` (the full `versionId` is accepted too, and a trailing
`:` copied from the list is ignored). It's derived from the release's contents *and* its id, so it's
unique per release — two generations can legitimately hold identical content (a pull, then an apply
that changed nothing) and must still be separately addressable. Add **`--full`** to show the
untruncated hashes, the full message and the `versionId`.

That makes rollback coherent. `n8c restore <generation>` rewrites the files for **every** kind back
to that release in one shot (add `--apply` to redeploy immediately). An `apply` that changes nothing
creates no release (no empty generations). Outside the default environment `restore` writes no
file without `--force`, and `restore --apply` needs it.

To prune history, `n8c drop <generation...>` deletes one or more generations — each removes that
release across every kind at once. Live docs are untouched. The **active** generation can never be
dropped (it's the deploy / rollback baseline). Only a *new* generation takes its place — an `apply`,
`restore --apply` or `pull` that changes something creates one — so do that first, then drop the old
one. A plain `restore` only rewrites files; it never changes which generation is active.

### Secrets

Credential `apply.ts` reads secret values from the environment:

```ts
export default function () {
  return { name: 'My API', type: 'httpHeaderAuth', data: { name: 'Authorization', value: process.env.MY_TOKEN } };
}
```

To give each environment its own secret, read it from that environment's env file with
`vars.require('MY_TOKEN')` instead (see [Deploy to several environments](#deploy-to-several-environments)).
Files only ever hold the reference (`process.env.MY_TOKEN`); it resolves when n8c reads the file, and
`apply` stores the **resolved** secret in the DB — encrypted with `N8C_CREDENTIAL_ENCRYPTION_KEY`
(AES-256-GCM), or in plaintext if you set `credentials.encrypted: false`. Because no secret is ever
written to an entity file, the whole `n8c/` root is safe to commit.

**Credential `data` is write-only.** n8n marks it `writeOnly` and never returns it — not even
non-secret fields — so it can't be pulled, and n8n validates the *whole* schema even on a partial
update. n8c handles that for you:

- A field n8n reports as missing from `data` is **filled from n8n's own default** for it (the value
  its UI prefills) and sent again. If a field has no default anywhere, an **update** is **retried
  without `data`**, so the rest of the credential still applies and the stored secret is left
  untouched (rather than failing the apply). A **create** has no stored secret to keep, so it fails
  instead, naming the field(s) to add.
- **`allowedDomains` falls back to `"*"`** (any domain) when n8n asks for it, has no default of its
  own, and your file omits it. Set it explicitly to narrow it — your value is never overwritten.
  Defaults are only applied to fields n8n actually reports as missing, so they're never injected
  into a type that has no such field.

Use `--debug` to see the exact payload (with secrets redacted) if a credential is rejected.

### n8n projects

By default n8c uses the API key's default (personal) project. If your workflows live in a **team
project**, set `n8nProjectId` in `n8c.config.json` — n8c then scopes `pull` / `plan` to that project
and creates new workflows and credentials in it. Both `n8nProjectId` and `n8nVersion` can be set per
environment under `environments` (see [Configuration](#configuration)). With `"n8nVersion": "3"` the create call names the
project; with `"2"` n8c creates the item, then moves it to the project (`PUT …/transfer`), on every n8n 2.x.
For that move the API key needs the `workflow:move` / `credential:move` scopes. If the move fails (a missing
scope, say), n8c deletes the new item again and the row fails with an error naming the scope, so re-running
`apply` on the saved plan does not leave a second copy; if that delete fails too, the error names the item to
remove by hand. A move into the project that already owns the item (the key's own personal project) counts as done.

## n8n versions

`n8nVersion` in `n8c.config.json` picks which n8n API n8c speaks: `"2"` or `"3"` (the number `2` / `3` also
works). It defaults to `"3"` when absent, and `n8c init` writes it explicitly. Any other value, `"1"`
included, makes these commands stop with `unsupported n8nVersion "<v>" — n8c supports n8n 2 and 3`:
`plan`, `apply`, `pull`, `list`, `types`, `db export`, `db import`, `restore` and `drop`. `init` and
`create` never check it, and neither does `mcp` at startup (each MCP tool call runs one of those
commands, so the call does).

| `n8nVersion` | Use with | Activate / deactivate | New workflow or credential when `n8nProjectId` is set |
|---|---|---|---|
| `"2"` | n8n 2.x (minimums per feature below) | `POST /workflows/{id}/activate`, `…/deactivate` | `POST`, then `PUT /{workflows,credentials}/{id}/transfer` to the project |
| `"3"` (default) | n8n 3.x, and n8n 2.33+ | `POST /workflows/{id}/publish`, `…/unpublish` | `POST` with `projectId` in the body, no transfer |

**n8n 1.x is no longer supported.** **Upgrading:** a repo pointed at an n8n 2.x server must set
`"n8nVersion": "2"`. A config without `n8nVersion` is read as `"3"`, which uses endpoints that n8n 2.x
before 2.33 does not have.

`"2"` works with n8n 2.x. Workflows themselves (create, update, list, activate, transfer) work on every 2.x
release, and so does `--destroy`: n8n 2.15 and later archive the workflow (recoverable in n8n), while 2.0 to 2.14
have no archive endpoint, so `apply` permanently deletes it there and prints a warning. Some features need a later release, and
workflow descriptions depend on the n8n version:

- n8n before 2.16 refuses a workflow description on every create and every update.
- n8n 2.16 takes it on both.
- n8n 2.17 to about 2.41 refuse it when a workflow is created and take it when the workflow is
  updated.
- Later versions take it on both.

n8c creates a new workflow as a shell without a description and sends the description with the
content, so the version that refuses it only on create works. When n8n answers a description with
`400 request/body must NOT have additional properties`, n8c sends the request again without it, and
remembers the refusal separately for creating and for updating. Its own `[n8c-managed]` marker is dropped
without a word; a description you wrote gets a warning naming the workflow. After a refused update, n8c
remembers that exact description for that workflow and environment, and `plan` does not list it as a
change until you edit it. After n8n is upgraded, that description is still not sent until it is edited or
something else in the workflow changes. Other features that need a later release:

- credential updates (`PATCH /credentials/{id}`): n8n 2.4.0 or later;
- credential listing (`GET /credentials`, used by `pull`, `plan` and apply's drift check): n8n 2.8.0 or later.

n8n 2.x and 3.x replaced "active" with **save vs publish**: saving a workflow stores a version, publishing
makes it the live one. n8c maps its `active` flag onto that: activating publishes, deactivating unpublishes
(through the endpoints in the table), and n8c reads a workflow as active when n8n reports an active version
(`activeVersionId`), not the deprecated `active` field.

**API key permissions.** Updating a published workflow makes n8n re-publish it. When n8n refuses that publish
with a 403 whose message names `workflow:activate` or `workflow:publish`, it **still keeps the new version as a
draft**, and n8c says so: grant the API key that permission and re-run `n8c apply` on the **same saved plan** (a
fresh `n8c plan` compares against n8n's saved draft and will show no change), or, to deploy without publishing,
unpublish the workflow in n8n first **and** set `active: false` in its file (the PUT would otherwise re-publish
it and hit the same 403 before any deactivate step), then run `n8c pull` to record the version n8n already saved
(a fresh `plan` is a no-op there, so n8c's database would never learn of it). Any other 403 (for example a key
without `workflow:update`, where n8n saved nothing) comes back as n8n's own error, unchanged.

**Whether a published workflow runs.** Publishing a workflow, or updating a published one, makes n8n start
its triggers. What `apply` learns about that depends on the n8n version:

| n8n | What n8n does | What `apply` does |
|---|---|---|
| up to 2.39 | Starts the triggers before it answers, and refuses the call when one does not start. | The row fails with n8n's error. |
| 2.40 to 3.6 | Answers first and starts the triggers afterwards (its default). It lists the workflow as published whatever happens, and its API does not report how the start went. | It cannot check. It ends with one line that names the workflows it published, or updated while they were published: `⚠ n8n 2.50.18 does not report through its API whether triggers started …`. Check those in n8n. |
| 3.7 and later | The same, and it reports the start through `GET /workflows/{id}/publication-status`. | It reads that report after every publish and every update of a published workflow, and waits for the result for up to 120 seconds. |

The line on n8n 2.40 to 3.6 needs n8n to state its version, which it does from 2.49 on (in
`/api/v1/openapi.yml`). On n8n 2.40 to 2.48 n8c cannot tell and says nothing.

On n8n 3.7 and later:

- A workflow whose triggers did not start fails its row, with n8n's reason and the names of the trigger
  nodes: `n8n did not start the triggers of this workflow (…). Not started: "On Message".` The exit code
  is 1, and workflows that call it are not published.
- n8n still lists that workflow as published, with the content of your files, so n8c remembers the failed
  start. Fix the cause, then run `n8c plan` and `n8c apply` again. `plan` lists the workflow as
  `(triggers not started)` until an apply confirms that it runs, and sending it again makes n8n start
  the triggers again.
- When n8n does not say how the start went (no result after 120 seconds, or the report cannot be read),
  the row fails and `plan` lists the workflow as `(start of triggers not confirmed)`. The version before
  may still be the one that runs. Until an apply confirms the workflow, a run in which it fails again
  unpublishes and deletes nothing: `not deleted, because workflow "X" failed and n8c cannot tell which of
  its versions n8n runs`.
- Each workflow that goes live costs two more requests and about a quarter of a second, more when
  n8n is slow to start its triggers.
- The API key needs `workflow:read` to read the report. Without it the rows are done, and `apply` ends
  with a line that says n8n refused to tell.

An n8n server that runs with `N8N_USE_WORKFLOW_PUBLICATION_SERVICE=false` starts the triggers before it
answers, as n8n up to 2.39 does, and refuses a publish that fails. n8c cannot see that setting, so on
n8n 2.49 to 3.6 it prints its line all the same.

**Workflow settings.** n8c sends the settings that n8n's API takes and leaves out the rest. Two of them
depend on the n8n version:

- `timeSavedMode` is taken from n8n 2.33 on. Older versions refuse the key, so n8c sends the workflow
  again without it and warns: `workflow "X" was saved without settings.timeSavedMode`. It remembers the
  refused value for that workflow and environment, and `plan` does not list it as a change again.
  `fixed`, n8n's default, means the same as no setting: it is no change against an n8n without the
  setting, and it is dropped without a warning.
- `redactCallerExecutions` (n8n 2.46 and later) is not sent. An n8n without a paid license stores it
  when a workflow is created and ignores it on every update, so a `plan` with it would never settle.
  Set it in n8n.

**Rate limit.** n8n 2.47 and later can limit the API calls of a key (off by default). When n8n answers
429, n8c prints `⚠ n8n's rate limit is reached: waiting 60 s`, waits as long as n8n asks (between
1 second and 2 minutes each time) and sends the request again. Requests that run at the same time share
one wait. After 5 waits for the same request n8c gives up, with n8n's error. n8n refuses such a request
before it does anything, so nothing is sent twice.

## Storage backends

Set the backend with `database` in `n8c.config.json`. **`sqlite` is the default** — `n8c init`
writes `"database": "sqlite"` and everything works with no service running. Change that one field to
`"mongodb"` (and set `MONGO_URI` / `MONGO_DB`) when you outgrow a single file.

| Feature | **`sqlite`** (default) | **`mongodb`** |
|---|---|---|
| Setup | a single local file, zero setup | a running MongoDB server |
| Config | `sqlite.file` in config, or `SQLITE_PATH` in `.env` (default `n8c.sqlite`) | `MONGO_URI`, `MONGO_DB` in `.env` |
| Dependency | Node's built-in `node:sqlite` (nothing to install) | `mongodb` npm driver |
| Versioning, `plan` / `apply`, releases, `drop` | ✅ | ✅ |
| Multi-env credential mapping (`definitions`) | ✅ | ✅ |
| Concurrency | single-writer — one machine / one file | multi-writer — safe for a shared team/CI instance |
| Atomic `apply` snapshots | ✅ (single-file transactions, always) | ✅ (replica set recommended) |
| `db export` / `import` backup | — (the `.sqlite` file *is* the backup — just copy it) | ✅ |
| Runtime **prompt-content** feature | **disabled** (see below) | ✅ |
| Best for | solo dev, a quick trial, a single instance, CI | teams, shared staging/prod, the runtime prompt registry |

Give each environment its own database (`SQLITE_PATH`, or `MONGO_DB`, in its env file): see
[One database per environment](#one-database-per-environment).

SQLite is the default because it makes the whole loop work out of the box — no services, just Node's
built-in `node:sqlite`, and the file *is* the backup. Switch to MongoDB for a shared/team setup; it's
also required if you use the runtime prompt-content registry.

**Why prompt-content is disabled on SQLite.** The `prompt-contents` collection exists so an n8n
`load_prompts` node can read runtime prompts from the database *while a workflow executes*. n8n can
only reach MongoDB for that, so on SQLite the whole feature is switched off: `plan`, `apply`, `pull`
and `list` simply skip the `prompt-contents` kind (n8c prints a note on `init`). Everything else —
workflows, build-time prompts, credentials, versioning, `plan`/`apply` — works identically.

```jsonc
// n8c.config.json — SQLite backend (the default, written by `n8c init`)
{ "database": "sqlite", "sqlite": { "file": "n8c.sqlite" } }

// n8c.config.json — switch to MongoDB (then set MONGO_URI / MONGO_DB in .env)
{ "database": "mongodb" }
```

## Commands

```
n8c init [--project-only | --db-only] [--agents]   Scaffold config/.env/.gitignore + reconcile DB indexes; --agents also writes AGENTS.md
n8c pull [--no-export] [-y] [--force]   n8n → DB; the default environment also writes files (asks before overwriting; -y/--yes skips); another environment writes none, --force writes them
n8c plan [--destroy]                    Diff files vs live → write .states/n8c.state.<env>.json
n8c apply [--force] [--destroy] [--no-verify] [-m]    Execute the saved plan, or continue one that stopped (-m/--message notes the release)
n8c types                               Generate n8c/n8c.types.ts (editor types; also run by pull unless --no-export)
n8c list [--full]                       Generation versions (releases), newest first
n8c create <workflow|prompt|credential|node> [--name --description --type --key --workflow]
n8c restore <generation> [--apply] [--force]   Roll every kind back to a generation version (another environment than the default needs --force)
n8c refs convert [--dry-run]            Replace raw workflow IDs in the files with {{n8c:workflow:<localId>}} tokens
n8c drop <generation...>                Delete generation versions from history (all kinds)
n8c db export [-o db.n8c-backup]        Dump all n8c collections (records + indexes) to a file   [MongoDB only]
n8c db import [file]                    Recreate + re-import collections from a backup file       [MongoDB only]
n8c mcp                                 Start an MCP (stdio) server exposing the loop as agent tools
n8c ctl <command> ...                   Install and operate the n8n server this runs on, as root (see Server: n8c ctl)
```

**MongoDB-only commands.** `db export` / `db import` work on the MongoDB backend only. On the SQLite
backend the whole store is a single `.sqlite` file, so back it up by copying that file (and the
runtime **prompt-content** feature is disabled — see [Storage backends](#storage-backends)). Every
other command works on both backends.

Global flags: `-e, --env <name>` (overrides `defaultEnv`), `--allow-shell-env` (with `-e`: shell
variables win over the env file, which may be missing; meant for CI), `--pipe` (raw, unstyled output for
piping/parsing), and `--debug`. Active env = `-e/--env` > `defaultEnv` in `n8c.config.json` >
`"default"`. An explicit `-e` reads only that environment's env file: see
[One env file per environment](#one-env-file-per-environment). Every command self-documents via `--help`.

**`--debug`** logs every n8n API call to stderr — method, path, request body and response status —
so you can see exactly what n8c sends:

```
→ PATCH /api/v1/credentials/S3vU
{ "name": "Qdrant Api-key", "type": "httpHeaderAuth", "isPartialData": true,
  "data": { "name": "***", "value": "***" } }
← 400 {"message":"request.body.data requires property \"allowedDomains\""}
```

Secrets are **redacted, never printed**: values under a credential's `data` (and any secret-looking
key anywhere) become `***`, while the **key names are kept** — which is what you need to spot a
missing field like `allowedDomains`. The API key is never logged.

## Configuration

`n8c init` writes a fully explicit `n8c.config.json`:

```jsonc
{
  "database": "sqlite",        // default backend; "mongodb" for a shared/team store
  "sqlite": { "file": "n8c.sqlite" },
  "root": "n8c",
  "defaultEnv": "default",
  "n8nVersion": "3",           // "3" (default when absent): n8n 3.x and 2.33+; "2": n8n 2.x (see below); no 1.x
  "n8nProjectId": "",          // "" = the API key's default project
  "workflowRefs": "token",     // how pull writes a call to another workflow: "token" (written by init) or "id" (the default when absent)
  "environments": {            // optional: n8nVersion and n8nProjectId per environment
    "prod": { "n8nVersion": "3", "n8nProjectId": "" }
  },
  "collectionPrefix": "n8c_",  // collectionPrefix/collections apply to the mongodb backend
  "collections": {
    "workflows": "n8c_workflows",
    "prompts": "n8c_prompts",
    "credentials": "n8c_credentials",
    "definitions": "n8c_definitions",
    "manifests": "n8c_manifests",
    "promptContents": "n8c_prompt_contents",
    "dataTables": "n8c_data_tables"
  },
  "credentials": { "encrypted": true }
}
```

`environments.<name>` may override only `n8nVersion` and `n8nProjectId` (another key is an error, and
every entry is checked whichever environment runs). An `n8c.config.json` that is not valid JSON is an
error; one that starts with a byte-order mark is read.

Per-environment settings come from `.env` (the default environment) and `.env.<env>` files (never
committed). Without `-e`, a shell variable wins over the file; with `-e`, the file is the only source
(see [One env file per environment](#one-env-file-per-environment)):

```
N8N_BASE=
N8N_API_KEY=
N8C_CREDENTIAL_ENCRYPTION_KEY=

# SQLITE_PATH=n8c.sqlite   # default backend; overrides sqlite.file in n8c.config.json

# Set "database": "mongodb" in n8c.config.json to use these instead:
# MONGO_URI=
# MONGO_DB=
```

## Deploy to several environments

One tree of files can be deployed to several n8n instances, without a copy of the tree
per environment. `n8c -e prod plan` and `n8c -e prod apply` read the same files as
`n8c plan` and `n8c apply`. Each environment has its own n8n, its own database and its
own n8n IDs. What differs between them is kept in two places: the environment's env
file, and an overlay file.

```
n8c.config.json
.env                    # the default environment
.env.prod               # -e prod
n8c.overlay.prod.ts     # what differs in prod
n8c/                    # shared by every environment
├── workflow-ids.json   # written by pull, see "Referring to other workflows"
├── workflows/…
└── credentials/…
```

The **default environment** is `defaultEnv` in `n8c.config.json` (`"default"` when the key
is missing). Its env file is `.env`, or `.env.<name>` when `defaultEnv` is not
`"default"`. Every other environment is chosen with `-e <name>` and reads `.env.<name>`.

Each environment has its own state file, `.states/n8c.state.<env>.json`
(`.states/n8c.state.json` for `"default"`). A plan belongs to one environment, one n8n
and one database; see [Resuming an apply](#resuming-an-apply).

### One env file per environment

```
# .env.prod
N8N_BASE=https://n8n.example.com
N8N_API_KEY=…
N8C_CREDENTIAL_ENCRYPTION_KEY=…
SQLITE_PATH=n8c.prod.sqlite     # or MONGO_URI / MONGO_DB: see the next section
ORDERS_TOKEN=…                  # variables of your own, read with vars.require
ORDERS_API_URL=https://api.example.com
```

With an explicit `-e`, the env file is the only source of n8c's own settings, so a
command for production never runs on a value left in the shell from staging:

- the env file must exist;
- a variable that is set in the shell and in the file with different values is an error;
- `N8N_BASE`, `N8N_API_KEY`, `N8C_CREDENTIAL_ENCRYPTION_KEY` and the variable of the
  database in use (`SQLITE_PATH`, or `MONGO_URI` and `MONGO_DB`) that are set in the shell
  but not in the file are an error.

All such problems are listed at once, by name and never with a value. **`--allow-shell-env`**
lifts this: the file may be missing and the shell wins. It is meant for CI, where the
variables come from the shell. Without `-e` nothing changes: a missing file is fine and
the shell wins.

Environment names are case-sensitive. `-e prod` with only a `.env.PROD` is an error that
says to rename the file: n8c keeps n8n IDs and state per environment name, so a second
spelling would be a second environment, and an apply would create everything again.

### One database per environment

Give each environment its own database: `SQLITE_PATH` in its env file, or `MONGO_DB` (and
`MONGO_URI`). Why:

- n8n reads the contents of `prompt-contents` straight from the database, so a database
  shared by two environments would give one environment's prompts to the other.
- Live documents (what was last applied) and the history of releases belong to one
  environment. A shared database compares a plan with another environment's history.
- The mapping from `localId` to n8n ID is stored per environment name, but a database
  that holds other environments' IDs invites mistakes.

`plan`, `apply`, `pull` and `restore` check this. A database that holds the n8n IDs of other
environments and none of this one is refused, naming `SQLITE_PATH` or `MONGO_DB`. One this
environment already shares with another gets a warning and the command goes on.
(`init -e` does not make it: a missing database setting there falls back to the default SQLite
file.)

### Files that depend on the environment: `{ env, vars }`

Every file that returns something to n8c (`apply.ts` of every kind, a node's `code.ts`,
`credentials.ts`, `prompt.ts` and `connection.ts`) may export a function. n8c calls it with
`{ env, vars }`: the environment's name and its variables.

```ts
// n8c/credentials/orders-api/apply.ts
export default ({ env, vars }) => ({
  name: 'Orders API',
  type: 'httpHeaderAuth',
  data: { name: 'Authorization', value: vars.require('ORDERS_TOKEN') },
});
```

- `vars.require('NAME')` stops with an error that names the variable and the env file when it
  is missing or empty. `vars.optional('NAME')` returns `undefined` instead.
- Variables come from the environment's env file. Under `-e`, a variable that only the shell
  has is an error when `vars` reads it, unless `--allow-shell-env` is given.
- Every value read through `vars` is treated as a secret: it is masked in errors and in
  `--debug` output, whether it is a token or a region name.
- A file that only exports an object still works, in every environment.

### The overlay: what differs in one environment

`n8c.overlay.<env>.ts`, next to `n8c.config.json`, holds everything that differs in that
environment. Its default export is an object, a function or an async function, and is
called with `{ env, vars }` like any other file. An environment with no overlay file deploys
the shared files as they are. A file that looks like the overlay but cannot be read as one
(`n8c.overlay.prod.js`, `N8C.overlay.prod.ts`, a broken link, no `export default`) is an
error, never ignored: the shared files' values would be deployed instead.

```ts
// n8c.overlay.prod.ts
import type { EnvOverlay, FileContext } from './n8c/n8c.types.ts';

export default ({ env, vars }: FileContext): EnvOverlay => ({
  // Workflows, credentials or prompts this environment does not have.
  exclude: ['staging-playground'],
  // The active flag of a workflow here, whatever its file says.
  active: { 'nightly-report': false },
  // Merged into the settings of every workflow.
  settings: { timezone: 'Europe/Berlin' },
  // Text replaced in every string of every workflow, credential and prompt.
  replace: { 'https://api.staging.example.com': vars.require('ORDERS_API_URL') },
  // Text that must not reach this environment. Plan stops if it finds any.
  forbid: ['staging.example.com'],
  // Another name or other data for a credential.
  credentials: { 'orders-api': { name: 'Orders API (prod)' } },
  // A patch for one node: parameters are merged, credentials are bound by type.
  nodes: {
    orders: {
      Hook: { parameters: { authentication: 'headerAuth' }, credentials: { httpHeaderAuth: 'orders-api' } },
    },
  },
  // Who may call each public entry point: see below.
  triggers: { orders: { Hook: 'signIn' } },
});
```

`n8c types` (and every `pull` that writes files) writes `n8c/n8c.types.ts`, which exports
`FileContext` and `EnvOverlay`, so an editor completes the keys. Importing them is
optional, and they are types only: Node strips them.

| Key | What it does |
|---|---|
| `exclude` | `localId`s of workflows, credentials and prompts that this environment does not have. They are not compared, deployed or deleted, and `pull` never writes or deletes their folders, also with `--force`. A workflow that is deployed here and calls an excluded one is an error. A `localId` that exists in two kinds is excluded in both, so n8c asks you to rename one folder. |
| `active` | `localId` → `true` or `false`: the workflow's `active` flag in this environment. |
| `settings` | Merged into the `settings` of every workflow. Only the settings n8n's API accepts; another name is an error. |
| `replace` | Text → text, in every string of a workflow, credential or prompt. Longer keys go first, and text that one key put in is never searched by another. Keys, node names, IDs, types, `connections`, `pinData` and `meta` are left alone. A key that matches nothing is an error. |
| `forbid` | Text that must not be in anything this environment sends, found whatever its case and also written with backslash escapes, in keys as well as values, and in the host of `N8N_BASE`. Plan lists every hit with its path and stops. |
| `credentials` | `localId` → `{ name?, data? }`: another name, or other `data`, for a credential here. |
| `nodes` | Workflow `localId` → node name → `{ parameters?, credentials? }`. `parameters` are merged deeply (a `null` removes a key). `credentials` map a credential type to a credential `localId`, or to `null` to remove the node's binding for that type. |
| `triggers` | Who may call each webhook, form, chat and MCP trigger: see [Public entry points](#public-entry-points). |

The overlay is checked as a whole, and every problem is listed at once. A patch that points
at nothing (a node that does not exist, a `replace` text that matches nothing, a key that is
misspelt) is an error, never a no-op: the shared files' value, another environment's, would
be deployed instead. A parameter or binding the shared file does not have is not an error,
but plan prints it (`… is not in the files, so the overlay adds it`), so that a typo does
not pass.

#### How a file becomes what n8n receives

For each environment, in this order: the file is evaluated with `{ env, vars }`, then the code
of `src/<unit>` is put in, then the overlay is applied (node patches, `settings`, `active`,
`credentials`, then `replace`), then references to other workflows are replaced with this
environment's IDs, then `forbid` is checked, and the result is compared with n8n or pushed.
The checksum of a body is taken after the overlay and before the IDs are replaced, so it does
not change when n8n assigns an ID. [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) has the
diagram.

### Referring to other workflows

A workflow's ID differs in every environment, so a file must not hold another environment's.
A file names another workflow in one of two ways:

- **A token**, `{{n8c:workflow:<localId>}}`, where `localId` is the workflow's folder name.
  Written in a string, it is replaced by this environment's ID right before n8c compares or
  pushes. This is what `n8c init` makes new projects use.
- **The raw n8n ID of the default environment**, as `pull` wrote it in older versions.
  `n8c/workflow-ids.json` maps each such ID to a `localId`:
  `{ "<n8n ID>": "<localId>" }`. `pull` writes it, from the default environment only. In the
  default environment a listed ID is sent as written; in every other environment it is
  replaced.

Where a reference is read:

- In an **ID field**: the `workflowId` of an Execute Workflow node and of the workflow tool
  and retriever nodes (also as a resource locator or an `=ID` expression of a constant),
  `settings.errorWorkflow`, the entries of `settings.callerIds`, and the workflow tools in a
  Message an Agent node's inline agent. A value there that is neither a token, a listed ID
  nor a known `localId` is an error outside the default environment.
- In **ordinary text**, such as a Code node, a prompt or an expression: a token is replaced
  anywhere, and a listed ID too when it stands as a whole word and has at least 8
  characters. A listed ID that is left where n8c cannot replace it (inside a longer word,
  after an escape such as `\n`, URL-encoded, or in a key) is an error.
- The n8n API node keeps its IDs, because it may talk to another n8n; plan prints a notice.

A token that has no folder, or whose workflow the overlay excludes, is an error that names
the reference and the node. A malformed token is too.

`workflowRefs` in `n8c.config.json` sets how `pull` and `restore` write references:
`"token"` (written by `init`) or `"id"` (the default when the key is missing, the way
files were written before). Outside the default environment they are always written as
tokens.

**`n8c refs convert [--dry-run]`** replaces the raw IDs in the files with tokens and then
sets `workflowRefs` to `"token"`. It needs no n8n connection, only the stored definitions
and `n8c/workflow-ids.json`.

```
$ n8c refs convert --dry-run
would convert 1 file:
    n8c/workflows/orders/apply.ts: 1 ID
        line 27: Def00000000000b2 → {{n8c:workflow:notify}}
nothing was changed. A real run also checks that each file still gives the same, and puts back one that does not.
```

- It edits the source text, inside string and template literals only, so comments, formatting
  and hand-written code stay. Then it evaluates the file again and keeps the edit only if the
  file still gives the same body in this environment, apart from the cached name and URL next
  to an ID. Otherwise the file is put back and reported, and the command exits with 1.
- An ID held in a constant, or built from parts, is reported, never guessed. So is an ID in an
  ID field that matches no workflow, which is left alone.
- `workflowRefs` is changed only when no file had to be put back or could not be evaluated.
- It also converts prompt folders, including those whose source workflow the overlay
  excludes.

### `pull` and `restore` outside the default environment

Every environment shares the files, so the files follow the default environment, and pull and
restore treat any other environment more carefully.

In the **default environment**:

- `pull` writes files after the usual confirmation, and `n8c/workflow-ids.json`
  (not with `--no-export`).
- A file that already gives what n8n has stays as it is, byte for byte, so hand-written code
  in step with n8n survives. Pulling twice without a change in between changes no file.
- A folder whose files read `env`, `vars` or `process.env`, whose entity the overlay changes, or that cannot
  be evaluated, is **kept and reported**, with the fields that differ, so that you edit its
  source. `--force` writes them anyway. n8c finds out what a file reads by evaluating it with
  a context that records access, not by searching its text (see below).
- A folder the overlay excludes is neither written nor deleted nor reported, also with
  `--force`.

In **any other environment**:

- `pull` updates that environment's IDs and database, and reports where the files and its n8n
  differ. It writes **no file**: not `n8c/workflow-ids.json`, not entity folders. If
  `n8c/workflow-ids.json` is missing and the files name workflows by raw IDs, it stops before it
  changes anything: run `n8c pull` in the default environment first, which writes the list.
- `pull --force` writes the files, always with tokens, and deletes none. An entity that exists
  only in this environment is reported, never deleted.
- `restore` writes no file without `--force`, and says so. `restore --apply` needs `--force`
  too, because what it deploys would otherwise not be the release.

`restore` says which parts it did not restore, and why. When a release holds raw IDs (made
by an older n8c) or tokens, both are read. `restore --apply` stops, with exit code 1, when
restore left files alone; add `--force`, or edit those files and run `plan` and `apply`.

`pull` and `restore` leave a file alone when its source depends on the environment: it reads
`env`, `vars` or `process.env`, itself or through a helper. They find this out by evaluating
the file twice. The first time is as `plan` and `apply` do, with the helpers every file shares;
this gives what is compared with n8n or the release. The second time, each of the project's own
helpers (any module outside `node_modules`) is loaded afresh for that file, only to record what
it reads as it loads. A file that loads a CommonJS module or calls `require()` counts as
reading `process.env`, because such a module cannot be loaded afresh. So a file's default-export
function runs twice, and a helper's top-level code runs once more for every file that imports
it. Keep them free of side effects. The fresh copies stay in memory until the command ends: 1000
files importing a few small helpers took about 30 MB of heap (up to 100 MB of process memory).

### Resuming an apply

`apply` saves its progress after every step, so an apply that stops anywhere (a lost
connection, a crash, a refused call) is continued by running it again, on the same saved
plan. `restore --apply` saves its progress the same way.

The order of work:

1. Credentials are created or updated.
2. Each new workflow is created as an unpublished shell (name, no nodes), so that every
   workflow has an ID that others can name. A new ID is written to the database as soon as
   n8n returns it.
3. The content of every workflow that n8n does not run is sent. Prompts that name a workflow
   created in this apply are written once its ID is known.
4. Called workflows go first: the new ones are published, and the published ones updated
   (n8n publishes a published workflow again on every update). Workflows that call each other
   in a circle are sent with the closing call disabled, published, and sent again with the
   final content. If the apply stops in between, the next run finishes that. On n8n 3.7 and
   later, each workflow that goes live is confirmed before the next one is sent
   (see [n8n versions](#n8n-versions)).
5. Workflows are unpublished, then deleted (archived on n8n 2.15 and later). Credentials are
   deleted last.

What a run does when something goes wrong:

- A workflow whose own update failed, or anything it refers to, is not published or updated
  while live. It is reported as `not published, because workflow "X" failed`, and the run
  goes on with workflows that do not depend on it. Any failed row sets exit code 1.
- A create that gets no clear answer (connection lost, timeout, a 5xx) is not repeated. The
  next run, or the same run, lists what n8n has and looks for exactly one unpublished
  workflow with that name (or one credential with that name and type) that did not exist
  when the plan was made. If there is one, it is used. If there are several, n8c stops that
  row and says what to check on n8n. If n8n cannot be asked, the message says that the next
  `n8c apply` looks for it first.
- A workflow whose triggers n8n did not start (reported by n8n 3.7 and later) fails its row,
  and what calls it is not published. The next `n8c plan` lists it until an apply confirms
  that it runs.
- While n8n has not said which version of a workflow runs, nothing is unpublished or deleted.
- A workflow that the plan saw running, and that n8n lists as unpublished when the plan is
  applied again, is published again. n8n unpublishes a workflow whose start it gives up on.
- Error text stored in the state file is masked.

Before it writes anything, `apply` refuses, with one message each, a plan that was made for
another environment, another n8n address or another database; one that was already applied
completely; one that the files have changed since; and one with a reference that does not
resolve. A state file written by an older n8c is refused: run `n8c plan` again. A plan that
stopped halfway is not refused: it is continued.

### Public entry points

With a `triggers` key in the overlay, **every enabled webhook, form, chat and MCP trigger**
(`n8n-nodes-base.webhook`, `n8n-nodes-base.formTrigger`,
`@n8n/n8n-nodes-langchain.chatTrigger`, `@n8n/n8n-nodes-langchain.mcpTrigger`) of a workflow
that this environment deploys must be listed. A new trigger can then never be public by
default. Without the key nothing is checked, so existing projects change nothing.

```ts
triggers: {
  orders: { Hook: 'signIn' },   // workflow localId → node name → rule
}
```

| Rule | Plan checks |
|---|---|
| `signIn` | After the overlay, the node has an `authentication` other than `none` and a credential for it (or an n8n sign-in that needs none). n8c knows each trigger type's values by `typeVersion`; a value or version it does not know is an error. A chat trigger that is not public needs no sign-in. |
| `inactive` | The workflow is not active in this environment. |
| `open` | Nothing: anyone with the address may call it. |

A listed workflow or node that does not exist, or that is not such a trigger, is an error,
and so is a trigger that is not listed. Every problem is listed at once, for example:

```
n8c.overlay.prod.ts: triggers.orders.Hook: webhook "Hook" in workflow "orders" is not listed — list it as signIn, inactive or open
n8c.overlay.prod.ts: triggers.orders.Hook: webhook "Hook" has no sign-in: authentication is "none", the default — set it to basicAuth, headerAuth, jwtAuth or n8nOAuth2 in nodes.orders.Hook.parameters, or list it as inactive or open
```

### A workflow that exists in one environment only

Keep it in the shared files and exclude it where it does not belong:

```ts
// n8c.overlay.default.ts — the default environment does not have it
export default { exclude: ['prod-only-report'] };
```

In an environment that excludes it, n8c never compares, deploys, writes or deletes it, even
with `pull --force` or `plan --destroy`. Any other workflow that calls it is an error there. `pull` from each environment leaves
its folder in the files.

### What n8c can't see

- **A call whose workflow ID comes from an expression** (for example
  `={{ $json.target }}`) is not ordered, not checked and not replaced. An `=ID` that is a
  constant is an ID field and is read.
- **A workflow that writes workflow IDs into a database** has to be run again when an
  environment gets new IDs.
- **Agent IDs** belong to one n8n too. n8c does not map them: give each environment's value with a
  node patch in the overlay. Data tables have a token of their own: see [Data tables](#data-tables).
- **n8n keeps most settings that a file stops naming.** An update merges into what n8n has, so
  taking a setting out of the files changes nothing there. Only `settings.errorWorkflow`,
  `settings.timezone` and `settings.executionTimeout` are cleared (n8c sends n8n's default
  for them). For every other one, plan prints `the files no longer name these, and n8n keeps
  them on update` and does not count it as a change: give the setting a value to change it.

### Moving an existing project

1. Upgrade n8c. If the project talks to n8n 2.x, set `"n8nVersion": "2"` in
   `n8c.config.json`: the default is now `"3"`.
2. Run `n8c plan` in the default environment and read what it newly shows (see the
   changelog). Run `n8c pull` there once: it writes `n8c/workflow-ids.json`.
3. Run `n8c refs convert --dry-run`, then `n8c refs convert`. The files now use tokens.
4. Create `.env.prod` with its own n8n, API key, encryption key and **its own database**.
5. Write `n8c.overlay.prod.ts` with what differs, and `forbid` the default environment's
   addresses, so that plan finds the ones you missed.
6. Run `n8c -e prod pull`. It records production's IDs and database and writes no file. If
   production already has a database that maps the same `localId`s (for example from a copied
   tree), point `.env.prod` at it: the plan is empty where the overlay gives what production
   has.
7. Run `n8c -e prod plan` and read it. Change the overlay until it shows only what you want,
   then `n8c -e prod apply`.

### Limits in 0.8.0

These are known, and wait for a later release.

- **`-e <env> pull --force` and `restore --force` outside the default environment:** a
  workflow ID of that environment that n8c does not know (the workflow was deleted, or is in
  another project) and that stands inside text, such as a Code node or a prompt, is written
  into the shared files as it is. IDs in ID fields are recognised. Check the files that
  these commands wrote for such IDs.
- **`--destroy` and excluded workflows:** an excluded workflow that is on n8n with no
  recorded ID in this environment is recognised by its name only. If it was renamed on n8n,
  `plan --destroy` lists it for deletion (n8n 2.14 and earlier delete for good; later versions
  archive). If an excluded workflow's file cannot be evaluated in this environment,
  `plan --destroy` deletes no workflow that has no file and no recorded ID, and says so.
- **A missing variable stops the plan by itself,** before the other problems are listed.
- **A tree file that reads a variable straight from the process** (`process.env.X`) can still
  pick up a value set only in the shell, also with `-e`. Use `vars`.
- **A package in `node_modules` that reads `process.env` as it loads**
  (`export const token = process.env.API_TOKEN` in an installed package) is loaded once per
  process. Only the first file that imports it counts as reading the environment, and `pull` or
  `restore` may rewrite or delete the others. Read the variable in the file itself, or through a
  helper in the project.
- **An error in a file can show the start of a secret.** If a file fails on a secret's value (for
  example `JSON.parse` of a variable that is not JSON), Node quotes the first characters of that
  value in the error, and n8c masks only whole values. Check such an error before you share the
  output.
- **`restore --force` and a credential that reads `process.env`:** `--force` writes the release's
  version of the file, without the hand-written `data: process.env.X` line. The live credential
  keeps its secret: `apply` sends no data for it. Put the line back by hand, from git. The MCP
  tool `n8c_restore` cannot pass `--force`, so with `apply` it stops when restore left files
  alone; edit those files, or use the CLI.
- **A source that hands all of `process.env` to Node's own code** (`new URLSearchParams(process.env)`,
  `querystring.stringify(process.env)`, `util.inspect(process.env)`) is not seen as reading it, and
  `pull` or `restore` can rewrite it. Read the variables you need by name.
- **A file whose second evaluation fails** (`pull` and `restore` evaluate it twice, see
  [above](#pull-and-restore-outside-the-default-environment)) is kept and reported as reading
  `process.env`, even when it does not.
- **Keys an older n8n refuses** (`nodeGroups` with content, the settings `redactionPolicy` and
  `customTelemetryTags`) are still sent, so a tree pulled from n8n 2.49 that uses them fails
  on 2.22.
- **n8n 2.40 to 2.48 give `apply` no way to confirm a publish,** and no way to know that: they
  start triggers after they have answered, report nothing, and do not state their version.
  n8c says nothing there. Check a published workflow in n8n.
- **A workflow that stops running outside an apply** (a trigger that fails when n8n restarts,
  for example) is not seen: n8n lists it as published, and `plan` compares content.
- **The setting `redactCallerExecutions` is not sent** (see [n8n versions](#n8n-versions)).
- **A very low rate limit on n8n makes n8c slow, and can still fail a command.** With a limit
  of 3 calls a minute for one endpoint, `plan` reads 3 workflows a minute. n8c reads 8 workflows
  at a time and gives up on a request after 5 waits.
- **A missing or empty `n8c/workflow-ids.json` does not stop a plan** outside the default
  environment. IDs in ordinary text then go through unnoticed.
- **The "files changed since the plan" check ignores every key named `id`,** so it misses a
  change of only a node's credential.
- **An environment name typed in two Unicode forms** counts as two environments.
- **A database password holding an unencoded `/`, `?` or `#`,** with another `@` later in the
  address, is not masked when it appears on its own.
- **`create` ignores a broken config file** and then writes to `n8c/`.
- Not tested on Windows.

The limits of `n8c ctl` are in [docs/ctl/README.md](docs/ctl/README.md#known-limits).

## Roadmap

Today n8c versions and deploys **workflows** with their tags, **prompts**, **credentials**, the
definitions of **data tables** and the runtime **prompt-content** registry, and can scope to a single n8n project (`n8nProjectId`). Planned — to bring
the rest of an n8n instance under the same `plan` / `apply` / release / rollback model:

| Entity | Status | Notes |
|---|---|---|
| **Projects** | Planned | Manage projects and workflow/credential assignment (today: scope to one project). |
| **Variables** | Planned | Version & deploy n8n environment variables. |
| **Folders** | Planned | Workflow folders / organization. |
| **External secrets** | Exploring | External secret-store references. |
| **Users & roles (RBAC)** | Exploring | Users, roles and permissions. |

**A note on n8n editions & licensing.** Several of these — projects, variables, folders, external
secrets and RBAC — are **n8n Enterprise** features, exposed only on licensed editions and only where
n8n's **Public API** surfaces them. n8c manages each entity strictly through that official API and
does **not** work around n8n's [Sustainable Use License](https://docs.n8n.io/sustainable-use-license/);
availability therefore depends on your n8n edition. n8c itself is MIT-licensed and free to use.

## Cross-platform & Node versions

n8c is written for macOS, Linux and Windows — all filesystem paths go through Node's `path` /
`url` helpers, so Windows drive letters and backslashes should be handled. It is **not tested on
Windows**. [`n8c ctl`](#server-n8c-ctl) works on Ubuntu only.

The one caveat is the **Node version**. The published package ships compiled JavaScript, but n8c
reads *your project's own* `apply.ts` entity files at runtime, which uses Node's native TypeScript
type stripping:

- **Node ≥ 22.18 or ≥ 23.6** — works out of the box (type stripping is on by default). This is the
  supported baseline (`engines.node >= 22.18`).
- **Node 22.6 – 22.17** — works only with the `--experimental-strip-types` flag.
- **Node < 22.6** — not supported.

## Server: `n8c ctl`

`n8c ctl` installs and operates the server n8n runs on: one Ubuntu 22.04 or 24.04 host, with n8n from
npm under systemd, Postgres, optionally qdrant and nginx, and backups, on a schedule when the config
has one. Its commands are `install`, `status`, `backup`, `restore`, `upgrade`, `rollback`, `discover`,
`adopt` and `export`. It runs as root
on that host. It is n8nctl 0.5.1, moved into n8c. `ctl` has its own options and exit codes (0, 1, 2),
and `n8c mcp` does not expose it.

It never takes over software it did not install, with one exception that you start yourself:
`n8c ctl adopt` takes over an n8n that was installed by hand, and its Postgres on the same host
([docs/ctl/adopt.md](docs/ctl/adopt.md)). The data stays where it is, everything else on the host is
left alone, and `adopt --undo` goes back to the old n8n. With the `qdrant` block in the config, `adopt`
also takes over a qdrant that a systemd unit of yours runs; `backup.qdrant` instead only puts such a
qdrant into the backups.

To move a hand-installed n8n to a clean host instead, `n8c ctl export` writes a backup of it without
changing that host, and `n8c ctl restore` takes it on the new one
([docs/ctl/export.md](docs/ctl/export.md)).

On the host, use the server binary; the npm package does not hold it. Each release from 0.9.2 on has
it on GitHub, and `install.sh` downloads the one for the host, checks its sha256 and installs it as
`/usr/local/bin/n8c`. `install`, `adopt`, `restore`, `upgrade` and `rollback` run only from that
binary: on Node.js they refuse, except with `--dry-run`.

```bash
curl -fsSL https://raw.githubusercontent.com/nullseal/n8c/main/install.sh | sudo bash   # on the server
sudo n8c ctl install --dry-run                                          # after writing /etc/n8nctl/config.yaml
sudo n8c ctl install
```

You can also build it from a checkout with `npm run build:server` (needs Deno 2) and copy it over:
[docs/ctl/install.md](docs/ctl/install.md#2-put-the-binary-on-the-server).

[docs/ctl/README.md](docs/ctl/README.md) is its guide, with install, backup and restore, upgrade and
rollback, discover, taking over a host that was installed by hand, and switching a host from n8nctl.

## Architecture

[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) maps n8c's logic as mermaid diagrams: plan/apply,
destroy, the drift gate, credentials, storage, layouts, versions, prompts, pull and the MCP server,
and for several environments how a file becomes what n8n receives, the order of work in apply and how
an apply is resumed, and `n8c ctl`'s install, backup, upgrade, rollback and adopt.
The diagrams are maintained with the code: a change to a flow shown there updates its diagram in the
same PR (the same rule as the coverage gate).

## Development

n8c runs its own TypeScript sources directly in dev — no build needed:

```bash
npm start -- --help   # run the CLI from src/
node --test           # unit tests (in-memory store + fake n8n client)
npm run build         # compile src/ → dist/ (what gets published)
```

The **published package ships the compiled `dist/`** — Node disables type stripping for files under
`node_modules`, so the CLI can't run from raw `.ts` once installed. `prepublishOnly` runs the build
automatically; it does not run the tests. The unit tests cover the MongoDB adapter through an injected fake client
(`test/mongo-store.test.ts`); a real MongoDB server is exercised only by manual runs against a live
instance, and a real n8n by the [live smoke test](#live-smoke-test).

### Testing & coverage

```bash
npm test             # run the suite
npm run test:cov     # same, under c8 — FAILS below lines / statements / functions 100, branches 96
```

`npm publish` does not run the tests: run `npm run test:cov` on the commit before publishing it.
`n8c ctl` also has end-to-end suites in Docker (`npm run e2e:ctl*`) and a strict type check
(`npx tsc -p tsconfig.ctl.json`): see [its tests](docs/ctl/README.md#tests).
**Rule: every change keeps `npm run test:cov` green — new code ships with tests.**

Coverage is measured by [c8](https://github.com/bcoe/c8), configured under `"c8"` in `package.json`.
Node's built-in `--experimental-test-coverage` merged the per-test-file reports in an order-dependent
way, so its totals changed between identical runs and the gate failed at random. c8 merges them
exactly, so the numbers move only if the tests themselves take different paths. A branch that runs
only on some runs because of timing would do that; pin it with a test that fixes the timing, as
`test/version.test.ts` does for two version ids minted in the same millisecond.

Why branches is 96, not 100:

- Every `??`, `?.` and ternary counts as a branch, alongside every `if`, and about 3% of them are
  never taken. Most of those are fallbacks for values every caller provides (e.g. the `?? e` in
  `e?.message ?? e`, used only if something throws a non-`Error`); the others are `if` or ternary arms
  no test takes yet.
- Node's built-in coverage reads about 2 points higher on the same code only because its merge drops
  branches, uncovered ones among them.

c8's table lists only the files below 100%. For each it shows the uncovered lines, or, when every
line is covered, the lines holding an uncovered branch. For a per-branch view, build an HTML report
from the last run:

```bash
npx c8 report --reporter=html    # then open coverage/index.html
```

### Live smoke test

`scripts/live-smoke.mjs` runs the compiled CLI against a real n8n in Docker. It authors a credential,
a workflow and a `src/` unit, then checks through n8n's own API that plan, apply, publishing,
`settings.timeSavedMode`, credential rotation, drift detection, drafts, `restore`, `pull`, descriptions,
projects, tags, data tables, `--destroy`, a trigger that cannot start and a wrong API key all behave as documented. Each run starts a throwaway n8n with its port bound to
127.0.0.1, creates an owner account and an API key inside it, and removes the container at the end.
It needs the docker CLI pointed at a running engine (with Rancher Desktop, set
`DOCKER_HOST=unix://$HOME/.rd/docker.sock`); the first run of a version pulls its image, about 2 GB.

```bash
npm run build
node scripts/live-smoke.mjs 3.3.0 5681 3     # n8n version, a free local port, n8nVersion
node scripts/live-smoke.mjs 2.48.6 5682 2
node scripts/live-smoke.mjs 2.14.2 5683 2
```

It exits 1 when any check fails and prints where its full log is. Checks for features an n8n release
lacks are adjusted by version: no workflow description before 2.16, no archive endpoint before 2.15, no
`settings.timeSavedMode` before 2.33. The check of a trigger that cannot start uses a Telegram trigger
with a made-up token and goes by what that n8n does: it reports the start, refuses the publish, or does
neither. Run it against a new n8n release before relying on n8c there.

## License

[MIT](LICENSE) © ltmin
