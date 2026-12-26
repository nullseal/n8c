# `n8c ctl`: the server n8n runs on

`n8c ctl` installs and operates a self-hosted n8n server on one Ubuntu host: n8n from npm under
systemd, Postgres, optionally qdrant (and its Web UI), optionally nginx, and backups, on a
schedule when you set one. It runs as root on that host. The rest of n8c manages what lives inside n8n
(workflows, prompts, credentials) from a laptop or CI; `ctl` manages the host itself. The two do not
overlap.

`n8c ctl` began as a program of its own, n8nctl. Up to n8c 0.11.0 its files on a server still had that
name; `install` renames them ([install.md](install.md), section 10).

The guides, in the order of work:

- [install.md](install.md): a new server, with nginx on this host or on another one.
- [backup-restore.md](backup-restore.md): backups, the timer, retention, restore.
- [upgrade-rollback.md](upgrade-rollback.md): another n8n version, and back.
- [snapshot.md](snapshot.md): copy a server to another machine, in one file.
- [adopt.md](adopt.md): take over an n8n and its Postgres, and a qdrant, that were installed by hand.
- [export.md](export.md): move an n8n that was installed by hand to a clean host.
- [discover.md](discover.md): a config from an n8n stack that `n8c ctl` did not install.
- [switch-from-n8nctl.md](switch-from-n8nctl.md): a host that n8nctl 0.5.1 installed.

[example.yaml](example.yaml) is a config with a comment on every key.

## What it does, and what it does not

- **It supports n8n 2.49.0 and later.** `install` refuses an older `n8n.version`, `upgrade` an older
  target, and `adopt` and `export` an older n8n that runs on the host. A host that n8c installed with
  an older n8n keeps its `status`, `backup`, `restore` and `rollback`; `sudo n8c ctl upgrade <version>`
  moves it to a supported version.
- `install` sets up a fresh host: swap, Node.js from NodeSource (the major the pinned n8n needs),
  Postgres from apt, n8n from npm at the exact version of the config, qdrant from its release with a
  checked sha256 (only with the `qdrant` block), nginx with the n8n server block (only with the
  `nginx` block), and the backup timer (only with `backup.schedule`). It generates the
  database password, the n8n encryption key and the qdrant API key on the host and never overwrites them.
- `install` is safe to run again. A second run changes nothing. A run after a failure, or after a
  change of the config, repairs only what differs.
- **It never takes over software it did not install.** Postgres, n8n, qdrant, nginx, a port in use, a
  Node.js of another major or an n8n at another version are refused before anything changes. `discover`
  reads such a stack and writes a config for it. The one exception is a command of its own:
  `adopt` takes over an n8n that a systemd unit runs, and its Postgres on the same host, and with the
  `qdrant` block also a qdrant that a systemd unit runs ([adopt.md](adopt.md)). `export` only reads
  such an n8n, and writes a backup of it that `restore` takes on a clean host ([export.md](export.md)).
- Without the `qdrant` block, a qdrant on the host is left alone: `install` neither installs nor
  refuses it, `status` does not check it, a backup does not hold it, and `restore` and `rollback`
  do not change it. With `backup.qdrant` its data goes into the backups, and a `restore` or `rollback`
  puts it back ([backup-restore.md](backup-restore.md), section 1a); nothing else changes it. `backup`
  and `status` warn when its unit or folders are such that a restore would refuse them.
- **It takes and deletes backups by itself only when the config says so.** Without `backup.schedule` there
  is no backup timer, and without `backup.keep` no backup is ever deleted
  ([backup-restore.md](backup-restore.md), sections 2 and 3). `upgrade` and `adopt` always make a copy
  first, so `backup.directory` is required.
- It does not obtain TLS certificates, manage the firewall or copy backups off the host.
- No secret goes into its output, its command lines, its logs or a file it did not make for that
  secret.

## Requirements

- Ubuntu 22.04 or 24.04, on x86_64 or aarch64. Anything else is refused.
- Root (`sudo`).
- No Node.js on the host: the server binary carries its own runtime, and `install` sets up the
  Node.js that n8n runs on.
- Outbound HTTPS to the Ubuntu mirrors, `deb.nodesource.com`, `registry.npmjs.org` and `github.com`
  (with the file hosts GitHub redirects downloads to). [install.md](install.md) lists the rest.

## The server binary

Build it in a checkout of n8c. The build needs Deno 2 (`deno compile`) on the machine that builds.

```bash
npm run build:server
```

It writes `dist-server/n8c-linux-x86_64`, `dist-server/n8c-linux-aarch64` and
`dist-server/SHA256SUMS`. `npm run build:server -- --arch x86_64` builds one architecture. The build
reads the ELF header of each binary and fails when its machine does not match its name. The npm
package does not hold `dist-server/`.

Install the binary for the host's architecture (`uname -m`) as `/usr/local/bin/n8c`, after checking
its sha256 ([install.md](install.md), section 2):

```bash
sudo install -m 755 -o root -g root /tmp/n8c-linux-x86_64 /usr/local/bin/n8c
```

The backup timer runs that path. The binary is the whole of n8c: `n8c --version` and the other n8c
commands work from it too.

### Why some commands run only from the binary

`install` and `upgrade` manage the host's Node.js: `install` sets it up, `upgrade` may update it
within its major. n8c from npm runs on Node.js, and a tool must not replace the runtime it runs on.
So `install`, `adopt`, `restore`, `upgrade` and `rollback` run only from the server binary. On Node.js they
refuse, with exit 2:

```text
n8c ctl upgrade runs only from the n8c server binary (/usr/local/bin/n8c), which carries its own runtime; this n8c runs on Node.js (/usr/bin/node), which upgrade may change. --dry-run works here.
```

`--dry-run` of those five changes nothing, so it runs either way. `status`, `backup`, `discover`
and `export` run either way too.

## Commands

```text
n8c ctl install [--dry-run] [-y] [--config PATH]
n8c ctl install --from FILE [--dry-run] [-y] [--config PATH]
n8c ctl status [--json] [--config PATH]
n8c ctl backup [--dry-run] [--config PATH]
n8c ctl snapshot [--dry-run] [--output FOLDER] [--config PATH]
n8c ctl restore BACKUP [--db-only] [--dry-run] [-y] [--config PATH]
n8c ctl upgrade VERSION [--allow-major] [--dry-run] [-y] [--config PATH]
n8c ctl rollback [BACKUP] [--dry-run] [-y] [--config PATH]
n8c ctl discover [--output PATH]
n8c ctl export [--dry-run] [--output FOLDER]
n8c ctl adopt [--undo] [--dry-run] [-y] [--config PATH]
```

`n8c ctl --help` prints the same list with one line on each option. `ctl` reads its own arguments:
n8c's options (`-e`, `--allow-shell-env`, `--pipe`, `--debug`) go with n8c's own commands, not with
`ctl` (exit 2).

| Command | What it does |
| --- | --- |
| `install` | Preflight, then every install step not yet done, then the status report |
| `status` | One line per check: services, versions, ports, memory caps, disk, swap, the newest backup, and an unfinished restore, rollback or adopt. A `WARN` line fails nothing. Changes nothing |
| `backup` | Writes a backup into `backup.directory`, then, with `backup.keep`, deletes the backups beyond it |
| `snapshot` | Makes a backup and writes it, the config and the secrets file into one file, for `install --from` on another machine. Changes nothing else ([snapshot.md](snapshot.md)) |
| `install --from FILE` | On another machine: writes the snapshot's config when there is none, installs, and restores the snapshot's backup |
| `restore BACKUP` | Puts back the database, n8n's files and qdrant from a backup. `BACKUP` is a folder name in `backup.directory`, not a path |
| `upgrade VERSION` | Stops n8n, makes a backup, installs n8n `VERSION` and writes it into the config |
| `rollback [BACKUP]` | Goes back to the n8n version and the data of a backup, by default the one the last upgrade made |
| `discover` | Reads the n8n stack on a host that `n8c ctl` did not set up and writes a config for it. Changes nothing |
| `export` | Writes a backup of an n8n that was installed by hand, in the form of `backup`, for `restore` on a clean host. Changes nothing else |
| `adopt` | Takes over an n8n and its Postgres that were installed by hand: a safety copy, then `n8c ctl`'s n8n on the same database. With the `qdrant` block also a qdrant, whose data moves as a snapshot; on a host whose n8n is `n8c ctl`'s already, that alone |
| `adopt --undo` | Goes back to what `adopt` took over last, the qdrant or the n8n, also after an adopt that was cut off |

**What a run prints.** Every command that changes the host prints one line per step before it runs it
(`run   <action>`, or `apply <step>: <reason>` for `install`), and the same lines go into its log
`/var/log/n8c/<time>-<command>.log`. A step that takes long is never silent:

```text
run   postgres: db.dump
      still running after 30s: postgres: db.dump
      still running after 1m 0s: postgres: db.dump
      took 1m 12s: postgres: db.dump
```

`still running` comes every 30 seconds; `took` comes at the end of every step that ran 10 seconds or
longer, also one that failed. `backup`, `export`, `upgrade`, `restore` and `rollback` also print what
the backup holds:

```text
backup holds: made 2026-12-26T14:38:55.000Z with n8n 2.49.9: db.dump 223 MB (the database was 427 MB), etc-n8n.tar.gz 1 MB, var-lib-n8n.tar.gz 9 MB, qdrant.snapshot 1 MB
```

Options:

| Option | Meaning |
| --- | --- |
| `--config PATH` | The host config. Default `/etc/n8c/config.yaml`. Not with `discover` or `export` |
| `--output PATH` | `discover`: write the config to `PATH`, which must not exist. Default: print it. `export`: the folder in which it makes the backup's own folder. Default `/var/backups/n8n` |
| `--dry-run` | Show what the command would change, and change nothing. Takes no lock and writes no log |
| `-y`, `--yes` | Do not ask before changing the host (`install`, `restore`, `upgrade`, `rollback`, `adopt`) |
| `--db-only` | `restore` only: put back the database; n8n's files and qdrant stay as they are |
| `--allow-major` | `upgrade` only: allow another major version of n8n |
| `--undo` | `adopt` only: put back the n8n or the qdrant that was taken over last |
| `--json` | `status` only: print the report as JSON (`ok`, `checks`, `warnings`) |
| `--version` | Print the version |
| `-h`, `--help` | Print the usage |

`upgrade` takes an exact version like `2.50.16`; `latest` and ranges are refused.

Without `--yes`, `install`, `restore`, `upgrade`, `rollback` and `adopt` print the dry run as `Plan:` and ask
`Proceed? [y/N]`. Without a terminal they need `--yes` (exit 2). `backup` never asks, so the timer
runs it as it is.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success. For `status`: every check passed. For a dry run: the plan was made |
| 1 | A check or step failed: a failed status check, a preflight refusal, a failed step, a declined question, the lock held by another run, an unfinished restore, rollback or adopt, or not root |
| 2 | A usage, config or unexpected error, printed as one line without a stack trace. Also: no terminal without `--yes`, and the refusal on Node.js |

The backup timer and the guides depend on these codes. n8c's own commands exit 1 on any error;
`ctl` keeps its three codes.

### Runs that change the host

`install`, `backup`, `restore`, `upgrade`, `rollback` and `adopt` take the host-wide lock
`/run/n8c.lock`. A second run meanwhile stops with
`another n8c ctl run holds the lock (pid N)`, exit 1. The kernel drops the lock when the run ends, so
a crashed run leaves no stale lock. A dry run takes no lock.

After a `restore` or `rollback` that was cut off or failed half-way, none of them runs until the host
is put back. Each prints what happened and the commands to run, and exits 1; so do their dry runs. n8n
does not start meanwhile ([backup-restore.md](backup-restore.md), section 4).

After an `adopt` that was cut off, only `adopt` and `adopt --undo` run, to finish it or to go back
([adopt.md](adopt.md), section 6). Do not start an n8n by hand meanwhile.

Each real run writes its log to `/var/log/n8c/<time>-<command>.log`, readable by root only: the
console lines plus every command it ran and its exit code. Never stdin, environment values or file
contents, which is where secrets travel.

`restore`, `upgrade`, `rollback` and `adopt` go on when the SSH session drops: they ignore the hangup, and
each program they run has a session of its own. Follow them with `sudo tail -f` on the log the run
names. Ctrl-C stops them between two steps, never in the middle of one
([upgrade-rollback.md](upgrade-rollback.md), section 6). `adopt` and `adopt --undo` no longer stop once
they have stopped an n8n: they go on until one runs again ([adopt.md](adopt.md), section 3).

## The config and the secrets

The config is `/etc/n8c/config.yaml` (or `--config PATH`). It holds no secrets.
[example.yaml](example.yaml) has every key, and [install.md](install.md), section 3, says what each
one allows.

- YAML 1.2. Unknown keys are refused anywhere in the file.
- A problem prints one line, `config: <key>: <message>`, and exits 2. Messages name keys, never
  values.
- A value still `"FILL IN"` (from `discover`) is refused with the key it stands at.
- `upgrade` and `rollback` change one line of it, `version:` in the `n8n:` block, and nothing else:
  comments, order and quotes stay.

`install` writes n8n's env file itself. A setting of n8n that the file does not have, such as
`GENERIC_TIMEZONE`, goes in `n8n.env` as `NAME: 'value'`. A setting whose value is a secret goes in
`n8nEnv` of the secrets file instead. Both end up at the end of the env file, sorted by name, and a
change restarts n8n at the next `install`. The rules are in [install.md](install.md), section 3.

The secrets you write yourself go in `/etc/n8c/secrets.yaml`, root:root 600: the SMTP password,
only with an `n8n.smtp` block, as `smtpPassword: '<the password>'`, the `n8nEnv` mapping, and
`qdrantApiKey` for the qdrant in `backup.qdrant`. Every
other secret is generated on the host by `install`:

| File | What it holds |
| --- | --- |
| `/etc/n8n/encryption-key` | n8n's encryption key (root:root 600) |
| `/etc/n8n/n8n.env` | n8n's settings, with the database password, the SMTP password and the `n8nEnv` secrets (root:root 600). systemd hands them to n8n |
| `/etc/qdrant/api-key` | qdrant's API key (root:qdrant 640) |
| `/etc/qdrant/qdrant.env` | The same key for systemd, which hands it to qdrant (root:root 600) |

A backup holds `/etc/n8n`, so the encryption key and the database password. It holds neither
`/etc/n8c` nor `/etc/qdrant`: keep a copy of the config and `secrets.yaml` off the host.

## Files and paths on a host

Up to 0.11.0 these had the name n8nctl. On such a host every command goes on working on the old names, and
the next `install` renames them ([install.md](install.md), section 10).

| Path | What it is |
| --- | --- |
| `/usr/local/bin/n8c` | The server binary |
| `/etc/n8c/config.yaml` | The config |
| `/etc/n8c/secrets.yaml` | The SMTP password, the `n8nEnv` secrets and `qdrantApiKey` (root 600) |
| `/var/lib/n8c/state.json` | What `n8c ctl` installed, the folders it created, the last upgrade and an adoption (root 600) |
| `/var/lib/n8c/pending/` | Restarts and reloads a run still owes a service, so that the next run does them. `restore` there is the record of an unfinished restore or rollback, `adopt` and `adopt-qdrant` that of an unfinished adopt |
| `/etc/systemd/system/n8n.service.d/n8c-restore.conf` | Only during a restore or rollback, and after an unfinished one: keeps n8n from starting |
| `/var/log/n8c/` | One log per run that changes the host |
| `/run/n8c.lock` | The host-wide lock; it holds the pid of the run that has it |
| `/etc/systemd/system/n8c-backup.service` | Only with `backup.schedule`. One backup: `ExecStart=/usr/local/bin/n8c ctl backup --config <path>` |
| `/etc/systemd/system/n8c-backup.timer` | Only with `backup.schedule`: starts the service then |
| `/etc/n8n`, `/var/lib/n8n` | n8n's settings and files; the unit `n8n.service` |
| `/usr/lib/node_modules/n8n` | The n8n package (`npm install -g`) |
| `/etc/qdrant`, `/var/lib/qdrant`, `/usr/local/bin/qdrant` | qdrant; the unit `qdrant.service` |
| `/usr/local/share/qdrant-web-ui/<version>` | The qdrant Web UI, with the `qdrant.webUi` block |
| `/etc/nginx/sites-available/n8n` | The n8n server block, with the `nginx` block |
| `/swapfile` | The swap file, unless `system.swapSize` is `0` |
| `backup.directory` | The backups, root:root 700. `adopt-<time>` and `adopt-qdrant-<time>` there are the safety copies of an `adopt`; `backup` never deletes them |

The files `install` writes name `n8c ctl` in their header (`Managed by n8c ctl` or
`Written by n8c ctl install`); `n8n.service` has no header. The state file lets `install` tell its
own work from software it must not take over.

## Known limits

- `N8N_PROXY_HOPS=1` assumes exactly one proxy in front of n8n: the nginx on this host, or yours on
  another host. Behind a CDN or a load balancer n8n sees the wrong client address. The setting is not
  configurable.
- On x86_64, qdrant is its static musl build: the gnu build of 1.18.1 does not start on Ubuntu 22.04.
  The two builds were not compared for speed.
- On a kernel without IPv6, nginx listens on IPv4 only, and `install` removes the link of Ubuntu's
  default site, which would stop nginx from starting there.
- Swap has not been tested on a real machine: containers refuse `swapon`.
- Switching the Node.js major is not supported, and `rollback` never changes Node.js.
- No automatic rollback, and backups stay on the host's own disk.
- `discover` and `export` read what a running process shows ([discover.md](discover.md), section 6;
  [export.md](export.md), section 5).
- The server binary is about 125 MB and carries all of n8c, although only `ctl` runs there. On the
  host, `ctl` runs on Deno's Node.js compatibility layer. The unit tests run on Node.js, and
  `npm run e2e:ctl:full` runs them on Deno too; the end-to-end suites run the binary.
- The npm package carries the `ctl` code too, which is of no use on a laptop.
- No test runs on a real server. The end-to-end suites run in containers.
- A second `rollback` without a name restores the same backup again. Its `NOTE` says that what n8n
  stored since that backup is lost.
- The commands that messages name, such as `sudo n8c ctl rollback` after a failed upgrade, leave out
  `--config`. Add it when your config is not at the default path.
- A backup run by hand and killed while qdrant writes its snapshot can leave the snapshot in
  `/var/lib/qdrant/snapshots`, or in `snapshotsPath` of `backup.qdrant`.
- When the installed n8n's version cannot be read, `restore` skips the check that the backup is not of
  a newer n8n.
- The disk estimate of a backup counts `/etc/n8n`, `/var/lib/n8n` or qdrant's `storage` as 0 when it
  is a symbolic link. A restore puts a real folder where the link was
  ([backup-restore.md](backup-restore.md), section 9).
- With the `nginx` block, a second `install` removes any symbolic link at
  `/etc/nginx/sites-enabled/default`, also one of yours.
- The same port for two services, or 5432 for n8n or qdrant, is not refused before `install` starts.
- `discover` puts values of the host into the config's comments as they are, so terminal escape
  characters in them reach the screen.
- `discover` and `export` run `nginx -T`, which creates nginx's log files when they are missing.
- `upgrade` and `rollback` replace a `config.yaml` that is a symbolic link with a file.
- Supply chain: n8n is pinned by its version only, and its dependencies are not pinned; npm runs their
  install scripts as root. `npm run build:server` does not check the Deno runtime it downloads, and
  `SHA256SUMS` is not signed.
- `npm run e2e:ctl:full` ignores `UBUNTU` and always runs on Ubuntu 24.04.

## Tests

The unit tests run on Node.js against `FakeRunner`, which keeps files and commands in memory:

```bash
node --test 'test/ctl/**/*.test.ts'
```

`npx tsc -p tsconfig.ctl.json` checks `src/ctl` and `test/ctl` with strict types.

The end-to-end suites build the server binary and run it in Docker containers with systemd. They need
Docker and Deno 2. They run on Ubuntu 24.04; `UBUNTU=22.04` before the command runs the smoke,
install, backup, upgrade, switch, export and both adopt suites on Ubuntu 22.04.

| Command | What it runs |
| --- | --- |
| `npm run e2e:ctl` | Smoke test: the binary on a bare Ubuntu. `ARCH=aarch64` runs the aarch64 binary |
| `npm run e2e:ctl:full` | The unit tests on Deno, then `status` on a host with real Postgres, nginx, Node.js and qdrant and a stand-in for n8n |
| `npm run e2e:ctl:install` | A real install with and without the `nginx` block, re-runs, refusals, the qdrant Web UI and `discover`. 10 to 40 minutes |
| `npm run e2e:ctl:backup` | A real install, then backup, retention and restore |
| `npm run e2e:ctl:upgrade` | A real install, then upgrade and rollback, a dropped session and Ctrl-C. About 30 minutes |
| `npm run e2e:ctl:rename` | A host installed by the released n8c 0.11.0, with the old names, then this `n8c ctl`: every command before and after the rename, the rename killed after each change, the refusals, and the way back |
| `npm run e2e:ctl:switch` | A host installed by the n8nctl 0.5.1 binary, then `n8c ctl`: the rename, then n8nctl's backup restores. `N8NCTL_BIN` names that binary |
| `npm run e2e:ctl:adopt` | A host where n8n was installed by hand, with real data, a qdrant and an nginx that are not n8c's: `discover`, `adopt`, the adopted host, `backup.qdrant`, `adopt --undo`, failures, Ctrl-C and kills, then upgrade, rollback and an undo after an upgrade. About 25 minutes |
| `npm run e2e:ctl:adopt-qdrant` | A host where n8n and a qdrant with an API key were installed by hand: `adopt` takes over both, and qdrant alone while a client writes without a pause; backup and restore, `adopt --undo`, failures and kills, a qdrant without a key. About 10 minutes |
| `npm run e2e:ctl:export` | A host where n8n was installed by hand, with real data: refusals and `export`, the host unchanged; then a clean host: `install`, `restore`, and all of the data there. About 10 minutes |

The slow suites need about 4 GB free in the Docker VM: n8n alone is about 3 GB installed.
