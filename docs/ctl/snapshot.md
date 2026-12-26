# Copy a server to another machine with `n8c ctl snapshot`

`n8c ctl snapshot` writes everything another machine needs to become a copy of this server into one
file: a new backup, the config and the secrets file. `n8c ctl install --from <file>` on the other
machine installs n8n with that config and puts the data in. Use it to move to a new server, or to set
up a second machine with the same data, for example to try an upgrade.

It is for a server that `n8c ctl` installed or adopted. For an n8n that was set up by hand, see
[export.md](export.md).

Both machines run Ubuntu 22.04 or 24.04. They need no connection to each other: you copy the file.

## 1. On the old server: write the snapshot

Look first; this changes nothing:

```bash
sudo n8c ctl snapshot --dry-run
```

Then:

```bash
sudo n8c ctl snapshot
```

n8n keeps running. The output names each step, and the last lines say where the file is:

```text
preflight passed: room for the backup and for the snapshot file
snapshot step 1 of 2: a new backup of this host into /var/backups/n8n; n8n keeps running
...
backup complete: 20261226T143855Z_2.49.9, 233 MB
snapshot step 2 of 2: writing /var/backups/n8c-snapshot/n8c-snapshot-20261226T143855Z_2.49.9.tar: the backup 20261226T143855Z_2.49.9 (233 MB), /etc/n8nctl/config.yaml and /etc/n8nctl/secrets.yaml
  this copies the backup once; a large one takes a few minutes
  written; flushing it to the disk
snapshot complete: /var/backups/n8c-snapshot/n8c-snapshot-20261226T143855Z_2.49.9.tar, 233 MB
```

- The file goes into `/var/backups/n8c-snapshot` (root only), or into the folder of `--output`.
- The backup is a normal one: it stays in `backup.directory`, and `backup.keep` counts it.
- It needs free disk for the backup and once more for the file. Without it, it stops before writing
  anything and says how much is missing.
- **The file holds n8n's encryption key, the database password and your secrets file.** Whoever has
  it can read every credential saved in n8n. Copy it over a safe channel and delete the copies you
  no longer need.

| In the file | What it is |
| --- | --- |
| `snapshot.json` | The name of the backup, the time, n8c's version |
| `config.yaml` | The config this run used (`--config`, by default `/etc/n8nctl/config.yaml`) |
| `secrets.yaml` | `/etc/n8nctl/secrets.yaml`, when the server has one |
| `<backup name>/` | The backup folder, as `backup` writes it ([backup-restore.md](backup-restore.md), section 1) |

It is a plain tar file: `sudo tar -tf <file>` lists it.

## 2. Copy the file

Any way you like, as root on both ends. For example, from the new machine:

```bash
scp root@old.example.com:/var/backups/n8c-snapshot/n8c-snapshot-20261226T143855Z_2.49.9.tar /root/
```

Put n8c on the new machine, the same version as on the old server or a later one
([install.md](install.md), section 2).

## 3. On the new machine: install from the file

Look first; this changes nothing:

```bash
sudo n8c ctl install --from /root/n8c-snapshot-20261226T143855Z_2.49.9.tar --dry-run
```

Then:

```bash
sudo n8c ctl install --from /root/n8c-snapshot-20261226T143855Z_2.49.9.tar
```

It shows the plan, asks once (`-y` skips the question), and runs four steps:

```text
install --from step 1 of 4: the config and the secrets file
install --from step 2 of 4: install n8n 2.49.9 and what it needs on this host; this is the long part on a new host
install --from step 3 of 4: unpack the backup 20261226T143855Z_2.49.9 (233 MB) into /var/backups/n8n
install --from step 4 of 4: restore the database (427 MB), n8n's files and qdrant; n8n stops for it and starts again at the end
...
install --from complete: this host runs n8n with the data of the snapshot /root/n8c-snapshot-20261226T143855Z_2.49.9.tar
```

1. **Config and secrets.** With no config on the machine, it writes the one from the file to
   `/etc/n8nctl/config.yaml` (or the path of `--config`), and the secrets file to
   `/etc/n8nctl/secrets.yaml`, both root 600. **A config or a secrets file that is there already is
   kept and used.**
2. **Install**, exactly as `n8c ctl install` ([install.md](install.md)).
3. **Unpack** the backup into `backup.directory`.
4. **Restore**, exactly as `n8c ctl restore` ([backup-restore.md](backup-restore.md), section 4): n8n
   then has the old server's encryption key, database password, workflows, credentials and files.

Before it changes anything it checks that the snapshot fits: the database name, an `n8n.version` that
is not older than the snapshot's n8n, and free disk for the unpacked backup and the restore.

### A config that differs on the new machine

The config travels as it is. When the new machine needs another one (another `nginx.serverName`,
other certificate paths, another address), write it first and the run uses yours:

```bash
sudo mkdir -p /etc/n8nctl
```

```bash
sudo sh -c 'tar -xOf /root/n8c-snapshot-20261226T143855Z_2.49.9.tar config.yaml > /etc/n8nctl/config.yaml'
```

Edit `/etc/n8nctl/config.yaml`, then run step 3. `postgres.database` must stay the same, and
`n8n.version` must not be older than the snapshot's.

With the `nginx` block, the certificate files that the config names must be on the new machine
before the install: they are not in the snapshot.

### If it stops

Every part is safe to run again, so **run the same command again** after fixing what the output names.
A second run uses the config that the first one wrote, skips the install steps that are done and does
not unpack the backup twice. When only the restore failed, the output says to run
`sudo n8c ctl restore <name>` instead, after what the restore itself asks for
([backup-restore.md](backup-restore.md), section 8).

## 4. Afterwards

- **The old server was not changed and its n8n still runs.** Two n8n with the same data both run the
  schedules and answer the webhooks that reach them. Stop the one you do not want before you point
  DNS or the proxy at the new one:

```bash
sudo systemctl stop n8n
```

- What n8n on the old server stored after the snapshot is not on the new machine. For a move without
  that gap, stop n8n on the old server first, run `snapshot` (it works with n8n stopped), and do not
  start it again.
- qdrant on the new machine has a **new API key** (`/etc/qdrant/api-key` is not in a backup). If
  workflows use a qdrant credential, update its key in n8n by hand.
- Delete the snapshot file on both machines when you no longer need it. The restore's `kept` lines
  say what else can go.
