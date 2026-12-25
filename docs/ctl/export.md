# Move an n8n that was installed by hand to a clean host

For a host where n8n was installed from npm, with its database in a Postgres on the same host, port
5432. `n8c ctl export` runs there and writes a backup in the form of `n8c ctl backup`. A clean host
that `n8c ctl install` set up then takes it with `n8c ctl restore`. The clean host can also be the same
machine after a new install of Ubuntu. You run these commands by hand over SSH.
[README.md](README.md) is the reference for every command.

There are two ways from an n8n that somebody set up by hand to `n8c ctl`:

- `export`, this page: the old host stays as it is, and n8n starts anew on a clean one.
- `adopt`: `n8c ctl` takes over the host in place ([adopt.md](adopt.md)).

What `export` writes:

- a dump of n8n's database;
- n8n's `.n8n` folder, with binary data and community nodes, owned by the user `n8n` as on a host of
  `n8c ctl`;
- n8n's encryption key and an env file in the form of `n8c ctl`: n8n's settings, its database password,
  and its SMTP password if it has one;
- a manifest with the versions, and the size and sha256 of each file.

What it never does:

- It does not stop or restart n8n, change Postgres (no role, owner or login rule) or install anything.
  The only thing it writes is its own folder. It takes no lock and writes no log.
- It needs no `/etc/n8nctl/config.yaml`. It reads n8n's settings from the running process and from the
  `.env` in n8n's working folder, as `discover` does.
- It never prints a secret or puts one on a command line.

## 1. On the old host

1. Put the server binary on the host ([install.md](install.md), section 2). An n8c installed from npm
   works here too.
2. Write a config for the new host, and complete it ([discover.md](discover.md), sections 2 and 3).
   Delete the `qdrant` block unless the new host is to get a qdrant:

```bash
sudo n8c ctl discover --output /root/n8c-config.yaml
```

3. Look at what the export would hold. This writes nothing:

```bash
sudo n8c ctl export --dry-run
```

It prints either every problem it found, as `ERROR preflight: …` with exit 1 (section 4), or this:

```text
preflight passed
found n8n 2.49.9 (pid 812), run as the user node, from /usr/lib/node_modules/n8n
found n8n's files in /home/node/.n8n (12 MB)
found the database n8n (80 MB) in Postgres 16.4, with the role n8n_user
settings that differ in the export (now -> in the export):
  DB_POSTGRESDB_HOST: "localhost" -> "127.0.0.1"
  …
  N8N_USER_FOLDER: "/home/node" -> "/var/lib/n8n"
other settings in the export: GENERIC_TIMEZONE, N8N_LICENSE_ACTIVATION_KEY, N8N_METRICS
settings that n8n has now and that are not in the export: MY_SERVICE_TOKEN
nginx is not in the export
export: /var/backups/n8n/20261213T030000Z_2.49.9 (dry run)
would backup folder /var/backups/n8n/20261213T030000Z_2.49.9
would postgres: db.dump
would n8n files: etc-n8n.tar.gz, var-lib-n8n.tar.gz
would manifest: sizes, sha256, complete
dry run: nothing written
```

   Read every `WARN` line (section 3). To keep a setting that is not in the export, put it in `n8n.env` of
   the new host's config, or in `n8nEnv` of its `/etc/n8nctl/secrets.yaml` when its value is a secret.

4. Write the export:

```bash
sudo n8c ctl export
```

It makes a folder of its own in `/var/backups/n8n`, or in the folder that `--output` names. That folder
must be root's, like every folder above it, and no other user may write in them; so not one below `/tmp` or
`/home/<user>`. A missing one is made, open to root only. The last
lines name the export and the steps that follow.

n8n runs on during the export. The dump is one point in time; the files are copied as they are, as in
`n8c ctl backup`. What n8n writes after the export is not in it, so make the export right before the move.

**The folder holds n8n's encryption key and its passwords.** It is open to root only. Keep every copy so,
and delete those you no longer need. `export` never deletes an older one.

## 2. On the new host

1. Install Ubuntu 22.04 or 24.04, put the binary and the config from section 1 there, and the secrets that
   `discover` names in its header into `/etc/n8nctl/secrets.yaml` ([install.md](install.md), section 3).
   The config must keep these values, which the last lines of `export` name:
   - `postgres.database` and `postgres.user`. `restore` refuses another database name. With another user
     n8n cannot log in after the restore, until step 5.
   - `n8n.version`: the version of the old host. A newer one works too: n8n then migrates the database at
     its first start. `restore` refuses an older one.
   - `n8n.port` and `n8n.listenAddress`, until the restore is done: n8n starts with those of the export, and
     `restore` asks for it at those of the config. With others it waits 15 minutes and then reports a
     failure, although n8n may run. Change them in the config before step 5. When it has happened, do not
     run the lines that `restore` prints to go back: run step 5, which puts it right.
2. Set it up:

```bash
sudo n8c ctl install
```

3. Copy the folder of the export into `backup.directory` of the new host and make it root's. `<name>` is
   the name of the folder; do not change it:

```bash
sudo chown -R root:root /var/backups/n8n/<name>
```

```bash
sudo chmod 700 /var/backups/n8n/<name>
```

```bash
sudo chmod 600 /var/backups/n8n/<name>/*
```

4. **Stop n8n on the old host**, or both run every active workflow. Then restore
   ([backup-restore.md](backup-restore.md), section 4):

```bash
sudo n8c ctl restore <name>
```

   n8n then runs with the old encryption key, so it reads the credentials it saved. The database role has
   the old password. Accounts, workflows, executions and API keys are those of the old host. The empty
   database and the folders that `install` made are kept aside, as with every restore.

5. Run `install` once more. It writes n8n's settings from the config where the export has others, such as
   another domain, and changes nothing when they are the same:

```bash
sudo n8c ctl install
```

6. Point the proxy or the DNS name at the new host, sign in, and run `sudo n8c ctl backup`.

The way back is the old host: it is as it was. Start its n8n again.

**The same machine.** Copy the folder to another machine before you wipe the disk, and check the copy
against the sha256 values in `manifest.json`.

## 3. What the export does not hold

`export` names each of these that it finds:

| Line | What to do |
| --- | --- |
| `settings that n8n has now and that are not in the export: …` | A variable that n8n itself does not read, or a setting that `n8c ctl`'s config refuses; for those a second line says why |
| `WARN the database is … here and … in the export`, `WARN the database user is …` | `n8c ctl` does not take the old name, such as `postgres` or `n8n-prod`. The data is restored under the new one: use that in the config |
| `WARN the dump is of Postgres N …` | A dump cannot go into an older Postgres. `install` takes Ubuntu's: 14 on 22.04, 16 on 24.04. For a newer one, add an apt source with it to the new host before `install` |
| `WARN n8n's webhook address is …`, `WARN n8n's editor address is …` | n8n gives out `https://<n8n.domain>/` on the new host. Tell whoever calls the old address |
| `WARN n8n listens on <address> here …` | On a host with another address the restore ends with an n8n that does not get ready. Step 5 of section 2 puts that right |
| `WARN DB_POSTGRESDB_SSL… not in the export …` | They fit the old Postgres only. Take them out of the new host's config and secrets file before `install`, or n8n does not start there |
| `WARN N8N_RUNNERS_MODE is external …` | The task runners are a program of their own. Set them up on the new host, or take the setting out of the config |
| `WARN n8n's SMTP settings are not in the export …` | Complete `n8n.smtp` in the config, and `smtpPassword` in the secrets file |
| `WARN <name> points into <folder>/.n8n here …` | The export has the new path. Write it into the config too |
| `WARN <names> name paths outside n8n's folder …` | Copy what is there to the new host yourself |
| `WARN <N> symbolic links in <folder>/.n8n …` | The links are in the export, what they point at is not |
| `WARN a qdrant runs on this host …` | Move its collections with qdrant's own snapshots |
| `WARN var-lib-n8n.tar.gz: … file changed as we read it` | n8n wrote to a file meanwhile, mostly a log |

nginx and its certificates are never in an export. Neither are the files of the file nodes in
`~/.n8n-files`; a line under the settings says so when there are some.

## 4. If something fails

Exit codes: 0 done or planned, 1 refused or failed, 2 wrong options or an unexpected error.

`ERROR preflight: <problem>`, then `ERROR export stopped before writing anything`: nothing was written.

| Message | What to do |
| --- | --- |
| `export must run as root (use sudo)` | Run it with `sudo` |
| `no running n8n was found; …` | Start n8n: its settings are read from the running process |
| `could not see whether n8n runs …`, `the environment of n8n … could not be read …`, `the user that n8n runs as could not be read …`, `export could not see the address …` | n8n was starting or stopping. Run export again |
| `<N> n8n processes run here …` | Stop the ones that are not the one to move |
| `n8n X runs here, and n8c ctl supports n8n 2.49.0 and later; …` | Upgrade that n8n to 2.49.0 or later first, the way it was installed, then run export again |
| `n8n (pid N) runs in a container …`, `n8n's database is sqlite …` | Not supported. [discover.md](discover.md), section 4, says what can be moved by hand |
| `n8n runs in queue mode here …` | `n8c ctl` runs n8n as one process. Let the queue finish and change to the regular mode |
| `n8n reads settings from the files of N8N_CONFIG_FILES …`, `n8n reads <names> from files …`, `<path>/.env … could not be read …` | Set those values in n8n's environment and restart n8n |
| `n8n's Postgres is on …`, `… listens on port …` | Only a Postgres on this host, port 5432, is exported. When it is on this host under another name, set `DB_POSTGRESDB_HOST` to 127.0.0.1 |
| `n8n's database password … is not set`, `… has a character …` | Give the role a password of letters and digits, put it in n8n's settings, restart n8n |
| `the role … cannot log in to … over 127.0.0.1 …` | Let `pg_hba.conf` allow that login: `pg_dump` uses it |
| `psql was not found …`, `… pg_dump of the same version is missing …` | Install `postgresql-client-<N>` in the version of the server |
| `… in a tablespace of its own …` | Move the tables or indexes back to `pg_default`: the new host does not have the tablespace |
| `<path>/.n8n is a link to …, which belongs to …` | Give the folder to the user n8n runs as, when it is n8n's |
| `the database … uses the extension …, which only a superuser of Postgres can create …` | `restore` could not load the dump. Remove the extension when nothing uses it |
| `nothing names the script that n8n … runs …`, `the version of the running n8n … could not be read …` | Write the full path of n8n into `ExecStart=` of its unit, and restart n8n |
| `no domain of n8n was found …`, `n8n's domain: found …, which n8c does not take …` | Set `N8N_HOST` in n8n's settings to the host name, in lower case, and restart n8n |
| `n8n's user folder is …`, `n8n's folder … does not exist …`, `neither N8N_USER_FOLDER nor HOME is set …` | Check the two variables in n8n's environment |
| `n8n's encryption key was not found …`, `… differ …`, `… could not be read …` | Look at `N8N_ENCRYPTION_KEY` and at `encryptionKey` in `.n8n/config` |
| `n8n's encryption key holds …, which systemd would change …` | [discover.md](discover.md), section 4, "A key that systemd changes" |
| `--output …: … belongs to …`, `… other users can write …`, `… is not a folder`, `… is in n8n's own folder …`, `… letters, digits …` | Name a folder of root's own, such as one in `/root` or `/var/backups` |
| `not enough free disk on … for an export …` | Free the space, or name a folder on another disk with `--output` |

`ERROR export failed at "<action>": <detail>`: the unfinished export is removed, and n8n runs as before.
`permission denied for table …` means that the database holds a table that n8n's role cannot read, such as
one of another program.

An export that was cut off by Ctrl-C, a dropped connection or a reboot stays, marked as incomplete:
`restore` refuses it. It can hold secrets, so delete it.

## 5. Known limits

- The room it needs is counted as the size of the database and of `.n8n` together. An export is compressed,
  so it takes less.
- `nodeVersion` in the manifest is `unknown`: `export` does not run the Node.js of another user to ask.
- An extension that is not part of Ubuntu's Postgres is not noticed when Postgres trusts it. The restore then
  fails and puts the new host back as it was.
- `discover`, which `export` uses, runs `nginx -T`, which creates nginx's log files when they are missing.
- Tested in containers on Ubuntu 22.04 and 24.04, each from old host to new host of the same release
  (`npm run e2e:ctl:export`), not on a real server.
