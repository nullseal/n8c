# A config from an n8n stack `n8c ctl` did not install

For a host where n8n, and perhaps Postgres, qdrant and nginx, was installed by hand or by another
tool. `n8c ctl discover` reads what runs there and writes a config for you to complete. You run
these commands by hand over SSH. [README.md](README.md) is the reference for every command.

The config is for one of two things:

- **`n8c ctl adopt` on this host**, when n8n is from npm, a systemd unit runs it, and its database is
  in a Postgres from Ubuntu packages on the same host. The data stays where it is:
  [adopt.md](adopt.md).
- **`n8c ctl install` on a clean host.** `n8c ctl export` moves the data there: [export.md](export.md).
  Section 4 says what is left for the stacks that it refuses.

`discover` itself takes nothing over, copies no secret and moves no data. `install` still refuses
Postgres, nginx, qdrant, n8n or ports it did not install.

## 1. Put the binary on the host

As in section 2 of [install.md](install.md): check the sha256, then install it as
`/usr/local/bin/n8c`. `discover` needs no config and no `/etc/n8nctl`.

`discover` also runs from an n8c installed from npm, since it changes nothing. On a host that will
get an `n8c ctl install` later, use the server binary anyway.

## 2. Run discover

`discover` must run as root: it reads the environment of the running n8n, `ss -p` and `nginx -T`.
It changes nothing on the host. It takes no lock and writes no log. The only file it writes is the
one you name with `--output`.

```bash
sudo n8c ctl discover --output /root/n8c-config.yaml
```

Expected, with a list of open values that depends on the host:

```text
wrote /root/n8c-config.yaml: 1 value to fill in: postgres.user
next: fill in every "FILL IN" value and look at every "check" comment in the file
```

Without `--output` it prints the config. The file is created with mode 600, for root only: `n8n.env`
may hold a value that should not be read by everyone. It never overwrites a file. If the file exists, it stops
with `discover: <path> exists; discover never overwrites a file: remove it or pick another path`,
exit 1. It writes the file under a temporary name in the same folder and links it to the path you
named, so a file that appears while it runs is not overwritten either. That needs a file system
with hard links, such as ext4 or XFS. On one without them (vfat, some network mounts) discover
stops with `error: …`, exit 2: write to a folder on ext4 or XFS instead.

The file has a header, then the config. Under `What discover found here:`, the header lists how n8n
runs: as a systemd unit, in a container, or as a plain process. It also lists what `n8c ctl` does
differently, for example SQLite instead of Postgres, queue mode, or a Postgres on another host. It
says where n8n's encryption key is, and whether n8n has an SMTP password. It names commands that
timed out, a `.env` that was not read, and parts of nginx's config that discover could not read.
Read the header first.

Above every value is one comment:

- `from …` names where the value was found. Keep it unless you want to change something.
- `check: …` marks a default or a suggestion: `n8c ctl`'s own default, n8n's default because the
  setting is not set, or a memory limit worked out from the RAM. It also marks a value read from a
  source discover could not read for sure. Decide whether it is right.
- `FILL IN: …` marks a value discover could not find, or found but `n8c ctl` does not take. The
  comment says which. For example, the Postgres user `postgres` (n8n's default) is Postgres's own
  name and cannot be the one `n8c ctl` uses. Replace `"FILL IN"`, quotes included, with the value.

Where each value comes from:

| Config value | Read from |
| --- | --- |
| `n8n.version` | `package.json` of the package that holds the script n8n runs: from its command line, the shell that started it, or `ExecStart=` of its unit, where a bare `n8n` run by `env` or `sh -c` is looked up in the `PATH` of the process. When none names it, npm's usual folders are searched: the global folder beside its `node`, `/usr/lib`, `/usr/local/lib` and its working folder. The version found there is a `check`, as it is a guess, and with different versions the value is `FILL IN` and the comment names each. In a container only those folders are searched, with the container's files |
| `n8n.domain` | `N8N_HOST`, else the host of `N8N_EDITOR_BASE_URL`, `N8N_WEBHOOK_URL` or `WEBHOOK_URL`, else `server_name` of the nginx server that proxies to n8n. IP addresses, and `localhost` in `N8N_HOST`, are skipped with a comment that says so; `localhost` in a URL is skipped silently |
| `n8n.port` | `N8N_PORT`, else 5678, n8n's default. The comment says `(ss)` when `ss` shows n8n listening on that port |
| `n8n.listenAddress` | 127.0.0.1 with an nginx block; otherwise the IPv4 address n8n listens on. An n8n that listens on all interfaces gets a `check` |
| `n8n.memoryHigh`, `memoryMax` | `MemoryHigh` and `MemoryMax` of n8n's systemd unit. When a limit is not set, or n8n is not under systemd, a suggestion: half and five eighths of the RAM, at most `4G` and `5G`. `memoryHigh` is raised to the next whole GiB above what n8n uses now, and `memoryMax` to at least 1 GiB above that; `memoryMax` is never below `memoryHigh`. Without `/proc/meminfo` the values are left open |
| `n8n.smtp` | `N8N_SMTP_HOST`, `N8N_SMTP_PORT`, `N8N_SMTP_USER`, `N8N_SMTP_SENDER` and `N8N_SMTP_SSL`. Left out when `N8N_EMAIL_MODE` is empty, or when neither it nor `N8N_SMTP_HOST` is set: n8n's default mode is `smtp`, so a host alone is enough |
| `n8n.env` | Every other setting of n8n's `.env` that `n8c ctl` does not write itself, and from the process environment those n8n reads (below). Left out when there are none |
| `postgres.database`, `user` | `DB_POSTGRESDB_DATABASE` and `DB_POSTGRESDB_USER`, else n8n's defaults (`n8n`, `postgres`). On SQLite: `n8c ctl`'s defaults, with a `check` |
| `qdrant` | The running qdrant's answer to `GET /` (its version; no API key needed) and its ports. `sha256` comes from n8c's own list of digests (qdrant 1.18.1). For another version the comment gives the download URL whose sha256 to put there. When no qdrant answers: version 1.18.1 and ports 6333 and 6334, with a `check`. The block is always written, under a comment with the two ways: delete the qdrant block to leave qdrant alone; n8c then neither installs, checks nor backs up a qdrant. Or keep it, and `adopt` takes the qdrant that runs here over, with its data ([adopt.md](adopt.md), section 8) |
| `backup.qdrant` | Written when a systemd unit runs a qdrant that n8c did not install. `unit`: the unit of the process that holds the port. `httpPort`: as above. `storagePath` and `snapshotsPath`: where this qdrant keeps its data and writes its snapshots (below) |
| `nginx` | The server that proxies to n8n's port: `ssl_certificate`, `ssl_certificate_key` and `client_max_body_size` (from the server, else from the http block). When several servers proxy to n8n, the one named like n8n's domain. Left out, with a comment, when no nginx proxies to n8n |
| `system.swapSize` | The active swap (`/proc/swaps`) |
| The rest of `backup` | `directory`: `n8c ctl`'s default, with a `check`. `schedule` and `keep` are commented out, with an example each: without them n8c takes backups only when asked and keeps all of them ([backup-restore.md](backup-restore.md), sections 2 and 3). On a host that has n8c's backup timer, uncomment them, or `install` with this config removes the timer |

n8n's settings are read from the environment of the running process (`/proc/<pid>/environ`) and
from the `.env` file in its working folder, which n8n reads at start. The environment wins when both
set a value. The `.env` is read exactly as n8n reads it: outside quotes a `#` starts a comment, also
without a space before it. It is read only when it is a regular file of at most 1 MiB; a link, a FIFO, a
device, a larger file, or one that is replaced while it is read is not read at all, and the header says
so. The database password, the encryption key and the SMTP password show up only as "is set":
discover never writes their values, in the file or on the screen.

For `n8n.env`, discover takes from the process environment only names that start with `N8N_`,
`DB_`, `EXECUTIONS_`, `GENERIC_`, `WEBHOOK_`, `QUEUE_`, `NODE_FUNCTION_`, `NODES_`, `CREDENTIALS_`,
`WORKFLOWS_`, `EXTERNAL_`, `CODE_`, `LANGCHAIN_` or `VUE_APP_`, and `TZ`, `NODE_OPTIONS`,
`HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` (upper or lower case). Some settings it does not write,
and the header names each:

- A name that looks like a secret (a part between `_` is `PASSPHRASE`, `PWD`, `CREDENTIAL`, `CERT` or
  `HEADERS`, or ends in `PASS`, `PASSWORD`, `PASSWD`, `SECRET`, `TOKEN` or `KEY`; a plural `S` counts
  too): put it in `/etc/n8nctl/secrets.yaml` under `n8nEnv`. The rule is wide on purpose, so it also
  takes a name such as `NODE_EXTRA_CA_CERTS`, whose value is no secret.
- An address with a user or password in it, such as a proxy: put it there too.
- A name that is under `n8nEnv` in that file already.
- A name or value that the config would refuse, with the reason.

The check for secrets reads names and addresses only. Look through `n8n.env` for a secret under
another name before you share the file.

### A qdrant that n8c did not install

The config has two places for a qdrant, and only one of them may be in use. The `qdrant` block means that
n8c installs qdrant and runs it. `backup.qdrant` means that you run it, and that n8c puts its data into the
backups ([backup-restore.md](backup-restore.md), section 1a). When the qdrant on this host is yours,
discover writes `backup.qdrant` and turns the `qdrant` block into a comment. The file is then right for
`n8c ctl adopt` on this host. For an install on a clean host, swap the two (section 3, step 5).

A qdrant is n8c's own when n8c's state file has it, or when its unit is `qdrant.service` with n8c's first
line in it. The file then has the `qdrant` block and no `backup.qdrant`. A qdrant in a container, or one
started from a shell or by a user's own systemd, gets no `backup.qdrant` either, and a comment in the
`backup` block says why.

qdrant puts its settings together from several places. discover reads the same ones, of which the later
one wins (measured with qdrant 1.18.1):

1. qdrant's defaults, `./storage` and `./snapshots`.
2. `config/config.yaml`, then `config/development.yaml`, then `config/local.yaml` in its working folder.
   With `RUN_MODE` in its environment the second is `config/<RUN_MODE>.yaml`, so `config/production.yaml`
   counts only with `RUN_MODE=production`. The files are read also when `--config-path` is given.
3. The file of `--config-path`.
4. `QDRANT__STORAGE__STORAGE_PATH` and `QDRANT__STORAGE__SNAPSHOTS_PATH` in its environment.

A relative path starts at the working folder of the process. qdrant takes only files that end in `.yaml`
or `.yml`, and ignores any other. discover reads each file as it reads n8n's `.env`: a link or a file over
1 MiB is not read. `storagePath` counts as found only when the folder has a folder `collections` in it, and
`snapshotsPath` only when it is a folder. Both must be the same folder for qdrant and for the host. Everything else is `FILL IN`, with the reason (section 5).
A qdrant API key is a secret: discover never writes it.

discover also runs the checks that `backup` and `restore` make of this qdrant. When one of them would
stop, a comment above `backup.qdrant` gives the reason, for example `Environment=` in the unit, or an API key
that is not in `/etc/n8nctl/secrets.yaml`. The checks ask qdrant for `/readyz` and `/collections`, with the
key from `secrets.yaml` when there is one, and change nothing.

Every command discover runs (`id`, `uname`, `ps`, `ss`, `readlink`, `nginx -T`, `systemctl show`, `stat`,
`df`)
is stopped after 10 seconds, and so is a read of the `.env`, `package.json` or a config file of qdrant.
`systemctl show` runs only for the units of n8n and of a qdrant that n8c did not install, and `stat` and
`df` only for the folders of that qdrant. qdrant gets 3 seconds to answer, and up to 30 seconds to list its collections.
discover goes on without that answer and names what it missed in the header. Only a stuck `id -u` stops
discover, with exit 1.

## 3. Complete the config and use it

1. Replace every `"FILL IN"`, and look at every `check` comment. A `"FILL IN"` in the commented `qdrant`
   block counts only when you uncomment the block.
2. If the config has an `n8n.smtp` block, `n8c ctl` needs the SMTP password in
   `/etc/n8nctl/secrets.yaml` (root, mode 600), as in section 3 of [install.md](install.md). Put the
   settings the header lists as secrets there too, under `n8nEnv`. Look at each `n8n.env` value:
   one that was right for the old host, such as a path, may not be right for the new one.
3. Let `n8c ctl` check the file. A config with a `"FILL IN"` left is refused, exit 2:

```bash
sudo n8c ctl status --config /root/n8c-config.yaml
```

```text
config: postgres.user: still FILL IN; put the value in (the comment above it says what)
```

Once every value is in, the same command runs the checks. On a host with the old stack they fail,
because `n8c ctl` did not install that stack. Any `config: …` line names a value to fix.

4. To take over the n8n on this host, delete the `nginx` block unless n8c installed that nginx. Then
   look at qdrant:
   - The file has `backup.qdrant`: nothing to edit if your qdrant is to stay as it is. Its data goes
     into the backups. Read the comment above the block: `restore` and `rollback` then replace all data
     in this qdrant. Delete the block to leave this qdrant out of the backups.
   - To have `adopt` take that qdrant over too, swap the two blocks as the comment in the file says
     (the `# ` off the `qdrant` block, `backup.qdrant` deleted), and read
     [adopt.md](adopt.md), section 8, first.
   - The file has no `backup.qdrant`: delete the `qdrant` block unless n8c installed that qdrant.

   Copy the file to `/etc/n8nctl/config.yaml` and follow [adopt.md](adopt.md) from section 1, step 4.

   Copy the file to `/etc/n8nctl/config.yaml` and follow [adopt.md](adopt.md) from section 1, step 4.

5. Otherwise the config is for an install. If the file has `backup.qdrant`, which describes the qdrant of
   the old host, delete it. For a qdrant from n8c on the new host, also take the first `# ` off each line
   from `# qdrant:` to the next empty line. This does both:

```bash
sudo sed -i -e '/^# qdrant:$/,/^$/s/^# //' -e '/^  qdrant:$/,$d' /root/n8c-config.yaml
```

   Then, on the host for the install, copy the file to `/etc/n8nctl/config.yaml` and follow
   [install.md](install.md) from section 3. That can be a clean host, or this host once the old
   stack is removed. To keep n8n's data, read section 4 first.

## 4. Moving the data

`discover` moves nothing. Three ways lead from the old n8n to `n8c ctl`:

- **On this host:** `n8c ctl adopt` ([adopt.md](adopt.md)).
- **To a clean host:** `n8c ctl export` writes a backup here, and `n8c ctl restore` puts it back there, with
  the database, the encryption key, the credentials and n8n's files ([export.md](export.md)).
- **By hand,** for what those two refuse: an n8n in a container, SQLite, a Postgres on another host, and a key
  that systemd changes. No test runs the steps below. Try them on a copy first, and use the same n8n
  version on both hosts.

**Workflows and credentials with n8n's own CLI.** Run it as the user n8n runs as and with n8n's settings,
in a container with `docker exec`. On the old host, `n8n export:workflow --backup --output=<folder>` and
`n8n export:credentials --backup --decrypted --output=<folder>`. The second one's files hold **every
credential in plain text**. On the new host, after `n8c ctl install`,
`n8n import:workflow --separate --input=<folder>` and
`n8n import:credentials --separate --input=<folder>`, which encrypts them with the new host's key and
replaces those of the same ID. Delete the folders on both hosts afterwards. Users, execution history,
settings and binary data are not carried that way.

**A key that systemd changes.** n8n gets its encryption key through systemd, which drops every backslash
and a quote (`'` or `"`) at the start, and a line break ends the key. n8n would run with another key and
could not read the old credentials. The keys n8n makes itself never hold these characters.

- `adopt` and `export` refuse such a key. `install` refuses one in `/etc/n8n/encryption-key` before it
  changes anything, with `/etc/n8n/encryption-key holds a backslash, which systemd would change …`.
- Delete that file, so that `install` makes a new key, and move the credentials decrypted, as above.
- On a host where n8n already runs with such a key, `install` changes nothing about it, because n8n
  does not start with another key than its first. It prints a `WARN` line on each run. The key n8n
  really uses is `encryptionKey` in `/var/lib/n8n/.n8n/config`. Credentials that were saved with the
  key in the file must be entered again, or moved decrypted as above.

**A key of your own on a new host.** `install` keeps a key that is in `/etc/n8n/encryption-key` before it
runs (one line, root, mode 600). `restore` replaces it with the one in the backup.

## 5. If something fails

| Message | Meaning, what to do |
| --- | --- |
| `discover must run as root (use sudo): …` (exit 1) | Run it with `sudo` |
| `discover: <path> exists; discover never overwrites a file: …` (exit 1) | Remove the file or name another one |
| `` discover: `id -u` did not finish within 10 seconds, … `` (exit 1) | The host is too busy to answer. Run discover again later |
| `No running n8n was found …` in the header, with `n8n.version` open | n8n is not running. Start it and run discover again, or fill in the n8n values |
| `n8n <version> is installed in <path> but does not run; …` | Start n8n and run discover again: its settings are read from the running process |
| `n8n runs in queue mode here …` | `n8c ctl` runs n8n as one process. The values are those of the main process |
| `n8n <version> runs in a container (pid <pid>)` in the header | The values the process shows were read. The ports the container publishes were not: check `n8n.port` and `n8n.listenAddress` |
| `` `<command>` did not finish within 10 seconds and was stopped; … `` in the header | The values that command shows were not read: check the values the comments mark |
| `<path>, which n8n reads at start, is a symbolic link; discover did not read it, …` (or `is a FIFO`, `is larger than 1 MiB`, …) | Look at that file. Fill in or check the values it sets by hand |
| `discover could not read all of nginx's config (…)` | Check the nginx values against `nginx -T`. The list in brackets says what was not read |
| `` `nginx -T` failed (exit <code>): … `` | Run `sudo nginx -t` to see why. Fix nginx's config and run discover again, or add the nginx block by hand |
| `… proxy_pass <target> names its target with a variable …` in the nginx comment | Find the server that proxies to n8n by hand and add the nginx block from it |
| `qdrant.sha256` open, with a download URL | The running qdrant is not a version n8c knows. Download that file, run `sha256sum` on it, and put the digest there. Or set `qdrant.version` to 1.18.1 and use the digest in [example.yaml](example.yaml) |
| `backup.qdrant.storagePath` or `snapshotsPath` open, `discover could not tell …` | The reason is in the comment: a config file of qdrant that is a link, is not valid YAML, has a value that is no text or is not there any more, or an environment, command line or working folder that could not be read. Look the folder up in qdrant's config and put its absolute path there |
| `backup.qdrant.snapshotsPath` open, `it keeps its snapshots in S3` | n8c takes a snapshot from a folder. Set `snapshots_storage: local` in qdrant's config and restart it, or delete `backup.qdrant` |
| The same two open, `found … but it has no folder collections in it` or `but it is not a folder` | The config may have changed since qdrant started. Restart qdrant and run discover again, or put the right folder there |
| The same two open, `but its unit gives qdrant another folder under that name` | The unit has `PrivateTmp=`, `BindPaths=` or a like setting over that folder. Keep qdrant's folders where the host sees them, or delete `backup.qdrant` |
| The same two open, `found …, which n8c does not take: …` | The reason says what is wrong, such as `must not be in storagePath, which a restore replaces`. Set another folder in qdrant's config, restart qdrant and run discover again, or delete `backup.qdrant` |
| `backup.qdrant.unit` open | The unit's name has a character that n8c does not take. Rename the unit |
| `backup.qdrant.httpPort` open | qdrant does not listen on 127.0.0.1, where n8c asks it. Have it listen there too |
| `backup.qdrant is left out: …` in the `backup` block | No systemd unit of this host runs that qdrant. n8c cannot back it up |
| `` `n8c ctl backup` would stop at this qdrant … `` or `` `n8c ctl restore` and `rollback` would refuse … `` | Do what the reason says ([backup-restore.md](backup-restore.md), section 1a), or delete `backup.qdrant` |
| `config: backup.qdrant: cannot stand beside the qdrant block, …` (exit 2) | Keep `backup.qdrant` on the host with your qdrant, and the `qdrant` block for an install on a clean host |
| `ERROR preflight: /etc/n8n/encryption-key holds a backslash, which systemd would change …` (from `install`, exit 1) | The old key has a character that does not reach n8n as it is. Section 4, "A key that systemd changes" |
| `config: <key>: still FILL IN; …` (exit 2) | Put in the value the comment above `<key>` asks for |
| `config: n8n.domain: must be a host name, not an IP address` (exit 2) | Put the host name of n8n's editor URL there |
| `config: <key>: …` (exit 2) | The value is not one `n8c ctl` takes. The message says why |

## 6. Known limits

- The data is not moved: the config is a config, not a migration. `export` and `adopt` do that (section 4).
- Values n8n reads from `N8N_CONFIG_FILES` or from `_FILE` variables are not read. The header says
  when n8n uses them.
- A Postgres on another host, queue mode and an IPv6-only listen address have no place in the
  config. The header says so, and the values are left open or set to `n8c ctl`'s.
- `qdrant.sha256` is known only for the versions in n8c's list (1.18.1).
- When several qdrants run, the file describes the one that answers on the lowest port.
- On a host with n8n in Docker, the ports the container publishes are not read.
- A command stuck in uninterruptible sleep (for example `ps` on a hung NFS mount) cannot be stopped,
  even by SIGKILL. discover then waits for it.
- Only the `.env` or `package.json` itself is checked; links in the folders above it are followed,
  as they are for n8n.
- Lua code outside a `*_by_lua_block` (for example `content_by_lua_file`) is not read. It holds no
  nginx settings.
- discover has run on stacks set up in containers (`npm run e2e:ctl:install`), not on a real
  hand-installed server.
