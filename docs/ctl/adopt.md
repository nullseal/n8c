# Take over an n8n that was installed by hand

For a host where n8n was installed from npm and a systemd unit runs it, with its database in a
Postgres from Ubuntu packages on the same host, port 5432. `n8c ctl adopt` keeps the data where it is
and replaces how n8n is run. Afterwards `install`, `status`, `backup`, `restore`, `upgrade` and
`rollback` work on the host as on one that `install` set up. You run these commands by hand over SSH.
[README.md](README.md) is the reference for every command.

The other route leaves this host as it is and moves the data to a clean one: [export.md](export.md).

`adopt` is the only command that takes over software n8c did not install: n8n with its Postgres, and,
when the config has the `qdrant` block, a qdrant (section 8). Every other command still refuses it.

What it does:

- The database stays in the same Postgres, under the same name, with the same role and password.
- The encryption key, the database password and n8n's files are copied to where `n8c ctl` keeps them.
- The old unit is stopped and disabled. Its file, the old `.n8n` folder and the old n8n package stay:
  they are the way back. A unit named `n8n.service` is replaced by `n8c ctl`'s; its file and drop-ins
  are in the safety copy, and so are the files the unit reads settings from (`EnvironmentFile=`).
- The normal `install` steps run: login rules in `pg_hba.conf`, n8n's settings, the unit, and whatever
  else the config asks for, such as the backup timer when `backup.schedule` is set.

What it leaves alone: other databases and roles in the same Postgres, and every other program on the
host, such as MongoDB or nginx, and a qdrant when the config has no `qdrant` block. The data of such a
qdrant can go into `n8c ctl`'s backups all the same, with `backup.qdrant`
([backup-restore.md](backup-restore.md), section 1a). `adopt` never
changes n8n's version. One package may be added to
Postgres: a plain `apt-get install postgresql` leaves out `postgresql-contrib`, which `n8c ctl` wants. It
is added while the old n8n still runs, and only when apt says that it changes no other package.

## 1. Before you start

1. Put the server binary on the host ([install.md](install.md), section 2).
2. Write the config from what runs there. `discover` fills in most of it:

```bash
sudo install -d -m 700 /etc/n8nctl
```

```bash
sudo n8c ctl discover --output /etc/n8nctl/config.yaml
```

3. Complete it ([discover.md](discover.md), section 3):
   - Replace every `"FILL IN"` and look at every `check` comment.
   - **Delete the `nginx` block** to leave an nginx on this host alone. With the block, an nginx that n8c
     did not install is refused.
   - **A qdrant of yours that a systemd unit runs:** discover has written `backup.qdrant`, and the
     `qdrant` block is a comment. You choose one of two:
     - **Leave both as they are,** and the qdrant stays as it is, with its data in the backups. Read the
       comment above `backup.qdrant`, since `restore` and `rollback` then replace the data in this
       qdrant. Delete `backup.qdrant` to leave this qdrant out of the backups too.
     - **Have `adopt` take that qdrant over too:** take the `# ` off the `qdrant` block and delete
       `backup.qdrant`, as the comment in the file says. Read section 8 first.
   - **Delete the `qdrant` block** when it is not a comment and no qdrant runs here that `adopt` is to
     take over: with it, `install` would add one.
   - Put the settings that the header lists as secrets into `/etc/n8nctl/secrets.yaml` under `n8nEnv`
     (root:root 600; [install.md](install.md), section 3).
   - A setting that points into the old `.n8n` folder must point at the same place under
     `/var/lib/n8n/.n8n`, or go when it is n8n's default.
   - `backup.schedule` and `backup.keep` are commented out. Set them if n8c is to take backups by itself
     and to delete old ones ([backup-restore.md](backup-restore.md), sections 2 and 3).
   - Keep `n8n.version`, `n8n.port`, `n8n.listenAddress` and `n8n.domain` as n8n has them now.
4. Look at the plan. It changes nothing:

```bash
sudo n8c ctl adopt --dry-run
```

It prints either every problem it found, as `ERROR preflight: …` with exit 1 (section 6), or the plan:

```text
preflight passed
found n8n 2.49.9, run by the systemd unit n8n-hand.service as the user node, from /usr/lib/node_modules/n8n
found n8n's files in /home/node/.n8n (12 MB)
found the database n8n (80 MB) and its role n8n_user in the Postgres on this host
Node.js v24.1.0 is used as it is, unless n8n 2.49.9 needs a newer release of the same major: then install updates it, which every program that uses it gets
n8n package: the one in /usr/lib/node_modules/n8n is used as it is
n8n is down from the stop of the old unit until the new one is ready, with the copy of 12 MB in between
database role n8n_user: loses no rights
memory limits: none now -> high 4G, max 5G
settings that change (now -> after):
  DB_POSTGRESDB_HOST: "localhost" -> "127.0.0.1"
  …
  N8N_USER_FOLDER: "/home/node" -> "/var/lib/n8n"
settings carried by the config and the secrets file: GENERIC_TIMEZONE, N8N_LICENSE_ACTIVATION_KEY
settings that n8n has now and loses: MY_SERVICE_TOKEN, N8N_METRICS
  to keep one, stop here and put it in n8n.env of the config, or in n8nEnv of /etc/n8nctl/secrets.yaml when its value is a secret
left as they are: /home/node/.n8n, the unit file of n8n-hand.service (disabled), /etc/default/n8n, every other database and program on this host
would safety copy in /var/backups/n8n/adopt-20261213T030000Z: db.dump, the unit's files, /etc/default/n8n
would mark the run as unfinished
would encryption key: /etc/n8n/encryption-key
would database password: /etc/n8n/n8n.env
would n8n package, Node.js and swap: what install needs
would stop and disable n8n-hand.service
would n8n user and folders: /etc/n8n, /var/lib/n8n
would copy /home/node/.n8n to /var/lib/n8n/.n8n, owned by n8n
would record n8n and postgres in the state file
would install: every step that is not done yet
would check that n8n.service runs n8n and finish
dry run: nothing changed
```

Read these lines before you go on:

- **`settings that n8n has now and loses`**: the new n8n does not get them. Add each one you need to
  the config or the secrets file, and run the dry run again. A `PATH` of n8n's own and npm's settings
  (`npm_config_…`) are listed here too. Think twice before you carry a `PATH`: `n8c ctl`'s n8n then
  finds `node` through it. Two kinds of lines can follow:
  - `<name>: to keep it, set <key>`: `n8c ctl` writes this setting itself, from a key of the config
    that is not set. The SMTP settings are such: add the `n8n.smtp` block, and `smtpPassword` to the
    secrets file, or n8n sends no mail afterwards.
  - `<name> cannot be kept: the config refuses it (…)`: `n8c ctl` cannot run n8n with it. After the
    take-over n8n answers at `/healthz` again, for example, when the old n8n had `N8N_ENDPOINT_HEALTH`:
    change what asks it under the old name.
- **`settings that change`**: `n8c ctl` always writes these itself. A secret shows as `set`. Most say the
  same thing in another form: the address of Postgres, n8n's folder, its public address,
  `NODE_ENV=production`, `N8N_PROXY_HOPS` for the proxy in front. One can change what workflows do: with
  `N8N_BLOCK_ENV_ACCESS_IN_NODE` set to `true`, expressions and Code nodes cannot read `$env`. That is the
  default of n8n 2 and later; on an older n8n it is a change, so look for `$env` in your workflows first.
  Three more lines here are about a value that stays as it is and means something else afterwards:
  - `<name>: ~ in it is "<old home>" -> "/var/lib/n8n"`: `~` in a setting you carry means the new home.
  - `<name>: its relative path counts from "<old folder>" -> "/var/lib/n8n"`: use an absolute path.
  - `<old home>/.n8n-files, which n8n's file nodes may use: not carried -> …`: adopt copies only
    `.n8n`. Copy the files that workflows need, make the user `n8n` their owner, and change the path
    in those workflows.
- **`… holds a path …`**: a setting you carry points at a place outside n8n's old folder, or has a
  relative path (`./x`). The new n8n runs as the user `n8n`, which must be able to read it there, and
  write it where n8n does.
- **`memory limits: …`**: what `n8c ctl`'s unit allows n8n, from `n8n.memory…` in the config. At `max` the
  system ends n8n and starts it again.
- **`Postgres: apt adds the package …`**: see above.
- **`n8n is down …`**: how much is copied while n8n is down.
- **`the home of the user n8n becomes /var/lib/n8n`**, when the user `n8n` exists with another home: a
  login with SSH keys or a cron job of that user no longer finds what is in the old home.
- **`database role … loses …`**: `n8c ctl` takes `SUPERUSER`, `CREATEDB`, `CREATEROLE` and
  `REPLICATION` from a role that is a superuser or whose password is stored as MD5. n8n does not need
  them. The line has the SQL that gives them back.

The dry run also works with an n8c from npm. The run itself needs the server binary.

## 2. When n8n logs in as `postgres`

`n8c ctl` never uses Postgres's own superuser, so `adopt` refuses that n8n. `postgres` is also the user
n8n uses when `DB_POSTGRESDB_USER` is not set. Give n8n a role of its own first. The commands below use
the database `n8n`, the schema `public` and the role `n8n_user`; change them to yours. Make a dump
first:

```bash
sudo sh -c 'umask 077 && cd / && sudo -u postgres pg_dump -Fc -d n8n >/root/n8n-before-role.dump'
```

Stop n8n (`sudo systemctl stop <unit>`), then open the database with `sudo -u postgres psql -d n8n` and
paste:

```sql
CREATE ROLE n8n_user LOGIN;
ALTER DATABASE n8n OWNER TO n8n_user;
GRANT ALL ON SCHEMA public TO n8n_user;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.oid::regclass AS name FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.objid = c.oid
        AND d.deptype IN ('a', 'e', 'i') AND d.classid = 'pg_class'::regclass)
  LOOP
    EXECUTE format('ALTER TABLE %s OWNER TO n8n_user', r.name);
  END LOOP;
END $$;
```

Give the role a password of letters and digits. In the same `psql`, this asks for it and shows nothing:

```text
\password n8n_user
```

Put the role and its password into n8n's settings (`DB_POSTGRESDB_USER`, `DB_POSTGRESDB_PASSWORD`),
start n8n, check that it works, and set `postgres.user` in the config to the role.

## 3. Run it

Pick a time when nobody uses n8n: executions that run at that moment are cut off, and webhooks get no
answer. n8n is down while its files are copied and the new n8n starts. A folder with gigabytes of
binary data takes minutes. The dump, Node.js and the n8n package come first, while the old n8n still
runs.

```bash
sudo n8c ctl adopt
```

It prints the plan and asks `Proceed? [y/N]`; `--yes` skips the question. The last lines, after the
status report:

```text
adopt complete: n8n 2.49.9 runs from n8c ctl's n8n.service, on the same database
safety copy: /var/backups/n8n/adopt-20261213T030000Z (n8c never deletes it; it holds a dump of the database and the old n8n's settings files)
no longer used; remove them once you are sure, after which there is no way back: the old unit file /etc/systemd/system/n8n-hand.service, /etc/default/n8n (it still holds the old n8n's settings, maybe its database password and key), the old folder /home/node/.n8n
to go back to the old n8n: sudo n8c ctl adopt --undo
next: sudo n8c ctl backup, then sudo n8c ctl status
```

The safety copy goes into `backup.directory`, which the config needs also without `backup.schedule`. It
(root only) holds a dump of the database (`db.dump`), the old unit file and its
drop-ins (`unit/…`), the files the unit reads settings from (`env/…`), n8n's `.env` if it had one
(`dotenv`), and a record of what adopt found (`adopt.json`; no secrets). `backup` never deletes it. The
settings files can hold the database password and the encryption key. A key that is only in n8n's own
folder is not in the copy: it is in `/etc/n8n/encryption-key` and in the old place.

The run goes on when the SSH session drops. Follow it with `sudo tail -f` on the log it names, in
`/var/log/n8nctl`. Ctrl-C before the old n8n is stopped ends the run between two actions, and n8n was
never down. From the stop on, Ctrl-C only prints a line: the run goes on until an n8n runs again. The same
holds for `adopt --undo`.

## 4. Check the result

Log in to n8n, open a credential (which proves the encryption key), run a workflow, and call a webhook
from outside. Then make the first backup and look at the report:

```bash
sudo n8c ctl backup
```

```bash
sudo n8c ctl status
```

With `backup.schedule` in the config, `status` ends with `FAIL newest backup` and exit 1 before the first
backup. **Without it nobody takes backups** but you, with the first command above
([backup-restore.md](backup-restore.md), section 2). A second program on n8n's
port number at another address, such as a proxy on the public one, is a `FAIL` of `status` too: let the
proxy listen on another port.

`sudo n8c ctl install --dry-run` must end with `dry run: 0 steps would run, <N> already done`.

When everything has worked for a while, remove what the closing lines name as no longer used. Do not
forget the old unit's settings file, such as `/etc/default/n8n`: it still holds the database password, and
the encryption key if you set it there. Without the old folder, the old unit file or the old package,
`--undo` cannot work. A removed settings file is no obstacle: `--undo` puts it back from the safety copy.
When the old n8n package is under `/usr/local`, remove it early, or the command `n8n` in a shell is still
the old one: `/usr/local/bin` comes first in the PATH.

## 5. Going back

```bash
sudo n8c ctl adopt --undo
```

It asks first, and takes `--dry-run`. Before it stops anything it checks that the old n8n has what it
needs, and records that an undo has begun. When it cannot write that record after a finished take-over,
for example on a full disk, it stops there: `the undo could not be recorded …`, and `n8c ctl`'s n8n runs
on. After a take-over that was cut off, the record of that run leads back here too, and the undo goes on.

A settings file of the old unit that was removed comes back from the safety copy, with a line that says
so. When its folder is gone too, the folder is made anew with mode 700 for root, since the file may hold
secrets: give it the owner and mode it had if something else reads it. Then it stops `n8c ctl`'s n8n, puts
the old unit and the home of the user `n8n` back, starts the old n8n and waits until it listens on its
port. After that it disables the backup timer, if there is one, and clears the record.

When the old unit is `n8n.service` too and had a drop-in, `--undo` puts that drop-in back in its place.
A drop-in that you made at the same path since the take-over, for example `override.conf` with
`systemctl edit n8n`, would be overwritten, so `--undo` refuses and names the file: move it away and run
`--undo` again.

When the old n8n does not come up, what happens depends on whether the take-over had finished:

- **It had**: `--undo` puts `n8c ctl`'s n8n back and starts it, `adopt --undo failed; n8n runs from n8c
  ctl's n8n.service as before`, exit 1. Fix what the lines above it say and run it again, or stay. When
  the old unit is `n8n.service` too, its files are not in their place now: the last lines name, for the
  unit file and each of its drop-ins, the file that the next `--undo` takes it from, which is where a
  change to the old unit goes.
- **It had not** (a run that was cut off): there is no finished n8n of `n8c ctl`'s to put back. n8n may be
  down, and `--undo` prints the lines that start the old one by hand (section 6).

An `--undo` that was cut off can be finished in either direction. `sudo n8c ctl adopt --undo` tries the
old n8n again. After a finished take-over, `sudo n8c ctl adopt` stays with `n8c ctl`'s n8n: it stops and
disables the old unit and starts `n8c ctl`'s again. It copies nothing: n8n goes on with
`/var/lib/n8n/.n8n` as it is, and what the old n8n wrote into its own folder in between stays there and is
not carried. The config may have changed since the take-over. When this fails, it never starts the old
n8n, and both commands can be run again.

- The database is the same one all along. Workflows, credentials and executions that n8n stored since
  the take-over are there.
- Files that n8n wrote into `/var/lib/n8n/.n8n` since the take-over are not copied back: binary data on
  disk and community nodes installed since then.
- `--undo` never changes n8n's version. After an `n8c ctl upgrade` it depends on where the old n8n was:
  - **In `/usr/lib/node_modules/n8n`**, the package that the upgrade replaced: the old unit runs the new
    version from then on, on the same database. `--undo` goes back and says so in a `WARN` line.
  - **In another folder**: that package is still the old version, which cannot run on the database of a
    newer one, so `--undo` refuses. Install the new version there too, with the npm of that folder, and
    run `--undo` again. `sudo n8c ctl rollback` is not the way out: it goes back one upgrade only, it
    loses what n8n stored since the backup of that upgrade, and after more than one upgrade `--undo`
    still refuses.

It leaves these on the host and prints how to remove each: `/etc/n8n`, `/var/lib/n8n`, `n8c ctl`'s n8n
package, `postgresql-contrib` when adopt added it, the units of the backup timer if there are any, the
first `pg_hba.conf` that n8c kept (`pg_hba.conf.n8nctl-orig`), the swap file when n8c made it, and the safety
copy. It prints the login rules that adopt added to `pg_hba.conf`, without a command: take those lines
out by hand. It names only what is there. Remove `/etc/n8n` and `/var/lib/n8n` only when the old n8n does
not use them.

The rights that the database role lost and the database's old owner stay changed too, and the lines have
the SQL that sets them back. For the owner these are two lines, `ALTER DATABASE … OWNER TO …;` and a
`GRANT … ON DATABASE …;` after it. Run both: the first one alone takes away the rights that n8n's role
had on its database, and n8n may then not log in.

Two things stay without a line: a system user `n8n` that adopt created, because the record does not say
who made it, and a Node.js that adopt installed, with its apt source in `/etc/apt/sources.list.d/`.

`sudo n8c ctl adopt` works again afterwards. It makes a new safety copy, copies n8n's files again and
keeps the earlier copy as `/var/lib/n8n-before-adopt/<time>`, which `backup` does not archive. When
`/var/lib/n8n` is a file system of its own, or the disk is full, the copy stays inside it as
`.n8n.before-adopt-<time>` and is in every backup until you remove it. The closing lines name it. **It can
hold the only copy** of the binary data and community nodes that n8n wrote during the first period under
`n8c ctl`: look into it before you remove it.

## 6. If something fails

Exit codes: 0 done, planned, or nothing to adopt. 1 refused, failed or declined, or taken over with a
failure in the status report. 2 usage, config or unexpected error.

### Refusals

`ERROR preflight: <problem>`, then `ERROR adopt stopped before changing anything`. Exit 1, nothing
changed. Every problem is printed at once. Problems that `install` would have too are printed as
`install` prints them ([install.md](install.md), section 8).

| Message | What to do |
| --- | --- |
| `nothing to adopt: this host is already managed by n8c ctl …` (exit 0) | Nothing. Use `install`, `status` and the other commands. To take over a qdrant on such a host, start it and add the `qdrant` block (section 8) |
| `adopt must run as root (use sudo)` | Run it with `sudo` |
| `no running n8n was found; …` | Start n8n: its settings are read from the running process |
| `n8n X runs here, and n8c ctl supports n8n 2.49.0 and later; …` | Upgrade that n8n to 2.49.0 or later first, the way it was installed, then run adopt again |
| `could not see whether n8n runs …`, `the environment of n8n … could not be read …`, `the user that n8n runs as could not be read …`, `adopt could not see the address …` | n8n was starting or stopping, or the host is too busy. Run adopt again |
| `<N> n8n processes run here …` | Stop and disable the ones that are not the one to take over |
| `n8n (pid N) runs in a container …` | Not supported. Move the data ([discover.md](discover.md), section 4) |
| `… is not run by a systemd unit …`, `… of a user's own systemd …`, `… which is not a unit with a file on this host …` | Give n8n a unit in `/etc/systemd/system` first, or move it with [export.md](export.md) |
| `<unit> starts another program … such as pm2 …` | Give n8n a unit of its own that starts it directly |
| `… has a unit name with other characters …` | Rename the unit |
| `the unit file of <unit> is /run/…, which systemd made itself and deletes …` | The unit was started with `systemd-run` or lives under `/run`, and is gone once it stops. Put a unit file in `/etc/systemd/system` |
| `<units> would start <unit> again after adopt disabled it …` | Another unit, timer, path or socket starts the old n8n, so two would run on one database. Take the old unit out of it |
| `cannot ask systemd what would start <unit> again …` | systemd gave no answer. Run adopt again |
| `<unit> is enabled-runtime, only until the next reboot …`, `<unit> is linked-runtime …` | `systemctl disable` does not undo that. Run `sudo systemctl disable --runtime <unit>`, then `sudo systemctl enable <unit>`. For `linked-runtime`, put the unit file itself in `/etc/systemd/system` in between |
| `<unit> may take for ever to stop: its TimeoutStopSec= is infinity …` | Set `TimeoutStopSec=` in the unit to a time, run `systemctl daemon-reload` |
| `<path>, from which <unit> reads n8n's settings, is gone …` | The old n8n runs, but could not start again. Put the file back |
| `<unit file> is a symbolic link …` | Put the file itself in its place, run `systemctl daemon-reload` |
| `<drop-in> would also change n8c ctl's n8n.service …` | Remove that drop-in |
| `n8n is run by <unit>, but … is there already …` | An unused `n8n.service` or its drop-ins are in the way. Remove them |
| `n8n runs in queue mode here …`, `config: n8n.env.EXECUTIONS_MODE: would put n8n in queue mode …` | `n8c ctl` runs n8n as one process. Let the queue finish, then change to the regular mode, in n8n and in the config |
| `n8n reads settings from the files of N8N_CONFIG_FILES …`, `n8n reads <names> from files …` | Set those values in n8n's environment and restart n8n |
| `<path>/.env, which n8n reads at start, could not be read …` | Make it a regular file of at most 1 MiB |
| `n8n's database is sqlite …` | Not supported. Move the data ([discover.md](discover.md), section 4) |
| `n8n's Postgres is on …` | Only a Postgres on this host can be taken over, and `n8c ctl`'s n8n logs in at 127.0.0.1 with a password. When the Postgres is on this host (a socket folder, the host's own name or address), set `DB_POSTGRESDB_HOST` to 127.0.0.1 in n8n's settings, give the role a password if it has none, restart n8n and run adopt again |
| `… listens on port …` | Only a Postgres on port 5432 can be taken over |
| `n8n's database is …`, `n8n's database user is …` | Set the config to it. For `postgres`: section 2 |
| `… n8c ctl manages only names of lower-case letters, digits and _ …` | Such as `n8n-prod`. Stop n8n, rename with the SQL line it prints (a role with an MD5 password then needs its password set again), set the name in n8n's settings and in the config, start n8n |
| `<name> in … points into n8n's old folder …` | Point the setting at the same place under `/var/lib/n8n/.n8n`, or take it out when it is n8n's default |
| `DB_POSTGRESDB_SCHEMA is …`, `DB_TABLE_PREFIX is …` | Put the old value into `n8n.env`. n8n would otherwise start on empty tables |
| `n8n's database password … is not set`, `n8n's database password has a character …` | Give the role a password of letters and digits, put it in n8n's settings, restart n8n |
| `postgresql is not installed from Ubuntu packages …` | Not supported: Postgres in a container or from another source. With only a versioned package such as `postgresql-16`, adopt does not add `postgresql`: it brings this Ubuntu release's version, which can be a second cluster beside the one with your data |
| `postgresql-contrib is not installed, and apt cannot say …` | Run `sudo apt-get update`, then adopt again |
| `postgresql-contrib is not installed, and with it apt would change more …` | Install the one that fits the running Postgres yourself |
| `Postgres does not accept connections …`, `cannot ask Postgres about …` | Look at `sudo -u postgres psql` and Postgres's log |
| `the Postgres that psql reaches on this host listens on port …` | Several Postgres clusters run here, and the default one is not on 5432 |
| `the database … does not exist …`, `the role … does not exist …` | Check `postgres.database` and `postgres.user` |
| `the password of the role … is not the one n8n uses …` | `pg_hba.conf` lets n8n in without a password check. Set the role's password to n8n's |
| `the role … cannot log in to … over 127.0.0.1 …` | Allow it in `pg_hba.conf` and reload Postgres |
| `the role … is also logged in to …` | Another program uses the role and may need the rights it would lose. Give n8n its own role, as in section 2 |
| `the role … is a superuser, which install ends, and … holds tables that another role owns …` | Give those tables to the role (the `DO` block in section 2) |
| `the role … may use the schema … only because it is a superuser …` | Run the SQL line it prints, or the role loses n8n's tables with that right |
| `n8n <a> runs here, and n8n.version in the config is <b> …` | Set `n8n.version` to the running version. Upgrade later |
| `the version of the running n8n … could not be read …` | No npm package of n8n was found. When it is one from npm, name n8n with its full path in `ExecStart=` of its unit, run `systemctl daemon-reload`, restart n8n and run adopt again. Anything else is not supported |
| `nothing names the script that n8n (pid <N>) runs, neither its command line nor its unit, so adopt does not know which n8n it is; found here: …` | The unit starts n8n through a script of its own, `npx` or the like, and an n8n in one of npm's usual folders may not be the one that runs. Write the full path of the n8n that runs into `ExecStart=` of its unit, run `systemctl daemon-reload`, restart n8n, check that it works, and run adopt again |
| `n8n listens on port …`, `n8n listens on <address> …` | Make the config equal to what n8n does now |
| `n8n's webhook address is …`, `n8n's editor address is …` | The address n8n gives out would change. Correct `n8n.domain`, or n8n's own setting. `… is not an http:// or https:// address` means the setting holds something else; its value is not shown, as it may hold a password |
| `n8n is served under the path …`, `config: n8n.env.N8N_PATH: would serve n8n under a path …` | A path prefix is not supported |
| `n8n serves TLS itself …` | Put a proxy that ends TLS in front of n8n first |
| `n8n's encryption key was not found …` | Look for `N8N_ENCRYPTION_KEY` and `.n8n/config` of n8n's user |
| `… config with its encryption key, could not be read …` | Make `.n8n/config` a regular file with valid JSON |
| `N8N_ENCRYPTION_KEY and the encryptionKey in … differ …` | Find out which one the credentials were saved with; remove the other |
| `n8n's encryption key holds …, which systemd would change …` | [discover.md](discover.md), section 4, "A key that systemd changes" |
| `/etc/n8n/encryption-key holds another key than n8n uses …` | Move that file away if no other n8n needs it |
| `/etc/n8n/n8n.env exists …` | Move it, and change the unit that reads it |
| `/var/lib/n8n, where n8c ctl keeps n8n's files, exists …`, `… is not a folder …` | Move what is there |
| `n8n's files are in /var/lib/n8n already, but n8n runs as the user …` | Run the old n8n as the user `n8n` first |
| `n8n's user folder is …`, `n8n's folder … does not exist …` | Check `N8N_USER_FOLDER` and `HOME` in n8n's environment. With neither, n8n uses `.n8n` in its working folder: a unit without `User=` gets no `HOME`, and without `WorkingDirectory=` the folder is `/.n8n` |
| `neither N8N_USER_FOLDER nor HOME is set for n8n …, which could not be read` | n8n then keeps its files in its working folder, and adopt could not read which one that is. Run adopt again |
| `… here it is <home>; the user is not in /etc/passwd …` | Change the home of the user `n8n` yourself, or run n8n as another user |
| `… here it is <home>; adopt cannot change the home while …` | End the user's other processes, such as a login |
| `n8n <version> is installed in /usr/lib/node_modules/n8n …` | An unused n8n of another version is in `n8c ctl`'s place. Remove it |
| `… but /usr/bin/n8n is missing …` | Install that version again with npm |
| `<file> already has apt get Node.js from deb.nodesource.com …` | The Node.js for n8n is missing or too old, and a second NodeSource source would break `apt-get update`. Install or update `nodejs` from the source that is there, or remove that file |
| `npm not found, but Node.js is installed …` | Install npm for that Node.js |
| `not enough free disk on … for adopt …` | Free the space it names |

### A failed run

```text
ERROR adopt failed at "<action>": <detail>
```

- **Before the old n8n was stopped**, it ran the whole time:
  `nothing that n8n uses was changed; the old n8n runs as before`, or `the old n8n runs as before` with
  what is left on the host.
- **After that**, a take-over that has not finished puts the old n8n back by itself: `the old n8n runs
  again from <unit>`. Fix what failed and run adopt again. It copies n8n's files again; the copy that the
  failed run made is set aside (section 5).
- **An `adopt` that was to stay with `n8c ctl`'s n8n** (section 5) never starts the old one. `nothing was
  changed, and what ran before still runs` means just that. Otherwise n8n may be down, and it prints the
  lines that start `n8c ctl`'s n8n by hand. Run them as root, in their order, then
  `sudo n8c ctl adopt` again. When `n8c ctl`'s unit file is missing and could not be written, its n8n cannot
  start: the lines then start the **old** n8n, and say so.
- **`not done: <action>: <detail>`**: an n8n runs, but not everything is back, for example because the disk
  is full. For the old n8n this can be its start at boot, the home of the user `n8n` (after a reboot it
  would then use `/var/lib/n8n/.n8n`, `n8c ctl`'s copy), or the owner of a folder. Fix the cause and run
  the command that the last line names, `sudo n8c ctl adopt --undo` or `sudo n8c ctl adopt`. Do not run
  `install` and do not reboot before that has finished.
- **`putting the old n8n back failed at "<action>": <detail>`**: n8n may be down. Run the printed lines
  as root, in their order, then the command below them. A line whose work is done already can print
  an error, which is expected.
- **`n8n is taken over, but the status report has failures`**: the take-over is done and stays. Look at
  the `FAIL` lines above.

### An unfinished run

When a run is killed or the host restarts in the middle, the old n8n may be stopped and disabled. The
other commands that change the host then refuse, and `status` shows `FAIL unfinished adopt`:

```text
ERROR an adopt has not finished; run `sudo n8c ctl adopt` again to finish it, or `sudo n8c ctl adopt --undo` to go back
```

Run one of the two, but wait first until the program that the killed run had started, such as npm or `cp`,
has ended; the lines have the command that shows it. Do not start the old unit by hand instead: depending on
where the run was cut off, that starts it on `n8c ctl`'s copy of the files, or starts `n8c ctl`'s n8n, when
both units are named `n8n.service`. The two commands find out how far the run came.

| Message | What to do |
| --- | --- |
| `` an `adopt --undo` has not finished … `` | Run `sudo n8c ctl adopt --undo` again to go back. `sudo n8c ctl adopt` stays with `n8c ctl`'s n8n after a finished take-over and copies nothing (section 5); after one that had not finished, it takes the host over with a new copy of the old folder |
| `/usr/bin/n8n is missing, which n8c ctl's n8n needs` (or another path) | `adopt` cannot stay with `n8c ctl`'s n8n without it. Put it back, or go back with `--undo` |
| `<key> was … when the adopt began, and is … now …` | The config changed since the first run. Put the value back, or undo |
| `/etc/n8n/… is missing, which the first run had written …` | Undo, then adopt again |
| `n8n's unit has changed since the adopt that began at …` | Undo, then adopt again |
| `/etc/systemd/system/n8n.service is neither n8c ctl's unit nor the old one in the safety copy …` | Somebody edited it since the take-over began. Both commands refuse, as a wrong guess could leave the host without n8n. When it is the old n8n's unit, run the two lines that it prints: the first keeps the original in the safety copy, as `n8n.service.original`, and with the second `--undo` goes back to the edited file |
| `cannot check what n8c installed: … whether the adoption of … had finished is recorded there …` | Repair `/var/lib/n8nctl/state.json`, then run the command again |
| `… its record /var/lib/n8nctl/pending/adopt cannot be read` | The next lines say how to restore it from the safety copy |

### Refusals of `--undo`

They end with `ERROR adopt --undo stopped before changing anything`.

| Message | What to do |
| --- | --- |
| `the undo could not be recorded in …` | Free disk space, or fix what the line names, and run it again. `n8c ctl`'s n8n runs as before |
| `there is nothing to undo …` | No adoption is recorded on this host |
| `<path> is missing, which the old n8n needs` | The old unit file or folder was removed, or a settings file both in its place and in the safety copy. Put it back, or stay |
| `the old n8n in <path> is missing …` | Install the version that the line names there, with the npm of that folder, and run `--undo` again. After an upgrade that is the new version |
| `n8n was upgraded to … since the take-over, and the old n8n in <path> is …` | The old package is older than the database now. Install the new version in `<path>` too, with the npm of that folder, and run `--undo` again. A `rollback` does not help (section 5) |
| `<drop-in> was made since the take-over …` | `--undo` puts the old unit's file of that name there, and yours is in no copy. Move it away, for example with `sudo mv -n <drop-in> /root/`, and run `--undo` again |

## 7. Known limits

- Only n8n from npm under a unit of the system's systemd, with a Postgres from Ubuntu packages on this
  host. Containers, pm2, SQLite, queue mode and a Postgres elsewhere are refused.
- adopt finds the package of the running n8n through the script that its command line, the shell that
  started it or `ExecStart=` of its unit names. A bare `n8n` that `env` or `sh -c` runs in `ExecStart=`
  is looked up in the `PATH` of the running process; an n8n installed since the start in an earlier
  folder of that `PATH` would be taken for it. When none of them names it, for example behind a wrapper
  script or `npx`, adopt refuses, also when it finds only one n8n. An `ExecStart=` that was changed and
  reloaded without a restart of n8n names the new script, not the one that runs.
- Files outside `.n8n` are not carried, also not `~/.n8n-files`, which n8n's file nodes may use. The
  plan names that folder when it holds something and the old n8n's `N8N_RESTRICT_FILE_ACCESS_TO`, or
  its default, allowed it.
- `N8N_PROXY_HOPS` becomes 1. With more than one proxy in front, n8n then sees the wrong client address.
- A setting that holds a path, such as custom extensions or a binary data folder outside `.n8n`, keeps
  pointing at the old place. The user `n8n` must be able to read it, and write it where n8n does. That
  folder is not in `n8c ctl`'s backups.
- What the old unit sets apart from the environment does not carry over: its memory limits,
  `ExecStartPre=` and the like.
- Settings files that the old unit names with a pattern (`EnvironmentFile=/etc/n8n.d/*.env`) are not in
  the safety copy, and `--undo` does not look for them.
- When adopt cannot set the home of the user `n8n` back, for example on a full disk, a drop-in under
  `/run` gives it to the old unit until the next reboot. After a reboot the old n8n would use
  `/var/lib/n8n/.n8n`, `n8c ctl`'s copy. Run `sudo n8c ctl adopt --undo` again before that.
- The old unit gets twice its own `TimeoutStopSec=` plus a minute to stop (4 minutes with systemd's
  default), and that time plus twice its `TimeoutStartSec=` to start (7 minutes). A unit without a start
  limit counts as 15 minutes. One that takes longer counts as failed, although systemd may still finish it
  later. Once `systemctl start` has returned, which is at once for a unit of `Type=simple`, the old n8n
  has 5 minutes to listen on its port, or the start counts as failed.
- An old n8n that somebody starts by hand after a run was cut off, once `n8c ctl`'s unit is enabled, and
  that has stopped again when `adopt` runs, is not noticed: what it wrote stays in its own folder. The
  same holds after a way back that could record nothing, on a full disk, once the host was rebooted.
- A drop-in that somebody makes at the path of one of the old unit's while an `adopt` or an `--undo`
  is cut off is taken for the old unit's when `adopt` then goes on: it no longer applies to `n8c ctl`'s
  n8n, and a later `--undo` puts it there for the old n8n. The old unit's own drop-in is still in the
  safety copy.
- A `kill -9` in the very instant of a write can leave that write's temporary file beside the file, named
  `<file>.tmp-<id>`, for example in `/var/lib/n8nctl/pending/`. Nothing reads it, and it can be removed.
- A run that was cut off after it copied n8n's files, and before `n8c ctl`'s n8n was enabled, copies
  them again when `adopt` goes on. The disk then needs room for a second copy. The first one is set aside
  under `/var/lib/n8n-before-adopt/<time>`, and the closing lines name it.
- Other databases in the same Postgres are not in `n8c ctl`'s backups.
- With an `nginx` block in the config, an nginx that n8c did not install is refused.
- A host that loses power between the stop of the old n8n and the start of the new one comes up without
  n8n, until you run `adopt` or `adopt --undo`.
- `adopt --undo` needs the old unit file, the old `.n8n` folder and the old package. It does not use the
  dump in the safety copy.
- It was tried on a test host with Ubuntu 24.04 and an n8n installed by hand, not yet on other hosts.

## 8. Take over a qdrant too

For a qdrant from its release that a systemd unit of yours runs, on this host. Afterwards it is `n8c ctl`'s
like one that `install` set up: the unit `qdrant.service`, `/etc/qdrant`, `/var/lib/qdrant`, in `status`, in
`backup` and in `restore`. The examples have a qdrant under `vector-db.service`.

There are two ways to it, with the same command:

- **n8n is not `n8c ctl`'s yet**: keep the `qdrant` block in the config of section 1. One `adopt` takes over
  n8n and then qdrant, as two runs, one after the other. Both are checked before anything changes. When
  qdrant's run fails, the old qdrant comes back and n8n stays taken over. A run that was cut off while n8n
  is down finishes n8n first, whatever qdrant's state is, and says when it left qdrant out.
- **n8n is `n8c ctl`'s already**, from an earlier `adopt` or from `install`: add the `qdrant` block to
  `/etc/n8nctl/config.yaml` and run `adopt` again. It takes over the qdrant and does not touch n8n.

The block names the version to install and the ports the qdrant has now:

```yaml
qdrant:
  version: 1.18.1
  sha256: 4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67
  httpPort: 6333
  grpcPort: 6334
```

`backup.qdrant` cannot stand beside it: delete that block when you had one. Your qdrant must run: with the
block and no qdrant on the host, `adopt` of n8n has a new, empty one installed, and says so in a `WARN` line.

- `version` is the running one, or a later one of the same or the next minor version: qdrant loads a
  snapshot into those only. From 1.16 to 1.18, upgrade your own qdrant to 1.17 first.
- `sha256` is the digest of the release tarball. n8c knows those of 1.18.1; for another version, `discover`
  writes the address of the file to download and run `sha256sum` on.

```bash
sudo n8c ctl adopt --dry-run
```

```text
found qdrant 1.18.1, run by the systemd unit vector-db.service, on port 6333 (HTTP) and 6334 (gRPC)
found its data in /srv/vector-db/storage (12 MB): the collection docs
n8c ctl's qdrant 1.18.1 runs from qdrant.service as the user qdrant, on the same ports of 127.0.0.1, with its data in /var/lib/qdrant/storage
API key: the one that its clients use now is carried into /etc/qdrant/api-key
qdrant is down from the stop of vector-db.service until n8c ctl's has loaded the data: a snapshot of 12 MB and its load
settings that qdrant has now and loses: service.max_request_size_mb
left as they are: /srv/vector-db/storage, the unit file of vector-db.service (disabled), /opt/vector-db/qdrant
would safety copy in /var/backups/n8n/adopt-qdrant-20261213T030000Z: the unit's files
would mark the run as unfinished
would qdrant 1.18.1, its user, folders and API key, while the old one still runs
would stop and disable vector-db.service
would snapshot of the old qdrant, which runs on private ports for it: /var/backups/n8n/adopt-qdrant-20261213T030000Z/qdrant.snapshot
would load the snapshot into /var/lib/qdrant/storage
would install: every qdrant step that is not done yet
would check that qdrant.service has the data and finish
dry run: nothing changed
```

- **`qdrant is down …`**: clients get no connection meanwhile. The download comes before that. The snapshot
  is taken after the stop, so that no write is lost: for it the old qdrant runs once more, on two ports of
  127.0.0.1 that no client knows, and so does the one that loads it. A client that keeps a connection busy
  can hold the stop of the old unit up for half a minute.
- **`settings that qdrant has now and loses`**: `n8c ctl` writes qdrant's config itself, and these are not
  in it. Values are not shown. Settings that a collection has of its own are in the snapshot. When you
  need a lost one, do not take this qdrant over.
- **`WARN qdrant has no API key now …`**: `n8c ctl`'s qdrant always has a key, so every client must send one
  from then on. To change nothing for them at that moment, choose a key of letters and digits first, put
  it into `/etc/n8nctl/secrets.yaml` as `qdrantApiKey`, and give it to the clients. A qdrant without a key does
  not mind a client that sends one. `adopt` then uses that key. Without it, `adopt` makes a new one, in
  `/etc/qdrant/api-key`.

`adopt` looks for the key where qdrant gets it: its environment and its config files, and `qdrantApiKey` of
the secrets file last. It tries the key on the running qdrant before it changes anything.

The safety copy `/var/backups/n8n/adopt-qdrant-<time>` (root only) holds the old unit file and its drop-ins,
the snapshot, and a record of what was found, without the key. `backup` never deletes it. The old unit,
program, config and storage stay as they are, and the last lines name them. The old config or settings
file still holds the API key.

Other clients than n8n go on without a change when they connect to 127.0.0.1 or `localhost` over IPv4.

### Going back

```bash
sudo n8c ctl adopt --undo
```

`--undo` takes back **one** take-over, the last one: qdrant's first. n8n stays `n8c ctl`'s; run it again to
go back to the old n8n too. Once you have removed the old qdrant's unit file and data, qdrant stays with
`n8c ctl`, and `--undo` goes to n8n's take-over at once. It stops and disables `n8c ctl`'s qdrant, and enables and starts the old unit on
its own storage, which nothing has changed.

**What clients stored in qdrant since the take-over does not come along.** It stays in
`/var/lib/qdrant/storage`, and `--undo` says so. A later `adopt` loads the old qdrant's data again and keeps
that folder as `/var/lib/qdrant/storage.before-adopt-<time>`.

After it, take the `qdrant` block out of the config: `install` refuses it, and backups fail with it. `--undo`
prints the `backup.qdrant` block for the old qdrant, which keeps its data in the backups.

When the old qdrant does not come up, `--undo` of a finished take-over starts `n8c ctl`'s again and ends with
exit 1. An `--undo` or an `adopt` that was cut off can be finished in either direction, as in section 5:
`adopt` over a cut-off `--undo` stays with `n8c ctl`'s qdrant and what it has stored. Until then the other
commands refuse, with `an adopt of qdrant has not finished …`. When neither qdrant starts, the lines to run
by hand are printed.

### Refusals

As in section 6: every problem at once, nothing changed. To leave the qdrant alone instead, take the
`qdrant` block out.

| Message | What to do |
| --- | --- |
| `qdrant (pid N) runs in a container …`, `… is not run by a systemd unit …`, `… of a user's own systemd …`, `… not a unit with a file on this host …` | Only a qdrant under a unit of the system can be taken over. Give it one |
| `qdrant is run by qdrant.service, which is the name of n8c ctl's own unit …` | Rename your unit; the message has the commands |
| `… has a unit name with other characters …`, `the unit file of … is /run/…`, `… may take for ever to stop …`, `… would start … again …`, `… is a symbolic link …`, `… only until the next reboot …` | As for n8n's unit in section 6 |
| `<unit> cannot be taken over: …` | What a restore could not run either: `Environment=`, `DynamicUser=`, a script and others. [backup-restore.md](backup-restore.md), section 1a, has a table of them |
| `ExecStart= of <unit> has more than --config-path after the program …` | Take the option out, such as `--snapshot`, and restart qdrant |
| `the program of <unit> was replaced since it started …` | Restart the unit and check qdrant |
| `<path>, from which <unit> reads qdrant's settings, is gone …`, `<path>, qdrant's config, is gone …` | Put the file back |
| `<path>, qdrant's config, could not be read …`, `… a config that qdrant reads and adopt does not …` | Make it a regular YAML file of at most 1 MiB |
| `qdrant runs as a cluster …`, `qdrant serves TLS itself …`, `clients may log in with JSON web tokens …`, `qdrant has a second … key …`, `qdrant keeps its snapshots in S3 …` | `n8c ctl`'s qdrant cannot do that. Change qdrant, or leave it alone |
| `<unit file> runs a qdrant that is stopped …` | Start it, or take the `qdrant` block out |
| `/usr/local/bin/qdrant is qdrant <version>, left from an adopt that was undone …` | Remove that file |
| `the size of … could not be read …` | Look at the folder, and run adopt again |
| `qdrant listens on port …`, `qdrant's gRPC port is …` | Set `qdrant.httpPort` and `qdrant.grpcPort` to the ports it has |
| `port … (qdrant.grpcPort) is in use by another program …` | The old qdrant has no gRPC port, and this one is taken. Set another |
| `qdrant listens on <address>, and n8c ctl's listens on 127.0.0.1 only …` | Without `service.host`, qdrant listens on every address. Set it to `127.0.0.1` in qdrant's config, restart it, and see whether a client is missing |
| `… a snapshot does not load into an older qdrant …`, `… only into the same or the next minor version …` | Change `qdrant.version` and `qdrant.sha256`, or upgrade the old qdrant step by step first |
| `qdrant.sha256 in the config is not the digest of …` | Put in the digest that the message names |
| `qdrant needs an API key, and adopt did not find the one that it takes …` | Put it into `/etc/n8nctl/secrets.yaml` as `qdrantApiKey` |
| `qdrant's API key has a space, a backslash or a quote …` | Give qdrant another key, of letters and digits |
| `<path> is there already, where n8c ctl puts its own qdrant …` | `/usr/local/bin/qdrant`, `/etc/qdrant`, `/var/lib/qdrant` and `qdrant.service` must be free. When your qdrant uses one of them, move it and change its unit and config first |
| `<path> has no folder collections in it …`, `<path>, where qdrant writes its snapshots, is not a folder …` | Check `storage_path` and `snapshots_path` in qdrant's config; a relative one starts at `WorkingDirectory=` |
| `not enough free disk on … for adopt …` | It needs up to five times qdrant's data for a while. Afterwards the old data, the snapshot and the new data stay |
| `qdrant.httpPort was … when the adopt began …`, `the config has no qdrant block any more …`, `/etc/qdrant/api-key is missing …` | A cut-off run cannot go on with another config. Put it back, or run `--undo` |
| `<path> is missing, which the old qdrant needs` (`--undo`) | Put it back, or stay |

A run that has begun can also fail with `the old qdrant lacks the collection …`: its config was changed
since it was started, or a client deleted the collection at that moment. The old qdrant comes back.

### Known limits of taking over a qdrant

- Clients on other hosts, TLS, a second key, JSON web tokens and clusters are refused.
- What your unit sets apart from the environment does not carry over: `LimitNOFILE=`, memory limits,
  `ExecStartPre=` and the like.
- The snapshot is as big as the data, and `n8c ctl` never deletes the safety copy. Remove it, and the old
  storage, once you are sure.
- A load that takes longer than an hour counts as failed, and the old qdrant comes back.
- An old qdrant that somebody starts by hand after a run was cut off, and stops again before `adopt` goes on,
  is not noticed: what it stored in between stays in the old storage.
- It was tried on a test host with Ubuntu 24.04 and qdrant 1.18.1.
