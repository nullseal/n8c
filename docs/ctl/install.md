# Install a new n8n server with `n8c ctl`

You run these commands by hand over SSH on a fresh Ubuntu server. Replace the placeholders
`<server>`, `<domain>`, `<private IP>`, `<proxy IP>`, `<cert path>` and `<key path>` with your own
values. [README.md](README.md) is the reference for every command; this guide is the order of work.

There are two setups. Pick one.

- **A. nginx on another host.** Your nginx, on another host of the same private network,
  terminates TLS and proxies to this server. `n8c ctl` installs no nginx here, and n8n listens on
  this server's private IP (`<private IP>`).
- **B. nginx on this server.** `n8c ctl` installs nginx here. It terminates TLS with your
  certificate and proxies to n8n on 127.0.0.1.

## 1. Before you start

- Ubuntu 22.04 or 24.04, on x86_64 or aarch64 (the only binaries built). Preflight refuses any
  other system.
- Root access (`sudo`). `install` and `install --dry-run` both need root.
- A DNS name `<domain>`, lowercase, with a dot. Setup A: it points at your proxy. Setup B: it points
  at this server.
- Setup A: the private IPv4 address of this server (`<private IP>`, see `ip -4 addr`) and of your
  proxy (`<proxy IP>`). The proxy must reach `<private IP>` on port 5678. No certificate is needed
  on this server, and ports 80 and 443 are not used here.
- Setup B: a TLS certificate file and its key file, already on the server. `n8c ctl` does not
  obtain certificates. It checks only that both paths are regular files, not their owner or mode.
  nginx reads them as root, so keep the key readable by root only. Ports 80 and 443 must be
  reachable from the internet.
- Outbound HTTPS from the server to:
  - the Ubuntu package mirrors that `apt` already uses;
  - `deb.nodesource.com` (Node.js);
  - `registry.npmjs.org` (n8n and its dependencies);
  - `github.com` (only with the `qdrant` block: the qdrant release, and the qdrant Web UI release
    with the `qdrant.webUi` block). GitHub redirects downloads to its own file hosts, so the firewall must allow those
    too.
- Free disk: about 6 GB, plus the swap file (`system.swapSize`). n8n alone is about 3 GB installed,
  and npm needs about 1.5 GB more in `/var/tmp` while it installs. `install` does not check free
  space.
- Nothing installed yet: no Postgres, no Node.js of another major, no qdrant or n8n, and nothing
  listening on ports 5432, 5678, 6333 or 6334. Setup B also needs no nginx and nothing on ports 80
  and 443; setup A does not look at nginx or those ports. Without the `qdrant` block, `install`
  does not look at a qdrant or ports 6333 and 6334 either. If anything is in the way, `install`
  refuses and changes nothing.

No Node.js is needed on the server: the server binary carries its own runtime.

## 2. Put the binary on the server

There are two ways: download it from the GitHub release with `install.sh`, or build it yourself and
copy it over.

### With install.sh

Each release from 0.9.2 on has the binaries for x86_64 and aarch64 and a `SHA256SUMS` file. On the
server, as a user who may use `sudo`:

```bash
curl -fsSL https://raw.githubusercontent.com/nullseal/n8c/main/install.sh | sudo bash
```

It needs `curl`. It takes the latest release, downloads the binary for the server's architecture and
`SHA256SUMS`, checks the binary against it and installs it as `/usr/local/bin/n8c`. When the check
fails, nothing is installed and an n8c that is already there stays. Run it again later to get a newer
n8c.

The script and the checksum both come from GitHub, so this trusts GitHub and the repository. To trust
less, name the version and the binary's sha256 yourself; take the digest from the release page or from
your own build. The script then installs only that binary.

```bash
curl -fsSL https://raw.githubusercontent.com/nullseal/n8c/main/install.sh | sudo bash -s -- --version 0.9.2 --sha256 <digest>
```

| Option | Meaning |
| --- | --- |
| `--version <x.y.z>` | That release instead of the latest. |
| `--sha256 <digest>` | The binary must have this sha256, besides matching `SHA256SUMS`. |
| `--dir <folder>` | Another folder than `/usr/local/bin`. The backup timer runs `/usr/local/bin/n8c`, so keep the default on a host that `n8c ctl` runs. |

Then go on with "Check the version" below.

### By hand

Build the binaries on your own machine, in a checkout of n8c, as in
[README.md](README.md#the-server-binary):

```bash
npm run build:server
```

It writes `dist-server/n8c-linux-x86_64`, `dist-server/n8c-linux-aarch64` and
`dist-server/SHA256SUMS`. Take the one for the server's architecture (`uname -m` on the server).
The steps below use x86_64.

Check it on your machine first.

```bash
cd dist-server && grep n8c-linux-x86_64 SHA256SUMS | shasum -a 256 -c -
```

Copy the binary and `SHA256SUMS` to the server.

```bash
scp n8c-linux-x86_64 SHA256SUMS <user>@<server>:/tmp/
```

On the server, check it again.

```bash
cd /tmp && grep n8c-linux-x86_64 SHA256SUMS | sha256sum -c -
```

Install it as `/usr/local/bin/n8c`. The backup timer runs that path.

```bash
sudo install -m 755 -o root -g root /tmp/n8c-linux-x86_64 /usr/local/bin/n8c
```

Check the version. Expected: the version of the release, for example `0.9.2`.

```bash
n8c --version
```

Do not use an n8c installed from npm for this guide. On Node.js, `install` refuses to change the
host (exit 2); only `install --dry-run` runs there.

## 3. Write the config

The config holds no secrets. Create the folder, then the file.

```bash
sudo mkdir -p /etc/n8c
```

```bash
sudoedit /etc/n8c/config.yaml
```

[example.yaml](example.yaml) has every key with a comment. Setup A, for a server with 2 CPUs,
6 GB RAM and no swap, without SMTP and without the `nginx` block. `<private IP>` is this server's
own private address, written as digits, for example `10.0.0.20`:

```yaml
n8n:
  version: 2.49.9
  domain: <domain>
  port: 5678
  listenAddress: <private IP>
  memoryHigh: 2G
  memoryMax: 2500M

postgres:
  database: n8n
  user: n8n_user

qdrant:
  version: 1.18.1
  sha256: 4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67
  httpPort: 6333
  grpcPort: 6334

system:
  swapSize: 4G

backup:
  directory: /var/backups/n8n
  # schedule: "*-*-* 02:30:00"
  # keep: 7
```

`backup.schedule` and `backup.keep` are optional, and n8c sets neither by itself: take the `# ` away for
a backup every night at 02:30 and to keep the newest 7. Without `schedule`
`install` sets up no backup timer: **nobody takes backups until you run `sudo n8c ctl backup`**.
Without `keep` no backup is ever deleted, so watch the disk. `backup.directory` is required all the
same: `backup`, the backup that `upgrade` takes first, `restore`, `rollback` and the safety copy of
`adopt` need a place.

Setup B: the same, without `listenAddress` (or with `127.0.0.1`, the default), and with the
`nginx` block:

```yaml
nginx:
  certificate: <cert path>
  certificateKey: <key path>
  clientMaxBodySize: 16m
```

`qdrant.sha256` is the digest of the release tarball for the server's architecture. The one above
is x86_64's (`qdrant-x86_64-unknown-linux-musl.tar.gz` for 1.18.1). On aarch64 use
`4220475986fafa389059360955f7998c8e95dfee4ceb13fb820938352d1979be`
(`qdrant-aarch64-unknown-linux-musl.tar.gz`). If you change `qdrant.version`, change the digest
too, or install stops at the qdrant step. Unknown keys anywhere in the file are refused.

The `qdrant` block is optional. n8n does not need it: leave the whole block out when this server
should not get a qdrant from `n8c ctl`, or runs one of its own for other uses. Then `install`
neither installs nor checks a qdrant, `status` has no qdrant lines, and backups hold no qdrant
snapshot. To put the data of such a qdrant into the backups, describe it in `backup.qdrant`
([backup-restore.md](backup-restore.md), section 1a).

The swap size and the memory caps are suggestions, a reasonable start for 6 GB RAM shared with
Postgres and qdrant. Keep `memoryHigh` below `memoryMax`.

| Key | Meaning | Allowed | Refused |
|---|---|---|---|
| `n8n.version` | Exact n8n version from npm, 2.49.0 or later | `X.Y.Z`, for example `2.49.9` | `latest`, ranges, a version older than 2.49.0 (refused by `install`) |
| `n8n.domain` | Editor URL, webhook URL (always `https://<domain>/`), nginx server name | Lowercase host name with a dot | Capitals, no dot, underscores, an IP address |
| `n8n.port` | n8n's port, on `n8n.listenAddress` | 1 to 65535. Default 5678 | |
| `n8n.listenAddress` | The one address n8n listens on | A literal IPv4 address. Default `127.0.0.1`. Setup A: `<private IP>`. `0.0.0.0` (all interfaces) is allowed, with a `WARN` line in `install` and `status` | Host names, IPv6, CIDR, a port, spaces, leading zeros; with the `nginx` block anything but `127.0.0.1` |
| `n8n.memoryHigh` | systemd `MemoryHigh` for n8n | Non-zero number plus `K`, `M` or `G`: `2G` | `0`, `2g`, `2GB` |
| `n8n.memoryMax` | systemd `MemoryMax` for n8n | Same format: `2500M` | Same |
| `n8n.smtp` | Optional mail settings (below) | Block | Unknown keys |
| `n8n.env` | Optional: more settings of n8n (below) | `NAME: 'value'` lines | Numbers and booleans without quotes, names `install` writes itself, secret-looking names, settings `n8c ctl` cannot run n8n with |
| `postgres.database` | Database name for n8n | `[a-z_][a-z0-9_]*` | `postgres`, `template0`, `template1`, `pg_*`, `all`, `replication`, `sameuser`, `samerole`, `samegroup` |
| `postgres.user` | Role name for n8n | Same | Same |
| `qdrant` | Optional block: a qdrant that `n8c ctl` installs and backs up | Block | Unknown keys |
| `qdrant.version` | Exact qdrant version | `X.Y.Z` | |
| `qdrant.sha256` | sha256 of the release tarball for this CPU | 64 lowercase hex characters | Capitals, wrong length |
| `qdrant.httpPort` | qdrant HTTP port (127.0.0.1) | 1 to 65535. Default 6333 | |
| `qdrant.grpcPort` | qdrant gRPC port (127.0.0.1) | 1 to 65535. Default 6334 | |
| `qdrant.webUi` | Optional block: the qdrant Web UI (section 7) | `version` and `sha256` | Unknown keys |
| `nginx` | Optional block: nginx on this server (setup B) | Block | Unknown keys |
| `nginx.certificate` | Certificate file | Absolute path of letters, digits, `. _ - /` | Other characters, missing file |
| `nginx.certificateKey` | Key file | Same | Same |
| `nginx.clientMaxBodySize` | nginx upload limit | Non-zero number plus lowercase `k`, `m` or `g`. Default `16m` | `16M`, `0` |
| `system.swapSize` | Swap file `/swapfile` | Size like `4G`, or `0` to skip swap | `4GB`, `0G` |
| `backup.directory` | Folder for backups. Required, also without a schedule | Absolute path, two levels or more, no trailing `/`, `.` or `..` | `/`, system folders (`/etc`, `/usr`, `/tmp`, `/root`, ...); `/var/backups` and `/home/x` (too shallow); `/var/lib/n8n`, `/var/lib/n8c`, `/var/lib/postgresql`, `/var/lib/qdrant`, `/var/log/n8c`, their old names `/var/lib/n8nctl` and `/var/log/n8nctl`, `/var/tmp` and below |
| `backup.keep` | Optional: complete backups to keep; each `backup` deletes the older ones. Without it none is deleted | Integer 1 or more | `0` |
| `backup.schedule` | Optional: when the backup timer runs, a systemd `OnCalendar` value. Without it there is no timer | One line | An invalid calendar value |
| `backup.qdrant` | Optional block: a qdrant that you installed yourself, for `backup`, `restore` and `rollback` ([backup-restore.md](backup-restore.md), section 1a) | Block | Unknown keys; together with the `qdrant` block |
| `backup.qdrant.unit` | Its systemd unit | A name that ends in `.service` | Spaces, backslashes |
| `backup.qdrant.httpPort` | Its HTTP port on 127.0.0.1 | 1 to 65535. Default 6333 | |
| `backup.qdrant.storagePath` | The folder with its data | Absolute path, no trailing `/`, `.` or `..` | In, around or the same as `/etc/n8n`, `/var/lib/n8n` or `backup.directory` |
| `backup.qdrant.snapshotsPath` | The folder it writes snapshots to | Same | Same; in `storagePath` |

Notes:

- If `backup.directory` exists already, it must be `root:root` mode 700, or `install` refuses. A
  folder that does not exist yet is simplest.
- `systemd-analyze` checks the schedule in the last steps, after everything is installed. Check it
  first: `systemd-analyze calendar "*-*-* 02:30:00"`.
- If you take `backup.schedule` out later, the next `install` disables the backup timer and removes
  `n8c-backup.timer` and `n8c-backup.service` (step `backup timer off`). The backups stay. Put
  the key back and run `install`, and the timer is there again.
- Config errors print one line per problem, mostly `config: <key>: <message>` (or
  `config: not valid YAML at line <N>`, `config: config file not found: <path>`), and exit 2. The
  messages name keys, never values.
- If `n8c ctl` installed nginx earlier (setup B) and you remove the `nginx` block later, `install`
  does not remove or change that nginx. It prints `note: n8c installed nginx on this host earlier,
  but the config has no nginx block; ...`, and `status` stops checking nginx. Stop or remove it
  yourself if you no longer want it.
- The same holds for qdrant: if `n8c ctl` installed it earlier and you remove the `qdrant` block
  later, `install` does not remove or change qdrant, its data or its unit. It prints `note: n8c
  installed qdrant on this host earlier, but the config has no qdrant block; ...`, and `status` and
  `backup` no longer cover it. Backups made before still hold their snapshot.

### Extra settings of n8n

`install` writes the whole of `/etc/n8n/n8n.env`, so a line added there by hand is lost. Put any
other setting of n8n under `n8n:` in the config:

```yaml
  env:
    GENERIC_TIMEZONE: 'Europe/Berlin'
    EXECUTIONS_DATA_PRUNE: 'true'
```

A setting whose value is a secret goes into `/etc/n8c/secrets.yaml` instead (create it as under
"Optional SMTP" below):

```yaml
n8nEnv:
  QUEUE_BULL_REDIS_PASSWORD: '<the password>'
```

- A name is letters, digits and `_`, not starting with a digit.
- A value is a string. Put a number or `true` in quotes, or YAML changes how it is written.
- A name that `install` writes itself is refused, for example `N8N_PORT` (set `n8n.port`), and so is
  its `_FILE` form.
- The config refuses a name that looks like a secret: one of its parts between `_` is `PASSPHRASE`,
  `PWD`, `CREDENTIAL`, `CERT` or `HEADERS`, or ends in `PASS`, `PASSWORD`, `PASSWD`, `SECRET`, `TOKEN`
  or `KEY` (so also `PGPASSWORD`), in any case; a plural `S` counts too (`X_API_KEYS`). The rule is
  wide on purpose: a name that only looks like a secret, such as `NODE_EXTRA_CA_CERTS`, goes into
  `n8nEnv` as well. The check reads names only: a password inside a value, such as a proxy address
  with one, belongs in `n8nEnv` too.
- Both files refuse what `n8c ctl` cannot run n8n with: `N8N_ENDPOINT_HEALTH` (`n8c ctl` asks n8n at
  `/healthz` whether it is ready), `N8N_CONFIG_FILES`, `N8N_SSL_KEY` and `N8N_SSL_CERT` (n8n is on
  plain http, and the proxy ends TLS), `EXECUTIONS_MODE: 'queue'`, an `N8N_PATH` other than `/`, and
  the `_FILE` form of each. Remove the setting.
- A name in both files is refused.
- systemd passes the value to n8n as written, line breaks included. n8n itself then removes blanks at
  both ends of a value, and one pair of quotes around it. A NUL character and code points that are not
  characters are refused.

The settings follow `install`'s own lines in the env file, sorted by name. A change rewrites the
file and restarts n8n.

### Optional SMTP

Add this block under `n8n:` only if n8n should send mail. `sender` and `user` cannot contain
spaces, so use a plain address, not `Name <addr>`.

```yaml
  smtp:
    host: <smtp host>
    port: 587
    user: <smtp user>
    sender: <sender address>
    ssl: false
```

`ssl: true` is for implicit TLS (usually port 465). With `false`, n8n uses STARTTLS when the mail
server offers it.

With `n8n.smtp` set, `install` needs the SMTP password in `/etc/n8c/secrets.yaml`, owned by
root, mode 600. Create the file empty with that mode first, then edit it. This keeps the password
out of shell history and the process list.

```bash
sudo install -m 600 -o root -g root /dev/null /etc/n8c/secrets.yaml
```

```bash
sudoedit /etc/n8c/secrets.yaml
```

Content: one line. The only other keys allowed are `n8nEnv` (above) and `qdrantApiKey`, the API key of
the qdrant in `backup.qdrant` ([backup-restore.md](backup-restore.md), section 1a).

```yaml
smtpPassword: '<the SMTP password>'
```

Keep the quotes. Inside single quotes, write a single quote as two (`''`). The password must not
start or end with a space and must not itself be wrapped in quotes, because n8n would strip them.
`install` refuses such a password, an empty one, and any key but `smtpPassword`,
`n8nEnv` and `qdrantApiKey`.

## 4. Setup A: nginx on another host

Skip this section in setup B.

TLS ends at your proxy. n8n still believes it is served at `https://<domain>/`: `install` writes
`N8N_PROTOCOL=https`, `N8N_HOST=<domain>`, and `N8N_EDITOR_BASE_URL` and the webhook address as
`https://<domain>/`, and `N8N_PROXY_HOPS=1` (exactly one proxy, yours, in front of n8n). The webhook
address is `N8N_WEBHOOK_URL`, or `WEBHOOK_URL` for n8n before 2.30.0, which reads only that name.
Your proxy must therefore send `X-Forwarded-Proto: https` and the original `Host`.

### a. The server block for your proxy

This is the server block `install` writes in setup B, changed for a proxy on another host: it
proxies to `http://<private IP>:5678`, sends `X-Forwarded-Proto https`, and leaves out `http2` and
the log lines. n8c's install test
(`npm run e2e:ctl:install`) runs this exact text in a second container, with its own names, address
and a self-signed certificate, and reaches n8n through it, websocket included.

Replace `n8n.example.com` with `<domain>`, `10.0.0.20` with `<private IP>` and the two certificate
paths with yours. Put it in a file of its own, for example `/etc/nginx/conf.d/n8n.conf` on the
proxy: files there are read inside nginx's `http` block, which the `map` needs. If your nginx has
TLS settings of its own, you may drop the `ssl_` lines other than the two certificate lines.

Without IPv6 on the proxy (its kernel has no `/proc/net/if_inet6`), drop the two `listen [::]`
lines. nginx cannot open those sockets there and does not start.

<!-- external-proxy-nginx:begin -->
```nginx
# n8n behind this proxy; n8n runs on 10.0.0.20:5678 (plain HTTP on the private network).
map $http_upgrade $n8n_connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    listen [::]:80;
    server_name n8n.example.com;
    server_tokens off;

    return 301 https://n8n.example.com$request_uri;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name n8n.example.com;
    server_tokens off;

    ssl_certificate /etc/ssl/certs/n8n.example.com.crt;
    ssl_certificate_key /etc/ssl/private/n8n.example.com.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:n8n_ssl:10m;
    ssl_session_timeout 1d;
    ssl_session_tickets off;

    add_header Strict-Transport-Security "max-age=63072000" always;

    client_max_body_size 16m;

    location / {
        proxy_pass http://10.0.0.20:5678;
        proxy_http_version 1.1;

        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $n8n_connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto https;

        # Websockets and server-sent events stay open; do not buffer or cut them.
        proxy_buffering off;
        proxy_cache off;
        proxy_redirect off;
        proxy_connect_timeout 60s;
        proxy_send_timeout 3600s;
        proxy_read_timeout 3600s;
    }
}
```
<!-- external-proxy-nginx:end -->

Then, on the proxy: `sudo nginx -t` and `sudo systemctl reload nginx`. Until n8n is installed, the
proxy answers 502.

### b. The hop between your proxy and this server is not encrypted

Traffic between the proxy and this server is plain HTTP on the private network: workflow data,
credentials typed into the editor and session cookies cross it unencrypted. Use only a network you
trust.

### c. Allow port 5678 from the proxy only

`n8c ctl` does not manage the firewall. Anyone who reaches `<private IP>:5678` directly talks to
n8n without TLS, and can send any `X-Forwarded-For` header. n8n trusts one proxy hop, so such a
client can make n8n log and rate-limit it under a made-up address. Whoever reaches n8n first after
install can also create the owner account. So allow port 5678 only from the proxy, before you run
`install`. With `ufw`:

Allow SSH first. Enabling `ufw` without this rule cuts your SSH session and locks you out.

```bash
sudo ufw allow 22/tcp
```

```bash
sudo ufw allow from <proxy IP> to any port 5678 proto tcp
```

```bash
sudo ufw enable
```

```bash
sudo ufw status verbose
```

`ufw enable` denies every other incoming connection by default. If `ufw` is active already, only
the 5678 rule is new. After install, check from another host of the network that port 5678 is
closed to it, and from the proxy that it is open:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: <domain>' -H 'X-Forwarded-Proto: https' http://<private IP>:5678/healthz
```

Expected from the proxy: `200`. From any other host: no answer.

## 5. Run it

First a dry run. It needs root, takes no lock, writes no log and changes nothing.

```bash
sudo n8c ctl install --dry-run
```

It prints `preflight passed`, then `would <step>: <reason>` for each step (`skip  <step>` when it
is done), and ends with `dry run: <N> steps would run, <M> already done`. On a fresh server: setup
A `27 steps would run, 1 already done`, setup B `30 steps would run, 2 already done`. Two more would run
and one less is done with `backup.schedule`. One step less
with `swapSize: 0`; two more with the `qdrant.webUi` block; nine less without the `qdrant` block. With `listenAddress: 0.0.0.0` a line
`WARN n8n listens on all interfaces (n8n.listenAddress is 0.0.0.0): ...` follows
`preflight passed`. A preflight problem prints `ERROR preflight: ...` and exits 1 (section 8).

Then the real run.

```bash
sudo n8c ctl install
```

It prints `Plan:` (the dry run's output), then `Proceed? [y/N]`. Type `y` or `yes`. Anything else
prints `install: cancelled, nothing changed` and exits 1. Without a terminal, for example in a
script, add `--yes`, or it exits 2.

Next it prints `log: /var/log/n8c/<time>-install.log`, then one `apply <step>: <reason>` line
per step. The real install tests take 5 to 20 minutes, mostly `npm install` of n8n. Plan for 10 to
25 minutes, and keep the SSH session alive (`tmux` or `screen`).

The run ends with `install: <N> steps applied, <M> already done`, then `status:` and the status
report. The expected last lines:

```text
OK   newest backup              no backups; backup.schedule is not set
all checks passed
```

With `backup.schedule`:

```text
WARN newest backup              no backups yet; the backup timer has not run
OK   backup timer               enabled
all checks passed, 1 warning
```

The exit code is 0. That `WARN` is expected; with `listenAddress: 0.0.0.0` there is one more, `WARN n8n
listen address`, and the last line counts it. Any `FAIL` ends the run with
`ERROR install finished, but the status report has failures`, exit 1. Now run `status` on its own.

```bash
sudo n8c ctl status
```

It prints one line per check: `OK` or `FAIL`, the name, a detail. With `backup.schedule` it ends, until
a backup exists, with `FAIL newest backup ... no backups` and `1 of <N> checks failed`, exit 1. That one
failure is expected; any other `FAIL` is not. Make the first backup by hand, as in
[backup-restore.md](backup-restore.md); after that `status` passes, and with `backup.schedule` the timer
takes the next ones.

- Setup A has no `nginx version`, `service nginx`, `port 80 (http)` or `port 443 (https)` lines.
  The n8n port line reads `OK   port 5678 (n8n) ... listening on <private IP>`.
- Setup B has those lines, and `OK   port 5678 (n8n) ... listening on 127.0.0.1`.
- With the `qdrant.webUi` block there is one line more: `qdrant web ui`.
- Without the `qdrant` block there are no `qdrant` lines and no lines for ports 6333 and 6334.
- Without `backup.schedule` there is no `backup timer` line.

n8n must listen on exactly `n8n.listenAddress`. If it listens anywhere else too, the port line
fails as `FAIL port 5678 (n8n) ... open on <address>, config says <listenAddress>`. qdrant and
Postgres must listen on 127.0.0.1 only, in both setups. Without the `qdrant` block, `status` does
not look at qdrant, except for three lines with `backup.qdrant`: `service <unit>` (it is active),
`qdrant readiness` and `qdrant restore` (a `WARN` when a restore would refuse the unit or its folders).

## 6. Re-runs

`install` is safe to re-run. A second run applies nothing and restarts nothing. A run after a
failure, or after a change of the config, repairs only what differs. Run `install --dry-run` first
to see what that is.

It also repairs these:

- A missing `/etc/n8n/encryption-key` is put back from `/etc/n8n/n8n.env` (step `n8n encryption key`,
  `put /etc/n8n/encryption-key back from /etc/n8n/n8n.env`). No new key is made while n8n's env file
  holds one.
- A missing `/etc/qdrant/api-key` is put back from `/etc/qdrant/qdrant.env` (step `qdrant API key`),
  so qdrant's clients keep working.
- A unit file of n8n, qdrant or the backup timer that systemd has not read, for example after a run
  that died right after writing it: the step says `systemd has not read the current <file>` and runs
  `daemon-reload`. A restart that the earlier run still owed is done too.

After a `restore` or `rollback` that was cut off or failed half-way, `install` changes nothing and
prints what to do, also as a dry run ([backup-restore.md](backup-restore.md), section 4).

## 7. qdrant Web UI (optional)

The qdrant release tarball has no Web UI. Without it, qdrant logs `Static content folder for Web
UI './static' does not exist` at start, and there is no dashboard. The UI is a separate release,
[qdrant-web-ui](https://github.com/qdrant/qdrant-web-ui). `install` sets it up when the `qdrant`
block has a `webUi` block:

```yaml
qdrant:
  version: 1.18.1
  sha256: 4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67
  httpPort: 6333
  grpcPort: 6334
  webUi:
    version: 0.2.12
    sha256: b2a898ce3a4b59e8e074415369e3c37fa8b245d43bb0757154909bdc150bd839
```

0.2.12 is the release that the official qdrant 1.18.1 Docker image ships. The sha256 is that of
the release's `dist-qdrant.zip`, the same file on x86_64 and aarch64. If you change
`webUi.version`, change the sha256 too, or install stops at the web ui step.

What `install` does with the block, in this order:

- `qdrant web ui 0.2.12`: downloads `dist-qdrant.zip` into a new folder in `/tmp` and checks its
  sha256 before it unpacks anything. On a mismatch it stops there: the download is deleted, no file
  is unpacked, qdrant is not restarted. It refuses an archive with an absolute path, a `..` part, a
  symlink, or anything outside its `dist/` folder. It installs `unzip` with apt if it is missing. It
  installs `curl` too when it is missing. It unpacks into a new folder next to the target, makes
  every file root's and world-readable (folders 755, files 644 unless executable), then renames it to `/usr/local/share/qdrant-web-ui/0.2.12`.
- `qdrant config`: adds `enable_static_content: true` and
  `static_content_dir: /usr/local/share/qdrant-web-ui/0.2.12` to `/etc/qdrant/config.yaml`.
- `qdrant service`: restarts a running qdrant, once. n8n, Postgres and nginx are not restarted.
- `qdrant readiness`: waits until qdrant is ready.
- `qdrant web ui served`: checks that `http://127.0.0.1:<httpPort>/dashboard/` answers 200. Then it
  removes the folders of other versions that `n8c ctl` installed, for example after a change of
  `webUi.version`, and any half-unpacked folder it left. Other folders in `/usr/local/share/qdrant-web-ui` are left alone, and a folder for the
  configured version that `n8c ctl` did not create is refused, never replaced.

qdrant still listens on 127.0.0.1 only and still needs the API key for its data. Only `/dashboard`
and the files below it, plus `/`, `/healthz`, `/readyz` and `/livez`, answer without the key.
Everything else, for example `/collections`, answers 401 without it.

Do not open the qdrant port to the network for the UI. Reach it from your machine through an SSH
tunnel instead:

```bash
ssh -N -L 127.0.0.1:6333:127.0.0.1:6333 <user>@<server>
```

Then open `http://localhost:6333/dashboard/` in your browser. Stop the tunnel with Ctrl-C. To see
data, give the UI the API key (`sudo cat /etc/qdrant/api-key` on the server) when it asks.

Removing the block later: `install` writes the qdrant config without the static folder and
restarts qdrant once. The files in `/usr/local/share/qdrant-web-ui` stay; delete them yourself if
you want them gone.

## 8. If something fails

Exit codes: 0 success. 1 a check or step failed, preflight refused, the question was declined,
the lock is held, or a restore, rollback or adopt is unfinished. 2 usage, config or unexpected error (one
line, no stack trace).

Preflight refusals print `ERROR preflight: <problem>`, then `ERROR install stopped before changing
anything`. Exit 1, nothing changed. Fix every problem listed, then run again.

| Message starts with | Meaning |
|---|---|
| `unsupported system: ...; n8c supports Ubuntu 22.04 and 24.04` | Wrong OS, or `/etc/os-release` unreadable |
| `install must run as root (use sudo)` | Not root. Preflight stops there |
| `nginx.certificate not found: <path>` / `nginx.certificateKey not found: <path>` | Setup B: the file is missing or not a regular file |
| `<path> must be owned by root with mode 600 ...` | `secrets.yaml` has another owner or mode; the message gives the `chown` and `chmod` |
| `set in both n8n.env of the config and n8nEnv of <path>: <names>; ...` | Remove each name from one of the two files |
| `n8n.smtp is set but <path> has no smtpPassword ...`, or `/etc/n8c/secrets.yaml: ...` (not valid YAML, unknown key, `smtpPassword ...`, `n8nEnv ...`) | The secrets file is missing or wrong (section 3) |
| `port <N> (<component>) is in use, but n8c did not install <component>` | Something else listens on that port |
| `<component> is already on this host (<where>), but n8c did not install it` | Postgres, qdrant, n8n or (setup B) nginx is there already. `install` has no flag to take it over; for n8n with its Postgres, and for qdrant, see [adopt.md](adopt.md) |
| `n8n <version> is installed but the config says ...` (or qdrant) | Another version is installed. `install` never changes it |
| `n8n.version in <path> is X, and n8c ctl supports n8n 2.49.0 and later; ...` | Set `n8n.version` to 2.49.0 or a later version |
| `n8n X is installed, and n8c ctl supports n8n 2.49.0 and later; ...` | n8c installed this n8n when it still supported that version. Move it on with `sudo n8c ctl upgrade <version>` ([upgrade-rollback.md](upgrade-rollback.md)) |
| `Node.js <version> is installed, but n8n <version> needs Node.js <N> ...` | A Node.js of another major. `install` does not replace an existing Node.js |
| `<file> already has apt get Node.js from deb.nodesource.com ...` | Node.js is missing or too old, and a second NodeSource source would break `apt-get update`. Install or update `nodejs` from the source that is there, or remove that file |
| `n8n <version> is not in the npm registry` | With a Node.js installed, preflight asks the registry which Node.js the n8n version needs |
| `/etc/nginx/sites-enabled/n8n exists and is not n8c's link ...` | Setup B: a foreign nginx site |
| `<dir> exists, is ... and was not created by n8c ...` | The backup folder exists with another owner or mode |
| `/etc/n8n/encryption-key holds a backslash, which systemd would change ...` | A key you put there would reach n8n changed; a quote at its start and a line break count too. [discover.md](discover.md), section 4, "A key that systemd changes" |
| `cannot check ports in use: ...` | `ss` is missing or failed |
| `cannot check what n8c installed: ...` | The state file `/var/lib/n8c/state.json` cannot be read |

On a host where n8n already runs with such a key, `install` does not refuse. It prints
`WARN /etc/n8n/encryption-key holds ..., which systemd changes on the way to n8n: ...` after
`preflight passed`, on each run, and leaves the key and `n8n.env` as they are. n8n uses another key
than the file holds, the one in `/var/lib/n8n/.n8n/config`.

`ERROR the restore of <name>, started at <time>, has not finished; ...` (or `the rollback to <name>`),
then `ERROR install stopped before changing anything`: do what the lines in between say
([backup-restore.md](backup-restore.md), section 4).

A failed step prints `ERROR install failed at step "<step>": <detail>`, exit 1. Earlier steps stay
installed. Fix the cause and run the same command again: steps already done are skipped. A step
`qdrant folders` that ends with `is a symbolic link, so its mode and owner were left alone` means
that `/var/lib/qdrant/storage` or `snapshots` is a link whose target has another owner or mode: set
them on the target (`qdrant:qdrant`, 750).

The run log is `/var/log/n8c/<time>-install.log`, readable by root only. It holds the console
lines plus every command run and its exit code. It holds no secrets.

```bash
sudo ls -t /var/log/n8c/
```

`install: another n8c ctl run holds the lock (pid <N>)`, exit 1: another run is going on. Wait for
it. A crashed run leaves no stale lock. If `install` says it cannot open `/run/n8c.lock` or write
the log, you are not root.

Service logs:

```bash
sudo journalctl -u n8n -n 100 --no-pager
```

Use the same with `qdrant`, `postgresql`, `n8c-backup` and (setup B) `nginx`. In setup A, a 502
from your proxy means it cannot reach `<private IP>:5678`: check that n8n runs
(`sudo n8c ctl status`), the `proxy_pass` address, and the firewall rule of section 4c.

## 9. After install

Open `https://<domain>/` and create the n8n owner account straight away. Whoever reaches the page
first can claim it.

Firewall, setup A: only port 22, and port 5678 from `<proxy IP>`, need to be open on this server.
n8n listens on `<private IP>`; qdrant and Postgres listen on 127.0.0.1 only.

Firewall, setup B: only ports 22, 80 and 443 need to be open. n8n, qdrant and Postgres listen on
127.0.0.1 only. Port 80 redirects to HTTPS.

Keep a copy of `/etc/n8c/config.yaml` and `/etc/n8c/secrets.yaml` off the server. Backups
do not hold them ([backup-restore.md](backup-restore.md)).

## 10. Hosts installed with n8c 0.11.0 or earlier

Up to 0.11.0, what `n8c ctl` puts on a server has the name n8nctl, the program it came from. With a
later binary in `/usr/local/bin/n8c`, every command goes on working on the old names, the backup timer
too, and `status` has a line `WARN old names`. The next `sudo n8c ctl install` renames them:

| Up to 0.11.0 | Now |
| --- | --- |
| `/etc/n8nctl/` (`config.yaml`, `secrets.yaml` and whatever else is in it) | `/etc/n8c/` |
| `/var/lib/n8nctl/` (`state.json`, `pending/`) | `/var/lib/n8c/` |
| `/var/log/n8nctl/` | `/var/log/n8c/` |
| `n8nctl-backup.timer`, `n8nctl-backup.service`, and your drop-ins for them | `n8c-backup.timer`, `n8c-backup.service` |
| `/run/n8nctl.lock` | `/run/n8c.lock` |

```bash
sudo n8c ctl install --dry-run
```

It lists the rename as its first steps, `rename the backup timer`, `rename /etc/n8nctl` and so on, and
then the files in which only the name in the comments changes (`n8n env file`, `qdrant env file`,
`qdrant config`, `qdrant unit`, `nginx vhost n8n`). Then run it:

```bash
sudo n8c ctl install
```

- n8n, Postgres and qdrant are not restarted. nginx is reloaded once. The timer keeps its schedule and
  its last run, so no backup is left out or made twice.
- A run that is cut off (a kill, a power cut) leaves a host on which every command works. Run `install`
  again; it goes on from there.
- `install` refuses while a restore, rollback or adopt is unfinished, and prints how to finish it.
- It refuses when the config or `n8nEnv` names a file in a folder that is renamed, such as a certificate in
  `/etc/n8nctl`. Move that file and change the setting first.
- When `/etc` or `/var/lib` has the folder under both names with something in it, every command stops and
  names the two. n8c never merges them: put what the host needs into one and move the other away. Logs under
  both names stop only `install`; the other commands print a `WARN` and log to `/var/log/n8c`.

What stays under the old name, and is recognised there:

- the backups. Their `manifest.json` has the version of the tool as `n8nctlVersion`; new ones have it as
  `n8cVersion`, and under the old name too, so that 0.11.0 can read them. `restore` and `rollback` take both;
- `pg_hba.conf.n8nctl-orig`, the `pg_hba.conf` from before `n8c ctl` first changed it;
- `.n8nctl-web-ui` in the folder of a qdrant Web UI that is installed already.

What you have to change yourself: scripts, monitoring and links of your own that name an old path or unit,
for example `--config /etc/n8nctl/config.yaml`, `journalctl -u n8nctl-backup` or a copy job for
`/etc/n8nctl`. The old paths are gone after the rename. A link such as `ln -s /etc/n8c /etc/n8nctl`, made
after it, does no harm.

### The way back

To run 0.11.0 again, give the host its old names back first: 0.11.0 knows no others. On a host that no
`install` has renamed yet, there is nothing to give back; put the binary of 0.11.0 in place, and leave out
the rest of this section.

No restore, rollback or adopt may be unfinished. A certificate or another file of yours that you put into
`/etc/n8c` has another path afterwards: change the setting that names it. Put the binary of 0.11.0 for the
host's architecture at `/tmp/n8c-linux-x86_64` (section 2; on aarch64 change the name in the last line), not
yet into `/usr/local/bin`. Then paste this as root (`sudo -i`):

```bash
bash -e <<'EOF'
exec 9>/run/n8c.lock && flock -n 9
[ -z "$(find /var/lib/n8c/pending /var/lib/n8nctl/pending -type f 2>/dev/null)" ]
[ ! -e /etc/n8c ] || [ ! -e /etc/n8nctl ]
[ ! -e /var/lib/n8c ] || [ ! -e /var/lib/n8nctl ]
cd /etc/systemd/system
if [ -e n8c-backup.timer ]; then systemctl disable --now n8c-backup.timer; fi
rm -f n8c-backup.timer n8c-backup.service
for u in timer service; do
  if [ -e n8nctl-backup.$u.d ]; then rm -rf n8c-backup.$u.d; fi
  if [ -e n8c-backup.$u.d ]; then mv -T n8c-backup.$u.d n8nctl-backup.$u.d; fi
done
cd /var/lib/systemd/timers
if [ -e stamp-n8c-backup.timer ]; then
  rm -f stamp-n8nctl-backup.timer
  mv stamp-n8c-backup.timer stamp-n8nctl-backup.timer
fi
systemctl daemon-reload
if [ -e /etc/n8c ]; then mv -T /etc/n8c /etc/n8nctl; fi
if [ -e /var/lib/n8c ]; then mv -T /var/lib/n8c /var/lib/n8nctl; fi
if [ -e /var/log/n8c ]; then
  install -d -m 700 /var/log/n8nctl
  find /var/log/n8c -mindepth 1 -maxdepth 1 -exec mv --backup=numbered -t /var/log/n8nctl {} +
  rmdir /var/log/n8c
fi
install -m 755 -o root -g root /tmp/n8c-linux-x86_64 /usr/local/bin/n8c
EOF
```

It works after a rename that was cut off, too. `echo $?` prints 0 when it is done. When it stops in the lines
before the first `cd`, nothing was changed: a run of `n8c ctl` goes on or is unfinished, a service is owed a
restart, which `sudo n8c ctl install` does, or a folder is there under both names. When it stops later, run
it again. Then set up the timer of 0.11.0:

```bash
sudo n8c ctl install
```

It enables `n8nctl-backup.timer` again, which also catches up a backup that was due in between, and restarts
n8n and qdrant once, because the comments in their files differ. A later binary and its `install` rename the
host again.
