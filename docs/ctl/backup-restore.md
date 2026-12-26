# Backups and restore with `n8c ctl`

For a server that `n8c ctl install` set up ([install.md](install.md)). You run these commands by
hand over SSH, as root. [README.md](README.md) is the reference for every command.

## 1. What a backup is

`sudo n8c ctl backup` writes one folder, `<backup.directory>/<UTC time>_<n8n version>/`, for
example `/var/backups/n8n/20261221T023000Z_2.49.9/`. The folder is root:root 700 and every file in
it is root:root 600.

| File | What it holds |
| --- | --- |
| `db.dump` | The n8n database (`pg_dump -Fc` as the n8n role), read back with `pg_restore -l` |
| `etc-n8n.tar.gz` | `/etc/n8n`: **the encryption key and the database password** |
| `var-lib-n8n.tar.gz` | `/var/lib/n8n`: n8n's own files, community nodes, binary data |
| `qdrant.snapshot` | Only with the `qdrant` block or `backup.qdrant` (section 1a) in the config. Every qdrant collection and alias: a full snapshot through the qdrant API, checked against qdrant's sha256 |
| `manifest.json` | Versions, size and sha256 of each file, the size of the database (`databaseBytes`), `complete` or `incomplete` |

The two archives hold the folders' contents, also when a folder is a symbolic link to another disk.

A backup does **not** hold `/etc/qdrant` (the qdrant API key) or `/etc/n8c` (the config and the
SMTP password). Keep a copy of `/etc/n8c/config.yaml` and `/etc/n8c/secrets.yaml` yourself.

`etc-n8n.tar.gz` holds the encryption key, so treat every backup like the key itself. Backups stay
on the server's own disk: a lost disk loses them too. Copying them off the host is up to you
(section 6).

How a backup runs:

- n8n, Postgres and qdrant keep running. Nothing is stopped or restarted.
- With neither the `qdrant` block nor `backup.qdrant`, a backup does not look at qdrant, holds no `qdrant.snapshot` and is
  complete without it. Its manifest says `"qdrantVersion": "none"`.
- It checks free disk first: the size of the database, of `/etc/n8n`, `/var/lib/n8n` and qdrant's
  storage, plus 256 MB. When there is not enough, it stops before writing anything and says how
  much it needs. It never deletes an old backup to make room.
- `manifest.json` is written first as `incomplete` and rewritten as `complete` at the very end, once
  the backup's files are flushed to the disk (`sync`). Old backups are deleted only after that. A run
  that fails or dies, also in a power cut, leaves an incomplete backup.
- If a file in `/var/lib/n8n` changed while it was archived (n8n writes its event log all the
  time), the backup is still complete, and the output and the manifest have a `WARN` line.
- Each run is logged in `/var/log/n8c/<time>-backup.log`.

The manifest's field `databaseBytes` holds the size of the database on the server just before the
dump (`pg_database_size`). A dump is compressed, so it is much smaller than the database it becomes
again; `restore` and `rollback` use this number to know how much room they need (section 3).
Backups made by n8c 0.11.0 and earlier do not have it.

- After a backup, and in `backup --dry-run`, a line
  `WARN a restore of <name> would not fit on this host now: not enough free disk on <mount> for a restore: needs about N MB (for ...), M MB free`
  says that a restore of this backup would be refused today. The backup is complete and the exit
  code stays 0: free the space before you need the restore, not when you do.

The manifest's field `n8cVersion` holds the version of n8c that made the backup. In backups of 0.11.0 and
earlier it has the name `n8nctlVersion`; `restore` and `rollback` read both. New backups have it under both
names: 0.11.0 would take a backup without `n8nctlVersion` for broken, and its retention would delete it.

## 1a. A qdrant that you installed yourself

A qdrant on this server that `n8c ctl` did not install, its release binary under a systemd unit of
yours, can go into the same backups while it stays yours. The other way is to have `n8c ctl adopt` take it
over, with its data: from then on it is `n8c ctl`'s own ([adopt.md](adopt.md), section 8). For the first way,
describe it under `backup:` and leave the `qdrant` block out:

```yaml
backup:
  directory: /var/backups/n8n
  qdrant:
    unit: vector-db.service
    httpPort: 6333
    storagePath: /opt/vector-db/storage
    snapshotsPath: /opt/vector-db/snapshots
```

The two folders are `storage_path` and `snapshots_path` under `storage:` in qdrant's own config. Without
them qdrant uses `./storage` and `./snapshots`, which start at the unit's `WorkingDirectory=`. If this
qdrant needs an API key, put it into `/etc/n8c/secrets.yaml` (root:root 600;
[install.md](install.md), section 3):

```yaml
qdrantApiKey: '<the API key>'
```

Then check both directions. The first line makes a backup, and prints a `WARN` line for each reason
why a restore would refuse this qdrant. The second line needs a backup that holds the snapshot, checks
everything a restore checks, that backup included, and changes nothing:

```bash
sudo n8c ctl backup
```

```bash
sudo n8c ctl restore <name> --dry-run
```

What `n8c ctl` does with this qdrant:

- **Backup:** `qdrant.snapshot` as in the table above, while qdrant runs. The manifest has the version
  that the running qdrant reports. The backup stops before it writes anything when the unit is not
  active, qdrant does not answer on `127.0.0.1:<httpPort>`, refuses the key, or a folder is not there.
  A backup needs this qdrant from then on: while it is down, there is no backup of n8n either.
  A unit or a storage folder that a restore would refuse does not stop it: the backup is made, with a
  line `WARN the backup can be taken, but restore would refuse this qdrant: …` and the same exit code.
  `backup --dry-run` and the backup of `upgrade` print it too.
- **Restore and rollback replace its data** with the backup's, as step 4 in section 4 says. What was
  stored in this qdrant since the backup is lost, **also what programs other than n8n stored there**.
  To put back n8n alone, take `backup.qdrant` out of the config for that run.
- `status` says whether the unit is active and qdrant ready. Its line `qdrant restore` says whether the
  unit and the folders allow a restore; when not, it is a `WARN` with the reason, not a failed check.
- Nothing else. With this block `install`, `upgrade` and `adopt` do not change this qdrant, and
  `n8c ctl` never edits its unit, binary or config.

`n8c ctl discover` writes this block with the values it finds ([discover.md](discover.md), section 2).

A restore loads the snapshot with a qdrant that it starts for that time in the transient unit
`n8c-qdrant-restore`. It runs as yours does: the program and arguments of `ExecStart=`, `User=`,
`Group=`, `EnvironmentFile=` and `WorkingDirectory=`. The new storage folder gets the owner and mode of
the old one. Some units cannot be run like that. `restore` refuses them before it changes anything, and
`backup` and `status` warn of them:

| The unit has | What to do |
| --- | --- |
| `Environment=` | Move the settings into a file and name it with `EnvironmentFile=` |
| `DynamicUser=` | Give it a user of its own with `User=` |
| `PassEnvironment=`, `RootDirectory=`, `RootImage=` or `BindPaths=` | Not supported |
| `ExecStart=` with a variable, an argument with a space, a script, Docker or another wrapper | Name the qdrant program and plain arguments in `ExecStart=` |
| A file that systemd has not read, or a qdrant that has not been restarted since `ExecStart=` changed | `sudo systemctl daemon-reload`, and a restart of the unit |

`User=` is optional: without it, qdrant runs as root. `StateDirectory=` and a relative `storage_path` work.
A `storagePath` that is a mount point is refused, and warned of, because a restore renames the folder.
A qdrant that does not run can be restored; a `NOTE` then says that its version and key were not checked.

## 2. The first backup and the timer

> **Without `backup.schedule` in the config nobody takes backups.** `n8c ctl` sets up no timer of its own
> accord. Then the only backups are those you make with `sudo n8c ctl backup`, and the one `upgrade` makes.

1. A dry run. It checks root, that n8n is n8c's, the backup folder (root:root 700), Postgres,
   qdrant and free disk, and lists what it would do. Expected last line: `dry run: nothing written`.

```bash
sudo n8c ctl backup --dry-run
```

2. The first backup, by hand, in a quiet hour. It takes about as long as `pg_dump` of the database
   plus copying `/var/lib/n8n` and qdrant's data. Expected last line:
   `backup complete: <name>, <size> MB`.

```bash
sudo n8c ctl backup
```

3. `status` now passes every check, `newest backup` included. Expected last line:
   `all checks passed`.

```bash
sudo n8c ctl status
```

The timer is optional. To have backups taken by themselves, set `backup.schedule` in
`/etc/n8c/config.yaml`, a systemd `OnCalendar` value, and run `sudo n8c ctl install`:

```yaml
backup:
  directory: /var/backups/n8n
  schedule: "*-*-* 02:30:00"
  keep: 7
```

`install` then sets up `n8c-backup.timer`, which runs
`/usr/local/bin/n8c ctl backup --config <the config install used>` on `backup.schedule`. `backup`
never asks a question, so the timer needs no `--yes`. Take the key out and run `install` again, and the
timer and its service `n8c-backup.service` are removed; the backups stay. See the timer's last runs:

```bash
journalctl -u n8c-backup --no-pager | tail -20
```

With `backup.schedule`, `status` fails the check `newest backup` when there is no backup, when the newest
one is incomplete, or when it is older than 48 hours. Without it, `status` does not check the timer, and
no backup or an old one is no failure: the line says when the newest was taken, and
`backup.schedule is not set`. An incomplete or unreadable newest backup still fails.

## 3. Retention and disk space

**What a restore needs.** A restore replaces nothing in place: it loads the backup beside what is
there and renames the old data aside (section 4). So it needs room for a second copy, on the file
system of each path, plus 256 MB:

| Path | Room |
| --- | --- |
| `/var/lib/postgresql` | The database as large as it was when backed up (`databaseBytes`), plus the write-ahead log (WAL) that Postgres writes while it loads it: as much again, up to the server's `max_wal_size` (1 GB by default). The size of the live database does not count: it is renamed, not copied |
| `/var/lib/n8n` | Three times the two n8n archives (not with `--db-only`) |
| qdrant's home | Twice the snapshot (not with `--db-only`; with `backup.qdrant` also once in `snapshotsPath`) |

Example: a 3.5 GB database with the default `max_wal_size` needs about 4.8 GB in
`/var/lib/postgresql`, whatever the size of `db.dump`.

A backup without `databaseBytes` (n8c 0.11.0 and earlier) gets an estimate instead: four times the
size of `db.dump`, or the size of the live database when that is more. For a database whose rows
compress badly, such as a large `execution_data`, that is far more than the restore takes. When a
restore is refused on the estimate, the message says so (section 8).

Pruning is optional. **Without `backup.keep` n8c deletes no backup**, not even an incomplete one, and
the disk fills up in time: look at it now and then, and remove what you do not need by hand
(`sudo rm -r <backup.directory>/<name>`), but not the backup of the last `upgrade`, which `rollback` uses.
The rest of this section is about a config with `backup.keep`.

After a complete backup, `backup` keeps the newest `backup.keep` complete backups. It deletes the
older ones and every incomplete one (a folder named like a backup whose manifest is missing or
unreadable counts as incomplete), each with a `pruned <name> (...)` line. It never deletes the
backup it just wrote, and never anything in the folder whose name is not exactly a backup's
(`<time>_<n8n version>`, or `<time>_unknown` when the version could not be read). A copy you name `<backup>-copy` is neither counted nor deleted, and
`status` and `restore` do not take it for a backup either.

The backup of the last `upgrade` is the rollback point ([upgrade-rollback.md](upgrade-rollback.md)).
It stays even beyond `backup.keep`, until the next upgrade names another, with the line
`kept <name> (the backup of the last upgrade; rollback uses it)`. So there is at most one backup
more than `backup.keep`.

`backup.keep` complete backups stay on the disk, plus the rollback point of the last upgrade, plus
one being written. Look at the size of the first backup, and choose `keep` so that `keep + 2`
backups fit with room to spare:

```bash
sudo du -sh /var/backups/n8n/*
```

```bash
df -h /
```

To keep fewer, lower `backup.keep` in `/etc/n8c/config.yaml`. The next backup deletes the
surplus.

## 4. Restore

`restore` takes the **name** of a backup folder in `backup.directory`, not a path. List them:

```bash
sudo ls /var/backups/n8n
```

Look at the plan first. The dry run checks every file's size and sha256 against the manifest, the
database name, the versions and free disk, and changes nothing:

```bash
sudo n8c ctl restore <name> --dry-run
```

Then run it. Without `--yes` it shows the plan again and asks `Proceed? [y/N]`. Without a terminal
it needs `--yes` (exit 2).

```bash
sudo n8c ctl restore <name>
```

What it does, in order:

1. Stops n8n, and keeps it from starting until step 6, also after a reboot ("If the run is cut
   off" below).
2. Renames the database `<database>` to `<database>_pre_restore_<time>` and restores `db.dump`
   into a new `<database>`. If that fails, it drops the new database, renames the old one back,
   starts n8n and says `nothing was changed; n8n was started again`.
3. Renames `/etc/n8n` and `/var/lib/n8n` to `<path>.pre-restore-<time>` and unpacks the archives.
4. Stops qdrant, renames `/var/lib/qdrant/storage` to `storage.pre-restore-<time>`, loads the
   snapshot into an empty storage, and starts qdrant. With `backup.qdrant` that is your unit and your
   `storagePath`. This step needs a qdrant in the config, in either block, and a snapshot in the
   backup (below).
5. Sets the n8n database role's password to the one in the restored `/etc/n8n/n8n.env`.
6. Lets n8n start again, starts it and waits until it is ready (up to 15 minutes: an older backup
   means migrations). Then it prints `restore complete from <name>`, the `kept` lines below and the
   status report.

`--db-only` does steps 1, 2 and 6 only: `/etc/n8n`, `/var/lib/n8n` and qdrant stay as they are.
So the encryption key stays too: with a backup from a server that had another key (section 5), n8n
cannot decrypt the credentials in the restored database. Restore such a backup without `--db-only`.

A backup and the config can disagree about qdrant. `restore` then puts back everything else, leaves
qdrant as it is, says so in one line and exits as it does otherwise:

- `NOTE <name> holds a qdrant snapshot, but the config has no qdrant block; qdrant is left as it is`
- `NOTE <name> holds no qdrant snapshot; qdrant is left as it is`

A snapshot does not say who installed its qdrant. A backup made with the `qdrant` block restores into a
qdrant of `backup.qdrant`, and the other way round, unless the snapshot is of a newer qdrant than the one
there. The API key is not part of it: each qdrant keeps its own.

It refuses, before it changes anything, a backup that is incomplete, has a file whose size or
sha256 differs from the manifest, holds another database than `postgres.database`, or was made by a
newer n8n (or, when it restores qdrant, a newer qdrant) than the installed one. It also refuses when a
file is missing, `/etc/n8n/n8n.env` holds no database password, Postgres is down, the live database is
missing (section 8), or there is not enough free disk. A backup of an older n8n is allowed,
with a `NOTE`: n8n migrates the database when it starts.

Nothing is deleted. At the end it prints one `kept` line for each thing it renamed aside, with the
command that removes it. Check n8n first (log in, open a workflow, run a credential test), then
remove them, because they hold a full second copy:

```text
kept  the old database as n8n_pre_restore_<time>: remove with: runuser -u postgres -- psql -c "DROP DATABASE n8n_pre_restore_<time>"
kept  /etc/n8n.pre-restore-<time>: remove with: rm -rf /etc/n8n.pre-restore-<time>
```

The next restore's preflight lists, as `NOTE` lines, what earlier restores kept aside.

If a restore fails after it changed something, it prints `ERROR restore failed at "<step>"`, the
steps that finished, and the exact commands, in order, that put the host back as it was. A step
marked `(part of it)` failed and could not undo itself; n8n then stays stopped. Run the commands as
root, one line at a time, and stop at a line that prints an error. A line that deletes or renames your
data acts only while the kept copy is there, so running the lines a second time does no harm. A line
that starts with `#` is for you to do by hand.
The log `/var/log/n8c/<time>-restore.log` has every line.

Until the commands have put the host back, n8n does not start, also after a reboot, and `n8c ctl`
refuses every run that would change the host. The last two commands let n8n start again
(`rm -f /var/lib/n8c/pending/restore ...`) and start it. Only a restore that failed at its last
step, the start of n8n and the wait for it, has let n8n start already: its data is all in place then,
and `n8c ctl` runs as usual.

**If the run is cut off** (a reboot, a power cut, `kill -9`), nothing is reported at that moment. The
run has left two files: `/var/lib/n8c/pending/restore`, its record, and the drop-in
`/etc/systemd/system/n8n.service.d/n8c-restore.conf`, with which systemd refuses to start n8n while
the record is there:

```text
Assertion failed on job for n8n.service.
```

So n8n never starts on a database that is still empty, where it would show its owner setup page. Ask
what to do; this changes nothing:

```bash
sudo n8c ctl install --dry-run
```

It exits 1 and prints `ERROR the restore of <name>, started at <time>, has not finished; ...`, what the
run kept (the database `<database>_pre_restore_<time>` and the `.pre-restore-<time>` folders), a
`pgrep` command that shows whether a program of the run, such as `pg_restore`, still runs, and the
commands that put the host back. Wait until that `pgrep` prints nothing, then run the commands as
above. They are right whichever step the run was cut off in. Then restore again. `install`, `backup`
(also one that the timer starts), `restore`, `upgrade` and `rollback` say the same and stop, and `status` fails
with `unfinished restore`.

After a restore, run `sudo n8c ctl install --dry-run`. It should show 0 steps. If the config changed
since the backup was made (for example the SMTP settings), it shows the env file step: run
`sudo n8c ctl install` to write the env file from the config again. After a restore of a backup from
0.11.0 or earlier it shows that step too, because the file's comments have the old name; `install` then
writes it without a restart of n8n.

Backups made by n8nctl 0.3.0 to 0.5.1 restore the same way
([switch-from-n8nctl.md](switch-from-n8nctl.md)).

## 5. Restore onto a rebuilt server

`n8c ctl snapshot` and `n8c ctl install --from` do the steps of this section in two commands, with
the config in the same file: [snapshot.md](snapshot.md). By hand:

1. Install the new server with `n8c ctl install` and the same `config.yaml` ([install.md](install.md)).
   It gets a new encryption key and new passwords.
2. Copy the backup folder into `backup.directory` on the new server and make it root's:

```bash
sudo chown -R root:root /var/backups/n8n/<name>
```

```bash
sudo chmod 700 /var/backups/n8n/<name>
```

```bash
sudo chmod 600 /var/backups/n8n/<name>/*
```

3. Restore it as in section 4. n8n then runs with the old encryption key and the old database
   password, so the credentials it saved work again.
4. qdrant on the new server has a **new API key** (`/etc/qdrant/api-key` is not in the backup). If
   n8n workflows use a qdrant credential, update its API key in n8n by hand.

## 6. Copies off the server

Not done by `n8c ctl`. If you copy backups elsewhere, copy the whole folder, keep it as private as
the encryption key, and copy it back into `backup.directory` before a restore. The manifest's
sha256 values let `restore --dry-run` prove that the copy is whole.

## 7. A dropped connection, Ctrl-C

`restore` goes on when the SSH session drops: it ignores the hangup, and so do the programs it runs
(`pg_restore`, `tar`). Log in again and follow it with `sudo tail -f` on the log that the run named.
Ctrl-C stops it between two steps, with the same report as a failure. See section 6 of
[upgrade-rollback.md](upgrade-rollback.md). A reboot or `kill -9` cuts it off: see the end of section 4.

`backup` run by hand does not survive a dropped connection: the hangup ends it and leaves an
incomplete backup, which the next good backup deletes when `backup.keep` is set. Run it in `tmux` or
`screen`, or, with `backup.schedule`, start the timer's unit instead:
`sudo systemctl start n8c-backup.service`.

## 8. If something fails

| Message | Meaning |
| --- | --- |
| `ERROR preflight: qdrant is not ready` | qdrant is down; `systemctl status qdrant` |
| `ERROR preflight: vector-db.service (backup.qdrant.unit) is not active`, `qdrant (vector-db.service) is not ready: ...` | Your own qdrant is down, or `httpPort` is wrong |
| `ERROR preflight: qdrant (<unit>) answers HTTP 401 to GET /collections; ...` | Put its API key into `/etc/n8c/secrets.yaml` as `qdrantApiKey` |
| `ERROR preflight: <path> (backup.qdrant.storagePath) has no folder collections in it, ...` | Name the folder that holds `collections`, often one level further down |
| `ERROR preflight: n8c installed qdrant on this host, ...`, `n8c ctl adopt took the qdrant of <unit> over; ...` | Use the `qdrant` block, not `backup.qdrant` |
| `ERROR preflight: <unit> cannot be restored: ...` | See the table in section 1a |
| `WARN the backup can be taken, but restore would refuse this qdrant: ...`, `WARN qdrant restore ...` in `status` | Fix it now, as the table in section 1a says: the backups hold the snapshot, but `restore` cannot put it back yet |
| `WARN could not check whether restore would refuse this qdrant: ...` | The check itself failed; `sudo n8c ctl restore <name> --dry-run` says whether a restore works |
| `ERROR backup failed at "qdrant (<unit>): qdrant.snapshot": qdrant wrote <file>, but it is not in <folder>; ...` | `snapshotsPath` is wrong. The snapshot was deleted again through qdrant's API |
| `ERROR preflight: postgres does not accept connections` | Postgres is down |
| `WARN a restore of <name> would not fit on this host now: ...` | The backup is fine. Free the space it names, so that a restore is possible when you need one (section 3) |
| `ERROR preflight: not enough free disk on <mount> for the restore: needs about N MB (for ...), M MB free` | Free space on that file system: old `*.pre-restore-*` copies and `*_pre_restore_*` databases of earlier restores are the first place to look (section 4) |
| The same line, ending `; the room for the database is an estimate from the size of db.dump, because <name> does not record the size of its database: a new backup does` | The backup is from n8c 0.11.0 or earlier, and the estimate may be far too high. Free the space it asks for. If this is the current data and n8n still runs, take a new backup instead: it records the real size |
| `ERROR preflight: not enough free disk on <mount> for a backup: needs about N MB ...` | Free space, or set or lower `backup.keep` |
| `ERROR preflight: <dir> (backup.directory) does not exist; run ...` | Run `sudo n8c ctl install` first |
| `ERROR backup failed at "<step>": ...`, then `ERROR backup incomplete: <folder>` once a step had finished | That backup is incomplete; the next good backup deletes it when `backup.keep` is set, else remove it by hand |
| `backup: another n8c ctl run holds the lock (pid N)` | Another run (often `install`) is going on; the timer tries again at its next time |
| `FAIL newest backup ... <name> is incomplete` | The last backup failed; see its log in `/var/log/n8c`, and the journal of `n8c-backup` when the timer ran it |
| `FAIL newest backup ... <name>, N hours old` | Only with `backup.schedule`. No backup for 48 hours: the timer is not running, or it keeps failing |
| `ERROR preflight: <name> is not a backup in <dir>; complete backups: ...` | Use one of the names listed |
| `ERROR preflight: ... does not match its sha256 in the manifest` | The file changed or the copy is broken; use another backup |
| `ERROR the restore of <name>, started at <time>, has not finished; ...` (or `the rollback to <name>`) | A restore or rollback was cut off or failed, and the host was not put back. Do what the lines below it say (end of section 4) |
| `ERROR preflight: the database <name> is missing, ...` | Run `sudo systemctl stop n8n`, then `sudo n8c ctl install`: it creates the database, empty, and starts n8n on it. Restore right after that: until then n8n shows its owner setup page. If a `NOTE` names a database an earlier restore kept, that is the old data |

## 9. Known limits

- A backup while n8n runs is not one point in time: the database is dumped first, the files and
  qdrant seconds later. The backup that `upgrade` makes stops n8n first.
- Backups stay on the server's disk. Copies elsewhere are up to you.
- `backup.qdrant` is for one qdrant on this server that answers over plain HTTP on 127.0.0.1. It is not
  for a qdrant cluster, one that keeps its snapshots in S3, or an old one that reports no sha256 for a
  snapshot.
- A unit that requires the one in `backup.qdrant` (`Requires=`) stops with it during a restore, and
  systemd does not start it again: start it yourself.
- The qdrant that loads the snapshot has no limits of your unit, such as `LimitNOFILE=`, and none of its
  sandbox settings.
- When `/etc/n8n`, `/var/lib/n8n` or qdrant's storage folder is a symbolic link, a restore renames
  the link and puts a real folder in its place. Removing the kept `.pre-restore-<time>` then removes
  only the link; the old data stays where it pointed. The free-disk check counts such a folder as 0.
- `npm run e2e:ctl:backup` runs backup and restore in containers (Ubuntu 24.04, and 22.04 with
  `UBUNTU=22.04`, x86_64) with real Postgres, n8n and qdrant. No test runs them on a real server.
