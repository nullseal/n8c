# Changelog

## 0.12.0

`n8c ctl` only: its names on a server are now n8c, a server can be copied to another machine in two
commands, and every run says what it is doing while it does it.

### Upgrading from 0.11.1 or earlier: the names on the server change

Up to now, what `n8c ctl` put on a server had the name n8nctl, the program it came from. With the new
binary, every command goes on working on the old names, the backup timer too, and `status` has a line
`WARN old names`. **The next `sudo n8c ctl install` renames them**, as its first steps:

| Before | Now |
| --- | --- |
| `/etc/n8nctl/` (`config.yaml`, `secrets.yaml`) | `/etc/n8c/` |
| `/var/lib/n8nctl/` | `/var/lib/n8c/` |
| `/var/log/n8nctl/` | `/var/log/n8c/` |
| `n8nctl-backup.timer`, `n8nctl-backup.service` and your drop-ins | `n8c-backup.timer`, `n8c-backup.service` |
| `/run/n8nctl.lock` | `/run/n8c.lock` |

- n8n, Postgres and qdrant are not restarted; nginx is reloaded once. The timer keeps its schedule
  and its last run. `sudo n8c ctl install --dry-run` shows the steps first.
- A run that is cut off leaves a host on which every command works; run `install` again.
- **Change your own scripts, monitoring and links that name an old path or unit**, for example
  `--config /etc/n8nctl/config.yaml` or `journalctl -u n8nctl-backup`: the old paths are gone after
  the rename.
- `install` refuses while the config or `n8nEnv` names a file in a folder that is renamed (such as
  a certificate in `/etc/n8nctl`), and while a restore, rollback or adopt is unfinished.
- A folder that has something in it under both names stops every command: n8c never merges them.
- Backups stay as they are. New ones name the tool's version `n8cVersion` in the manifest, and
  `n8nctlVersion` too, so that 0.11.x still reads them.
- A new server gets the new names from the start.

Details, and the way back to 0.11.x:
[docs/ctl/install.md](docs/ctl/install.md), section 10.

### New: `n8c ctl snapshot` and `n8c ctl install --from`

- **`sudo n8c ctl snapshot`** makes a new backup and writes it, the config and the secrets file into
  one root-only file, `/var/backups/n8c-snapshot/n8c-snapshot-<backup name>.tar` (`--output` names
  another folder). n8n keeps running and nothing else on the server changes.
- **`sudo n8c ctl install --from <file>`** on another machine writes the snapshot's config and secrets
  file when the machine has none (it keeps and uses the ones that are there), installs, unpacks the
  backup and restores it. Before any change it checks that the snapshot fits the config and that
  there is room. A run that stopped is repeated with the same command.
- The old server is left as it is: stop its n8n yourself before you switch, or both run the same
  schedules and webhooks.
- The file holds the encryption key and the passwords: treat it like a backup.

Guide: [docs/ctl/snapshot.md](docs/ctl/snapshot.md).

### Progress in every run

- A step that takes long is no longer silent. `install`, `backup`, `export`, `restore`, `upgrade`,
  `rollback`, `adopt` and the two new commands print `      still running after 1m 0s: <step>` every
  30 seconds, and `      took 1m 12s: <step>` after every step of 10 seconds or more, also a failed
  one. The lines are in the run log too, so it shows where the time went.
- `backup`, `export`, `upgrade`, `restore` and `rollback` print one line on what the backup holds:
  `backup holds: made <time> with n8n <version>: db.dump 223 MB (the database was 427 MB), ...`.
- The output of quick steps is unchanged. Scripts that compare the whole output see the new lines.

### Fixed

- **`backup` could leave a small file in qdrant's snapshot folder.** After a snapshot, n8c removes the
  `.checksum` files that qdrant leaves for each collection, but it only found those named with the
  same second as the full snapshot. qdrant names a collection's file when it writes it, which can be
  a second or more later, and that file then stayed in `/var/lib/qdrant/snapshots/<collection>/`.
  It is harmless and a few bytes; n8c now removes every one from that backup.

## 0.11.1

`n8c ctl` only: `restore` and `rollback` no longer refuse for lack of disk when there is room.

### What was wrong

`restore` took four times the size of `db.dump` as the room the database needs. For a database whose
rows compress badly, such as a large `execution_data`, that is far too much: a 2 GB dump of a 3.5 GB
database asked for 8 GB. As `rollback` is a restore, an `upgrade` could leave a host with no way
back, and nothing said so until the restore was needed.

### What changed

- **A backup records the size of its database.** `backup` (also the backup of `upgrade`) and
  `export` write `databaseBytes` into `manifest.json`: the size on the server just before the dump.
  The format stays version 1, and backups without the field restore as before.
- **`restore` and `rollback` ask for what the restore takes:** that size, plus the write-ahead log
  Postgres writes while it loads it (as much again, up to the server's `max_wal_size`, 1 GB by
  default), plus the 256 MB of spare as before. The 3.5 GB database above now needs about 4.8 GB.
  The size of the live database no longer counts: it is renamed, not copied.
- **Backups from 0.11.0 and earlier** keep the old estimate, and a refusal now ends with
  `; the room for the database is an estimate from the size of db.dump, because <name> does not record the size of its database: a new backup does`.
- **`backup` warns early.** After a backup, and in `backup --dry-run`, a
  `WARN a restore of <name> would not fit on this host now: ...` line gives the MB needed and free
  when a restore of it would be refused today. The exit code is unchanged.
- **`upgrade` warns before it changes anything** when its `rollback` would not have room once the
  backup is written: `WARN the upgrade can run, but a rollback afterwards would not fit: ...`. It
  does not refuse.

Docs: [docs/ctl/backup-restore.md](docs/ctl/backup-restore.md) sections 1, 3 and 8,
[docs/ctl/upgrade-rollback.md](docs/ctl/upgrade-rollback.md).

## 0.11.0

n8c supports n8n 2.49 and later, and 3.x. n8c 0.10.0 is the last version for older n8n.

### Upgrading from 0.10.0: what you will notice

- **An n8n older than 2.49 is refused.** `plan`, `apply`, `pull`, `restore` and every other command
  that talks to n8n stops before it sends or changes anything, with
  `n8n at <host> is older than 2.49 (…): n8c supports n8n 2.49 and later.` Upgrade n8n first, or stay
  on n8c 0.10.0.
- **`"n8nVersion": "2"` and `"3"` now mean the same.** Nothing has to change in `n8c.config.json`. With
  `"2"`, n8c now publishes through `/publish` and creates workflows and credentials directly in
  `n8nProjectId`, so the API key no longer needs the scopes `workflow:move` and `credential:move`.
- **Finish a stopped `apply` with 0.10.0 before you upgrade** if the project has `"n8nVersion": "2"`
  and `n8nProjectId`. Resumed with 0.11.0, a workflow or credential that was made but not yet moved
  can stay in the API key's personal project, or be made a second time.
- A description or `settings.timeSavedMode` that an older n8n had refused may show up once in `plan`:
  the records of those refusals are no longer read.
- **On the server, `n8c ctl install` refuses an `n8n.version` older than 2.49.0.** A host that n8c
  installed with an older n8n keeps `status`, `backup`, `restore` and `rollback`; move it on with
  `sudo n8c ctl upgrade <version>`.

### Changed

- **n8c reads n8n's version before its first request**, once for each n8n, from the API definition
  that n8n serves without a key (`/api/v1/openapi.yml`; n8n states its version there from 2.49.0
  on). A version below 2.49, or a definition without one, is refused. When the definition cannot be
  read at all, n8c goes on and the request itself decides.
- `n8c ctl upgrade` refuses a target older than 2.49.0, and `n8c ctl adopt` and `n8c ctl export`
  refuse an n8n older than 2.49.0 that runs on the host.

### Removed

- Everything that served only n8n before 2.49: publishing through `/activate` and `/deactivate`,
  creating in the personal project and moving into `n8nProjectId`, sending a workflow again without
  its description or without `settings.timeSavedMode`, and deleting a workflow for good where n8n
  had no archive.

### Known limits

- While n8n is still starting, it answers with its editor page instead of the API definition. n8c
  then cannot read the version, does not refuse, and the command fails on its first real request.
- `n8c ctl rollback` still goes back to a backup of an n8n older than 2.49.0; `install` then
  refuses that host's config until `upgrade` has moved it on.
- Tried live on n8n 2.49.0, 2.50.20 and 3.8.2, and the refusal on 2.48.8. The server commands were
  tried on Ubuntu 24.04 (x86_64) in Docker.

## 0.10.0

### Upgrading from 0.9.2: what you will notice

- **The first `pull` changes files.** It writes each workflow's tags into its `metadata.json`, and a
  folder per n8n data table under `data-tables/`; workflows it writes name data tables by a token. It
  makes one new release. Until a workflow's file names tags, `plan` shows nothing about them and n8n's
  tags stay. A `tags` list that already stood in a `metadata.json` now takes effect. With MongoDB,
  `init` adds the collection `n8c_data_tables`.
- **A server config with `backup.schedule` and `backup.keep` works as before.** If you take
  `backup.schedule` out, the next `n8c ctl install` disables the backup timer and removes its two unit
  files; from then on nobody takes backups but you, and `upgrade` before it changes n8n.
- **A config from `n8c ctl discover` no longer has `backup.schedule` and `backup.keep`**; both stand
  there as comments. On a host with n8c's backup timer, uncomment them before you `install` with it.
- **For a qdrant that n8c did not install, `discover` now writes `backup.qdrant`** and leaves the
  `qdrant` block as a comment. For `adopt` to take that qdrant over, or for an install on a clean
  host, swap the two as the comment in the file says.
- With the `qdrant` block in the config, `n8c ctl adopt` now takes over a qdrant that runs on the
  host, where it refused before.

### Added

- **Workflow tags.** A workflow's tags are declared by name in its `metadata.json`; `pull`, `plan`,
  `apply` and `restore` handle them. `apply` creates missing tags and never deletes or renames one.
  Without a `tags` key n8c leaves the workflow's tags on n8n alone.
- **Data tables.** The definitions (name and columns) of n8n data tables are kept as files under
  `data-tables/`, created and extended by `apply`, and mapped per environment in workflow nodes with
  `{{n8c:dataTable:<localId>}}`. Rows are never read, written or stored.
- **`n8c ctl export`** writes a backup of an n8n that was installed by hand, with its database,
  encryption key, settings and files, and changes nothing on that host. `n8c ctl restore` takes it on
  a clean host. Guide: [docs/ctl/export.md](docs/ctl/export.md).
- **`n8c ctl adopt` also takes over a qdrant** from its release that a systemd unit of yours runs:
  together with n8n, or alone on a host whose n8n is n8c's already. The data moves as a snapshot,
  ports and API key stay, and the old qdrant is left as it was. `adopt --undo` takes back the last
  take-over: qdrant's first, then n8n's. Guide: [docs/ctl/adopt.md](docs/ctl/adopt.md), section 8.
- `n8c ctl discover` writes `backup.qdrant` (unit, port, data and snapshot folders) for a running
  qdrant that n8c did not install. It reads the folders in the order in which qdrant merges its
  settings, leaves a value it cannot establish as `FILL IN` with the reason, and says in a comment
  when `backup`, `restore` or `rollback` would refuse this qdrant. It also finds a qdrant whose
  program has a version in its name, on any port.
- `npm run e2e:ctl:export` and `npm run e2e:ctl:adopt-qdrant`: both routes on real hosts in Docker.

### Changed

- **`backup.schedule` and `backup.keep` are optional and have no default.** Without a schedule
  `n8c ctl install` sets up no backup timer; without `keep`, `backup` never deletes a backup.
  `backup.directory` stays required, because `adopt`, `upgrade`, `restore` and `rollback` need a place.
  `discover` and `docs/ctl/example.yaml` have both keys commented out, with what each does.
- `n8c ctl status` without `backup.schedule` does not check the timer or the age of the newest
  backup, and says that no schedule is set.
- `n8c ctl backup` warns of a `backup.qdrant` that `restore` would refuse. It prints one `WARN` line
  for each reason, also with `--dry-run` and in the backup of `upgrade`. The backup is still made, and
  the exit code is the same.
- `n8c ctl status` has a line `qdrant restore` for `backup.qdrant`. A refusal is a `WARN`, not a
  failed check; in `status --json` that check has `"ok": false` and `"warning": true`.

### Fixed

- `pull` failed against n8n 2.14, which refuses an unencoded `:` in a query.

### Known limits

- Tags: n8n does not change `updatedAt` when tags change, so `apply` does not notice tags that were
  edited on n8n after the plan.
- Data tables: n8c does not back up rows. It never deletes a table or a column and cannot change a
  column's type; rename a column in n8n first. Adding a column needs n8n 2.19, and creating a table
  in `n8nProjectId` needs 2.18. `refs convert` does not convert table IDs.
- `export` does not hold qdrant or nginx, and refuses SQLite, containers, queue mode and a Postgres
  on another host. The new host's config must keep `n8n.port` and `n8n.listenAddress` until the
  restore is done.
- qdrant take-over: clients on other hosts, TLS, a second key, JSON web tokens, clusters and a unit
  named `qdrant.service` are refused. qdrant is down during the snapshot and its load. What qdrant
  stored since the take-over does not go back with `--undo`. The old qdrant must be
  of the same minor version as the one n8c installs, or the one before it. A load of over an hour
  counts as failed.
- `restore` of a qdrant still loads the snapshot on qdrant's real ports, so a client can reach it
  during the load.
- The new server commands were tried on Ubuntu 24.04 (x86_64) in Docker; `export` also on 22.04. Not
  tried: aarch64, a real server, MongoDB for data tables, n8n on Postgres for tags and data tables.

## 0.9.2

### Added

- **`install.sh` installs the server binary with one command.** Each release from this one on has the
  binaries for x86_64 and aarch64 and `SHA256SUMS` on GitHub. On a server,
  `curl -fsSL https://raw.githubusercontent.com/nullseal/n8c/main/install.sh | sudo bash` downloads the
  one for the host, checks its sha256 and installs it as `/usr/local/bin/n8c`; `--version` and
  `--sha256` pin the release and the binary. Guide:
  [docs/ctl/install.md](docs/ctl/install.md#2-put-the-binary-on-the-server).

### Known limits

- `install.sh` checks the binary against a `SHA256SUMS` that comes from the same release. Give it
  `--sha256` to check against a digest of your own.

## 0.9.1

### Upgrading from 0.9.0: what you will notice

- Nothing changes on a host without the new `backup.qdrant` block.
- Put the new binary on the host before you add the block: 0.9.0 refuses a config with it.

### Added

- **`backup.qdrant` puts a qdrant that you installed yourself into the backups:** the release binary under
  a systemd unit of yours. The block names the unit, the port and the two folders; an API key goes into
  `/etc/n8nctl/secrets.yaml` as `qdrantApiKey`. `backup` takes a snapshot while qdrant runs, `restore`
  and `rollback` put it back, and `status` says whether the unit is active and qdrant ready. Nothing else
  changes that qdrant, and its unit file is never edited. A restore replaces all of its data, also what
  programs other than n8n stored there. Guide:
  [docs/ctl/backup-restore.md](docs/ctl/backup-restore.md#1a-a-qdrant-that-you-installed-yourself).

### Known limits

- `restore` refuses, before any change, a qdrant of `backup.qdrant` whose unit has `Environment=`,
  `DynamicUser=` or a wrapper in `ExecStart=`, and a storage folder that is a mount point. `backup` does
  not check this: run `restore <name> --dry-run` once after the first backup.

## 0.9.0

### Upgrading from 0.8.2: what you will notice

- **Nothing changes for n8c's own commands, and nothing on a host that `n8c ctl install` set up.** With
  the new binary on a host that 0.8.2 installed, `install --dry-run` shows `0 steps would run`, and an
  `install` changes no file.
- **Put the new binary on the host before you use the new config keys.** 0.8.x refuses a config without
  the `qdrant` block (`config: qdrant: Required`) and one with `n8n.env`
  (`config: n8n: Unrecognized key(s) in object: 'env'`).
- **`install` now reads `/etc/n8nctl/secrets.yaml` whenever the file is there.** 0.8.x read it only with
  an `n8n.smtp` block. A file with an unknown key, invalid YAML, or an `smtpPassword` that is empty or
  not a string is refused now, also without that block, by `install` and by `upgrade`.
- **`install` refuses one host that it used to break:** Node.js is missing or too old, and another apt
  source file already names NodeSource (see Fixed).
- `status` gets a line `unfinished adopt` only while an `adopt` or an `adopt --undo` has not finished.
- `discover --output` creates its file with mode 600, for root only. It was 644.
- The state file gets new entries only on a host that `adopt` took over. A 0.8.x binary still reads
  such a file and keeps them.
- No change to n8c's database schema, and no new dependency.

### Added

- **`n8c ctl adopt` takes over an n8n that was installed by hand, and its Postgres.** It is for a host
  where n8n is from npm, a systemd unit runs it, and its database is in a Postgres from Ubuntu packages
  on the same host, port 5432. The data stays where it is: the same database, role and password, the
  same encryption key, a copy of n8n's files. Afterwards `install`, `status`, `backup`, `restore`,
  `upgrade` and `rollback` work on the host as on one that `install` set up. Guide:
  [docs/ctl/adopt.md](docs/ctl/adopt.md).
  - `adopt --dry-run` changes nothing and prints the plan: what it found, the settings that change,
    are carried or are lost, the rights the database role loses, and what is left alone.
  - Before any change it writes a safety copy into the backup folder: a dump of the database, the old
    unit file with its drop-ins, and the files the unit reads settings from.
  - `adopt --undo` goes back to the old n8n. A run that fails after the old n8n stopped goes back by
    itself. A run that was cut off is finished by `adopt` or taken back by `adopt --undo`; until then
    the other commands refuse. `--undo` never changes n8n's version: after an `upgrade`, an old unit
    that ran the package in `/usr` runs the new version, and `--undo` says so.
  - `--undo` ends with what stays on the host and how to remove each. For the database's old owner
    these are two SQL lines, to run together: the first one alone takes away the rights that n8n's role
    had on its database.
  - It leaves alone: other databases and roles in the same Postgres, and every other program on the
    host, such as MongoDB, qdrant or nginx. It never changes n8n's version.
  - It refuses before any change, each with a reason and what to do: SQLite, n8n in a container or
    under pm2, queue mode, a Postgres on another host, n8n logging in as `postgres`, another n8n
    version in the config than the running one, a unit that does not show which n8n it runs, and an
    encryption key that systemd would change.
  - It runs only from the server binary; `--dry-run` works on Node.js too. `n8c mcp` does not expose it.
- **`n8n.env` in the config carries more settings of n8n** into `/etc/n8n/n8n.env`, which `install`
  writes whole. A setting whose value is a secret goes into `/etc/n8nctl/secrets.yaml` under `n8nEnv`
  instead. The config refuses a name that `install` writes itself, a name that looks like a secret
  (such as `X_API_KEY` or `PGPASSWORD`), and a name that is in both files. Both files refuse what
  `n8c ctl` cannot run n8n with: `N8N_ENDPOINT_HEALTH`, `N8N_CONFIG_FILES`, `N8N_SSL_KEY`,
  `N8N_SSL_CERT`, queue mode and a path prefix.
- **The `qdrant` block of the config is optional.** Without it, `install` neither installs nor checks a
  qdrant, `status` has no qdrant lines and does not look at ports 6333 and 6334, and a backup holds no
  qdrant snapshot (its manifest says `"qdrantVersion": "none"`). A qdrant that runs on the host for
  other uses is left alone. `restore` and `rollback` leave qdrant as it is when the config has no block
  or the backup no snapshot, with a `NOTE` when only one of the two has qdrant.
- `n8c ctl discover` writes an `n8n.env` block with the settings of the running n8n that `n8c ctl` does
  not write itself. It writes no value of a setting that looks like a secret, and none of an address
  with a user or password in it: the header names each, for `n8nEnv`. A setting that the config would
  refuse is left out too, with the reason.
- The header of discover's file names `n8c ctl adopt` on this host first, then `n8c ctl install` on a
  clean host. It no longer says that the old stack must be removed.
- `npm run e2e:ctl:adopt`: a host installed by hand with real data, in Docker, then the take-over, the
  way back, failures and kills.

### Changed

- `n8c ctl install` installs only the Postgres packages that are missing. Naming one that is there
  would have apt upgrade it.
- `n8c ctl discover` reads n8n's `.env` exactly as n8n does, with the rule of dotenv 17.2.3, which n8n
  pins: a quoted value may run over several lines, and outside quotes a `#` starts a comment, also
  without a space before it. 0.8.x kept `# none` as the value of a line such as `DB_TABLE_PREFIX= # none`.

### Fixed

- `n8c ctl install` broke `apt-get update` on a host where NodeSource's own setup script had run: it
  wrote a second apt source for NodeSource with another key (`Conflicting values set for option
  Signed-By`). When Node.js is missing or too old there, `install` now refuses before any change and
  says what to do. A file at n8c's own path, `/etc/apt/sources.list.d/nodesource.list`, is written as
  before.
- `n8c ctl discover` could take an n8n that is installed but not used for the running one, and write
  its version: with `node` in `/usr/bin`, a unit that runs `/usr/local/bin/n8n`, and another n8n in
  `/usr/lib/node_modules`. It now reads the package that holds the script n8n runs, from its command
  line, the shell that started it or `ExecStart=` of its unit. When none names it, discover marks the
  version it finds in npm's folders as a guess to check, or leaves it to fill in when they hold different
  versions.
- `n8c ctl discover` left out the `n8n.smtp` block when `N8N_SMTP_HOST` was set without
  `N8N_EMAIL_MODE`, although n8n's default mode is `smtp` and it does send mail then.
- `n8c ctl discover` looked for n8n's own config, which holds the encryption key, under
  `N8N_USER_FOLDER` or `HOME` only. With neither set, as for a unit without `User=`, n8n keeps it in its
  working folder, and discover now looks there.

### Known limits

- `adopt` was tried on a test host with Ubuntu 24.04 and an n8n installed by hand, in Docker, not yet
  on other hosts and not on Ubuntu 22.04. Try `adopt --dry-run` first; it changes nothing.
- `adopt` takes over only n8n and its Postgres on the same host. Its other limits are in
  [docs/ctl/adopt.md](docs/ctl/adopt.md#7-known-limits).

## 0.8.2

### Upgrading from 0.8.1: what you will notice

- **An `apply` that passed before can now fail a row**, on n8n 3.7 and later. n8n answers a publish
  before it has started the triggers, and lists the workflow as published even when a trigger did not
  start. `apply` now reads n8n's report and fails that row with n8n's reason. The workflow did not run
  before either: n8c just did not know.
- **`apply` takes a little longer on n8n 3.7 and later:** two more requests and about a quarter of a
  second for each workflow that goes live. n8n took about 15 seconds to report a trigger that could
  not reach its service. n8c waits for n8n's result for at most 120 seconds per workflow.
- **On n8n 2.49 to 3.6, `apply` can end with a new line** before `Apply complete`. It names the workflows
  that were published, or updated while published, because that n8n does not report whether their
  triggers started. Nothing failed. Check those workflows in n8n.
- **`plan` can list `settings.timeSavedMode` once** for a workflow whose files set it to `dynamic`: the
  setting is sent now. On n8n before 2.33, which refuses it, the apply warns for each such workflow,
  and later plans are clean.
- **`pull` writes `timeSavedMode` to `metadata.json`** where n8n has it. n8n's editor stores `fixed` when
  the settings dialog is saved, so many workflows get one new line. `fixed` is n8n's default and is no
  change anywhere.
- **A `timeSavedMode` taken out of the files is cleared on n8n** (set to `fixed`). Before, n8n kept it.
- **A 429 from n8n no longer fails the command.** n8c prints `⚠ n8n's rate limit is reached: waiting
  60 s`, waits and goes on.
- **A workflow that n8n unpublished is published again** when its plan is applied again. Before, the
  second run saved it as a draft and reported the row as applied.
- The API key needs `workflow:read` on n8n 3.7 and later to read the report. `plan` needs it already.
- No change to the database schema and none to the state file. n8c keeps two new records for each
  environment in the database it already uses (`refusedSettings` and `unstartedWorkflows`).

### Fixed

- **`apply` reported a workflow as applied although n8n had not started its triggers.** From n8n 2.40
  on, n8n answers a publish, and an update of a published workflow, with 200 before the triggers start,
  and lists the workflow as published whatever happens. A trigger that could not start (a wrong
  credential, a service that cannot be reached) left a workflow that never ran, with a green apply.
  - On n8n 3.7 and later `apply` reads `GET /workflows/{id}/publication-status` after every publish and
    every update of a published workflow. A workflow that does not start fails its row:
    `n8n did not start the triggers of this workflow (<n8n's reason>). Not started: "<node>".`
    Workflows that call it are not published.
  - n8n lists such a workflow as published with the content of your files, so a plan would show no
    change. n8c remembers the failed start, and `plan` lists the workflow as `(triggers not started)`
    until an apply confirms that it runs. Sending it again makes n8n start the triggers again.
  - When n8n does not say how the start went (nothing after 120 seconds, or the report cannot be read),
    the row fails and `plan` lists the workflow as `(start of triggers not confirmed)`. A run in which
    that workflow fails again unpublishes and deletes nothing, because the version before may still be
    the one that runs.
  - On n8n 2.40 to 3.6, which has no such report, `apply` names what it could not confirm (see above).
    The line needs n8n to state its version, so it appears from n8n 2.49 on.
- **The workflow setting `timeSavedMode` was never sent.** n8n's API takes it from 2.33 on. n8n before
  2.33 refuses the key: n8c then sends the workflow again without it, warns, remembers the refused value
  for that workflow and environment, and does not list it as a change again.
- **A 429 from n8n ended the command.** n8n 2.47 and later can limit API calls per key. n8c now waits as
  long as n8n asks (`Retry-After`, between 1 second and 2 minutes) and sends the request again, at most
  5 times for one request. Requests that run at the same time share one wait.
- **A live workflow that n8n lists as unpublished when its plan is applied again was saved as a draft**
  and reported as applied. n8n unpublishes a workflow whose start it gives up on, and before 2.40 one
  whose update it refuses. The second run now publishes it again.

### Not changed, and why

- The setting `redactCallerExecutions` (n8n 2.46 and later) is still not sent. An n8n without a paid
  license stores it when a workflow is created and ignores it on every update, so a plan with it would
  never settle.
- On n8n 2.40 to 2.48 `apply` cannot confirm a publish and cannot know that it should: those versions
  start triggers after they have answered and do not state their version.

## 0.8.1

### Upgrading from 0.8.0: what you will notice

- **A host where `n8c ctl install` set up n8n before 2.30.0** has a wrong public webhook address (see
  Fixed). Run `sudo n8c ctl install` once: it rewrites `/etc/n8n/n8n.env` and restarts n8n once.
  `install --dry-run` shows it as `would n8n env file: write /etc/n8n/n8n.env`. Until then, `upgrade`
  refuses with `install step "n8n env file" is not done` and asks for that install first.
- A `restore` or `rollback` to a backup that 0.8.0 made of such a host puts the wrong line back with
  `/etc/n8n`. Run `sudo n8c ctl install` again afterwards.
- Hosts with n8n 2.30.0 or later see no change: their env file stays byte for byte the same.

### Fixed

- `n8c ctl install` gave n8n before 2.30.0 a wrong public webhook address. It wrote the address only as
  `N8N_WEBHOOK_URL`, which n8n reads from 2.30.0 on; older versions read only `WEBHOOK_URL`, so they
  built the address from `N8N_PROTOCOL`, `N8N_HOST` and `N8N_PORT`: `https://<domain>:5678/`, which
  nothing outside reaches, since the proxy serves 443. n8n's editor showed it as the production webhook
  address, and triggers that register their webhook with another service would register it too.
  `install` now writes `WEBHOOK_URL` for n8n before 2.30.0 and `N8N_WEBHOOK_URL` from 2.30.0 on.
- `n8c ctl upgrade` from n8n before 2.30.0 to 2.30.0 or later writes n8n's env file for the new version
  before it starts n8n (`n8n env file: N8N_WEBHOOK_URL for n8n <version> in /etc/n8n/n8n.env`), so the
  next `install --dry-run` shows 0 steps. `rollback` puts the old env file back with `/etc/n8n`.

## 0.8.0

### Upgrading from 0.7.0: what you will notice

- **Nothing changes for n8c's own commands.** `n8c ctl` is new; `n8c --help` lists it with one line.
- **Two new dependencies:** `yaml` (YAML 1.2, for the `ctl` config) and `zod` (its schema). Neither has
  dependencies of its own.
- **A host that n8nctl 0.5.1 installed** moves to `n8c ctl` with one step, the backup timer's command line.
  Some messages, undo commands and files differ afterwards:
  see [docs/ctl/switch-from-n8nctl.md](docs/ctl/switch-from-n8nctl.md).

### Added

- `n8c ctl`, the root tool for the Ubuntu host n8n runs on, ported from n8nctl 0.5.1. Its commands are
  `install`, `status`, `backup`, `restore`, `upgrade`, `rollback` and `discover`. It runs n8n from npm
  under systemd, with Postgres, optionally qdrant with its Web UI, optionally nginx, and nightly backups. It
  keeps n8nctl's steps, checks, files, messages and exit codes (0, 1, 2), apart from the tool's name in
  messages and the fixes below. `n8c mcp` does not expose it. Guide: [docs/ctl/README.md](docs/ctl/README.md).
- `npm run build:server` builds the server binary with `deno compile`: `dist-server/n8c-linux-x86_64`,
  `dist-server/n8c-linux-aarch64` and `dist-server/SHA256SUMS`. It carries its own runtime, so the host needs
  no Node.js. Install it as `/usr/local/bin/n8c`. The npm package does not include it.
- `install`, `restore`, `upgrade` and `rollback` run only from the server binary. On Node.js they refuse,
  with exit 2, because `install` and `upgrade` manage the host's Node.js; `--dry-run` works there.
  `status`, `backup` and `discover` run either way.
- Guides in [docs/ctl/](docs/ctl/): install, backup and restore, upgrade and rollback, discover, and the
  switch from n8nctl. `docs/ARCHITECTURE.md` gets diagram 19.
- End-to-end suites in Docker: `npm run e2e:ctl`, `e2e:ctl:full`, `e2e:ctl:install`, `e2e:ctl:backup`,
  `e2e:ctl:upgrade` and `e2e:ctl:switch`.

### Changed from n8nctl 0.5.1

- The host keeps n8nctl's names: `/etc/n8nctl`, `/var/lib/n8nctl`, `/var/log/n8nctl`, `/run/n8nctl.lock`,
  the `n8nctl-backup` units, the header lines of the files `install` writes (`Managed by n8nctl`,
  `Written by n8nctl install`), and the manifest field `n8nctlVersion`, which now holds n8c's version. The
  switch itself changes only the binary path and the backup service's `ExecStart`
  (`/usr/local/bin/n8c ctl backup --config <path>`).
- The config is read by the `yaml` package, as YAML 1.2, and some numbers read differently from n8nctl: an
  unquoted `010` is 10, not 8, and `0b101` and `1_000` are strings. An unquoted date is kept as a string,
  where n8nctl refused it. Quote such values to be sure. Merge keys (`<<: *anchor`) work as before.
- `n8c ctl` refuses n8c's own options (`-e`, `--allow-shell-env`, `--pipe`, `--debug`) before `ctl`, with
  exit 2.

### Fixed compared with n8nctl 0.5.1

- A config in which an alias points at an anchor around it (`n8n: &x` with `self: *x` inside) no longer
  ends with "Maximum call stack size exceeded"; `ctl` reports the config's problems and exits 2.
- A reboot, a power cut or `kill -9` in the middle of `restore` or `rollback` no longer lets n8n start on
  the new, empty database, where it shows its owner setup page. From the stop of n8n until its data is in
  place, n8n cannot start, also after a reboot (`Assertion failed on job for n8n.service.`): a drop-in,
  `/etc/systemd/system/n8n.service.d/n8nctl-restore.conf`, checks for the run's record,
  `/var/lib/n8nctl/pending/restore`. Both go when the run ends well or changed nothing.
- After a `restore` or `rollback` that was cut off or failed half-way, `install`, `backup`, `restore`,
  `upgrade` and `rollback` change nothing and exit 1, their dry runs too. They say which run it was, what it
  kept, and the commands that put the host back; `status` fails with `unfinished restore`. The nightly
  backup stops as well until then. `install` used to start n8n, and a second `restore` ran over the first.
- `restore` and `rollback` no longer say `nothing was changed` and start n8n when a failed step could not
  put the old database or folder back (Postgres went away during `pg_restore`, for example). n8n stays
  stopped, and the report lists that step as `(part of it)` with its commands.
- The commands that a failed `restore` or `rollback` prints stop n8n and qdrant before they replace the
  data of a service that may run, put the database role's password back when the run changed it, and end
  by letting n8n start again. They may be run twice: each line that deletes or renames your data acts only
  while the kept copy is there, where a second round used to delete what the first one had put back. They
  quote the names of the database and its user, so names such as `order` and `user` work.
- `restore` and `rollback` refuse, before they change anything, when the live database is missing (exit 1),
  and say to run `systemctl stop n8n` and `install` first. They ended with an error of `psql` and exit 2.
- A backup holds the contents of `/etc/n8n` and `/var/lib/n8n` when the folder is a symlink to another
  disk. It held only the link, and still said `complete`. The names in the archives are now `etc/n8n/./…`
  and `var/lib/n8n/./…`.
- `backup` flushes the backup's files and folder to the disk (`sync`) before the manifest says `complete`
  and before it deletes old backups. A power cut could cost both the new backup and the old one. A backup
  on a slow disk takes longer; one that cannot be flushed fails and deletes nothing.
- `restore` takes a complete backup named `<time>_unknown`, which `backup` writes when it cannot read n8n's
  version. It refused the name, although retention counted that backup as one to keep.
- Retention counts and deletes only folders named exactly like a backup, the names `restore` takes. A copy
  such as `20261221T023000Z_2.49.9-copy` stays, where it used to count as a backup and be deleted; `status`
  no longer takes it for the newest backup.
- A missing `/etc/n8n/encryption-key` is put back from `/etc/n8n/n8n.env`. `install` used to make a new key
  and overwrite the old one there.
- A missing `/etc/qdrant/api-key` is put back from `/etc/qdrant/qdrant.env`. `install` used to make a new
  key, and every client with the old one, n8n's qdrant credentials included, got HTTP 401.
- `install` refuses a pasted n8n encryption key that systemd would hand to n8n changed: one with a
  backslash, a quote at its start or a line break. n8n ran with another key and could not read migrated
  credentials. On a host where n8n already runs with such a key, `install` leaves the key and `n8n.env`
  as they are and prints a `WARN` line on each run. Keys that n8n or `install` generated are not affected.
- `install` asks systemd whether it has read the unit files of n8n, qdrant and the backup timer
  (`NeedDaemonReload`), and runs `daemon-reload` when it has not. After a run that died right after it wrote
  a unit file, the old memory cap or backup schedule used to stay until a reboot. `install --dry-run` and
  the preflight of `upgrade` name such a step: `systemd has not read the current <file>`.
- `install` no longer follows a symbolic link at `/var/lib/qdrant/storage` or `/var/lib/qdrant/snapshots` to
  set its target's owner and mode. The `qdrant` user could have been given `/etc` that way. When the target's
  owner or mode differ, `install` stops at the `qdrant folders` step and says so.
- `install` refuses a NodeSource key file that holds anything besides the one key it checks. apt could have
  trusted another key in the same file.
- `/swapfile` is readable by root only from the moment it exists.
- An unquoted `smtpPassword` that YAML reads as a tag (`!abc`) is no longer printed on the terminal in a
  YAML warning.
- `--dry-run` no longer makes npm write a log file into `/root/.npm/_logs`.

### Known limits

- On the host, `ctl` runs on Deno's Node.js compatibility layer. The unit tests run on Node.js, and
  `npm run e2e:ctl:full` runs them on Deno too. The end-to-end suites run the server binary, in containers:
  no test runs on a real server.
- The server binary is about 125 MB and carries all of n8c. The npm package carries the `ctl` code too.
- The other limits of `ctl` are in [docs/ctl/README.md](docs/ctl/README.md#known-limits).

## 0.7.0

### Upgrading from 0.6.0: what you will notice

- **`restore --apply` stops, with exit code 1,** when restore left files alone (they read `env`, `vars` or
  `process.env`, or the overlay changes them). It used to deploy their current files. Add `--force`, or edit
  those files and run `plan` and `apply`.
- **`-e <env> pull` refuses** when `n8c/workflow-ids.json` is missing and the files name workflows by raw
  IDs. Run `n8c pull` in the default environment first.
- **`restore` refuses an environment's database** where `plan` and `pull` refuse it: an environment with no
  IDs in a database that holds other environments' IDs.
- **`pull` and `restore` keep more files.** A file that reads `process.env`, itself or through a helper of
  the project, is kept and reported like one that reads `env` or `vars`; so is a file that loads a CommonJS
  module or calls `require()`. `--force` writes them.
- **`pull` and `restore` are slower.** They evaluate each file twice, and a helper's top-level code runs once
  per file that imports it. Keep helpers free of side effects.
- **`refs convert` refuses with no database yet** (SQLite), and says to run `n8c pull` first.
- **`plan --destroy` leaves alone** a workflow on n8n that has no file and no ID recorded in this
  environment, when its name is that of an excluded workflow.

### Fixed

- `restore --apply` no longer deploys the current files of what restore left alone. It stops before it
  plans, with exit code 1, lists them and says what to do. The files it did write stay written. `--force`
  restores and applies them.
- `restore --apply` keeps the baseline that the apply recorded when n8n cannot be read afterwards, as `apply`
  does, instead of dropping it and asking for a new plan.
- `restore` makes the one-database-per-environment check that `plan` and `pull` make. The warning about a
  shared database is printed once, also with `--apply`.
- `plan --destroy` and `apply --force --destroy` no longer delete or archive a workflow that the overlay
  excludes when this environment's database has no ID for it: a workflow on n8n with no file, no recorded
  ID and the name of an excluded workflow is left alone, with a notice. When the name of an excluded
  workflow cannot be read in this environment, no workflow that has no file and no recorded ID is deleted
  (secrets in that notice are masked).
- `-e <env> pull` with no `n8c/workflow-ids.json`, in a project whose files name workflows by raw IDs, stops
  before it changes anything and says to run `n8c pull` in the default environment first. It no longer
  writes a second folder for a prompt.
- `pull` and `restore` no longer rewrite or delete a file whose value comes from `process.env`, such as a
  credential's `data: process.env.X`. This holds whether the file reads it itself or through a helper module
  of the project, also one that reads it as it loads and that other files import too. Such a file is kept and
  reported like one that reads `env` or `vars`; `--force` writes it. Before, a credential renamed on n8n lost
  its `data: process.env.X` line, and of several files that import such a helper only the first was kept.
- `refs convert` leaves prompt folders whose source workflow is excluded in this environment alone, as
  `pull` and `restore` do, and lists them as skipped.
- `refs convert` with no database yet says to run `n8c pull` first (`n8c -e <env> pull` with `-e`), and no
  longer leaves an empty SQLite file behind.
- `apply` checks `N8N_BASE` against the overlay's current `forbid` before it sends any request to n8n, also
  when `forbid` changed after the plan was made.
- `n8c types` keeps a credential type's fields when n8n's schema also has a top-level `allOf` rule (n8n
  2.22: `httpHeaderAuth` was written as `Record<string, unknown>`). The rule "`allowedDomains` is required
  when ..." is not expressed in the type.

### Changed

- The error for a malformed `n8c/workflow-ids.json` also says that deleting it and running `n8c pull` in the
  default environment writes it again.
- `npm publish` runs the build only (`prepublishOnly`), not the tests: run `npm run test:cov` on the commit
  before publishing it.

### Known limits

The README lists them under "Limits in 0.7.0".

- A package in `node_modules` that reads `process.env` as it loads is loaded once per process, so only the
  first file that imports it counts as reading the environment, and `pull` or `restore` may rewrite or
  delete the others.
- An error in a file can show the start of a secret: Node quotes the first characters of a value that a file
  fails on, and n8c masks only whole values.
- `restore --force` writes a credential that reads `process.env` without its `data: process.env.X` line; the
  live credential keeps its secret. The MCP tool `n8c_restore` cannot pass `--force`.
- A source that hands all of `process.env` to Node's own code (`new URLSearchParams(process.env)`) is not seen
  as reading it.
- A file whose second evaluation fails is kept and reported as reading `process.env`, even when it does not.

## 0.6.0

### Upgrading from 0.5.0: what you will notice

**`n8nVersion` now defaults to `"3"`.** A project that talks to n8n 2.x must set
`"n8nVersion": "2"` in `n8c.config.json`. A config without the key is read as `"3"`, which uses
endpoints that n8n 2.x before 2.33 does not have.

**`plan` shows differences that it did not show before.** It now compares exactly what `apply` would send
with what n8n has:

- A setting, connection or field that the last applied version had, your files no longer have, and n8n
  still has is named. A setting n8n keeps when a file stops naming it (all but `errorWorkflow`,
  `timezone` and `executionTimeout`) is listed apart as `the files no longer name these, and n8n keeps
  them on update`, and is not counted as a change.
- Under a changed workflow, `changes in your files` and `changed on n8n` are separate, each against the
  version last applied to this environment.
- A difference in something that the old comparison ignored, such as a node parameter named `id`, is a
  change. What n8n adds by itself (default settings, a `webhookId`, an `id` on a node that had none, an
  empty `nodeGroups`) and a resource locator's cached name and URL are no longer reported.
- A warning for a workflow that n8n would refuse to publish: an active workflow whose enabled call
  points at a workflow that is inactive, or excluded in this environment.
- A workflow description that n8n refused is not listed again as a change until you edit it (before, it was
  listed on every plan).

**Commands that now refuse:**

- With an explicit `-e`: n8c's own connection variables (`N8N_BASE`, `N8N_API_KEY`,
  `N8C_CREDENTIAL_ENCRYPTION_KEY` and the database's variables) that are set only in the shell, a shell
  variable that differs from the env file, and a missing env file. `--allow-shell-env` restores the old
  behaviour, where the shell wins (meant for CI).
- An `n8c.config.json` that is not valid JSON. It was ignored before, so the defaults were used. One that
  starts with a byte-order mark is now read.
- An environment name whose upper and lower case differ from its env file (`-e prod` with `.env.PROD`).
- Creating a credential without `data`. Updating one without `data` is still allowed.
- `apply` of a plan saved by 0.5.0, which does not record its environment, n8n address and database: run
  `n8c plan` again. `apply` also refuses a plan made for another environment, n8n address or database, and
  one that was already applied completely.
- `plan` (so also `apply --force` and `restore --apply`) and `pull` in an environment that has no n8n IDs in a
  database that holds other environments' IDs: give each environment a database of its own. An environment
  that already shares one gets a warning.

### Added

**Deploying one tree of files to several environments** (see the README, "Deploy to several
environments"):

- `n8c -e <env> plan|apply` with an env file per environment, read strictly under `-e`;
  `--allow-shell-env` for CI.
- Files may export a function that is called with `{ env, vars }`; `vars.require(name)` and
  `vars.optional(name)` read the environment's variables, and every value read is masked in errors and
  `--debug` output.
- `n8c.overlay.<env>.ts`: `exclude`, `active`, `settings`, `replace`, `forbid`, `credentials`, `nodes` and
  `triggers`. Every problem is listed at once, and a patch that points at nothing is an error.
- `triggers` in the overlay: every enabled webhook, form, chat and MCP trigger must be listed as `signIn`,
  `inactive` or `open`, and `signIn` is checked against what n8n accepts for that node's `typeVersion`.
- References between workflows by token, `{{n8c:workflow:<localId>}}`, or by the raw ID of the default
  environment through `n8c/workflow-ids.json`; `workflowRefs` in the config (`init` writes `"token"`);
  `n8c refs convert [--dry-run]`.
- `environments.<name>` in `n8c.config.json` for `n8nVersion` and `n8nProjectId`.
- One database per environment, checked by `plan`, `apply` and `pull`.
- A workflow that exists in one environment only, through `exclude`.
- `n8c/n8c.types.ts` exports `FileContext` and `EnvOverlay`.
- `n8c.overlay.<env>.ts`, the env files and the `-e` flag in the AGENTS.md section and in the MCP tool
  descriptions.

**An apply that can be resumed:**

- Work goes in the order n8n needs: credentials, a shell for every new workflow, content, called workflows
  first, then deletes. Workflows that call each other in a circle are sent with the closing call disabled,
  published, and sent again.
- Each new n8n ID is saved as soon as n8n returns it, and the state file is rewritten after every step, also
  by `restore --apply`. A stopped apply is continued by running it again.
- A create that gets no clear answer is looked up on n8n instead of being sent again, for workflows and for
  credentials.
- A workflow whose update failed, or whose dependency failed, is not published and not updated while live,
  and the run goes on with unrelated workflows.

**Pull and restore:**

- Outside the default environment, `pull` updates that environment's IDs and database and reports where the
  files and its n8n differ; it writes no file. `--force` writes them, with tokens, and deletes none.
- Files that already give what n8n has stay as they are, byte for byte. Files that read `env` or `vars`,
  that the overlay changes, or that cannot be evaluated are kept and reported, with the fields that differ.
- Excluded folders are never written or deleted, also with `--force`.
- `n8c/workflow-ids.json`, written by a pull from the default environment.
- `restore` outside the default environment needs `--force` to write files, and `restore --apply` needs it
  too; it says which parts it did not restore.

**n8n 3 and every n8n 2.x:**

- `n8nVersion` (`"2"` or `"3"`) picks the API: publish and unpublish, and `projectId` on create for 3 and
  n8n 2.33 and later; activate, deactivate and a transfer into the project for earlier 2.x.
- `plan` and `apply` handle workflow descriptions by n8n version: n8n before 2.16 refuses them on create and
  update, 2.17 to about 2.41 only on create, and later versions take them.

**Other:**

- `scripts/live-smoke.mjs`, a smoke test against a real n8n in Docker.
- Coverage is measured with c8 (lines, statements and functions 100%, branches 96%).

### Changed

- `pull` from the default environment leaves a file that already gives what n8n has as it is, and so keeps
  hand-written code that is in step with n8n. It asks before overwriting, as before.
- `restore` works out every kind before it changes a file, and writes all of them or none.
- The state file now records the environment, n8n host and database of its plan, and is replaced in one
  step (a temporary file, renamed).
- A workflow is created without its description, and the content update carries it. n8c remembers a refused
  create and a refused update apart, so a version that refuses it only on create still gets it on update.
- The README, the architecture diagrams and the site describe several environments, resuming an apply and
  the limits below.

### Fixed

What a user of 0.5.0 could have met:

- A credential that an older database maps by its bare n8n ID was planned as `create`, so an apply could
  make a second one. It is planned as the update `apply` makes.
- An `apply` that stopped partway could create the same workflow or credential again when it was run again.
- On n8n 2.17 to about 2.41, one refused description (on create) switched descriptions off for every later
  call, so they never reached n8n; the message also said that n8n 2.16 added them.
- A workflow renamed in its files, or changed in `settings`, `connections` or `description`, could plan as
  no change; a change that lived only in a `src/<unit>` did too.
- A retried `apply` created a credential a second time, and an `apply` without an n8n connection recorded a
  release that was never deployed. It now skips what was applied and refuses to start without a connection.
- `apply` lost a new workflow's ID when a later step of its row failed, so a retry created a second one.
- Only an HTTP 404 counts as "already deleted".
- `--destroy` now deletes workflows on n8n 2.0 to 2.14, which have no archive endpoint, and its help text no
  longer promises an archive everywhere.
- Moving a new item into `n8nProjectId`: credentials move on every n8n 2.x; a failed move deletes the new item
  instead of leaving a copy that a retry duplicates, and says what to do; a workflow that already belongs to
  the project (n8n 2.3 and later) is no longer deleted again.
- `pull` keeps each credential's `updatedAt`, so `plan` sees an edit made in the n8n UI; it creates no
  generation for a kind that has always been empty; the first pull in a fresh project writes
  `n8c.types.ts`.
- A workflow update no longer sends `staticData`, which rewound the state of a live trigger.
- A 403 about a missing publish permission is called a saved draft only when n8n's message names it, with
  advice that fits.
- The code inliner ignores `import` and `export` text inside comments, strings and template literals, and
  checks its result once more; a `code.ts` is read in module form only when it really exports.
- A file that holds only comments counts as absent; `n8c create node` stubs say what is true.
- `n8c create credential` writes the credential type's real fields, and the MongoDB example selects the
  connection string. Apply failures read "failed".
- From a real n8n: the workflow list has no `description`, so a description set in the files planned as a
  change forever and `pull` dropped one written in the UI; n8n 2.0 to 2.15 refused every workflow built from
  a `nodes/` folder; `src/<unit>` code was not inlined into workflows written by `pull` and `restore`;
  n8n 2.0 to 2.14 answer an archive with 405.
- Node's experimental warning for stripping types is hidden.

### Known limits

These wait for a later release. The README lists them under "Limits in 0.6.0".

- `-e <env> pull --force` and `restore --force` outside the default environment write a workflow ID of that
  environment that n8c does not know, and that stands inside text, into the shared files as it is.
- `restore --apply` deploys the files it kept (they read `env` or `vars`, or the overlay changes them) as
  they are.
- `plan --destroy` lists an excluded workflow that is on n8n with no recorded ID in this environment.
- `-e <env> pull --force` without `n8c/workflow-ids.json`, when prompts hold raw IDs, can write a second
  folder for a prompt.
- A credential renamed on n8n gets its `apply.ts` written again without a hand-written `data` line.
- `refs convert` also converts prompt folders whose source workflow is excluded.
- A `forbid` added after a plan was made is checked after `apply` has read from n8n.
- A missing variable stops the plan before the other problems are listed.
- `restore` does not check one database per environment.
- A file that reads `process.env` directly can pick up a shell value under `-e`.
- Keys an older n8n refuses are still sent; a missing `n8c/workflow-ids.json` does not stop a plan outside the
  default environment; the "files changed since the plan" check ignores a change of only a node's credential;
  an environment name in two Unicode forms is two environments; a database password with an unencoded `/`,
  `?` or `#` before a later `@` is not masked on its own; `create` ignores a broken config file.
- Not tested on Windows.
