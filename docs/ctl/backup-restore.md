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
| `qdrant.snapshot` | Every qdrant collection and alias: a full snapshot through the qdrant API, checked against qdrant's sha256 |
| `manifest.json` | Versions, size and sha256 of each file, `complete` or `incomplete` |

A backup does **not** hold `/etc/qdrant` (the qdrant API key) or `/etc/n8nctl` (the config and the
SMTP password). Keep a copy of `/etc/n8nctl/config.yaml` and `/etc/n8nctl/secrets.yaml` yourself.

`etc-n8n.tar.gz` holds the encryption key, so treat every backup like the key itself. Backups stay
on the server's own disk: a lost disk loses them too. Copying them off the host is up to you
(section 6).

How a backup runs:

- n8n, Postgres and qdrant keep running. Nothing is stopped or restarted.
- It checks free disk first: the size of the database, of `/etc/n8n`, `/var/lib/n8n` and qdrant's
  storage, plus 256 MB. When there is not enough, it stops before writing anything and says how
  much it needs. It never deletes an old backup to make room.
- `manifest.json` is written first as `incomplete` and rewritten as `complete` at the very end, once
  the backup's files are flushed to the disk (`sync`). Old backups are deleted only after that. A run
  that fails or dies, also in a power cut, leaves an incomplete backup.
- If a file in `/var/lib/n8n` changed while it was archived (n8n writes its event log all the
  time), the backup is still complete, and the output and the manifest have a `WARN` line.
- Each run is logged in `/var/log/n8nctl/<time>-backup.log`.

The manifest's field `n8nctlVersion` holds the version of the tool that made the backup: n8c's
version since n8c 0.8.0, n8nctl's before. The name stays so that every backup reads the same way.

## 2. The first backup and the timer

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

From now on the timer that `install` set up, `n8nctl-backup.timer`, runs
`/usr/local/bin/n8c ctl backup --config <the config install used>` on `backup.schedule`. `backup`
never asks a question, so the timer needs no `--yes`. See its last runs:

```bash
journalctl -u n8nctl-backup --no-pager | tail -20
```

`status` fails the check `newest backup` when there is no backup, when the newest one is
incomplete, or when it is older than 48 hours.

## 3. Retention and disk space

After a complete backup, `backup` keeps the newest `backup.keep` complete backups. It deletes the
older ones and every incomplete one (a folder named like a backup whose manifest is missing or
unreadable counts as incomplete), each with a `pruned <name> (...)` line. It never deletes the
backup it just wrote, and never anything in the folder whose name is not exactly a backup's
(`<time>_<n8n version>`). A copy you name `<backup>-copy` is neither counted nor deleted, and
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

To keep fewer, lower `backup.keep` in `/etc/n8nctl/config.yaml`. The next backup deletes the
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

1. Stops n8n.
2. Renames the database `<database>` to `<database>_pre_restore_<time>` and restores `db.dump`
   into a new `<database>`. If that fails, it drops the new database, renames the old one back,
   starts n8n and says `nothing was changed; n8n was started again`.
3. Renames `/etc/n8n` and `/var/lib/n8n` to `<path>.pre-restore-<time>` and unpacks the archives.
4. Stops qdrant, renames `/var/lib/qdrant/storage` to `storage.pre-restore-<time>`, loads the
   snapshot into an empty storage, and starts qdrant.
5. Sets the n8n database role's password to the one in the restored `/etc/n8n/n8n.env`.
6. Starts n8n, waits until it is ready (up to 15 minutes: an older backup means migrations), prints
   `restore complete from <name>` and the `kept` lines below, and then the status report.

`--db-only` does steps 1, 2 and 6 only: `/etc/n8n`, `/var/lib/n8n` and qdrant stay as they are.
So the encryption key stays too: with a backup from a server that had another key (section 5), n8n
cannot decrypt the credentials in the restored database. Restore such a backup without `--db-only`.

It refuses, before it changes anything, a backup that is incomplete, has a file whose size or
sha256 differs from the manifest, holds another database than `postgres.database`, or was made by a
newer n8n (or, without `--db-only`, a newer qdrant) than the installed one. It also refuses when a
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
root, one line at a time, and stop at a line that prints an error. A line that deletes something acts
only while the kept copy is there, so running the lines a second time changes nothing. A line that
starts with `#` is for you to do by hand.
The log `/var/log/n8nctl/<time>-restore.log` has every line.

After a restore, run `sudo n8c ctl install --dry-run`. It should show 0 steps. If the config changed
since the backup was made (for example the SMTP settings), it shows the env file step: run
`sudo n8c ctl install` to write the env file from the config again.

Backups made by n8nctl 0.3.0 to 0.5.1 restore the same way
([switch-from-n8nctl.md](switch-from-n8nctl.md)).

## 5. Restore onto a rebuilt server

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
[upgrade-rollback.md](upgrade-rollback.md).

`backup` run by hand does not survive a dropped connection: the hangup ends it and leaves an
incomplete backup, which the next good backup deletes. Run it in `tmux` or `screen`, or start the
timer's unit instead: `sudo systemctl start n8nctl-backup.service`.

## 8. If something fails

| Message | Meaning |
| --- | --- |
| `ERROR preflight: qdrant is not ready` | qdrant is down; `systemctl status qdrant` |
| `ERROR preflight: postgres does not accept connections` | Postgres is down |
| `ERROR preflight: not enough free disk on <mount> for a backup: needs about N MB ...` | Free space, or lower `backup.keep` |
| `ERROR preflight: <dir> (backup.directory) does not exist; run ...` | Run `sudo n8c ctl install` first |
| `ERROR backup failed at "<step>": ...`, then `ERROR backup incomplete: <folder>` once a step had finished | That backup is incomplete; the next good backup deletes it |
| `backup: another n8c ctl run holds the lock (pid N)` | Another run (often `install`) is going on; the timer tries again the next night |
| `FAIL newest backup ... <name> is incomplete` | The last backup failed; see its log and the journal of `n8nctl-backup` |
| `FAIL newest backup ... <name>, N hours old` | No backup for 48 hours: the timer is not running, or it keeps failing |
| `ERROR preflight: <name> is not a backup in <dir>; complete backups: ...` | Use one of the names listed |
| `ERROR preflight: ... does not match its sha256 in the manifest` | The file changed or the copy is broken; use another backup |
| `ERROR preflight: the database <name> is missing, ...` | Run `sudo systemctl stop n8n`, then `sudo n8c ctl install`: it creates the database, empty, and starts n8n on it. Restore right after that: until then n8n shows its owner setup page. If a `NOTE` names a database an earlier restore kept, that is the old data |

## 9. Known limits

- A backup while n8n runs is not one point in time: the database is dumped first, the files and
  qdrant seconds later. The backup that `upgrade` makes stops n8n first.
- Backups stay on the server's disk. Copies elsewhere are up to you.
- `npm run e2e:ctl:backup` runs backup and restore in containers (Ubuntu 24.04, and 22.04 with
  `UBUNTU=22.04`, x86_64) with real Postgres, n8n and qdrant. No test runs them on a real server.
