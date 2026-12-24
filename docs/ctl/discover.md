# A config from an n8n stack `n8c ctl` did not install

For a host where n8n, and perhaps Postgres, qdrant and nginx, was installed by hand or by another
tool. `n8c ctl discover` reads what runs there and writes a config for you to complete. You run
these commands by hand over SSH. [README.md](README.md) is the reference for every command.

The config is for one of two things:

- **`n8c ctl adopt` on this host**, when n8n is from npm, a systemd unit runs it, and its database is
  in a Postgres from Ubuntu packages on the same host. The data stays where it is:
  [adopt.md](adopt.md).
- **`n8c ctl install` on a clean host**, for every other stack. Section 4 lists the steps to move the
  data by hand.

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
| `qdrant` | The running qdrant's answer to `GET /` (its version; no API key needed) and its ports. `sha256` comes from n8c's own list of digests (qdrant 1.18.1). For another version the comment gives the download URL whose sha256 to put there. When no qdrant answers: version 1.18.1 and ports 6333 and 6334, with a `check`. The block is always written, under this comment: delete the qdrant block to leave qdrant alone; n8c then neither installs, checks nor backs up a qdrant |
| `nginx` | The server that proxies to n8n's port: `ssl_certificate`, `ssl_certificate_key` and `client_max_body_size` (from the server, else from the http block). When several servers proxy to n8n, the one named like n8n's domain. Left out, with a comment, when no nginx proxies to n8n |
| `system.swapSize` | The active swap (`/proc/swaps`) |
| `backup` | `n8c ctl`'s defaults, with a `check` |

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

Every command discover runs (`id`, `uname`, `ps`, `ss`, `readlink`, `nginx -T`, `systemctl show`)
is stopped after 10 seconds, and so is a read of the `.env` or `package.json`. `systemctl show` runs
only when n8n runs in a systemd unit. qdrant gets 3 seconds to answer. discover goes on without that
answer and names what it missed in the header. Only a stuck `id -u` stops discover, with exit 1.

## 3. Complete the config and use it

1. Replace every `"FILL IN"`, and look at every `check` comment.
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

4. To take over the n8n on this host, delete the `qdrant` and `nginx` blocks unless n8c installed those,
   copy the file to `/etc/n8nctl/config.yaml` and follow [adopt.md](adopt.md) from section 1, step 4.

5. Otherwise, on the host for the install, copy the file to `/etc/n8nctl/config.yaml` and follow
   [install.md](install.md) from section 3. That can be a clean host, or this host once the old
   stack is removed. To keep n8n's data, read section 4 first.

## 4. Moving the data (not done by `n8c ctl`)

For a host that `n8c ctl adopt` can take over, none of this is needed: [adopt.md](adopt.md).

No test runs these steps. Try them on a copy first. Use the same n8n version on both hosts:
`n8n.version` from discover is the old host's version. Move to a newer one afterwards with
`n8c ctl upgrade`.

1. **The encryption key, before the install.** Without it, n8n cannot read the credentials it
   saved. The header says where the key is: `N8N_ENCRYPTION_KEY` in n8n's environment, or the
   `encryptionKey` value in `.n8n/config` in n8n's user folder. That folder is `N8N_USER_FOLDER`, else
   `HOME`, else n8n's working folder. On the new host, before
   `n8c ctl install`, paste it into the file below, then press Enter and Ctrl-D. The key never shows
   up in a command line:

```bash
sudo install -d -m 700 /etc/n8n
```

```bash
sudo sh -c 'umask 077 && cat >/etc/n8n/encryption-key'
```

   `install` keeps that key. It sets the file to root:root 600 and the folder to root:n8n 750.

   n8n gets the key through systemd, which changes some keys: it drops every backslash and a quote
   (`'` or `"`) at the start, and a line break ends the key. n8n would run with another key and could
   not read the old credentials. `install` refuses such a key before it changes anything, with
   `/etc/n8n/encryption-key holds a backslash, which systemd would change …`. The keys n8n makes
   itself never hold these characters. For a key that does:

   - Delete `/etc/n8n/encryption-key`, so that `install` makes a new key.
   - Do step 2. The credentials then arrive, but n8n cannot read them yet.
   - Move the credentials decrypted, with n8n's own CLI. On the old host, as the user n8n runs as and
     with n8n's settings: `n8n export:credentials --backup --decrypted --output=<folder>`. The files
     hold **every credential in plain text**. On the new host, with its n8n's settings:
     `n8n import:credentials --separate --input=<folder>`, which replaces the credentials of the same
     ID and encrypts them with the new key. Delete the folder on both hosts afterwards.

   On a host where n8n already runs with such a key, `install` changes nothing about it, because n8n
   does not start with another key than its first. It prints a `WARN` line on each run. The key n8n
   really uses is `encryptionKey` in `/var/lib/n8n/.n8n/config`. Credentials that were saved with the
   key in the file must be entered again, or moved decrypted as above.

2. **The database, from Postgres to Postgres.** Stop n8n on the old host, so that the dump is one
   point in time. Dump the old database in custom format:

```bash
pg_dump -Fc --no-owner --no-acl -h <old db host> -U <old db user> -d <old db name> -f /tmp/n8n.dump
```

   Copy `/tmp/n8n.dump` to the new host. After `n8c ctl install` has finished there, replace the
   empty database that n8n created at its first start. `<database>` and `<user>` are the
   `postgres` values of the config:

```bash
sudo systemctl stop n8n
```

```bash
sudo -u postgres dropdb <database>
```

```bash
sudo -u postgres createdb -O <user> <database>
```

```bash
sudo -u postgres pg_restore --no-owner --no-acl --role=<user> -d <database> /tmp/n8n.dump
```

```bash
sudo systemctl start n8n
```

   Then run `sudo n8c ctl install --dry-run`: if it lists a step for the new database, run
   `sudo n8c ctl install` once more. Run `sudo n8c ctl status`, log in with an account of the old
   host, and run `sudo n8c ctl backup` once the data is in.

3. **SQLite.** `n8c ctl` uses Postgres and does not convert SQLite. n8n's own CLI can export
   workflows and credentials (`n8n export:workflow --backup --output=<folder>`,
   `n8n export:credentials --backup --output=<folder>`) and import them on the new host
   (`n8n import:workflow --separate --input=<folder>`,
   `n8n import:credentials --separate --input=<folder>`). It must run with n8n's settings there,
   and with the same encryption key. Users, execution history and settings are not carried that
   way.
4. **Other files in n8n's user folder** are not covered here: binary data kept on disk and
   community nodes. qdrant's collections can move with a qdrant snapshot.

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
| `ERROR preflight: /etc/n8n/encryption-key holds a backslash, which systemd would change …` (from `install`, exit 1) | The old key has a character that does not reach n8n as it is. Section 4, step 1 |
| `config: <key>: still FILL IN; …` (exit 2) | Put in the value the comment above `<key>` asks for |
| `config: n8n.domain: must be a host name, not an IP address` (exit 2) | Put the host name of n8n's editor URL there |
| `config: <key>: …` (exit 2) | The value is not one `n8c ctl` takes. The message says why |

## 6. Known limits

- The data is not moved: the config is a config, not a migration (section 4). `adopt` takes over a host
  that fits ([adopt.md](adopt.md)).
- Values n8n reads from `N8N_CONFIG_FILES` or from `_FILE` variables are not read. The header says
  when n8n uses them.
- A Postgres on another host, queue mode and an IPv6-only listen address have no place in the
  config. The header says so, and the values are left open or set to `n8c ctl`'s.
- `qdrant.sha256` is known only for the versions in n8c's list (1.18.1).
- On a host with n8n in Docker, the ports the container publishes are not read.
- A command stuck in uninterruptible sleep (for example `ps` on a hung NFS mount) cannot be stopped,
  even by SIGKILL. discover then waits for it.
- Only the `.env` or `package.json` itself is checked; links in the folders above it are followed,
  as they are for n8n.
- Lua code outside a `*_by_lua_block` (for example `content_by_lua_file`) is not read. It holds no
  nginx settings.
- discover has run on stacks set up in containers (`npm run e2e:ctl:install`), not on a real
  hand-installed server.
