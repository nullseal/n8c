# Upgrade and rollback of n8n with `n8c ctl`

For a server that `n8c ctl install` set up ([install.md](install.md)). You run these commands by
hand over SSH, as root. Backups and restore work as in [backup-restore.md](backup-restore.md).
[README.md](README.md) is the reference for every command.

- `upgrade VERSION` stops n8n, makes a backup, installs another n8n version in place, and writes
  the version into the config.
- `rollback [BACKUP]` puts back the n8n version and the data of a backup, by default the one the
  last upgrade made.

Both run only from the server binary `/usr/local/bin/n8c`. On Node.js they refuse with exit 2,
because `upgrade` may update the Node.js that n8n runs on; `--dry-run` works there.

## 1. Before the first upgrade

**Choose an exact version.** `upgrade` takes a version like `2.50.16`; `latest` and ranges are
refused (exit 2), and so is a version older than 2.49.0, the oldest n8n that `n8c ctl` supports (exit 1). Read n8n's release notes for every version between the installed one and the new
one. npm on the server shows the current tags:

```bash
npm view n8n dist-tags
```

A new major version (for example 3.0.0 from 2.x) also needs `--allow-major`, so that it is never a
typing slip.

**Downtime.** n8n is stopped from the start of the backup until the new version answers. That is
the time of a backup, plus `npm install` of n8n (2 to 3 minutes in the tests, longer on a slow
network), plus the database migrations of the new version at its first start (seconds to many
minutes, depending on the version and the size of the database). Pick a quiet hour. Webhooks that
arrive meanwhile fail.

**Disk.** The upgrade checks it first and refuses with the amount it needs: room for a backup, a
second copy of the n8n package (about 3 GB; the installed one shows its size) and 512 MB on the
file system of `/usr/lib/node_modules`, and 1.5 GB in `/var/tmp` for npm's download cache, which
is removed afterwards.

A `rollback` needs more than that: it restores the backup, so it needs the room of a restore
([backup-restore.md](backup-restore.md), section 3) at a time when the backup is on the disk too.
The upgrade does not refuse for it, but says so before it changes anything:
`WARN the upgrade can run, but a rollback afterwards would not fit: not enough free disk on <mount> for the rollback: needs about N MB (for ...), M MB free`.
With that line, free the space first, or go on knowing that the way back is closed until you do.
`upgrade --dry-run` prints it too.

```bash
sudo du -sh /usr/lib/node_modules/n8n
```

```bash
df -h / /var/tmp
```

**Node.js.** `n8c ctl` keeps the Node.js major it installed. If the new n8n needs a newer release
of that major, the upgrade brings it from the NodeSource repository first and says so in a `NOTE`.
If it needs another major, the upgrade refuses (section 7).

**Keep a copy of the config.** `upgrade` and `rollback` change one line of
`/etc/n8nctl/config.yaml`, the `version:` line in the `n8n:` block, and nothing else: comments,
order and quotes stay. The config is not in any backup.

```bash
sudo cp -p /etc/n8nctl/config.yaml /root/config.yaml.before-upgrade
```

## 2. Upgrade

The dry run checks everything below and changes nothing. It reads the npm registry, so it needs the
network.

```bash
sudo n8c ctl upgrade 2.50.16 --dry-run
```

It refuses, with one `ERROR preflight:` line each and before it changes anything, when:

- n8n was not installed by `n8c ctl`, or its `package.json` is unreadable.
- `n8n.version` in the config is not the installed version.
- The version is the installed one, older (use `rollback`), or a new major without `--allow-major`.
- The npm registry does not have it, or cannot be reached.
- It needs another Node.js major.
- The host does not match the config: `install --dry-run` would change something. The lines name
  the steps.
- A backup could not run (backup folder, Postgres, qdrant), `pg_dump --schema-only` fails as the n8n
  database role, or there is not enough disk.
- The `version:` line of the config cannot be edited (section 7).

It also stops, before these checks, after a `restore` or `rollback` that was cut off or failed
half-way, and prints what to do ([backup-restore.md](backup-restore.md), section 4).

Then run it. Without `--yes` it shows the plan and asks `Proceed? [y/N]`.

```bash
sudo n8c ctl upgrade 2.50.16
```

Right after the `log:` line it prints
`if the connection drops, the run goes on; follow it with: sudo tail -f /var/log/n8nctl/<time>-upgrade.log`.
Then, in order, one `run   <step>` line each:

1. `n8n: stop`.
2. The backup, as `backup` makes it: `backup folder …`, `postgres: db.dump`, `n8n files: …`,
   `qdrant: qdrant.snapshot` (only with the `qdrant` block or `backup.qdrant`), `manifest: sizes, sha256, complete`. Its folder name carries the
   **old** version, for example `20261221T030000Z_2.49.9`, and its manifest says
   `n8nRunning: false`: with n8n stopped, the backup is one point in time.
3. `state: upgrade 2.49.9 -> 2.50.16, backup <name>`: the state file records the rollback point.
4. `Node.js: newest 24.x (n8n needs …)`: only when the `NOTE` said so.
5. `n8n: npm install -g n8n@2.50.16`: in place, up to 3 tries.
6. `config: n8n.version 2.50.16 in /etc/n8nctl/config.yaml`.
7. `n8n env file: N8N_WEBHOOK_URL for n8n <version> in /etc/n8n/n8n.env`: only for an upgrade from
   n8n before 2.30.0 to 2.30.0 or later. n8n 2.30.0 reads the webhook address from
   `N8N_WEBHOOK_URL`, older versions only from `WEBHOOK_URL`, so the env file is written as
   `install` would write it for the new version.
8. `n8n: start and wait until ready`: up to 30 minutes, since the new version migrates the
   database first.

Expected at the end: `upgrade complete: n8n 2.50.16 (was 2.49.9); backup <name>`, then the status
report, last line `all checks passed`.

Then check n8n yourself: log in, open a few workflows, look at the last executions, run a
credential test. Then:

```bash
sudo n8c ctl install --dry-run
```

Expected: `dry run: 0 steps would run, <N> already done`.

Community nodes in `/var/lib/n8n` are not upgraded: they are in the backup and stay as they were.
Update them in n8n's settings if the new version needs it.

## 3. Rollback

`rollback` goes back to a backup: the n8n version it was made with, and **all** its data. What n8n
and qdrant stored after the backup was taken is lost: executions, edited workflows, new
credentials, qdrant points. It says so before it starts:
`NOTE <name> was taken at <time>: what n8n and qdrant stored after that is lost`.

With neither the `qdrant` block nor `backup.qdrant` in the config, or with a backup that holds no qdrant snapshot, qdrant is
left as it is, and the line reads `what n8n stored after that is lost`. With `backup.qdrant`, what other
programs stored in that qdrant since the backup is lost too. When only one of the two has
qdrant, a second `NOTE` says why, as for `restore` ([backup-restore.md](backup-restore.md), section 4).

Without a name it takes the backup of the last upgrade:

```bash
sudo n8c ctl rollback --dry-run
```

```bash
sudo n8c ctl rollback
```

To take another backup, name it (`sudo ls /var/backups/n8n` lists them):

```bash
sudo n8c ctl rollback <name>
```

It checks everything `restore --dry-run` checks ([backup-restore.md](backup-restore.md), section
4). It also refuses a backup of an n8n newer than the installed one (that is `upgrade`), an n8n
that the installed Node.js does not suit, and, when the package changes, a version the npm registry
lacks. It never changes Node.js.

What it does, in order:

1. `n8n: stop`. From here to step 5 n8n cannot start, also after a reboot.
2. `n8n: npm install -g n8n@<version>`: only when the installed version differs. It runs before any
   data is touched, because it is the step that needs the network.
3. `config: n8n.version <version> in /etc/n8nctl/config.yaml`: only when it differs.
4. The steps of `restore`: the database, `/etc/n8n`, `/var/lib/n8n`, qdrant, the role's password.
   The env file in `/etc/n8n` comes back as it was in the backup, with the webhook variable that the
   older n8n reads.
5. `n8n: start and wait until ready`, up to 30 minutes.

Expected at the end: `rollback complete: n8n <version> from <name>`, the `kept` lines of `restore`
and the status report. Remove what the `kept` lines name once n8n works, as after a restore: they
hold a full second copy. Then run `sudo n8c ctl install --dry-run`; it should show 0 steps.

A failed rollback prints what a failed restore prints: either
`nothing was changed; n8n was started again`, or the steps that finished and the commands that put
them back, in order. The line for the config is a comment that says which value to put back.

A rollback that failed after a change, or that a reboot or `kill -9` cut off, keeps n8n from starting
until the host is put back, and `n8c ctl` refuses other runs meanwhile and prints the commands to run:
see the end of section 4 of [backup-restore.md](backup-restore.md).

## 4. The rollback point and retention

`upgrade` always takes a backup first, and `rollback` uses it. Neither needs `backup.schedule` or
`backup.keep`; both need `backup.directory`. Without `backup.keep` no backup is deleted at all, and the
rest of this section does not apply.

The state file `/var/lib/n8nctl/state.json` keeps only the last upgrade. Its backup stays until the
next upgrade names another, even with `backup.keep: 1`; each later backup then prints
`kept <name> (the backup of the last upgrade; rollback uses it)`. So there is at most one backup
more than `backup.keep`. Older rollback points can still be used by name while they exist.

## 5. Backups made by n8nctl

`rollback` takes backups made by n8nctl 0.3.0 to 0.5.1 as well, and the last upgrade that n8nctl
recorded in the state file. See [switch-from-n8nctl.md](switch-from-n8nctl.md).

## 6. A dropped connection, Ctrl-C

`restore`, `upgrade` and `rollback` ignore the hangup of a dropped SSH session, and so do the
programs they run (npm, `pg_dump`, `pg_restore`): each runs in a session of its own. The run goes
on; the terminal shows nothing more. Log in again and follow it:

```bash
sudo tail -f /var/log/n8nctl/<time>-upgrade.log
```

The run is over when the log shows the status report, or an `ERROR` report. Until then a second
run is refused with `another n8c ctl run holds the lock (pid N)`.

Ctrl-C (or `kill`) before the first step, the `Proceed?` question included, ends the run at once,
exit 1: `ERROR SIGINT: stopped before changing anything` (`SIGTERM` for `kill`).
During the steps it prints `ERROR stopping after "<step>" finishes; the host is left consistent`,
lets that step finish, and stops before the next one. The report is that of a failure at the next step
(section 7), with the reason `stopped by SIGINT before this action`. A second Ctrl-C repeats the
line; it does not cut the step short. A `restore` or `rollback` stopped after it changed data keeps
n8n from starting until you have run the printed commands.

## 7. If something fails

Keep the output and the log `/var/log/n8nctl/<time>-<command>.log` of any failed run.

| Message | Meaning, what to do |
| --- | --- |
| `ERROR preflight: n8n.version in <path> is X, but n8n Y is installed; …` | The config was edited by hand. Put the line back to Y; `upgrade` writes the new version itself |
| `ERROR preflight: n8n X is older than 2.49.0, the oldest n8n that n8c ctl supports` | Choose 2.49.0 or a later version |
| `ERROR preflight: … is a new major version …; read n8n's release notes …, then run again with --allow-major` | As it says |
| `ERROR preflight: n8n X needs Node.js N (…), but Node.js vM is installed; switching Node.js majors is not supported by this n8c` | Stay on the installed version |
| `ERROR preflight: n8n X is not in the npm registry` | A typo, or the version was withdrawn |
| `ERROR preflight: install step "<step>" is not done: …` and `the host does not match the config; run \`n8c ctl install\` first …` | Run `sudo n8c ctl install --dry-run`, then `sudo n8c ctl install`, then the upgrade again |
| `ERROR preflight: pg_dump --schema-only as <user> fails: …` | The n8n role cannot dump its database; a backup would fail too |
| `ERROR preflight: not enough free disk on <mount> for the upgrade: needs about N MB …` | Free space, or set or lower `backup.keep` and run `backup` once |
| `ERROR preflight: cannot write n8n.version into <path>: …` | The `version:` line in `n8n:` must be a plain `version: x.y.z` (quotes and a comment are fine), directly in a block-style `n8n:` mapping, once |
| `ERROR upgrade failed at "<step>": …` then `ERROR nothing was changed; n8n was started again` | Failed at the stop, in the backup or at the state record: n8n runs as before. A `backup incomplete: <folder>` line names a folder that the next backup deletes when `backup.keep` is set. Fix the cause, upgrade again |
| `ERROR upgrade failed at "…": …` then `ERROR n8n X is unchanged; what changed: the backup <name>; n8n was started again` | npm or the Node.js update failed before n8n changed, often the network. n8n X runs. Fix the cause, upgrade again |
| `… and perhaps Node.js (see node --version)` | The Node.js update ran; the newer release of the same major still runs the old n8n |
| `ERROR changed so far:` … `ERROR to go back to n8n X with the data of <name>, run: sudo n8c ctl rollback` | The new n8n is installed, or partly, but does not run. Look at `journalctl -u n8n -n 200`. Roll back if it cannot be fixed quickly. Nothing is rolled back by itself |
| `ERROR n8n X is installed and still migrating the database: …` | Not a failure yet. Follow `journalctl -u n8n -f`; run `sudo n8c ctl status` when it is ready. Roll back only if it does not become ready |
| `ERROR preflight: no upgrade is recorded on this host; name the backup to go back to …` | Name a backup: `sudo n8c ctl rollback <name>` |
| `ERROR preflight: <name> is of n8n X, newer than the installed Y; to move to a newer n8n, run \`n8c ctl upgrade X\`` | `rollback` only goes back |
| `ERROR rollback failed at "<step>": …` | As a failed restore: run the printed commands in order |
| `ERROR the rollback to <name>, started at <time>, has not finished; …` (or `the restore of <name>`) | A rollback or restore was cut off or failed, and the host was not put back. Do what the lines below it say |
| `ERROR preflight: the database <name> is missing, …` | `rollback` needs a live database to put aside. See section 8 of [backup-restore.md](backup-restore.md), then run `rollback` again |

After an upgrade that ended in `still migrating`, the state file says the upgrade is `running`
until the next one; `rollback` without a name still takes its backup.

## 8. Known limits

- Switching the Node.js major is not supported. A later version must add it, with a rollback of
  Node.js.
- `rollback` never changes Node.js. After an update within the major, the older n8n runs on the
  newer Node.js release.
- qdrant is not upgraded by `upgrade`; its version stays the one in the config.
- No automatic rollback: a failed upgrade prints the command and leaves the decision to you.
- The backup of an upgrade adds its time to the downtime, because n8n is stopped for it, so that the
  backup is one point in time.
- `npm run e2e:ctl:upgrade` runs upgrade and rollback in containers (Ubuntu 24.04, and 22.04 with
  `UBUNTU=22.04`, x86_64) with real Postgres, Node.js 24, n8n and the musl build of qdrant. No test
  runs them on a real server.
