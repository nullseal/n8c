# n8c architecture

These diagrams are maintained with the code: any PR that changes a flow shown here updates the diagram (same rule as the 100% coverage gate).

Every arrow is a real call or data flow in `src/`; dotted or dashed lines are not call arrows: diagram 12's dotted arrow is n8n reading
the DB (outside n8c), and dashed lines in diagrams 6, 9, 10 and 18 are sequence replies or class relations. The **Source** line under each diagram names the files and functions it depicts;
re-check those when that code changes. The diagrams use Mermaid 11 syntax, which GitHub renders.

## Vocabulary

| Term | Meaning |
|---|---|
| kind | `workflows`, `credentials`, `dataTables` (folder `data-tables/`), `prompts`, `promptContents` (folder `prompt-contents/`); one descriptor each in `src/entities/` |
| localId | env-neutral id of an entity: its folder name under `n8c/<kind>/`, never the n8n id |
| environment | one n8n with its own database, env file and n8n ids, chosen with `-e <name>`; the **default environment** is `defaultEnv` in `n8c.config.json` (`default` when absent). Every environment shares one tree of files |
| overlay | `n8c.overlay.<env>.ts` next to `n8c.config.json`: what differs in one environment (diagram 16) |
| token | `{{n8c:workflow:<localId>}}`: how a file names another workflow; replaced by the environment's n8n id when a body is compared or pushed. `{{n8c:dataTable:<localId>}}` does the same for the data table a node names (diagram 20) |
| definitions | per-env mapping localId → n8n id (credentials: `{ id, name, updatedAt }`; workflows and data tables: the id string); also three records of what an apply learned about a workflow, each under its own kind: `refusedDescriptions` (a description an n8n refused), `refusedSettings` (a `settings.timeSavedMode` an n8n refused) and `unstartedWorkflows` (a published workflow whose start was not confirmed: `failed` or `unclear`) |
| live doc | the last applied or pulled body of an entity, as stored in the DB |
| version, generation | a snapshot of one kind's live docs under a `versionId`; one apply or pull snapshots every kind under the same `versionId`, which `n8c list` shows as one generation |
| state file | `.states/n8c.state.json` (env `default`) or `.states/n8c.state.<env>.json`: the frozen plan, the environment, n8n host and database it was made for (`target`), its server baseline and the apply result; apply rewrites it after every step |

## Contents

1. [Command and data flow](#1-command-and-data-flow)
2. [Plan: workflow diff](#2-plan-workflow-diff)
3. [Apply and destroy](#3-apply-and-destroy)
4. [Credential secrets](#4-credential-secrets)
5. [Credential ids and node bindings](#5-credential-ids-and-node-bindings)
6. [Store](#6-store)
7. [Workflow layouts](#7-workflow-layouts)
8. [Versions and generations](#8-versions-and-generations)
9. [Drift gate](#9-drift-gate)
10. [MCP server](#10-mcp-server)
11. [Build and inline units](#11-build-and-inline-units)
12. [Prompts](#12-prompts)
13. [Pull and export](#13-pull-and-export)
14. [CLI commands and context](#14-cli-commands-and-context)
15. [n8n API clients (2.x / 3.x)](#15-n8n-api-clients-2x--3x)
16. [From a file to what n8n receives](#16-from-a-file-to-what-n8n-receives)
17. [Apply: the order of work](#17-apply-the-order-of-work)
18. [Resuming an apply](#18-resuming-an-apply)
19. [`n8c ctl`: the server tool](#19-n8c-ctl-the-server-tool)
20. [Data tables](#20-data-tables)

## 1. Command and data flow

The plan → apply loop, and the pull and restore paths back to files, for one environment. Each step is
detailed in a later diagram.

```mermaid
flowchart TB
    FILES["n8c/{kind}/{localId}/<br/>metadata.json + apply.ts"]
    UNITS["src/{unit}/<br/>Code-node units"]
    ENVF[".env or .env.{env}<br/>(diagram 14)"]
    OVL["n8c.overlay.{env}.ts<br/>(diagram 16)"]
    IDS["n8c/workflow-ids.json<br/>default environment's n8n id<br/>to localId"]
    FILES --> RT["readTree: readEntity with { env, vars },<br/>then the overlay, once per command<br/>(diagram 16)"]
    ENVF -->|"vars"| RT
    OVL --> RT
    IDS -->|"listedIds"| RT
    UNITS -->|"buildSources: codeByNode, inlined by readTree<br/>into every consumer below: the plan diff,<br/>the staleness checksum (desiredBundleChecksum)<br/>and apply"| RT
    RT --> VAL["validateAll"]
    RT --> BD["buildDocs:<br/>checksum + beforeSave"]
    VAL -->|"a problem<br/>refuses the plan"| CP["computePlan"]
    BD --> CP
    N8N[("n8n Public API")]
    subgraph db["Store: sqlite (default) or mongodb, one database per environment"]
        LIVE[("live docs")]
        DEFS[("definitions:<br/>localId to n8n id")]
        VERS[("versions +<br/>manifests")]
    end
    N8N -->|"workflows, credentials,<br/>baseline facts"| CP
    LIVE -->|"prompts, prompt-contents,<br/>credential checksums"| CP
    DEFS --> CP
    CP -->|"writeState (target: environment,<br/>n8n host, database)"| STATE[".states/n8c.state.{env}.json"]
    STATE -->|"readState, planMisfit, the forbid<br/>check, then the files-unchanged check"| GATE["verifyBeforeApply<br/>(drift gate)"]
    N8N -->|"fresh facts"| GATE
    GATE -->|"block or stop"| HALT(["exit 1, nothing applied"])
    GATE -->|"proceed"| AFS["applyFromState<br/>(diagrams 3, 17, 18)"]
    CP -->|"apply --force:<br/>fresh plan, no gate"| AFS
    RT -->|"apply reads the tree again<br/>(readWork)"| AFS
    AFS -->|"push, archive, delete,<br/>activate, deactivate<br/>(n8nVersion 2: POST activate, deactivate,<br/>3: POST publish, unpublish,<br/>diagram 15). Refuses up front<br/>without an n8n client when a workflow<br/>or credential row is pending"| N8N
    AFS -->|"upsertLive, putLive"| LIVE
    AFS -->|"putDefinitions, as soon as<br/>n8n returns an id"| DEFS
    AFS -->|"createSnapshot +<br/>markActive"| VERS
    AFS -->|"onProgress: writeState<br/>after every step"| STATE
    AFS -->|"state.applied"| CLI["CLI (cli.ts apply handler)"]
    CLI -->|"finishApply: refreshed baseline +<br/>writeState"| STATE
    N8N -->|"listWorkflows,<br/>listCredentials"| PULL["n8c pull"]
    PULL -->|"putLive"| LIVE
    PULL -->|"putDefinitions"| DEFS
    PULL -->|"commitPullGeneration"| VERS
    PULL -->|"exportDocs: only in the default<br/>environment, or with --force<br/>(diagram 13)"| FILES
    VERS -->|"n8c restore: planVersion,<br/>writeExport (diagram 8)"| FILES
```

**Source:** `src/cli.ts` (plan, apply, pull, restore handlers), `src/engine/state.ts` (`computePlan`, `writeState`, `readState`, `planMisfit`, `desiredBundleChecksum`), `src/engine/apply-state.ts` (`applyFromState`), `src/engine/apply-run.ts`, `src/engine/apply-workflows.ts`, `src/engine/verify.ts` (`verifyBeforeApply`, `refreshedServerFacts`), `src/engine/apply.ts` (`readTree`, `buildDocs`), `src/engine/validate.ts` (`validateAll`), `src/layout.ts` (`readEntity`), `src/overlay.ts`, `src/engine/build.ts` (`buildSources`), `src/engine/pull.ts`, `src/engine/pull-prompts.ts`, `src/engine/transfer.ts` (`planExport`, `exportDocs`, `planVersion`, `writeExport`).

## 2. Plan: workflow diff

`planAgainstServer` diffs each workflow of the environment against the live n8n body, as a push would send
it (`planDiff` compares nodes, then pushed fields, then the active flag); `computePlan` turns the rows into
plan resources. Credentials and prompts are planned differently (diagrams 5 and 12).

```mermaid
flowchart TD
    PAS["planAgainstServer"] --> DES["desired = the tree's workflow entries:<br/>src/unit code inlined and the<br/>overlay applied, as apply pushes it<br/>(excluded ones have no row)"]
    DES --> PW["prepareWorkflow: credentials mapped,<br/>writable keys only, references replaced<br/>by this environment's ids, settings the<br/>files dropped cleared where n8n lets them be<br/>(errorWorkflow, timezone, executionTimeout),<br/>forbid checked: a hit fails the plan"]
    PAS --> SRV["server = workflow.pullFromServer<br/>listWorkflows with descriptions<br/>(diagram 15), a description kept<br/>only when it is non-empty text.<br/>localId = meta.n8cLocalId,<br/>else the env mapping,<br/>else a new UUID"]
    PAS --> CM["credMap = credIdMap(<br/>credential definitions)"]
    PW --> HAS{"server body with<br/>the same localId?"}
    SRV --> HAS
    SRV -->|"no file has<br/>its localId"| REM["removed: carries<br/>archived + serverId"]
    HAS -->|"no"| NEW["new: every node new<br/>setActive true if the<br/>file sets active"]
    HAS -->|"yes"| NORM["normalizeCredentials, both sides:<br/>desired ids via credMap,<br/>server ids as-is, each<br/>binding becomes credentialId"]
    CM --> NORM
    NORM --> DN["diffNodes: match by id,<br/>else name, compare<br/>node checksums"]
    DN --> DPF["diffPushedFields over name,<br/>description, connections,<br/>settings, nodeGroups<br/>(not nodes, not staticData)"]
    DPF --> UND{"value set<br/>in the file?"}
    UND -->|"no"| SKIP["skipped:<br/>never a change"]
    UND -->|"settings"| SET["each WRITABLE_SETTINGS<br/>key the file sets:<br/>settings.KEY if<br/>checksums differ"]
    UND -->|"description"| DESC["description if it differs<br/>with the [n8c-managed]<br/>marker stripped<br/>on both sides"]
    UND -->|"name, connections,<br/>nodeGroups"| OTH["the field name<br/>if checksums differ"]
    SKIP --> ACT
    SET --> ACT
    DESC --> ACT
    OTH --> ACT
    ACT["tags, where the files name them<br/>and n8n reports them (tagChange).<br/>activeChanged: the file's<br/>active flag differs<br/>from the server's"] --> DEC{"a node not identical,<br/>a field reported,<br/>or activeChanged?"}
    DEC -->|"yes"| CHG["changed: nodes + fields,<br/>setActive = file value<br/>if activeChanged"]
    CHG --> SPL["splitChanges against the version<br/>last applied here (the live doc):<br/>changes in your files / changed on n8n;<br/>no such version: one group"]
    PW --> KEPT["removedFromFiles: what the last applied<br/>version had, the files no longer have<br/>and n8n has. Cleared where n8n lets it be,<br/>else kept: listed, not a change"]
    DEC -->|"no"| IDN["identical"]
    NEW --> ROW{"computePlan:<br/>row to resource"}
    CHG --> ROW
    IDN --> ROW
    REM --> ROW
    ROW -->|"removed,<br/>no --destroy"| ORPH["orphan: reported,<br/>labelled when<br/>already archived"]
    ROW -->|"removed,<br/>--destroy"| LK{"excludedLookalikes: no id recorded<br/>here and the name of an excluded<br/>workflow, or an excluded name<br/>cannot be read?"}
    LK -->|"yes"| LKEEP["no row: left alone,<br/>with a notice"]
    LK -->|"no"| DEL["delete with archived<br/>+ serverId (diagram 3)"]
    ROW -->|"archived<br/>on n8n"| IGN["noop: n8n rejects<br/>updates, listed as<br/>ignored when changed"]
    ROW -->|"otherwise"| ACTN["new: create<br/>changed: update<br/>identical: noop"]
```

- `plan --destroy` leaves alone a `removed` workflow that has no id recorded in this environment and the
  name of an excluded workflow (`excludedLookalikes` in `state.ts`). A workflow whose id the database has is
  known to `planAgainstServer` and gets no row. The excluded files are read only for their names, through
  `readEntity` and the overlay, and only when such a row exists: `readTree` skips them, and they may not
  evaluate in this environment. When one does not, its name is unknown, so no workflow with no file and no
  recorded id is deleted; the notice names the file and its error, with secrets masked.
- `checksum()` sorts keys and drops `id`, `createdAt`, `updatedAt` and `versionId` at every depth, so a
  binding compared under `id` would vanish. That is why `normalizeCredentials` emits `credentialId`.
- `diffNodes` compares the normalized bodies; `diffPushedFields` compares the raw ones.
- `codeByNode` (the built `src/{unit}` code, diagram 11) is a required argument of `planAgainstServer`,
  so the desired body is the one apply pushes: a unit-only edit plans as `changed`, and a deployed unit
  plans as identical.
- n8n's workflow list has no `description`; only `GET /workflows/{id}` has it. So the server side asks
  `listWorkflows` for descriptions, one extra GET per workflow, or a description edit would plan forever and
  removing one would never plan. n8n reports "none" as `null`, and n8n 2.16+ rejects `null` in a push, so
  only non-empty text is kept.
- `plan` prints the reported fields, then the changed node names (`renderChangedParts` in `cli.ts`),
  then under each changed workflow the two groups of `splitChanges`, and after the summary what n8n keeps
  (`renderPlanKept`).
- The comparison is exact: `planDiff` compares the body `prepareWorkflow` makes with n8n's, not `checksum()`,
  which drops every key named `id`. n8n's own additions (default settings, a `webhookId`, an `id` on a
  node that had none, an empty `nodeGroups`) and a resource locator's `cachedResultName` and
  `cachedResultUrl` are no change.
- A workflow description n8n refused in an earlier apply and that has not changed since is left out of the
  desired body (`refusedDescriptions`, diagram 15), so it does not plan as a change again.
- The same holds for a `settings.timeSavedMode` that n8n refused (`refusedSettings`): the desired value
  becomes what n8n stores, or nothing. `fixed`, n8n's default, compares as no setting (`NOT_STORED`), and a
  `timeSavedMode` the files dropped is cleared by sending `fixed` (`UNSET_SETTINGS`).
- n8n lists a workflow as published also when its triggers did not start, with the content of the files, so
  there is nothing to compare. A workflow that `unstartedWorkflows` names, that the files want active and
  that would otherwise be identical is planned as an update with the one part `triggers not started` or
  `start of triggers not confirmed` (diagram 17).
- Tags are compared by name, as sorted lists, and only where both sides say something: files without `tags`
  leave n8n's alone, and an n8n with tags turned off answers workflows without any (`tagsUnknown`: one
  warning). The list `pullFromServer` reads already holds each workflow's tags, so they cost no request.
  The names an apply adds and removes are on the row (`tags`). A workflow whose tags alone differ and whose
  last start is not confirmed is planned with both parts, so apply sends it whole.
- A plan warns about a workflow n8n would refuse to publish: an active workflow whose enabled Execute
  Workflow node calls a workflow that is inactive, or excluded or without a folder here and shown inactive
  by n8n (`unpublishable` in `state.ts`).

**Source:** `src/engine/plan.ts` (`planAgainstServer`, `planDiff`, `splitChanges`, `normalizeCredentials`, `diffPushedFields`), `src/engine/apply.ts` (`readTree`, `buildDocs`), `src/entities/workflow-tags.ts` (`tagChange`), `src/entities/workflow.ts` (`pullFromServer`, `prepareWorkflow`, `removedFromFiles`, `WRITABLE`, `WRITABLE_SETTINGS`), `src/engine/cred-map.ts` (`credIdMap`), `src/layout.ts` (`stripManagedMarker`), `src/checksum.ts`, `src/engine/build.ts` (`buildSources`), `src/engine/state.ts` (`computePlan`, workflows block).

## 3. Apply and destroy

`applyFromState` runs the saved plan row by row: push to n8n first, then commit the DB, so a failed
push never leaves the DB claiming success. Before it writes anything it reads everything (`readWork`) and
refuses the plan as a whole if anything is wrong. A failing row is recorded and the run continues with
what does not depend on it. Rows an earlier run of the same saved plan already applied are skipped, and
without an n8n client the whole apply is refused before it writes anything. The order of work is diagram
17, and how a stopped apply is continued is diagram 18.

```mermaid
flowchart TD
    IN["apply, restore --apply, apply --force"] --> MIS{"planMisfit (not --force):<br/>a state file without target,<br/>another environment, n8n host or<br/>database, or already applied completely?"}
    MIS -->|"yes"| REF0(["refused, with the next step:<br/>run n8c plan again"])
    MIS -->|"no"| FORB{"saved plan, not --force:<br/>N8N_BASE against the overlay's<br/>current forbid (hostLines)?"}
    FORB -->|"a problem"| REF0
    FORB -->|"ok"| STALE{"files changed<br/>since plan?"}
    STALE -->|"yes"| REF0
    STALE -->|"no"| GATE["verifyBeforeApply<br/>(drift gate, diagram 9)"]
    GATE -->|"stop or block"| REF1(["exit 1, nothing applied"])
    GATE -->|"proceed"| CL{"an n8n client,<br/>or no workflow or<br/>credential row?"}
    CL -->|"no client, such a row"| REF2(["throws: apply needs an<br/>n8n connection, nothing written"])
    CL -->|"yes"| OPEN["ApplyRun.open: this environment's<br/>workflow and credential mappings"]
    OPEN --> RW["readWork, reads only: the tree, n8n's list,<br/>references resolved, forbid, excluded rows"]
    RW -->|"a problem"| REF3(["throws: this plan cannot be applied (n),<br/>nothing was changed, every problem listed"])
    RW --> REL0{"state.release.versionId:<br/>a release was being written?"}
    REL0 -->|"yes"| WR0["finish that release first"]
    REL0 -->|"no"| CO
    WR0 --> CO["carryOut: the order of work (diagram 17)<br/>each row: appliedAt stamped, state saved"]
    CO --> ANY{"something changed?<br/>(state.release)"}
    ANY -->|"yes"| WR["writeRelease: every kind with live docs<br/>createSnapshot(generation) + markActive"]
    ANY -->|"no"| RF
    WR --> RF["CLI finishApply: refreshedServerFacts, then writeState:<br/>applied result + fresh baseline<br/>(the state's own answers if the read failed)"]
    RF --> EX["printApplied: exit 1<br/>when any row failed"]
    subgraph DEL["A delete row"]
        direction TB
        D0["resolve the n8n id: workflows: mapping,<br/>else the plan's serverId; credentials: the<br/>mapping's id; prompts: none"] --> D1{"target"}
        D1 -->|"live workflow"| DA["unpublish if published, then archiveWorkflow<br/>round 1: soft, recoverable<br/>(V2 on n8n before 2.15: permanent delete, diagram 15)"]
        D1 -->|"archived workflow"| DP["deleteWorkflow<br/>round 2: permanent"]
        D1 -->|"mapped credential"| DC["deleteCredential, permanent"]
        D1 -->|"no id, or a prompt"| DF
        DA --> DF["forget it locally: mapping entry removed,<br/>putLive without it"]
        DP --> DF
        DC --> DF
        D2["another workflow that failed<br/>and is live still names it:<br/>not deleted, because workflow X failed"] -.-> D1
    end
    CO -.-> DEL
```

- Removing a workflow that has no file takes two `--destroy` rounds. Round 1 archives a live workflow
  (recoverable); n8n keeps listing it, so the next `plan --destroy` plans it again with
  `archived: true`, and round 2 deletes it permanently. A workflow made in the n8n UI has no mapping,
  so its id is the `serverId` the plan recorded. An excluded workflow (the overlay) is never planned for
  deletion when n8c has its id recorded in this environment. One that is on n8n without a recorded id
  is recognised by its name only (diagram 2; see the limits in the README).
- "Already gone" means the error's HTTP status is 404 (`err.status`), never the message text, which also
  carries the request path and response body. On n8n 2.0 to 2.14 `archiveWorkflow` has no endpoint to call,
  so the V2 client deletes the workflow permanently in round 1 (diagram 15).
- Credentials are deleted permanently in one round; prompts and prompt-contents only leave the DB.
- The refresh and `writeState` steps belong to the CLI: `finishApply` in `cli.ts`, shared by `apply` and
  `restore --apply`. When n8n cannot be read afterwards, the answers the state already holds stay as the
  baseline. `apply` exits 1 when any row failed, also through `restore --apply`.
- The forbid check of a saved plan: `forbid` is not part of the files' checksum, so a plan made before it
  changed is not stale. Before it asks n8n anything, `apply` reads the tree and checks `N8N_BASE` against the
  overlay as it is now (`hostLines`), because every request carries the API key.
- Without an n8n client (for example `N8N_BASE` unset when applying a plan saved with it) `applyFromState`
  throws before any write, naming the number of workflow and credential changes it could not deploy.
  Prompts, noop rows and rows an earlier attempt applied do not need a client, so they do not block.
  Skipping the pushes while still committing live docs, mappings and a release would record a deploy
  that never happened.
- A saved plan applies each row at most once. A successful row is stamped `appliedAt` and the state is saved
  (written to a temporary file and renamed), so running `apply` again after a partial failure skips the
  stamped rows (the CLI prints how many) and redoes only the failed or unreached ones. The drift gate
  (diagram 9) still checks the stamped rows' entities, so a retry stops if one of them changed on n8n since.
- A new n8n id is saved to the definitions as soon as n8n returns it (`ApplyRun.saveId`), before the row
  is finished, so a failed row keeps what n8n made and the retry updates it instead of creating a second one.
  Error text stored in the state file is masked (`maskSecrets`).
- `restore --apply` saves its progress after every step the same way, and is refused outside the default
  environment without `--force` (diagram 8).

**Source:** `src/engine/apply-state.ts` (`applyFromState`, `readWork`, `carryOut`, `writeRelease`, the no-client guard), `src/engine/apply-run.ts` (`ApplyRun`), `src/engine/apply-workflows.ts` (`deleteWorkflows`, `stillNamedBy`), `src/engine/state.ts` (`planMisfit`, `writeState`, `activeKinds`, `Resource.appliedAt`), `src/entities/workflow.ts` and `src/entities/credential.ts` (`pushToServer`, `pushCredential`), `src/n8n/base.ts` (`archiveWorkflow`, `deleteWorkflow`, `deleteCredential`), `src/n8n/v2.ts` (`archiveWorkflow` fallback, and `activateWorkflow` / `deactivateWorkflow` as /activate and /deactivate) and `src/n8n/v3.ts` (the same two verbs as /publish and /unpublish), `src/engine/verify.ts` (`refreshedServerFacts`), `src/cli.ts` (apply and restore handlers, `finishApply`).

## 4. Credential secrets

A credential file references its secret as `process.env.NAME` or, per environment, `vars.require('NAME')`,
and the value is resolved when the file is imported. No secret is ever written to a file. The DB stores
the resolved secret, encrypted unless `credentials.encrypted` is `false` in `n8c.config.json`.

```mermaid
flowchart TD
    ENVF[".env or .env.{env}"] -->|"readEnv: with -e the only source,<br/>else the shell wins"| CTX["buildContext: each key is copied into<br/>process.env unless the shell already set it,<br/>and given to files as vars (registered as secrets)"]
    FILE["n8c/credentials/{localId}/apply.ts<br/>data fields read process.env.MY_TOKEN<br/>or vars.require('MY_TOKEN')"] -->|"readEntity imports the module,<br/>calls it with { env, vars }"| RAW["the file's body"]
    CTX --> RAW
    OVC["overlay credentials.{localId}:<br/>name, data"] -->|"applyOverlay"| BODY["body.data holds<br/>the resolved secret"]
    RAW --> BODY
    BODY --> VAL{"validateAll"}
    VAL -->|"a data value<br/>is undefined"| E1["plan refused: is the<br/>referenced environment<br/>variable set?"]
    VAL -->|"encryption on,<br/>data present, no<br/>N8C_CREDENTIAL_ENCRYPTION_KEY"| E2["plan refused:<br/>key required"]
    BODY --> SUM["buildDocs: checksum<br/>over the plaintext body"]
    SUM --> BSV{"beforeSave:<br/>encryption on and<br/>data present?"}
    BSV -->|"yes"| ENC["encryptSecret: AES-256-GCM,<br/>scrypt key, random salt and IV,<br/>stored as v1:salt:iv:tag:data"]
    BSV -->|"no: encryption off,<br/>or no data"| PLAIN["body kept as is"]
    ENC --> DOC["desired doc"]
    PLAIN --> DOC
    DOC -->|"apply: pushToServer<br/>calls beforePush"| DEC["decryptCredentialData<br/>(key required if encrypted)"]
    DEC --> UP{"mapped id and<br/>plan action update?"}
    UP -->|"yes"| HD{"data present?"}
    HD -->|"no"| P0["PATCH name, type,<br/>isPartialData<br/>stored secret untouched"]
    HD -->|"yes"| SW1["sendWithSchemaDefaults:<br/>PATCH with data"]
    SW1 -->|"a required field<br/>has no default"| P1["PATCH again without data<br/>warning: secret NOT updated"]
    UP -->|"no"| SW2["sendWithSchemaDefaults:<br/>POST name, type, data or empty<br/>(project: see diagram 15)"]
    SW2 -->|"a required field<br/>has no default"| E3["row fails: a create<br/>needs complete data"]
    P0 --> RES["mapping entry:<br/>id, name, updatedAt"]
    SW1 --> RES
    P1 --> RES
    SW2 --> RES
    RES -->|"putDefinitions"| DEFS[("credential definitions")]
    DOC -->|"after a successful<br/>push: upsertLive"| LIVE[("credentials live doc")]

    LIST[("n8n listCredentials<br/>id, name, type, updatedAt,<br/>never data")] -->|"n8c pull"| PB["pulled body:<br/>name, type"]
    PB --> EXP["exportDocs:<br/>decryptCredentialData,<br/>then credentialSource"]
    VDOC[("version docs")] -->|"n8c restore"| EXP
    EXP --> OUTF["apply.ts: name, type and a<br/>commented data hint, no secret"]
```

- `sendWithSchemaDefaults` sends, and when n8n answers that fields are missing (`requires property "X"`)
  it fills each one from n8n's own default for the type (`getCredentialSchema` → `collectFieldDefaults`,
  cached per context), else from n8c's `allowedDomains: "*"`, and retries, up to 6 tries. A field with no
  default anywhere ends the loop; any other error is rethrown and worded by `explainCredentialError`.
- The export decrypts the stored body but writes only `name` and `type`; restoring a version whose
  credential data is encrypted therefore needs the key.
- A plan that would create a credential whose body has no `data` fails, naming the file or the overlay
  entry that needs one; an update without `data` is allowed (the stored secret stays).
- Every value read through `vars`, and any `data` the overlay gives, is registered with `registerSecret`, so
  it is masked in errors and in `--debug` output.

**Source:** `src/context.ts` (`buildContext`), `src/env.ts` (`readEnv`), `src/vars.ts` (`createVars`), `src/overlay.ts` (`applyOverlay`), `src/layout.ts` (`readEntity`), `src/engine/validate.ts` (`validateAll`, rule 4 and the key check), `src/engine/apply.ts` (`buildDocs`), `src/entities/credential.ts` (`beforeSave`, `beforePush`, `decryptCredentialData`, `pushToServer`, `sendWithSchemaDefaults`, `fillMissingFields`, `credentialFieldDefaults`, `explainCredentialError`, `pullFromServer`), `src/crypto.ts`, `src/engine/types-gen.ts` (`collectFieldDefaults`), `src/engine/transfer.ts` (`exportDocs`, `credentialSource`), `src/n8n/base.ts` (`updateCredential`, `getCredentialSchema`), `src/n8n/v2.ts` and `src/n8n/v3.ts` (`createCredential`), `src/engine/apply-state.ts`.

## 5. Credential ids and node bindings

Files only ever hold credential localIds. Each env's definitions map them to n8n ids; the plan, the
push and the export each translate through that mapping.

```mermaid
flowchart TD
    PF["pull: credential.pullFromServer<br/>listCredentials, resolveCredLocalId:<br/>the known localId (credIndex),<br/>else a new UUID"]
    MW["pull: mapCredentialsFromWorkflows<br/>credential refs on every<br/>workflow node"]
    AP["apply: ids returned by<br/>pushToServer, deleted<br/>rows removed"]
    DEFS[("credential definitions, per env<br/>localId to id, name, updatedAt<br/>normalized on write: one<br/>localId per n8n id")]
    PF -->|"putDefinitions<br/>(replaces)"| DEFS
    MW -->|"putDefinitions<br/>(merged: an existing entry keeps its<br/>fields and name; a reference only adds an<br/>unmapped credential or fills a missing name)"| DEFS
    AP -->|"putDefinitions"| DEFS

    subgraph PLAN["plan: one credential file"]
        M{"mapped? (a bare n8n id, as an<br/>older database holds it, counts)"}
        L{"listCredentials<br/>succeeded?"}
        S{"mapped id<br/>still on n8n?"}
        D{"name or type differs,<br/>n8n updatedAt differs<br/>from the mapped one<br/>(only checked when the mapping<br/>has an updatedAt, as after a pull),<br/>or the file differs from<br/>the live doc (or none)?"}
        F{"file differs from<br/>the live doc<br/>(or none)?"}
        CREATE["create"]
        UPDATE["update (PATCH)"]
        NOOP["noop"]
        M -->|"no"| CREATE
        M -->|"yes"| L
        L -->|"no"| F
        L -->|"yes"| S
        S -->|"no"| CREATE
        S -->|"yes"| D
        D -->|"yes"| UPDATE
        D -->|"no"| NOOP
        F -->|"yes"| UPDATE
        F -->|"no"| NOOP
    end
    DEFS --> M
    DEFS --> GONE["live doc or mapping<br/>without a file: orphan,<br/>or with --destroy a delete"]

    subgraph BIND["Workflow node bindings, in pipeline order"]
        NF["workflow file: node credentials<br/>TYPE: id = credential localId"]
        V["validateAll: each id is mapped<br/>or has a credentials/ folder"]
        N["plan: normalizeCredentials,<br/>credentialId = mapped n8n id,<br/>diffed against the server's"]
        B["apply: workflow.beforePush<br/>id + name from the mapping,<br/>unmapped: missing credential mapping"]
        NF --> V --> N --> B
    end
    DEFS --> V
    DEFS --> N
    DEFS --> B
    DEFS --> X["pull, restore: exportDocs<br/>n8n id to localId via credIndex,<br/>unmapped: export fails,<br/>environment.json lists the<br/>mapped credentials the workflow uses"]
    X -->|"writes"| NF
```

- The pull writes the credential mapping with replace semantics from `listCredentials`, which only sees
  credentials the API key can reach; `mapCredentialsFromWorkflows` then merges every node reference back
  in, so a credential from another n8n project still resolves on export. The merge (`resolveCredLocalId`)
  never rewrites an existing entry: it keeps every stored field, `updatedAt` included, and the stored name
  (n8n's listing is the fresher source; a node's reference keeps the name from when the node was last
  saved). A reference only adds an unmapped credential, or supplies a name to an entry that has none
  (a legacy bare-string entry becomes `{ id, name }`). So the plan's "n8n `updatedAt` differs" check stays
  live after a pull and detects credentials edited in the n8n UI.
- `apply` runs the credentials first and saves each credential's mapping as soon as n8n returns its id, before
  workflows are sent, so a workflow can bind a credential created in the same apply.
- A mapping in its oldest form, the bare n8n id, is planned as the update that apply makes, not as a create.
- An overlay node patch can bind a node to another credential per environment (`nodes.<workflow>.<node>.credentials`):
  the type picks the binding, the value is a credential `localId`, `null` removes it.

**Source:** `src/engine/cred-map.ts` (`credIndex`, `credIdMap`, `resolveCredLocalId`, `normalizeMapping`), `src/entities/credential.ts` (`pullFromServer`, `pushToServer`), `src/engine/environment.ts` (`mapCredentialsFromWorkflows`), `src/engine/pull.ts` (`pullEntity`), `src/engine/state.ts` (credentials block of `computePlan`), `src/engine/validate.ts`, `src/engine/plan.ts` (`normalizeCredentials`), `src/entities/workflow.ts` (`beforePush`), `src/engine/transfer.ts` (`exportDocs`), `src/engine/materialize.ts` (`relinkCredentials`), `src/engine/apply-state.ts`.

## 6. Store

One `Store` interface; `createStore` picks the adapter from `database` in `n8c.config.json`.

```mermaid
classDiagram
    direction TB
    class Store {
        <<interface>>
        +capabilities promptContents, backup
        +getLive(kind)
        +putLive(kind, docs, session)
        +upsertLive(kind, docs, session)
        +createSnapshot(kind, versionId, docs, ...)
        +listVersions(kind)
        +getVersion(kind, versionId)
        +markActive(kind, versionId, session)
        +dropVersion(kind, versionId, session)
        +putDefinitions(env, kind, mapping, session)
        +getDefinitions(env, kind)
        +definitionEnvs() string[]
        +withTransaction(fn)
        +init()
        +backupDb() BackupDb
        +close()
    }
    class createStore {
        <<factory>>
        mongodb needs MONGO_URI, MONGO_DB
        sqlite file = SQLITE_PATH,
        else sqlite.file, else n8c.sqlite
        any other value throws
    }
    class MongoStore {
        capabilities promptContents, backup
        collections, PREFIX default n8c_
        PREFIX workflows, prompts, data_tables,
        credentials, prompt_contents hold
        live docs, mode live, and version
        docs tagged versionId
        PREFIX manifests, one doc per
        kind and versionId
        PREFIX definitions, one doc per
        env, kind, localId, n8nId unique
        transactions use a Mongo session
        init checks for a replica set
    }
    class SqliteStore {
        capabilities none
        one node sqlite file, WAL mode
        table live, key kind + localId
        table versions, kind + versionId
        table manifests, key kind + versionId
        table definitions, key env, kind,
        localId, n8nId unique
        BEGIN, COMMIT, ROLLBACK, nested
        calls join the outer one
        init creates the tables
        backupDb throws
    }
    class MemoryStore {
        capabilities promptContents
        in-memory maps, tests only
        backupDb throws
    }
    class BackupDb {
        <<interface>>
        +names()
        +find(name)
        +listIndexes(name)
        +recreate(name)
        +insert(name, docs)
        +createIndex(name, index)
    }
    Store <|.. MongoStore
    Store <|.. SqliteStore
    Store <|.. MemoryStore
    createStore ..> MongoStore : database mongodb
    createStore ..> SqliteStore : database sqlite
    MongoStore ..> BackupDb : backupDb
```

| | MongoStore | SqliteStore | MemoryStore |
|---|---|---|---|
| `capabilities.promptContents` | `true` | `false` (the engine skips the kind) | `true` |
| `capabilities.backup` | `true` | `false` | `false` |
| `backupDb()` (`db export` / `db import`) | adapter over the collections | throws | throws |
| built by `createStore` | `database: "mongodb"` | `database: "sqlite"` (the default) | never (tests only) |

- `definitionEnvs()` lists the environments that have definitions in this database. `assertDatabaseForEnv`
  (called by `plan`, `apply` through `computePlan`, `pull` and `restore`) refuses a database that holds other
  environments' definitions and none of this one, naming `SQLITE_PATH` or `MONGO_DB`, and warns once when
  this environment already shares one: each environment needs a database of its own (prompt contents are
  read by n8n from the database, and live docs and history belong to one environment).
- `createStore` takes a `missing` option, which only `refs convert` uses (diagram 14): SQLite throws that
  message instead of creating a file when the file holds no n8c database.
- Only `capabilities.promptContents` is read by the engine (through `ctx.promptContentsEnabled`);
  `db export` / `db import` call `backupDb()` directly and rely on it throwing.
- MongoStore specifics: `putLive` and `upsertLive` store `liveStorageDoc` (promptContents bodies are
  spread to the top level); `getLive` rebuilds those bodies, even for externally seeded docs;
  `getVersion` falls back to legacy manifest-embedded docs (`selectVersionDocs`); `getDefinitions`
  also reads the legacy single-doc mapping.
- Every `putDefinitions` replaces the `{env, kind}` mapping and normalizes it (`mappingRows` /
  `normalizeMapping`), so each n8n id maps to exactly one localId, UUID-shaped preferred.
- `PREFIX` is `collectionPrefix` (default `n8c_`); any single name can be overridden through
  `collections` (`resolveCollections`). The sqlite table names are fixed.
- `quiet-warnings.ts` is imported before `node:sqlite` loads (and by `src/build/inline.ts` before its first `stripTypeScriptTypes` call), to silence exactly those two experimental warnings; every other warning passes through.

**Source:** `src/store/store.ts` (`assertDatabaseForEnv`), `src/store/factory.ts` (`createStore`), `src/store/mongo.ts`, `src/store/sqlite.ts`, `src/quiet-warnings.ts`, `src/build/inline.ts`, `src/store/memory.ts`, `src/store/collections.ts` (`resolveCollections`, `collectionForKind`), `src/store/live-doc.ts` (`liveStorageDoc`), `src/store/version-docs.ts` (`selectVersionDocs`), `src/engine/cred-map.ts` (`mappingRows`, `normalizeMapping`), `src/engine/backup.ts` (`dumpBackup`, `restoreBackup`), `src/context.ts`.

## 7. Workflow layouts

A workflow folder is read in one of two layouts. In the flat one `apply.ts` owns the body; in the
exploded one (a `nodes/` folder) the body is assembled from `metadata.json` and per-node files.

```mermaid
flowchart TD
    W1["pull, restore: exportDocs writes flat:<br/>metadata.json with the name, any<br/>description and any tags + apply.ts with<br/>the rest, from materializeWorkflowSource"]
    W2["n8c create workflow: flat scaffold<br/>n8c create node: adds nodes/{uuid}/<br/>with metadata.json, apply.ts and<br/>comment-only code.ts, connection.ts"]
    W1 --> RE
    W2 --> RE
    RE["readEntity(root, kind, localId,<br/>codeByNode): reads metadata.json"] --> Q{"workflows kind and<br/>a nodes/ folder?"}
    Q -->|"no: flat"| FA["import the apply.ts default<br/>export: a value, or a function<br/>called with { env, vars } and awaited"]
    FA --> FDESC{"body has no description<br/>but metadata.json has one?"}
    FDESC -->|"yes"| FCOPY["copy it into the body"]
    FDESC -->|"no"| FTAGS
    FCOPY --> FTAGS["tags: metadata.json's, or none.<br/>Those apply.ts returns are dropped"]
    FTAGS --> FUNIT{"a node whose id has<br/>codeByNode built code?"}
    FUNIT -->|"yes"| FCODE["its parameters.jsCode =<br/>the built code, as in<br/>the exploded layout"]
    FUNIT -->|"no"| FBODY["body = what apply.ts returns<br/>metadata.json supplies<br/>the display name"]
    FCODE --> FBODY
    Q -->|"yes: exploded"| EACH["each nodes/{nodeId}/ folder<br/>metadata.json: name, type,<br/>typeVersion, position, credentials<br/>apply.ts: parameters<br/>code.ts: jsCode (diagram 11)<br/>credentials.ts: TYPE to localId<br/>prompt.ts: for validateAll (diagram 12)<br/>connection.ts: outgoing connections<br/>a file of only comments<br/>counts as absent"]
    EACH --> NODEOBJ["node: id = nodeId,<br/>notes = n8c@nodeId"]
    EACH --> CONN["connections: metadata.json ones<br/>keyed by nodeId, connection.ts<br/>wins for its node, target<br/>nodeIds resolved to names"]
    CONN --> CCHK{"validateAll: each<br/>metadata.json connection<br/>end a known node id?"}
    CCHK -->|"no"| REFUSE2["plan refused:<br/>not a known node"]
    NODEOBJ --> EBODY["body = workflow metadata.json<br/>fields except connections<br/>+ nodes + connections"]
    CONN --> EBODY
    EBODY --> MARK["description gets the<br/>[n8c-managed] marker<br/>when missing"]
    FBODY --> NAMECHK{"validateAll: body name and<br/>metadata.json name both<br/>set and different?"}
    MARK --> NAMECHK
    NAMECHK -->|"yes, flat only:<br/>exploded takes its name<br/>from metadata.json"| REFUSE["plan refused: name<br/>mismatch, rename<br/>in both files"]
    NAMECHK -->|"no"| OUT["workflow body<br/>for buildDocs"]
```

- `exportDocs` writes a workflow's description to `metadata.json`, never `apply.ts`: in the flat layout a body
  description wins over the `metadata.json` one, so an edit there would otherwise do nothing. A description
  deleted from a flat workflow's files is left as it is on n8n, since `diffPushedFields` skips keys the file
  does not set; `""` clears it.
- Tags are read from `metadata.json` in both layouts. The export writes those the document names; an empty
  list only where the files declared tags already, so files that never named any still leave n8n's alone;
  and where the document says nothing (a release by an older n8c, an n8n with tags turned off) it keeps
  what the files declare (`tagsForFile`). A difference in tags alone rewrites `metadata.json` and nothing else
  (the verdict `tags` in `planExport`), whatever the source reads.
- `codeByNode` (diagram 11) replaces a target node's `jsCode` in both layouts. `pull` and `restore` always write
  the flat one, so a unit must still apply there, or its edits would stop deploying after either.
- In the exploded layout, a `credentials.ts` replaces the node's `metadata.json` credentials.
- Every file in either layout (`apply.ts`, `code.ts`, `credentials.ts`, `prompt.ts`, `connection.ts`) is
  called with `{ env, vars }` when its default export is a function (diagram 16).
- A `connection.ts`, `credentials.ts` or `prompt.ts` that holds only comments counts as absent, so the
  stubs `n8c create node` writes change nothing until filled in. Outside a `"type": "module"` package,
  Node would load such a file as CommonJS and its default export would read as `{}`, wiping the
  node's `metadata.json` connections or credentials.

**Source:** `src/layout.ts` (`readEntity`, `optionalImport`, `writeEntity`, `MANAGED_MARKER`), `src/engine/validate.ts` (`validateAll` rules 0 and 3), `src/engine/transfer.ts` (`exportDocs`), `src/engine/materialize.ts` (`materializeWorkflowSource`), `src/engine/generate.ts` (`createEntity`).

## 8. Versions and generations

Every apply that changes something, and every pull that finds a difference, writes one generation: all
kinds snapshotted under one `versionId`. `list`, `restore` and `drop` address generations, never a
single kind. A kind that is empty is never snapshotted, so a pull compares each kind with its member in
`activeGen`, the newest generation that has any active member; there is no per-kind lookup into older
generations. An always-empty kind (no member, no docs) is unchanged, while a kind that became empty (member,
no docs now) is changed and costs exactly one generation.

```mermaid
flowchart TD
    subgraph WRITE["Writing a generation"]
        AP["apply: applyFromState<br/>starts"] --> G1["generation = nextVersionId<br/>minted at apply start,<br/>used only if something changed<br/>(ISO timestamp, strictly increasing)"]
        G1 --> SNAP["each kind with live docs:<br/>createSnapshot(kind, generation,<br/>live docs, bundle checksum,<br/>message) + markActive"]
        PL["pull: isKindChanged for a kind<br/>(member checksum differs, or<br/>no member and it has docs)"] --> G2["commitPullGeneration<br/>(nextVersionId)"]
        G2 --> SNAP2["each non-empty pulled kind:<br/>createSnapshot + markActive<br/>(an empty kind is skipped:<br/>exportVersion cannot read<br/>an empty version)"]
    end
    subgraph LIST["n8c list"]
        RG["readGenerations: listVersions<br/>per kind (promptContents<br/>only when enabled)"] --> GB["groupByGeneration:<br/>group by versionId,<br/>members = kind + checksum,<br/>active if any member is,<br/>first message wins"]
        GB --> H["hash = checksum of versionId<br/>+ sorted kind:checksum<br/>(unique even when<br/>content repeats)"]
        H --> SORT["newest first,<br/>renderGeneration,<br/>active marked with *"]
    end
    SNAP --> RG
    SNAP2 --> RG
    H -->|"restore and drop<br/>resolve refs here"| R1
    H --> D1
    subgraph RESTORE["n8c restore REF"]
        R1["assertDatabaseForEnv, then<br/>resolveGenerationRef: trim,<br/>drop a trailing colon, exact<br/>versionId, else a unique hash<br/>prefix (else an error)"] --> RW{"default environment,<br/>or --force?"}
        RW -->|"no, and --apply"| RE0["error: add --force"]
        RW -->|"no"| RN["nothing is written: what differs<br/>is listed, with the reason"]
        RW -->|"yes"| R2["every kind holding that versionId:<br/>planVersion = getVersion + planExport<br/>(excluded folders left alone; files that<br/>read env, vars or process.env, that the overlay<br/>changes or that cannot be evaluated are kept<br/>and listed unless --force), then writeExport<br/>changes all kinds or none"]
        R2 --> RU["workflows: unitOverrides lists each<br/>restored node whose code differs<br/>from its src/ unit build, which<br/>plan and apply deploy instead,<br/>printed as a notice"]
        RU --> R3{"--apply?"}
        R3 -->|"no"| R4["files only: plan and<br/>apply next (active<br/>generation unchanged)"]
        R3 -->|"yes"| KP{"files kept<br/>and no --force?"}
        KP -->|"yes"| R6["stops before it plans, exit 1:<br/>the files written stay written"]
        KP -->|"no"| R5["computePlan (no --destroy),<br/>writeState, applyFromState with onProgress:<br/>the state is saved after every step<br/>(message restore REF),<br/>finishApply: refreshedServerFacts, writeState<br/>no drift gate, a change<br/>makes a new generation;<br/>exit 1 when a row failed"]
    end
    subgraph DROP["n8c drop REF..."]
        D1["resolveGenerationRef<br/>for each ref"] --> D2{"a target<br/>is active?"}
        D2 -->|"yes"| D3["error: make another<br/>generation active first"]
        D2 -->|"no"| D4["each kind of the generation:<br/>dropVersion (manifest +<br/>version docs), live<br/>docs untouched"]
    end
```

- A generation holds n8c/ content only. `src/{unit}` sources live in the repo and are no part of one, so
  `restore` cannot roll back a unit's code: plan and apply inline the unit's current build over the restored
  copy (diagram 7). `restore` names each node where the two differ, and says to restore the unit's source
  too (e.g. with git). When a unit does not build, the notice is skipped and the files are still restored;
  `plan` reports the build error.
- A restored version holds bodies from before references were resolved (tokens), or, in a release made by an
  older n8c, raw ids. Both are read. Files the restore keeps are listed as not restored, and a
  `restore --apply` then stops before it plans, exit 1 (`--force` restores those too).
- A workflow's document in a release says which tags the workflow had. `recordTags` brings every live
  document up to date with n8n's list before an apply writes the release, also those of workflows it did not
  send. Tags the files name are in `tags`; those of a workflow whose files name none are in `tagsOnN8n`,
  which a restore uses only where the files name tags by now (`storedTags`): so it can take off tags that
  were added since, and never adds a list to files that had none.

**Source:** `src/engine/apply-state.ts` (`writeRelease`), `src/engine/pull.ts` (`isKindChanged`, `commitPullGeneration`), `src/version.ts` (`nextVersionId`), `src/cli.ts` (`finishApply`, `readGenerations`, `groupByGeneration`, `resolveGenerationRef`, `renderGeneration`, `printUnitOverrides`; list, pull, restore and drop handlers), `src/engine/build.ts` (`buildSources`, `unitOverrides`), `src/engine/list.ts` (`listEntity`), `src/engine/transfer.ts` (`planVersion`, `planExport`, `writeExport`), `src/store/*` (`createSnapshot`, `markActive`, `listVersions`, `getVersion`, `dropVersion`).

## 9. Drift gate

`plan` records a baseline of the instance; `apply` re-reads it and refuses when something the plan is
about to write changed on n8n in the meantime.

```mermaid
sequenceDiagram
    autonumber
    actor Op as Operator
    participant CLI as n8c CLI
    participant CP as computePlan
    participant V as verify.ts
    participant N as n8n API
    participant SF as State file

    Op->>CLI: n8c plan
    CLI->>CP: computePlan
    CP->>CP: validateAll, any problem throws
    CP->>N: listCredentials
    alt listing fails
        CP-->>CLI: onCredentialsListError(message)
        Note over CP: no baseline read,<br/>serverFacts stays unset
    else listing succeeds
        CP->>V: readServerFacts,<br/>reusing the credential list
        V->>N: listWorkflows
        V-->>CP: facts per id: updatedAt + active,<br/>or updatedAt + name + type
        Note over CP: if this read throws,<br/>serverFacts stays unset
    end
    CP->>CP: diff prompts, credentials, workflows
    CP-->>CLI: state, serverListed =<br/>listed and serverFacts set
    CLI->>SF: writeState
    Note over CLI: serverListed false: plan says why. Only a failed<br/>baseline read prints that apply will refuse,<br/>a failed credential listing prints a<br/>local-DB-only warning

    Op->>CLI: n8c apply
    CLI->>SF: readState
    CLI->>CLI: planMisfit: another environment, n8n host or<br/>database, no target (older n8c), or already<br/>applied completely? throw
    CLI->>CLI: files changed since plan? throw
    opt n8n configured, no --no-verify, no --force
        CLI->>V: verifyBeforeApply(state)
        V->>N: readServerFacts<br/>(listWorkflows, listCredentials)
        V->>V: getDefinitions,<br/>workflows + credentials
        alt a read fails
            V-->>CLI: stop
        else no serverFacts, serverListed false
            V-->>CLI: stop, re-run n8c plan
        else no serverFacts, legacy state file
            V-->>CLI: proceed, with a notice
        else a written entity changed or vanished
            V-->>CLI: block, with the drift list
        else
            V-->>CLI: proceed
        end
        Note over V: touched = non-noop workflow and<br/>credential rows with an n8n id<br/>(mapping, else the plan's serverId).<br/>An id missing from the baseline<br/>is a create, not drift.
        Note over CLI: stop or block: print the reason,<br/>exit 1, apply nothing
    end
    CLI->>SF: writeState(state)
    CLI->>CLI: applyFromState, may fail partially,<br/>skips rows already applied,<br/>refuses at once without an n8n client,<br/>writeState after every step (onProgress)
    CLI->>V: refreshedServerFacts
    V->>N: listWorkflows, listCredentials
    V-->>CLI: fresh facts, or<br/>undefined on any error
    CLI->>SF: writeState with the fresh facts<br/>(serverListed false if the refresh failed)
```

What a stopped apply made is covered too: every n8n answer is recorded as the new baseline
(`recordFact`), and ids that existed when the plan was made are kept in `state.known`, so what an unclear
create made is told from what was there before (diagram 18). The baseline is refreshed after every apply, even a partial one, so a retry does not see this apply's
own writes as drift. n8n leaves a workflow's `updatedAt` as it is when its tags change, so the gate does not see
that. `apply --force` plans fresh and skips the gate. The retry skips the rows that
attempt already applied (diagram 3), but the gate still compares their entities with the refreshed
baseline.

**Source:** `src/engine/state.ts` (`computePlan`, `planMisfit`), `src/engine/verify.ts` (`readServerFacts`, `verifyBeforeApply`, `touchedFromState`, `driftFor`, `refreshedServerFacts`), `src/cli.ts` (plan and apply handlers).

## 10. MCP server

`n8c mcp` speaks MCP over stdio and runs each tool call as a real CLI child process, one at a time.

```mermaid
sequenceDiagram
    autonumber
    participant C as MCP client
    participant S as startMcpServer
    participant Q as Line queue
    participant H as handleMessage
    participant R as spawnCliRunner
    participant X as n8c CLI child

    C->>S: stdin chunk,<br/>any number of lines
    S->>S: splitLines keeps an<br/>unterminated tail in buf.rest
    loop every complete line
        S->>Q: enqueue(line),<br/>tail = the queue promise
    end
    Note over Q: a line starts only after<br/>the previous one settled.<br/>A failure is swallowed so<br/>the queue keeps going.
    Q->>Q: JSON.parse, a line that<br/>is not JSON is skipped
    Q->>H: handleMessage(msg)
    alt no id (a notification)
        H-->>Q: no response
    else initialize, ping or tools/list
        H-->>Q: serverInfo, an empty<br/>result, or MCP_TOOLS
    else tools/call
        H->>H: toolArgv(name, arguments)
        Note over H: allowlist only:<br/>pull -y, plan [--destroy],<br/>apply [-m], list [--full],<br/>restore GEN [--apply],<br/>plus -e ENV, always --pipe.<br/>An unknown tool, or a<br/>generation starting<br/>with -, throws.
        H->>R: run(argv)
        R->>X: spawn(process.execPath,<br/>cliPath + argv), stdin ignored
        X-->>R: stdout + stderr text,<br/>exit code
        R-->>H: text, ok when the<br/>exit code is 0
        H-->>Q: result text, isError when<br/>not ok or toolArgv threw
    else any other method
        H-->>Q: error -32601,<br/>method not found
    end
    Q->>C: stdout, one JSON line
    C->>S: stdin EOF
    S->>S: wait for the queue tail,<br/>then exit 0
```

**Source:** `src/mcp/server.ts` (`startMcpServer`, `splitLines`, `makeLineHandler`, `spawnCliRunner`), `src/mcp/protocol.ts` (`handleMessage`, `toolArgv`, `MCP_TOOLS`), `src/cli.ts` (`mcp` command).

## 11. Build and inline units

Code-node source is written as TypeScript and inlined into one self-contained `jsCode` string, since
an n8n Code node cannot import. There are two sources: project units under `src/` that target a node
id, and the `code.ts` of a node in an exploded workflow.

```mermaid
flowchart TD
    subgraph SRC["Project units: src/{unit}/"]
        UMETA["metadata.json<br/>target = node id"]
        UCODE["code.ts +<br/>relative helpers"]
    end
    NCODE["exploded workflow node:<br/>nodes/{nodeId}/code.ts"]
    UMETA --> BS["buildSources(project dir)"]
    UCODE --> BS
    BS -->|"no metadata.target"| THROW
    BS -->|"inlineUnit(unit dir)"| V
    NCODE --> FORM{"readEntity: a code line<br/>starting with export?<br/>(codeOnly view)"}
    FORM -->|"yes: module form"| MOD["import the default export<br/>(a function is called),<br/>must be a string"]
    FORM -->|"no: raw Code-node body"| V
    subgraph INLINE["inlineUnit(dir)"]
        V["visit code.ts depth-first,<br/>parseImports per file<br/>on its codeOnly view"]
        V -->|"relative named import"| RD["resolveDep: the path if it<br/>ends in .ts, else path + .ts,<br/>else the path"]
        RD -->|"visit the helper first"| V
        V --> ORD["helpers in<br/>dependency-first order"]
        ORD --> TH["transformHelper per helper:<br/>strip types, reject export default,<br/>drop imports, export keywords<br/>and export lists"]
        TH --> TE["transformEntry: drop imports,<br/>wrap in an async function,<br/>strip types, unwrap<br/>(top-level return allowed)"]
        TE --> JOIN["join helpers + entry"]
    end
    V -->|"bare package specifier,<br/>default or namespace import,<br/>or an import cycle"| THROW["throw: fail loud"]
    RD -->|"not found"| THROW
    JOIN -->|"an import or export left<br/>in the codeOnly view, or the joined<br/>code fails to parse as a function body"| THROW
    JOIN -->|"returned to buildSources"| BOUT["dist/{unit}.js written,<br/>codeByNode[target] = the JS"]
    JOIN -->|"returned to readEntity,<br/>real code only"| PARAM["node parameters.jsCode"]
    MOD -->|"real code only"| PARAM
    BOUT -->|"readEntity, either layout:<br/>codeByNode[nodeId] wins"| PARAM
```

- `codeByNode` reaches `readEntity` (through `buildDocs`) from three places: `computePlan` passes it to
  `planAgainstServer`, so the workflow diff sees a change that lives only in a `src/{unit}`;
  `desiredBundleChecksum` uses it for the staleness check; `applyFromState` uses it for the push. Each
  calls `buildSources` itself, so all three see the same inlined code. Both workflow layouts apply it
  (diagram 7), including the flat one `pull` and `restore` write; `validateAll` does not see it.
- "Real code" means something other than comments and whitespace remains.
- Inside `inlineUnit`, import parsing, the import and export cuts and the leftover check skip comments,
  string and regex literals and template-literal text: `codeOnly` blanks those to spaces (keeping every
  offset and line break), the regexes match on that view, and `cut` removes each match from the real
  text at the same offsets. Import/export-like text inside them is kept byte-for-byte; `${…}`
  expressions count as code. Whether a `/` starts a regex literal is decided by the token before it;
  the rule and the cases it misreads are commented in `src/build/code-only.ts`. A misread can hide a later real import/export from that view, so the joined result is also parsed once as a function body, which rejects one the scanner missed.

**Source:** `src/engine/build.ts` (`buildSources`), `src/layout.ts` (`readEntity`, both layouts), `src/build/inline.ts` (`inlineUnit`, `parseImports`, `cut`, `resolveDep`, `transformHelper`, `transformEntry`), `src/build/code-only.ts` (`codeOnly`), `src/layout.ts` (`readEntity` code.ts branch, `hasRealCode`), `src/engine/state.ts` (`computePlan`, `desiredBundleChecksum`), `src/engine/apply-state.ts` (`applyFromState`), `src/engine/plan.ts` (`planAgainstServer`).

## 12. Prompts

Two DB-only kinds that never reach n8n through the API. `prompts` are extracted from LLM nodes and
versioned on any backend. `promptContents` is a runtime registry that an n8n node reads straight from
Mongo, so it exists only on the mongodb backend.

```mermaid
flowchart TD
    subgraph BT["prompts: build-time, DB only, every backend"]
        WF[("n8n workflows")] -->|"pull: pullPromptsFromNodes,<br/>archived workflows skipped"| EX["extractWorkflowPrompts,<br/>enabled nodes only<br/>agent: options.systemMessage<br/>as system, text as user<br/>chainLlm: messageValues by role,<br/>text as user"]
        EX --> PID["localId reused by provenance:<br/>workflow, node, type, index<br/>(seeded from every version<br/>+ live), else a new UUID"]
        PID --> PLIVE[("prompts live docs<br/>content, type, source")]
        PLIVE -->|"pull export:<br/>writeEntity"| PFILE["n8c/prompts/{localId}/<br/>metadata.json + apply.ts"]
        PFILE -->|"plan: buildDocs, then resolvePromptDocs<br/>(references replaced, forbid checked), vs<br/>getLive checksums"| PACT["create, update or noop<br/>live doc without a file:<br/>orphan, or with<br/>--destroy a delete<br/>(an excluded one: no row)"]
        PACT -->|"apply: no n8n call,<br/>upsertLive or putLive"| PLIVE
        PFILE --> VK["validateAll: prompt keys<br/>unique across prompts/<br/>folders and node<br/>prompt.ts files"]
        NPT["nodes/{nodeId}/prompt.ts<br/>(exploded workflow)"] -->|"readEntity<br/>collects it"| VK
    end
    subgraph RT["promptContents: runtime, mongodb only"]
        CAP["store.capabilities.promptContents<br/>(false on sqlite)"] -->|"ctx.promptContentsEnabled"| SKIPK["plan, apply, pull, list,<br/>restore and drop skip<br/>the kind when false"]
        CFILE["n8c/prompt-contents/{localId}/<br/>apply.ts"] -->|"plan: buildDocs vs getLive<br/>apply: upsertLive"| FLAT["liveStorageDoc spreads<br/>the body to the top level:<br/>key, content or blocks"]
        FLAT --> CCOL[("n8c_prompt_contents<br/>(renameable)")]
        CCOL -->|"pull: getLive rebuilds<br/>the body, putLive,<br/>export: writeEntity"| CFILE
        CCOL -.->|"read at execution time,<br/>outside n8c"| LP["n8n load_prompts node"]
    end
    VK ~~~ CAP
```

- Nothing writes prompt docs back into workflow nodes: a prompt file is versioned and diffed on its own.
- A prompt's text may hold workflow references. The live doc, which n8n reads for a prompt content, gets
  them resolved to this environment's ids (`resolved`); the version keeps the body as written. A prompt
  that names a workflow created in the same apply is written after that workflow's shell (diagram 17).
- A prompt's `source.workflow` only records where it came from. Pull compares it as a `localId`, whether
  the file, the database or an older version holds a token, a bare `localId` or an n8n id, and writes it in
  the form `workflowRefs` asks for. A source that names no workflow of this environment is left as written.
- A node's `prompt.ts` is only validated. `workflow.collectExtra`, which would store it as a live prompt,
  is called only from `applyEntity` in `src/engine/apply.ts`, and no command calls `applyEntity`.

**Source:** `src/engine/pull-prompts.ts` (`pullPromptsFromNodes`), `src/engine/extract-prompts.ts` (`extractWorkflowPrompts`), `src/engine/state.ts` (DB-live diff in `computePlan`, `activeKinds`), `src/engine/apply-state.ts`, `src/engine/validate.ts`, `src/layout.ts` (`readEntity` prompt.ts branch, `writeEntity`), `src/entities/prompt.ts`, `src/entities/prompt-content.ts`, `src/entities/workflow.ts` (`collectExtra`), `src/store/live-doc.ts` (`liveStorageDoc`), `src/store/mongo.ts` (`getLive`, `putLive`, `upsertLive`), `src/context.ts`, `src/cli.ts` (pull groups, `readGenerations`).

## 13. Pull and export

`n8c pull` makes the DB mirror n8n: fetch every kind, commit one generation if anything changed, then
(in the default environment, or with `--force`) rewrite the files. In any other environment it updates that
environment's ids and database and only reports where the files and its n8n differ, because every
environment shares the files.

```mermaid
flowchart TD
    START["n8c pull"] --> CHK["refForm (workflowRefs), readTree (an overlay or<br/>workflow-ids.json that cannot be read stops here),<br/>assertIdListFor, assertDatabaseForEnv"]
    CHK --> WR{"writes = not --no-export, and<br/>the default environment or --force"}
    WR --> Q1{"writes, no -y, and the<br/>n8c root already holds<br/>entity folders?"}
    Q1 -->|"no"| W
    Q1 -->|"yes, stdin<br/>is not a TTY"| E1["error: re-run with -y"]
    Q1 -->|"yes, TTY"| ASK{"Continue? y/N"}
    ASK -->|"anything but<br/>y or yes"| ABORT["pull aborted,<br/>nothing changed"]
    ASK -->|"y or yes"| W
    subgraph P1["Phase 1: fetch every kind, no version written yet"]
        DT["data tables: pullEntity<br/>dataTable.pullFromServer (diagram 20)<br/>putDefinitions + putLive. Refused by n8n:<br/>what is stored stays"] --> W
        W["workflows: pullEntity<br/>workflow.pullFromServer<br/>(listWorkflows with descriptions,<br/>one GET per workflow, diagram 15)<br/>putDefinitions + putLive<br/>(what the overlay excludes keeps<br/>its id and document)<br/>workflowRefs token: toTokens"]
        PR["prompts: pullPromptsFromNodes<br/>putLive (diagram 12)"]
        PC["prompt-contents, mongodb only:<br/>pullEntity, no server:<br/>getLive, then putLive"]
        CR["credentials: pullEntity<br/>credential.pullFromServer<br/>(listCredentials)<br/>putDefinitions + putLive"]
        W --> PR --> PC --> CR
    end
    CR --> MAP["mapCredentialsFromWorkflows<br/>listWorkflows, node credential<br/>refs merged into the<br/>credential definitions<br/>(existing entries keep updatedAt and name)"]
    MAP --> CHG{"Phase 2: isKindChanged for a kind?<br/>member exists and its checksum differs,<br/>or no member and the kind has docs<br/>(an always-empty kind is unchanged)"}
    CHG -->|"some kind"| GEN["commitPullGeneration<br/>(nextVersionId):<br/>createSnapshot + markActive<br/>for every non-empty kind"]
    CHG -->|"no kind"| SAME["nothing changed,<br/>no new generation"]
    GEN --> EXP{"Phase 3:<br/>--no-export?"}
    SAME --> EXP
    EXP -->|"yes"| DBONLY["done, DB only"]
    EXP -->|"no"| WQ{"writes?"}
    WQ -->|"yes"| TYPES["writeTypesFile: creates the<br/>n8c root if missing, writes<br/>n8c/n8c.types.ts,<br/>tsconfig.json when missing<br/>(a failure is reported,<br/>pull goes on)"]
    WQ -->|"no: another environment,<br/>no --force"| NOTE["says no file was changed,<br/>then the same comparison below,<br/>only reporting"]
    TYPES --> EACH
    NOTE --> EACH["planExport for each kind that has docs<br/>(a failure is reported, other kinds go on)"]
    EACH --> EV{"for each pulled entity<br/>(excluded: skipped entirely)"}
    EV -->|"its files give it already"| HOLD["left as they are, byte for byte"]
    EV -->|"no folder"| NEWF["written (default environment or --force),<br/>else reported: on n8n, with no files"]
    EV -->|"files differ"| GUARD{"its source reads env, vars or<br/>process.env, the overlay changes it, or it<br/>cannot be evaluated?"}
    GUARD -->|"yes, and no --force"| KEEP["kept and reported with the<br/>differing fields and the reason"]
    GUARD -->|"no, default environment,<br/>or --force"| INF{"outside the default environment:<br/>any id of this n8n left that<br/>cannot become a token?"}
    INF -->|"yes"| KEEP2["not written: reported,<br/>the ids named"]
    INF -->|"no"| WRITE["rendered: workflows to one apply.ts +<br/>metadata.json with tokens or raw ids<br/>(workflowRefs), credentials, prompts"]
    EV -->|"folder not pulled"| PRUNE["removed in the default environment<br/>unless its source is guarded;<br/>never with another environment,<br/>never an excluded one"]
    WRITE --> SWAP["writeExport: new folders written complete,<br/>swapped in by renames, all or none"]
    PRUNE --> SWAP
    SWAP --> IDL["default environment: n8c/workflow-ids.json<br/>written when it changed"]
```

- A kind whose pulled set is empty is not exported, so its old folders are not pruned.
- What the overlay excludes is never written, removed or reported, also with `--force`: its folder may be the
  only copy of its source. Its definition and live doc are kept when n8n does not list it.
- `assertIdListFor` (`pull.ts`) runs before anything is written. Outside the default environment, with no
  `n8c/workflow-ids.json`, it reads the workflows and prompts that are not excluded; where they name a
  workflow by a raw n8n id (an id field, or a prompt's `source.workflow`), the pull stops and says to run
  `n8c pull` in the default environment first. A project whose files hold tokens only does not need the list.
- Which files "read `env`, `vars` or `process.env`" is found by evaluating them (`readCurrent`), not by
  searching their text. `readCurrent` records reads of `env` and `vars` through getters and of `process.env`
  through a stand-in that only code run within a read sees (`AsyncLocalStorage`). It evaluates in two
  passes. The body pass loads the entity's own file fresh (`?t=`) and its helpers shared, exactly as plan and
  apply do; name, body, overlay and error come from it. In the detection pass, a synchronous
  `module.registerHooks` resolve hook, registered while any read runs, gives every project module (a `file:`
  URL with no `node_modules` segment) the query `n8c-read=<N>` of the pass, and passes it on to what that
  module imports. Each file therefore gets its own instance of every helper, so a read a helper makes at load
  is recorded for every file at any depth, while one file's imports of a helper stay one module. A module's
  tag counts only while its pass lasts. The body pass runs first, so the body sees shared state as a plan
  does. `reads` is the union of both passes. The file counts as reading `process.env`, and is kept, when the
  detection pass throws, when a module loads as CommonJS or through `require()` (cached by path, so it cannot
  be loaded afresh), or when Node has no `module.registerHooks`. Costs: every file is evaluated twice,
  helper top-level code runs per file, and fresh module instances are not freed until the process exits. A
  package in `node_modules` is not loaded afresh, so its load-time reads count only for the first file that
  imports it (known limit).
- `--force` writes what pull otherwise keeps, with tokens outside the default environment, and deletes none.
- Prompt-contents is skipped on sqlite (diagram 12).
- Data tables are pulled first, because a pulled workflow names them by the localIds that gives. A line is
  printed only where there are some, or where the API key may not list them.
- Workflows always export to the flat layout, even when their folder was exploded before; a `src/{unit}`
  still applies to them (diagram 7).

**Source:** `src/cli.ts` (pull handler, `dirHasEntities`, `writeTypesFile`, `printSecretWarnings`, `printKept`), `src/engine/pull.ts` (`pullEntity`, `withExcluded`, `assertIdListFor`, `isKindChanged`, `commitPullGeneration`), `src/engine/pull-prompts.ts`, `src/engine/environment.ts` (`mapCredentialsFromWorkflows`), `src/engine/transfer.ts` (`planExport`, `exportDocs`, `readCurrent`, `writeExport`, `refForm`, `credentialSource`), `src/engine/refs.ts` (`toTokens`), `src/engine/credential-examples.ts` (`CREDENTIAL_DATA_EXAMPLE`, the data hint), `src/engine/materialize.ts` (`materializeWorkflowSource`), `src/engine/secret-scan.ts` (`scanWorkflowSecrets`), `src/layout.ts` (`writeEntity`), `src/engine/types-gen.ts`.

## 14. CLI commands and context

How a command line becomes a call: global flags, the per-command handler, and the context most handlers
build first.

```mermaid
flowchart TB
    BIN["cli.ts runCli<br/>(npm entry, and src/server.ts<br/>in the server binary)"] -->|"first argument is ctl"| CTL["runCtl: ctl's own parser<br/>and exit codes<br/>(diagram 19)"]
    BIN -->|"anything else"| ENTRY["strips --pipe and --debug<br/>from argv, no command: help,<br/>errors: message + exit 1"]
    ENTRY --> PROG["buildProgram<br/>(commander): -e, --allow-shell-env,<br/>--pipe, --debug"]
    PROG --> HOOK["preAction hook<br/>setStyle: TTY, no --pipe,<br/>no NO_COLOR<br/>setDebug: --debug"]
    HOOK --> CMD{"command"}
    CMD --> LOOP["plan, apply, list,<br/>pull, restore, drop<br/>(diagrams 1 to 13)"]
    CMD --> TY["types: writeTypesFile,<br/>credential types from live<br/>docs + listCredentials,<br/>getCredentialSchema per type,<br/>jsonSchemaToTs,<br/>renderTypesFile (also exports<br/>FileContext, EnvOverlay),<br/>renderTsconfig"]
    CMD --> BK["db export, db import:<br/>store.backupDb, then<br/>dumpBackup or restoreBackup<br/>(mongodb only,<br/>other stores throw)"]
    CMD --> INIT["init"]
    CMD --> CE["create: createEntity<br/>scaffolds a folder<br/>(no store, no n8n; reads only<br/>the root from the config)"]
    CMD --> RC["refs convert: convertRefs<br/>(no n8n: the stored definitions<br/>and n8c/workflow-ids.json;<br/>no database yet: stops)"]
    CMD --> MCP["mcp: startMcpServer<br/>cliPath = argv[1]<br/>(diagram 10)"]
    CMD --> CTLX["ctl after an n8c option:<br/>error, exit 2"]
    INIT -->|"unless --db-only"| IP["initProject: n8c.config.json<br/>(with workflowRefs token),<br/>.env.example, .env, .gitignore,<br/>only what is missing"]
    IP -->|"--agents"| AG["renderAgentSection +<br/>upsertAgentsMd: AGENTS.md<br/>section between n8c markers"]
    INIT -->|"unless --project-only"| IDB["readConfig + readEnv,<br/>createStore, initDb:<br/>store.init (mongodb without<br/>MONGO_URI: skipped)"]
    LOOP -->|"handler calls<br/>buildContext first"| CFG
    TY -->|"handler calls<br/>buildContext first"| CFG
    BK -->|"handler calls<br/>buildContext first"| CFG
    RC -->|"handler calls<br/>buildContext first"| CFG
    subgraph CTX["buildContext(cwd, kind, --env)"]
        CFG["readConfig n8c.config.json:<br/>invalid JSON or not an object: error,<br/>a byte-order mark is skipped<br/>env = --env, else defaultEnv,<br/>else default"] --> ENV["readEnv: .env (env default) or .env.{env}<br/>no -e: the shell wins, a missing file is fine<br/>with -e: the file must exist and is the only source,<br/>a shell value that differs or a connection<br/>variable only the shell has is an error<br/>--allow-shell-env: the shell wins, the file may be missing"]
        ENV --> PE["file values copied into process.env<br/>unless the shell set them;<br/>registerConnectionSecrets"]
        PE --> CS["createStore: sqlite (default)<br/>or mongodb (diagram 6)"]
        CFG --> VER["envSettings: n8nVersion and n8nProjectId,<br/>environments.{env} overrides; every entry<br/>is checked, whichever environment runs<br/>(runs unconditionally, even for DB-only commands)"]
        CS --> NC["createN8nClient(version, N8N_BASE,<br/>N8N_API_KEY, n8nProjectId),<br/>only when N8N_BASE is set<br/>(diagram 15)"]
        VER --> NC
        NC --> EC["ctx: env, isDefaultEnv, encrypted,<br/>encryptionKey, n8n, n8nHost, databaseId,<br/>getDefinitions, promptContentsEnabled,<br/>files { env, vars }, shellOnly"]
    end
    NC -->|"each request"| DBG["debugRequest + debugResponse<br/>printed only with --debug,<br/>request bodies redacted,<br/>only error response bodies printed raw,<br/>success: status only"]
```

- `refs convert` only reads the stored n8n ids, so `buildContext` gives `createStore` the `missing` option:
  an SQLite file that holds no n8c database is an error that names `n8c pull` (`n8c -e <env> pull` with
  `-e`), and no empty file is made. No other command passes it. `convertRefs` skips a prompt folder whose
  source workflow the overlay excludes, as `pull` and `restore` do, and lists it as skipped.
- `jsonSchemaToTs` (`n8c types`): a schema with its own `properties` and a top-level `allOf` keeps its
  fields and joins the `allOf` members that have a shape to them. The rules n8n 2.22 adds (an if/then/else
  "`allowedDomains` is required when ...") are not expressed in the type.

**Source:** `src/cli.ts` (`runCli`, `buildProgram`, `isEntryPoint`, `writeTypesFile`, init / types / db / create / refs / mcp handlers), `src/context.ts` (`buildContext`, `readConfig`, `envSettings`), `src/env.ts` (`readEnv`, `readEnvFile`), `src/vars.ts` (`createVars`), `src/engine/refs-convert.ts` (`convertRefs`), `src/store/factory.ts` (`createStore`), `src/engine/init.ts` (`initProject`, `initDb`), `src/engine/agent-context.ts` (`renderAgentSection`, `upsertAgentsMd`), `src/engine/types-gen.ts` (`fetchCredentialTypes`, `jsonSchemaToTs`, `renderTypesFile`, `renderTsconfig`), `src/engine/backup.ts` (`dumpBackup`, `restoreBackup`), `src/engine/generate.ts` (`createEntity`; a credential's `data` from `src/engine/credential-examples.ts`), `src/style.ts`, `src/debug.ts` (`redact`, `debugRequest`, `debugResponse`), `src/n8n/index.ts` (`resolveN8nVersion`, `createN8nClient`), `src/n8n/base.ts` (constructor, `req`), `src/server.ts`.

## 15. n8n API clients (2.x / 3.x)

n8c talks to n8n 2.x and 3.x only. `n8nVersion` in `n8c.config.json` picks the client class; the engine never
branches on version, it calls the same method names on either.

```mermaid
flowchart TD
    CFGV["n8c.config.json n8nVersion<br/>absent or null: 3"] --> RES["resolveN8nVersion"]
    RES -->|"2 or 3 as a string or a number"| OKV["version 2 or 3"]
    RES -->|"anything else, e.g. 1"| ERR(["throws: unsupported n8nVersion,<br/>n8c supports n8n 2 and 3"])
    OKV --> CRE["createN8nClient(version, baseUrl,<br/>apiKey, fetch, projectId)"]
    CRE -->|"version 2"| V2["N8nClientV2"]
    CRE -->|"version 3"| V3["N8nClientV3"]
    V3 -->|"extends"| V2
    V2 -->|"extends"| BASE["N8nClientBase:<br/>req (error.status, bodies per diagram 14,<br/>a 204 reply resolves to undefined),<br/>reqAll cursor pagination,<br/>listWorkflows, getWorkflow, updateWorkflow,<br/>transferWorkflow, transferCredential,<br/>deleteWorkflow, archiveWorkflow,<br/>other credential methods"]
    BASE --> LD{"listWorkflows:<br/>descriptions asked for?<br/>(pull and plan do,<br/>the drift baseline does not)"}
    LD -->|"no"| LDR(["the listed rows"])
    LD -->|"yes"| LDG["each row without a description key:<br/>getWorkflow, 8 at a time,<br/>description copied in"]
    LDG -->|"a GET 404s:<br/>deleted since the list"| LDK(["that row kept as listed"])
    LDG -->|"any other GET error"| LDE(["rejects"])
    V2 --> CW2["createWorkflow and createCredential:<br/>POST (a workflow through sendWorkflow),<br/>then, when n8nProjectId is set and<br/>n8n returned an id: PUT /{kind}/{id}/transfer<br/>(workflow:move / credential:move)"]
    CW2 --> MV{"the move"}
    MV -->|"ok, or 400: the project<br/>already owns it (credentials:<br/>already owning it, a workflow<br/>from 2.3: the same destination<br/>it already belongs to)"| MVOK(["returns the created item"])
    MV -->|"any other error"| MVDEL["DELETE the new item"]
    MVDEL -->|"ok"| MVERR(["throws: kind, id, project, missing scope,<br/>status and cause = the move error;<br/>no mapping recorded, a retry creates one copy"])
    MVDEL -->|"fails too"| MVORP(["throws the same, plus: item left in the<br/>personal project, remove it by hand"])
    V2 --> AW2["activateWorkflow: POST activate<br/>deactivateWorkflow: POST deactivate"]
    V3 --> CW3["createWorkflow and createCredential,<br/>overridden: POST with projectId<br/>in the body when n8nProjectId<br/>is set, no transfer call"]
    V3 --> AW3["activateWorkflow: POST publish<br/>deactivateWorkflow: POST unpublish<br/>(both overridden)"]
    V2 --> LW["listWorkflows, V3 inherits it:<br/>when a row has activeVersionId,<br/>active = activeVersionId is not null"]
    V2 --> ARC["archiveWorkflow, V3 inherits it:<br/>POST archive"]
    ARC -->|"ok, or any error<br/>other than 404 or 405"| ARCR(["resolves, or rethrows<br/>the same error"])
    ARC -->|"405 (n8n 2.0 to 2.14),<br/>or 404"| ARCG["getWorkflow"]
    ARCG -->|"404"| ARCO(["rethrows a 404 (the archive's own,<br/>else the GET's): apply reads<br/>it as already deleted"])
    ARCG -->|"other error"| ARCE(["rethrows the GET error,<br/>so apply fails the row"])
    ARCG -->|"200: no archive endpoint,<br/>n8n before 2.15"| ARCD(["deleteWorkflow: permanent DELETE,<br/>then one warning line"])
    V2 --> UW["updateWorkflow, V3 inherits it:<br/>PUT via base, through sendWorkflow"]
    CW2 -->|"the workflow POST"| SW{"sendWorkflow: body has<br/>a description key?"}
    UW -->|"the PUT"| SW
    SW -->|"no"| SEND["send as is"]
    SW -->|"yes, and this client saw it<br/>refused before for this verb<br/>(create and update are tracked apart)"| SENDN["send without it"]
    SW -->|"yes"| SENDD["send with it"]
    SENDD -->|"400 request/body must NOT<br/>have additional properties<br/>(create: n8n before 2.16 and 2.17 to about 2.41,<br/>update: n8n before 2.16)"| SENDN
    SENDN -->|"ok"| SWW["remember for this verb: later calls<br/>leave it out. Warn, naming<br/>the workflow, unless it was<br/>only the n8c-managed marker.<br/>A refused update: apply records<br/>the description (refusedDescriptions)"]
    SEND --> SWOUT(["n8n's answer goes back to the caller:<br/>create goes on to the move,<br/>update to its response check.<br/>A create that gets no clear answer<br/>(no status, 408, 5xx) fails with<br/>unclear: true, so apply looks it up<br/>instead of sending it again (diagram 18)"])
    SENDD -->|"any other answer"| SWOUT
    SENDN -->|"fails too: some<br/>other key was refused"| SWOUT
    SWW --> SWOUT
    UW --> R{"response"}
    R -->|"ok"| DONE(["updated"])
    R -->|"403 whose body names<br/>workflow:activate or<br/>workflow:publish"| DRAFT(["throws: n8n saved the new version<br/>as a DRAFT, with the recovery steps,<br/>status 403, cause = the original error"])
    R -->|"any other 403,<br/>any other error"| RETH(["rethrows the same<br/>error object"])
```

- `/publish`, `/unpublish` and `projectId` on create only arrived during 2.x (publish and unpublish in 2.33), so
  `N8nClientV2` activates, deactivates and assigns a project through `/activate`, `/deactivate` and `/transfer`
  (workflows and credentials), which every 2.x release serves. `N8nClientV3` overrides `createWorkflow`,
  `createCredential`, `activateWorkflow` and `deactivateWorkflow` for n8n 3.x; the endpoints it uses also exist from 2.33.
- Other features need a later 2.x release than the workflow calls do: credential updates (`PATCH /credentials/{id}`)
  from 2.4.0 and credential listing (`GET /credentials`) from 2.8.0. `projectId` in a credential create body is honored only
  from 2.18.0 (before that n8n puts the credential in the API key's personal project), which is why V2 creates then moves.
- `POST /workflows/{id}/archive` exists only from 2.15.0. Before that it answers 405 "POST method not allowed" (live
  at 2.14.2: the path matches `GET /workflows/{id}/{versionId}`) whether or not the workflow exists; a 404 is treated
  the same way. `N8nClientV2.archiveWorkflow` therefore GETs the workflow after either: if that 404s the workflow is
  gone and a 404 is rethrown (the archive's own when it was one, else the GET's); if it succeeds, the workflow is
  deleted permanently (on those releases `DELETE` is a forced delete) and a warning line is printed; any other GET
  error is rethrown. A failing fallback `DELETE` is rethrown wrapped (with `cause`) and never as a 404, because apply
  reads a 404 as "already deleted" and the GET just proved the workflow exists.
- Workflow descriptions depend on the n8n version. n8n before 2.16 refuses the key in any form (text, `""` or
  `null`) on create and on update, with 400 "request/body must NOT have additional properties" (live at
  2.14.2); 2.16 takes it on both; 2.17 to about 2.41 refuse it when creating and take it when updating; later
  ones take it on both. n8c sends one for every workflow built from a `nodes/` folder (the `[n8c-managed]`
  marker). `sendWorkflow` (V2's create, and the update V3 inherits) sends such a body again without it and
  has the client leave it out of every later call **of that verb**, so a refused create does not stop an
  update from carrying it. The new workflow's shell has no description, and its content update carries it.
  Dropping only the marker is silent; a description with real text gets a warning naming the workflow. When
  an update was refused, apply records that exact description for that workflow and environment
  (`refusedDescriptions` in the definitions), and plan leaves it out of the desired body until it is edited;
  after an n8n upgrade it is still not sent until it is edited or something else in the workflow changes. If
  the retry fails as well, its error propagates. n8n 3.x and 2.33+, which `N8nClientV3`'s create targets, all
  accept a description.
- `settings.timeSavedMode` goes the same way in `sendWorkflow`. n8n before 2.33 refuses the key with 400
  "request/body/settings must NOT have additional properties", which does not name it; later versions word
  an unknown settings key as "Unrecognized key(s) in object: 'x'" or "Unrecognized key: "x"", and count only
  when they name `timeSavedMode`. The body is sent again without the key, and one flag
  (`timeSavedModeRefused`) has every later call leave it out. Dropping `fixed` needs no warning from the
  client. Apply records the refused value where a plan would list it again (`markSetting`,
  `refusedSettings`), and warns itself when the files say `fixed` and n8n stores another value: an editor
  before 2.33 could write the setting that the API refuses.
- n8n 2.47+ can limit API calls per key and answers 429 before it does anything, so `send` repeats reads
  and writes alike. It waits as long as `Retry-After` says (seconds or an HTTP date), else until
  `X-RateLimit-Reset`, else 10 seconds, each wait kept between 1 second and 2 minutes, and gives up after 5
  waits for one request. Requests that run at the same time share one wait (`pause`), with one line on
  stderr. The wait and the clock can be handed in (`ClientOptions`), which the tests do.
- Tags have endpoints of their own, the same from n8n 2.0 on: `listTags`, `createTag` and `setWorkflowTags`
  (`PUT /workflows/{id}/tags`, which replaces the list). A workflow body with `tags` is refused. n8n answers
  409 "Tag already exists" to every name it cannot create, also one that is empty or longer than 24
  characters, so `tagProblems` checks the names before anything is sent. An archived workflow takes tags;
  n8c leaves it as it is, as for every other difference.
- `publicationStatus` reads `GET /workflows/{id}/publication-status` (n8n 3.7+). It returns nothing when
  this n8n does not report: before 3.7 the path belongs to `GET /workflows/{id}/{versionId}`, which answers
  404 "Version not found", and from 3.7 on n8n answers 404 where it starts triggers before it answers a
  publish. A 403 returns nothing too and is kept in `statusRefused`. Either is asked once per client. A 404
  that says the workflow does not exist is an error. `serverVersion` reads the `x-n8n-version` line of
  `/api/v1/openapi.yml` (from 2.49 on), without the API key, and only the start of that file.
- A create that n8n may have carried out (no HTTP status, 408 or a 5xx) is marked `unclear` on the error, and a
  failed move of a new item says with `removed` whether the item was deleted again; apply reads both
  (`noClearAnswer`, diagram 18). With `n8nProjectId` set, `createsElsewhere` is true on V2: a new item is first
  made in the key's own project, so `placeWorkflow` and `placeCredential` finish a move that stopped.
- n8n's workflow list never includes `description` (live at 2.14.2, 2.48.6 and 3.3.0); `GET /workflows/{id}` does,
  as `null` when there is none. `listWorkflows({ descriptions: true })` completes the rows from that GET, 8 at a
  time; `readServerFacts` needs only `updatedAt` and `active`, so it lists without them.
- A failed move rolls the create back (`createThenMove`): the new item is deleted, and the error names the kind, the
  created id and the project, keeping the transfer's `status` and `cause`. On a 403 it says the key most likely lacks
  the scope (`workflow:move` / `credential:move`); on any other status (say 400 for a project that does not exist)
  it says to check that the project exists and the key can access it. Rolling back keeps a retried `apply` from creating a second copy; recording the mapping
  instead would make the retry update an item stuck in the wrong project. If the delete fails as well, the error says
  the item was left in the key's personal project and must be removed by hand. A 400 saying the item is already in
  the project is success: "already owning it" for a credential, and from n8n 2.3 "the same destination it already
  belongs to" for a workflow (live at 2.48.6).
- n8n answers the transfer with 204 and no body, so `req` returns `undefined` for a 204 instead of parsing it.
- A PUT on a published workflow makes n8n re-publish it. When n8n refuses that publish with a 403 whose body names
  `workflow:activate` or `workflow:publish`, it still keeps the new version as a draft, so the error says that and
  how to recover: grant the permission and re-run `n8c apply` on the same saved plan (a fresh `n8c plan` compares
  against the saved draft and shows no change), or, to deploy without publishing, unpublish the workflow in n8n first and set `active: false` in its file (apply pushes the body before it changes
  the active state, so a still-published workflow re-publishes on the PUT and hits the same 403), then run
  `n8c pull` to record the version n8n already saved (a fresh plan is a no-op there). Any other 403 (for
  example a key without `workflow:update`, where nothing was saved) passes through unchanged.
- `listWorkflows` leaves a row untouched when it carries no `activeVersionId` field.

**Source:** `src/n8n/index.ts` (`resolveN8nVersion`, `createN8nClient`), `src/n8n/base.ts` (`N8nClientBase`: `req`, `rawMessage`, `listWorkflows`, `fillDescriptions`, `getWorkflow`, `transferWorkflow`, `transferCredential`), `src/n8n/v2.ts` (`N8nClientV2`, `createThenMove`, `placeWorkflow`, `sendWorkflow`, `archiveWorkflow`), `src/n8n/v3.ts` (`N8nClientV3`), `src/context.ts` (`buildContext`), `src/engine/init.ts` (`DEFAULT_CONFIG`).

## 16. From a file to what n8n receives

For each environment, in this order. Steps 1 to 3 give the body that `buildDocs` returns and whose
checksum is taken; steps 4 and 5 happen when a body is compared with n8n and when it is pushed, because
they depend on the environment's ids.

```mermaid
flowchart TD
    F["files of one entity: apply.ts, code.ts,<br/>credentials.ts, prompt.ts, connection.ts"] --> EX{"overlay exclude<br/>lists its localId?"}
    EX -->|"yes"| OUT(["left out of the tree: not read, compared,<br/>pushed, written or deleted by n8c"])
    EX -->|"no"| EV["1. evaluate: readEntity imports each file and, for a<br/>function, calls it with { env, vars }.<br/>vars read the environment's env file;<br/>a missing variable stops the plan here"]
    UN["src/{unit}: buildSources"] -->|"2. codeByNode replaces the<br/>target node's jsCode"| UC["2. put in the built unit code"]
    EV --> UC
    UC --> AO["3. applyOverlay: node patches (parameters merged,<br/>credentials bound by type), settings merged,<br/>active, credential name and data, then replace.<br/>Fields whose value is undefined are dropped"]
    OV["n8c.overlay.{env}.ts: loadOverlay<br/>shape checked, evaluated with { env, vars }"] --> AO
    AO --> BD["buildDocs: the body and its checksum<br/>(unchanged when n8n assigns an id)"]
    BD --> CK["validateAll: checkOverlay (patches that point at nothing,<br/>replace keys that matched nothing, exclude and localIds)<br/>and checkTriggers (signIn, inactive, open),<br/>every problem listed at once"]
    BD --> RR["4. resolveRefs, by prepareWorkflow for a workflow,<br/>resolvePromptDocs for a prompt: tokens and listed ids<br/>become this environment's ids; a reference with no id<br/>here, a malformed token, an unlisted id or an id left<br/>behind is a problem"]
    IDS["n8c/workflow-ids.json<br/>and the environment's<br/>own definitions"] --> RR
    RR --> FB{"5. findForbidden: overlay forbid in the<br/>body (keys and values, escapes undone),<br/>and in the host of N8N_BASE"}
    FB -->|"a hit"| FAIL(["plan fails: every hit with its path;<br/>for the host before any request to it"])
    FB -->|"none"| CMP["6. plan: compared with n8n (diagram 2)<br/>apply: sent (diagram 17)"]
    CK --> CMP
```

- The overlay's own values and every value read through `vars` are registered as secrets, so a message that
  names a key or a path hides what a variable gave.
- A prompt or prompt content has no n8n side: its references are resolved and `forbid` is checked before the
  live doc is written, and the plan compares the resolved body with the stored live doc. Versions keep the
  unresolved body.
- `desiredBundleChecksum`, which `apply` compares with the plan's, counts what the overlay excludes, so an
  entity that becomes excluded makes a saved plan stale. `forbid` is not part of any body, so a change to
  it does not; `apply` checks the host against the current `forbid` itself (diagram 3).

**Source:** `src/engine/apply.ts` (`readTree`, `buildDocs`, `refOptionsFor`, `refLines`, `forbiddenLines`, `hostLines`), `src/layout.ts` (`readEntity`), `src/vars.ts` (`createVars`), `src/overlay.ts` (`loadOverlay`, `applyOverlay`, `checkOverlay`, `checkTriggers`, `findForbidden`), `src/engine/refs.ts` (`resolveRefs`), `src/entities/workflow.ts` (`prepareWorkflow`, `preparePush`), `src/engine/state.ts` (`resolvePromptDocs`, `desiredBundleChecksum`), `src/engine/validate.ts` (`validateAll`, `overlayProblems`), `src/engine/build.ts` (`buildSources`).

## 17. Apply: the order of work

n8n has rules the order must respect: a workflow it publishes may only call workflows that are published, an
update re-publishes a published workflow, and an error workflow must be published before another workflow
may name it. So `carryOut` sends in this order.

```mermaid
flowchart TD
    C1["1. credentials: create or update<br/>(sendCredential; a new one through ApplyRun.create)<br/>its id is saved as soon as n8n returns it"] --> DT
    DT["data tables: created, renamed, extended<br/>(sendTable, diagram 20)"] --> P1
    P1["2. prompts and prompt contents that name no<br/>workflow created in this apply: upsertLive,<br/>or removed; their deletes too"] --> SH
    SH["3. createShells: each new workflow is made as an<br/>unpublished shell: name, no nodes, its staticData.<br/>No description: n8n 2.17 to about 2.41 refuse one here.<br/>Its id is saved at once"] --> P2
    P2["4. prompts that name a workflow created in this apply:<br/>resolved with the new ids, then written"] --> S1
    S1["5. send every workflow n8n does not run: its content,<br/>with an errorWorkflow held back until that workflow is<br/>published, and the call that closes a circle disabled"] --> S2
    S2["6. in publish order, called workflows first<br/>(publishOrder): a workflow n8n runs is updated,<br/>a new one is activated (published) if it has an<br/>enabled trigger other than the manual one"] --> CMP
    CMP["complete(): a workflow sent in part is sent again<br/>as soon as everything it waited for is published:<br/>the disabled call of a circle, the held back errorWorkflow.<br/>Run after every workflow of step 6"] --> S3
    S3["7. workflows that are to be inactive: deactivate<br/>(unpublish), then send their content"] --> TG
    TG["workflows whose tags alone change: setWorkflowTags.<br/>Any other workflow gets its tags right after its last<br/>content or publish in steps 5 to 7 (finish)"] --> D1
    D1["8. workflow deletes: unpublish, then archive<br/>(n8n 2.15 and later) or delete for good"] --> D2
    D2["9. credential deletes"] --> REL
    REL["10. one release: every kind snapshotted under one<br/>versionId, written once, at the end"]
    S2 -.->|"a workflow whose own update failed,<br/>or whatever it refers to"| NP["not published, because workflow X failed:<br/>it is neither published nor updated while live.<br/>Unrelated workflows go on. The row fails, exit code 1"]
    S2 -.->|"stopped between the two versions<br/>of a circle's workflow"| FIN["the next apply finishes it: it is live with a call<br/>disabled, and the message says so"]
    S2 -.->|"n8n 2.49 and 3.x publish in the background:<br/>an errorWorkflow set at once<br/>is refused for a moment"| PAT["repeated a few times with pauses<br/>(ApplyRun.patiently) before it counts as failed"]
    D1 -.->|"a delete is refused for a moment<br/>after an unpublish"| PAT
    S2 -.->|"after every publish and every update<br/>of a workflow n8n runs"| CNF["confirmStarted: reads n8n's report on the version<br/>just sent until it runs, with pauses of 250, 500,<br/>1000, 2000, then 2000 ms, for at most 120 s"]
    CMP -.->|"an update of a workflow n8n runs"| CNF
    CNF -.->|"failed, partial, not_published"| NS["the row fails with n8n's reason and the names of<br/>the triggers; remembered as failed (unstartedWorkflows)"]
    CNF -.->|"no result in time, a report that cannot be read,<br/>or a report on another version"| UNC["the row fails; remembered as unclear:<br/>nothing is unpublished or deleted while it fails"]
    CNF -.->|"this n8n does not report"| UNK["the row is done; onUnconfirmed hands it to the CLI,<br/>which names it in one line where n8n 2.40 to 3.6<br/>states its version"]
```

- A new workflow is never published as a shell. A workflow that calls itself is no circle (n8n allows it), but
  still needs its own id, so it goes through the shell too.
- A circle of new workflows is sent with its closing call disabled, published, and sent again with the final
  content once every member of the circle is published. A workflow n8n already runs never needs this.
- `staticData` is sent only for a workflow this plan created and that never ran; n8n's runtime state of a live
  workflow is never sent back.
- Tags (`Tags` in `apply-tags.ts`) are found by name in one list per apply, and made when n8n has none of that
  name; a 409 on a create reads the list once more, because someone else may have made it. A 403, or a 404 on
  the list, is asked once and told on every row that needs it; a key that may only not create tags still sets
  those that exist. A workflow whose tags could not be set is deployed all the same, and what calls it goes
  on: its row fails only at the end, and the release holds what was sent, with the tags n8n has
  (`ApplyRun.sent`). No tag is ever renamed
  or deleted.
- Which references block publishing comes from the plan: `refs.blocksPublish` of each row records the
  workflows an enabled Execute Workflow node calls by fixed id; `refs.errorWorkflow` the one
  `settings.errorWorkflow` names. No body or value is stored.
- A workflow whose update failed, and that is live, is still named by what it calls: n8c does not unpublish or
  delete a workflow such a workflow still uses (`stillNamedBy`).
- n8n 2.40+ answers a publish, and an update of a published workflow, before it has started the triggers,
  and lists the workflow as published whatever happens. `confirmStarted` waits for n8n's report on the
  version n8n named in its answer: `published` counts only with that version as `liveVersionId`, `failed`
  and `partial` only for that `versionId`. What calls the workflow is sent after it is confirmed.
- A start that is not confirmed is remembered in the definitions (`unstartedWorkflows`, `markStart`) and
  forgotten once one is confirmed, or the workflow is unpublished. Plan goes by it (diagram 2).
  `unclear` means that n8n did not say which version runs: its copy is then no guide to what the running
  version names, so while such a workflow's row fails, `stillNamedBy` holds back every unpublish and delete.
  Because the record is in the database, this also holds in a later run.
- A workflow that the plan saw running, that the files want active, and that n8n lists as unpublished when
  the plan is applied again, is published again (`stopped` in `readWorkflows`): n8n unpublishes a workflow
  whose start it gives up on, and before 2.40 one whose update it refuses.

**Source:** `src/engine/apply-state.ts` (`carryOut`, `sendCredential`), `src/engine/apply-workflows.ts` (`readWorkflows`, `createShells`, `sendWorkflows`, `orderOf`, `deleteWorkflows`, `stillNamedBy`, `markDescription`, `markSetting`, `markStart`), `src/engine/apply-tags.ts` (`Tags`), `src/engine/apply-run.ts` (`ApplyRun`: `create`, `call`, `change`, `patiently`, `confirmStarted`, `done`, `removed`), `src/cli.ts` (`unconfirmedWarning`), `src/engine/publish-order.ts` (`publishOrder`), `src/entities/workflow.ts` (`preparePush`), `src/engine/state.ts` (`resolvePromptDocs`), `src/engine/plan.ts` (`refsOf`).

## 18. Resuming an apply

Progress is saved so that an apply that stops anywhere can be run again on the same plan without making
anything twice. The state file is replaced in one step (a temporary file, renamed), and `onProgress` is
called before every call that changes n8n and after every row.

```mermaid
flowchart TD
    A["n8c apply again, same saved plan"] --> M{"planMisfit"}
    M -->|"another environment, n8n host, database,<br/>no target, or applied completely"| X1(["refused: run n8c plan again"])
    M -->|"a plan that stopped halfway fits"| R["applyFromState: rows with appliedAt are skipped;<br/>a release with a versionId is finished first,<br/>under that id, skipping kinds that have it"]
    R --> ROW["each pending row"]
    ROW --> ST{"row.startedAt set?<br/>(a call went out, and its<br/>answer did not say what n8n did)"}
    ST -->|"no"| SEND["ApplyRun.call: set startedAt,<br/>save the state, send"]
    ST -->|"yes: a create"| LK["lookUp: list n8n and keep what has this name<br/>(and, for a credential, type), is not in<br/>state.known, belongs to no mapping and, for a<br/>workflow, is not published or archived"]
    LK --> ONE{"how many?"}
    ONE -->|"exactly one"| USE["keep it: its id is saved, no second create"]
    ONE -->|"none"| SEND
    ONE -->|"several, or any when the plan has<br/>no known list"| STOP["the row fails: look at them on n8n,<br/>delete what does not belong, apply again"]
    LK -->|"n8n cannot be asked"| NOASK["the row fails; startedAt stays,<br/>so the next apply looks again"]
    SEND --> ANS{"answer"}
    ANS -->|"clear (ok, or a refusal)"| CLR["startedAt cleared, id saved at once,<br/>row done: appliedAt stamped, state saved"]
    ANS -->|"no clear answer: no status,<br/>408 or 5xx"| LK2["look it up in the same run"]
    LK2 -->|"found"| USE
    LK2 -->|"none listed"| MSG["fails: look for it on n8n, then run n8c apply again"]
    LK2 -->|"the lookup failed too"| MSG2["fails: n8n may have made it already:<br/>the next n8c apply looks for it first"]
    NEWP["n8c plan again after a stop"] -.->|"unanswered(): the new plan's create rows<br/>take startedAt over, and state.known keeps<br/>the ids that were there before"| ST
```

- A recorded n8n id that n8n no longer has is made again (a credential's update answering 404 for a `create`
  row; a workflow's GET answering 404): nothing may name the old id any more.
- A progress callback that throws stops the apply with `apply stopped, because its progress could not be
  saved`: without a saved state, a create that n8n carried out could not be recognised.
- Rows that failed are reported with masked text in `state.applied.failed`; the next run redoes only them
  and what was never reached.

**Source:** `src/engine/apply-run.ts` (`ApplyRun`: `create`, `lookUp`, `call`, `save`, `saveId`), `src/engine/apply-state.ts` (`applyFromState`, `writeRelease`), `src/engine/state.ts` (`planMisfit`, `writeState`, `unanswered`, `State.known`, `Resource.startedAt`), `src/n8n/v2.ts` (`unclear`, `createThenMove`).

## 19. `n8c ctl`: the server tool

`n8c ctl` is the root tool for the host n8n runs on ([docs/ctl/README.md](ctl/README.md)). It lives in
`src/ctl/` and shares nothing with the rest of n8c but the version: `runCli` (`src/cli.ts`) hands every
argument after `ctl` to `runCtl` (`src/ctl/main.ts`) before commander parses, and `ctl` keeps its own
parser, messages and exit codes (0, 1, 2). The server binary starts from `src/server.ts`, which
`npm run build:server` compiles with `deno compile`.

**Layout.**

- `src/ctl/main.ts`: the usage text, `parseCommandLine`, the checks of each command's options, the
  refusal on Node.js (`SERVER_BINARY_ONLY`), and `mutating`, the flow every command that changes the
  host shares: a dry run, or the lock, the plan and the question, the run log, the run.
- `src/ctl/commands/`: one file per command. `install` runs steps; `backup`, `restore`, `upgrade`,
  `rollback`, `adopt` and `export` run actions; `status` and `discover` only read. `adopt-preflight.ts`
  holds what `adopt` reads and refuses before it changes anything, and the part of it that `export` shares.
  `adopt-qdrant.ts` and `adopt-qdrant-preflight.ts` are the same pair for a qdrant, and `adopt-common.ts`
  has what both use.
- `src/ctl/core/`, what every command uses:
  - `Runner` (`runner.ts`): every command, file, folder and HTTP request goes through it. Modules never
    touch the system themselves.
  - `RealRunner`: `node:child_process` and `node:fs`. Every command runs from `/`; with `detached`, each
    child has a session of its own; a timed-out child gets SIGTERM, then SIGKILL.
  - `FakeRunner`: files, folders and commands in memory; the unit tests run against it only.
  - `LoggingRunner`: wraps a Runner and writes every command line, exit code and file change to the run
    log; never stdin, environment values or file contents.
  - The lock (`lock.ts`): an exclusive `flock` on `/run/n8nctl.lock`, taken through util-linux's
    `flock` on a shared descriptor, since Node.js has none of its own.
  - State (`state.ts`): `/var/lib/n8nctl/state.json`, the components and folders `n8c ctl` created, the
    last upgrade, and an adoption of n8n and one of qdrant. `pending.ts` keeps the restarts a run still owes a service, and the
    record of an unfinished restore or rollback (`unfinished.ts`) and of an unfinished adopt
    (`adoption.ts`).
  - `systemd.ts` writes unit files and reloads systemd, also for one it has not read; `disk.ts` has free
    space, sha256 and the flush to disk.
  - Steps (`step.ts`): `check()` says whether a step is done, `apply()` makes it so, and `runSteps`
    checks again after each apply. Idempotent: what install uses.
  - Actions (`action.ts`): run once each, in order, with the shell lines that undo them. `runActions`
    stops at the first failure, or between two actions when `RunGuard` (`interrupt.ts`) caught a signal.
  - `config.ts` (YAML 1.2 through `yaml`, checked by a `zod` schema), `secrets.ts`, `extra-env.ts`
    (the rules for `n8n.env` and `n8nEnv`: names, values, what looks like a secret), `log.ts`,
    `config-edit.ts` (the one `version:` line that upgrade and rollback change), `host-probe.ts` and
    `nginx-conf.ts` (what discover reads).
- `src/ctl/modules/`: one file per component, each with its install steps and its status checks:
  `system` (swap, Node.js), `postgres`, `n8n`, `qdrant`, `qdrant-web-ui`, `nginx`, `backup` (the timer,
  the manifest, retention), and the backup halves `n8n-backup` and `qdrant-backup`.
- `src/ctl/templates/`: the files install writes, as plain functions from typed values to text (units,
  env files, the nginx server block, the qdrant config), and the config that discover writes.

**Install steps.** `installSteps` lists every step in this order. `runSteps` calls each step's
`check()`: a step that is done is skipped, one that is needed is applied and checked again. So a second
run applies nothing.

```mermaid
flowchart TD
    PRE["preflight: Ubuntu 22.04 or 24.04, root, certificates,<br/>the SMTP password, no encryption key that<br/>systemd would change, nothing foreign (ports, Postgres,<br/>n8n, qdrant, nginx, another Node.js major or n8n version),<br/>the backup folder. Reads only"] -->|"a problem"| STOP(["exit 1, nothing changed"])
    PRE -->|"none"| SYS["system: swap file (unless swapSize is 0),<br/>Node.js from NodeSource"]
    SYS --> PG["postgres: packages, running, role, database,<br/>schema public, pg_hba, login test"]
    PG --> N8N["n8n: user, folders, package (npm install -g),<br/>encryption key, env file, unit, service, readiness"]
    N8N --> QD["qdrant, only with the qdrant block: binary, user, folders,<br/>API key, env file, web ui files, config, unit, service,<br/>readiness, web ui served (web ui: only with qdrant.webUi)"]
    QD --> NG["nginx, only with the nginx block: install nginx,<br/>default site off, vhost n8n, nginx running"]
    NG --> BK["backup: timer units, backup directory, backup timer<br/>enabled; without backup.schedule the directory only,<br/>and the timer of an earlier config is removed"]
    BK --> ST["status report"]
```

**Backup.** The same actions run in `backup` and, with n8n stopped first, in `upgrade`.

```mermaid
flowchart TD
    PRE["preflight: root, n8n is n8c's, backup folder<br/>root:root 700, Postgres answers, and qdrant<br/>with the qdrant block, free disk for every<br/>part plus 256 MB"] -->|"a problem"| STOP(["exit 1, nothing written"])
    PRE --> F["backup folder &lt;UTC time&gt;_&lt;n8n version&gt;:<br/>root:root 700, manifest.json written as incomplete"]
    F --> D["postgres: db.dump (pg_dump -Fc as the n8n role,<br/>read back with pg_restore -l)"]
    D --> T["n8n files: etc-n8n.tar.gz, var-lib-n8n.tar.gz"]
    T --> Q["qdrant, only with the qdrant block:<br/>qdrant.snapshot through the API,<br/>checked against qdrant's sha256"]
    Q --> M["manifest: size and sha256 of each file; flush<br/>them to disk; complete"]
    M --> P["retention, only with backup.keep: keep the newest backup.keep complete backups<br/>and the last upgrade's backup; prune the rest<br/>and every incomplete one (only folders<br/>named exactly like a backup)"]
    F & D & T & Q -->|"a failure"| INC(["exit 1: the backup stays incomplete; the next<br/>good backup prunes it, with backup.keep"])
```

**Upgrade, and rollback.** Neither is undone by itself: a failure after the package changed prints the
`rollback` command, and the operator decides.

```mermaid
flowchart TD
    UP["upgrade VERSION: preflight (n8c's n8n, the config's version,<br/>newer, same major or --allow-major, in the registry,<br/>same Node.js major, install would change nothing,<br/>a backup can run, disk, the config line can be edited)"] --> S1["n8n: stop"]
    S1 --> B["the backup actions (n8nRunning: false)"]
    B --> REC["state: upgrade from -> to, backup &lt;name&gt;"]
    REC --> NODE["Node.js: newest of the same major,<br/>only when the new n8n needs it"]
    NODE --> NPM["n8n: npm install -g n8n@VERSION (3 tries)"]
    NPM --> CFG["config: n8n.version VERSION"]
    CFG --> RUN["n8n: start and wait, up to 30 minutes"]
    RUN --> OK(["upgrade complete, status report"])
    S1 & B & REC -->|"a failure"| SAME(["nothing was changed; n8n started again"])
    NODE & NPM -->|"a failure, package unchanged"| SAME2(["n8n unchanged; the backup stays; n8n started again"])
    NPM & CFG & RUN -->|"a failure after the package changed"| TELL(["what changed, and: run sudo n8c ctl rollback"])
    TELL --> RB["rollback [BACKUP]: by default the backup<br/>recorded in the state file"]
    RB --> R1["n8n: stop and keep from starting; npm install the backup's n8n version<br/>and write it into the config, when they differ"]
    R1 --> R2["the restore actions: database, /etc/n8n,<br/>/var/lib/n8n, qdrant, the role's password"]
    R2 --> R3["n8n: start and wait"]
    R3 --> RBOK(["rollback complete; kept lines; status report"])
```

- `upgrade`, `restore` and `rollback` hold a `RunGuard` from before the lock to the end: SIGHUP is
  ignored, and SIGINT or SIGTERM stops the run before the next action, with the report of a failure.
- `restore` and `rollback` keep n8n from starting from its stop until right before its start: a marker
  in `/var/lib/n8nctl/pending/` and a drop-in of `n8n.service` that asserts its absence. A run that
  ends well or changed nothing removes both. After a run that was cut off or failed half-way the marker
  stays: `mutating` then runs no command, dry runs included, and prints how to put the host back.
  `status` fails with `unfinished restore`.
- An n8n still migrating when the wait ends is reported as such, and the state stays `running`.

**Adopt.** `adopt` takes over an n8n that was installed by hand, and its Postgres on the same host
([docs/ctl/adopt.md](ctl/adopt.md)). The data stays where it is; what changes is how n8n is run, and
the last actions are install's own steps. Everything before the stop leaves the old n8n running.

```mermaid
flowchart TD
    PRE["preflight (adopt-preflight.ts): root, the unit that runs n8n,<br/>n8n from npm in the config's version, its Postgres (Ubuntu<br/>packages, this host, port 5432), role and database, the settings<br/>that are carried, changed or lost, disk for the dump and the copy"] -->|"a problem"| STOP(["exit 1: every problem; nothing changed"])
    PRE --> PLAN["the plan and the question (--dry-run ends here)"]
    PLAN --> SAFE["safety copy backup.directory/adopt-&lt;UTC time&gt;, root 700:<br/>db.dump, the unit file and drop-ins, the unit's settings files"]
    SAFE --> MARK["mark: /var/lib/n8nctl/pending/adopt"]
    MARK --> CARRY["encryption key and database password to /etc/n8n;<br/>swap, Node.js, postgresql-contrib, the n8n package"]
    CARRY --> STOPU["stop and disable the old unit"]
    STOPU --> FILES["n8n user and folders; copy the old .n8n to<br/>/var/lib/n8n/.n8n; home of an existing user n8n"]
    FILES --> REC["state: n8n and postgres"]
    REC --> INST["install: every step that is not done yet"]
    INST --> FIN["n8n.service runs n8n: state gets the adoption, the mark goes"]
    FIN --> OK(["adopt complete: what was left, and how to go back"])
    SAFE & MARK & CARRY -->|"a failure"| SAME(["the old n8n runs as before; exit 1"])
    STOPU & FILES & REC & INST & FIN -->|"a failure"| BACK["the way back: what is missing of the old unit's settings files back;<br/>n8c ctl's n8n stopped; the old unit and the user's home back;<br/>the copy of the files set aside; the old n8n started"]
    BACK --> OLD(["the old n8n runs again; exit 1"])
    BACK -->|"something is left undone"| LEFT(["the old n8n runs; the lines 'not done' say what is left;<br/>the mark stays; exit 1"])
    BACK -->|"a failure"| HAND(["the lines to run by hand; the mark stays"])
```

- `adopt --undo` runs the same way back for an adoption that finished or was cut off. When the old n8n
  of a finished adoption does not come up, it puts `n8c ctl`'s n8n back.
- The mark decides what the next run may do. While it is there, `mutating` runs only `adopt` and
  `adopt --undo`, and `status` fails with `unfinished adopt`.

| The host | `adopt` | `adopt --undo` |
|---|---|---|
| A take-over that was cut off | runs the stage it was in again: what is done is skipped, and n8n's files may be copied again | the way back |
| An undo of a finished adoption that was cut off | stays with `n8c ctl`'s n8n: stops the old unit, starts `n8n.service`; copies nothing | tries the old n8n again |
| An undo of an unfinished adoption that was cut off | takes the host over again, with a new copy of the old `.n8n` | the way back again |

- The undo of a finished adoption writes its mark before it stops anything, and refuses when it cannot.
  The mark goes last, after the state file, in both directions.
- From the stop of an n8n to the start of one, `adopt` holds a `RunGuard` and ignores SIGINT and
  SIGTERM too, and every program it calls has a time limit. The old unit's stop and start get theirs
  from the unit's own `TimeoutStopSec=` and `TimeoutStartSec=`.
- Whether the copy in `/var/lib/n8n/.n8n` may be used is read from the host, not from the mark: for an
  adoption that has not finished, only when `n8c ctl`'s unit is in place and enabled and the old unit is
  neither running nor enabled. Otherwise the old folder is copied again, and always after an undo that
  had begun.
- `adopt` never records a Node.js or nginx that was there before: install takes any Node.js of the right
  major, and an nginx is refused by install's own rule when the config has its block.
  What install's steps install themselves during the take-over, they record as always.

**Adopt a qdrant.** With the `qdrant` block in the config and a qdrant on the host that n8c did not install,
`adopt` takes that over too ([docs/ctl/adopt.md](ctl/adopt.md), section 8). It is a run of its own, with its
own mark and record, after n8n's; on a host whose n8n is `n8c ctl`'s already it runs alone. The two never
share a way back: a qdrant that cannot be taken over costs n8n nothing.

```mermaid
flowchart TD
    Q{"the qdrant block, a qdrant runs,<br/>and the state has no qdrant?"} -->|"no"| N8N["n8n's run alone, or nothing to adopt"]
    Q -->|"yes, n8n is by hand too"| BOTH["both preflights; then n8n's run, without the qdrant block"]
    Q -->|"yes, n8n is n8c ctl's"| PRE
    BOTH --> PRE["preflight (adopt-qdrant-preflight.ts): the unit, the settings, the address<br/>and ports, the version, the key tried on the running qdrant, free places, disk"]
    PRE -->|"a problem"| STOP(["exit 1: every problem"])
    PRE --> SAFE["safety copy backup.directory/adopt-qdrant-&lt;UTC time&gt;: the unit's files;<br/>mark: /var/lib/n8nctl/pending/adopt-qdrant"]
    SAFE --> READY["the program, the user, the folders, the API key"]
    READY --> STOPQ["stop and disable the old unit"]
    STOPQ --> SNAP["n8nctl-qdrant-source: the old qdrant on private ports;<br/>a full snapshot into the safety copy"]
    SNAP --> LOAD["n8nctl-qdrant-restore loads it into /var/lib/qdrant/storage"]
    LOAD --> INST["install's qdrant steps: qdrant.service on the old ports"]
    INST --> FIN(["state gets qdrant and its adoption, the mark goes"])
    SAFE & READY -->|"a failure"| SAME(["the old qdrant runs as before; exit 1"])
    STOPQ & SNAP & LOAD & INST -->|"a failure"| BACK["the way back: n8c ctl's qdrant stopped and disabled,<br/>the old unit enabled and started"]
    BACK --> OLD(["the old qdrant runs again on its own storage; exit 1"])
    BACK -->|"a failure"| HAND(["the lines to run by hand; the mark stays"])
```

- The snapshot is taken after the stop, through a transient unit that runs the old program with the old
  unit's settings and two other ports. One that is taken while clients write would lose what they write
  between it and the stop. The loader has private ports too, so that half a load never holds a client's data.
- `loaded` in the mark says that the storage holds the old qdrant's data as of its stop. A run that goes on
  loads again when the old unit runs, or after an undo that had begun. `loading` tells half a load, which is
  removed, from data that clients stored, which is set aside as `storage.before-adopt-<UTC time>`.
- `adopt --undo` takes back the adoption of qdrant first, then n8n's. Over a cut-off undo of a finished
  adoption, `adopt` stays with `n8c ctl`'s qdrant and loads nothing.

**Export.** `export` writes a backup of an n8n that was installed by hand, for `restore` on another host
([docs/ctl/export.md](ctl/export.md)). It reads the old host with `adopt`'s own checks and with `discover`,
and changes nothing there but its folder: no lock, no run log, no config.

- `restore` replaces `/etc/n8n` and `/var/lib/n8n` whole and then sets the role's password to the one in the
  restored env file. So the export carries the key and the password as a backup does, in
  `etc-n8n.tar.gz`: the key file, and the env file that `n8nEnv` renders from what `discover` found. Both are
  made in a `staging` folder below the export, which goes when they are archived.
- `var-lib-n8n.tar.gz` is n8n's `.n8n`, renamed and given to the user `n8n` by `tar` as it is written.
- `pg_dump` runs as n8n's own role with the old names; the manifest's `database` is the name it is restored
  under. `backupFrame` writes the manifest, incomplete first, for `backup` and `export` alike.
- A failed export is removed, as nothing on that host would ever prune it.

**Source:** `src/ctl/main.ts` (`parseCommandLine`, `run`, `mutating`, `locked`, `runCtl`), `src/server.ts`, `src/cli.ts` (`runCli`), `src/ctl/commands/install.ts` (`installSteps`, `preflight`, `runInstall`), `src/ctl/commands/backup.ts` (`backupPreflight`, `backupFrame`, `backupActions`, `runBackup`), `src/ctl/commands/upgrade.ts` (`upgradePreflight`, `runUpgrade`), `src/ctl/commands/rollback.ts` (`rollbackPreflight`, `runRollback`), `src/ctl/commands/restore.ts` (`restoreDataActions`, `runRestore`), `src/ctl/commands/adopt.ts` (`adoptActions`, `backActions`, `ctlActions`, `runAdopt`, `runAdoptUndo`), `src/ctl/commands/adopt-preflight.ts` (`adoptPreflight`), `src/ctl/commands/export.ts` (`exportPreflight`, `exportActions`, `runExport`), `src/ctl/core/adoption.ts`, `src/ctl/core/step.ts` (`runSteps`), `src/ctl/core/action.ts` (`runActions`), `src/ctl/core/interrupt.ts` (`RunGuard`), `src/ctl/core/lock.ts` (`acquireLock`), `src/ctl/core/unfinished.ts`, `src/ctl/core/state.ts`, `src/ctl/core/runner.ts`, `src/ctl/core/real-runner.ts`, `src/ctl/core/fake-runner.ts`, `src/ctl/core/logging-runner.ts`, `src/ctl/modules/*.ts` (`*InstallSteps`), `src/ctl/modules/backup.ts` (`pruneList`), `src/ctl/commands/adopt-qdrant.ts` (`runQdrantAdopt`, `runQdrantUndo`, `takeActions`, `backActions`, `ownActions`), `src/ctl/commands/adopt-qdrant-preflight.ts` (`handQdrant`, `qdrantPreflight`), `src/ctl/commands/adopt-common.ts`.

## 20. Data tables

n8c keeps the definition of an n8n data table, its name and columns, and never a row. n8n deletes values only
when a table or a column is deleted, and n8c's client has no call for either, so nothing here can lose one.

```mermaid
flowchart TD
    F["n8c/data-tables/{localId}/<br/>apply.ts: name, columns { name, type }<br/>metadata.json: the same name"] --> V{"tableProblems, in validateAll:<br/>names, types, repeats, the two names"}
    V -->|"a problem"| STOP(["plan refused"])
    V -->|"ok"| ANY{"any table in the files?"}
    ANY -->|"no"| NONE(["n8n is asked nothing"])
    ANY -->|"yes"| L["planTables: listTables<br/>(of n8nProjectId, when set)"]
    L -->|"403, 404 or 405"| OUT["a warning, no rows. A token for<br/>a table without an id here is<br/>a problem"]
    L -->|"listed"| FIND{"find: the recorded id is listed?<br/>Else a table of that name<br/>that no other folder has?"}
    FIND -->|"several"| STOP
    FIND -->|"none"| CR["create"]
    FIND -->|"one"| D["tableDiff<br/>(the order of columns aside)"]
    D -->|"another type, or a name that<br/>differs only in case"| STOP
    D -->|"a column only n8n has"| KEEP["stays: a warning"]
    D -->|"another name, a new column,<br/>or found by its name"| UP["update"]
    D -->|"nothing"| NO["noop"]
    CR --> AD
    UP --> AD
    NO --> AD["adoptTableIds: the ids found, for the<br/>references in this plan's workflows"]
    AD --> ST["apply, sendTable: n8n's table is read again,<br/>then POST, or PATCH the name, or POST each<br/>missing column. The id is saved at once"]
    ST --> RT["recordTables, before the release: the live documents<br/>are the definitions of the files that n8n holds"]
    WF["a workflow node's dataTableId:<br/>{{n8c:dataTable:LOCALID}} or a raw id"] --> RS{"resolveTables,<br/>in prepareWorkflow"}
    AD --> RS
    RS -->|"token with an id"| ID["this environment's id"]
    RS -->|"token of a table<br/>this plan creates"| PEND["pending: sent after the table"]
    RS -->|"other token"| STOP
    RS -->|"raw id"| RAW["sent as written; a warning when<br/>n8n does not list it (foreignTables)"]
```

- The name finds a table once; then its id is recorded, and a new name in the files renames it. A recorded id
  that n8n no longer lists counts as none: the table is created again, and the workflows that use it are
  updated in the same apply.
- `DATA_TABLE_NODES` in `refs.ts` lists the node types whose `dataTableId` is read. Its passes (`resolveTables`,
  `tablesToTokens`) are apart from the workflow references', which leave that field alone. A locator in the
  mode `name`, and an expression, are ordinary text.
- `pull` maps each table to the localId recorded for its id when that has a folder, else to the folder whose
  definition has its name (an excluded one too), else to the recorded localId or a new UUID. Apply looks for a
  table the same way: an id recorded for a localId without a folder holds nothing back. Pull turns the ids in
  workflow nodes into tokens whatever `workflowRefs` says, because no list tells which table a raw id means in
  another environment; outside the default environment an id it cannot turn into one keeps the workflow from being written.
- A create whose answer was lost needs no mark in the state file: n8n takes a name once per project, and the
  next run finds the table by it. n8n before 2.18 ignores `projectId` in a create and makes the table in the
  API key's personal project; the client sees that in the answer and the row fails, naming the table.
- Updates go before creates, because a rename may free the name a new table takes. An `update` whose table is
  gone fails instead of making an empty one. A workflow that uses a table whose create failed is not sent, also
  where the id n8n lost is still recorded.
- n8n before 2.19 has no endpoint for columns and answers 404: the row fails, and names the column to add.
- A table whose folder is gone is no orphan and never a delete row. The next release no longer holds it.
- `updatedAt` of a table moves with every row that is written, so it is no sign of an edit, and the drift gate
  (diagram 9) leaves tables out.

**Source:** `src/entities/data-table.ts` (`tableProblems`, `tableDiff`, `tableParts`, `pullFromServer`), `src/engine/data-tables.ts` (`listTables`, `planTables`, `sendTable`, `recordTables`), `src/engine/state.ts` (`computePlan`, `foreignTables`), `src/engine/apply.ts` (`adoptTableIds`, `refOptionsFor`, `tableLines`), `src/engine/refs.ts` (`resolveTables`, `tablesToTokens`), `src/engine/transfer.ts` (`leafParts`, `inForm`), `src/engine/pull.ts` (`tableNames`), `src/n8n/base.ts` (`listDataTables`, `createDataTable`, `renameDataTable`, `addDataTableColumn`).
