# Move a host from n8nctl to `n8c ctl`

`n8c ctl` is n8nctl, moved into n8c. n8c 0.8.0's `ctl` does what n8nctl 0.5.1 does: the same
steps and checks, the same files with the same modes, owners and contents, the same exit codes.
The tool's name in its messages changes, from `n8nctl` to `n8c`, and so does what the
[changelog](../../CHANGELOG.md) lists under "Fixed compared with n8nctl 0.5.1".

On a host that n8nctl installed, the switch changes two things:

- the binary: `/usr/local/bin/n8c` takes the place of `/usr/local/bin/n8nctl`;
- one line of `n8nctl-backup.service`: `ExecStart=/usr/local/bin/n8c ctl backup --config <path>`
  in place of `ExecStart=/usr/local/bin/n8nctl backup --config <path>`.

Everything else stays: `/etc/n8nctl/config.yaml` and `secrets.yaml`, the state file
`/var/lib/n8nctl/state.json` (same file, same format, so nothing on the host is taken for foreign),
the logs in `/var/log/n8nctl`, the lock `/run/n8nctl.lock`, the unit names `n8nctl-backup.service`
and `n8nctl-backup.timer`, the backup folder and every backup in it. The files that `install`
writes keep the line `Managed by n8nctl`.

## 1. Start from n8nctl 0.5.1

The switch starts from n8nctl 0.5.1 only. Check the version on the host:

```bash
n8nctl --version
```

A host on an older n8nctl moves to 0.5.1 first. Replace `/usr/local/bin/n8nctl` with the 0.5.1
binary, as for any n8nctl update, and check that it has nothing to do. Expected last line:
`dry run: 0 steps would run, <N> already done`.

```bash
sudo install -m 755 -o root -g root /tmp/n8nctl-linux-x86_64 /usr/local/bin/n8nctl
```

```bash
sudo n8nctl install --dry-run
```

A host that n8nctl installed before 0.4.0 has the digest of qdrant's gnu build in `qdrant.sha256`.
Its installed qdrant stays as it is: only its version is checked. Put in the digest of the musl
build anyway, so that the config still installs a new host. For qdrant 1.18.1 on x86_64:

```bash
sudo sed -i 's/e359f322a65eb6662bf5ad12ae2228bc94fde77761461c4179ba12f137b8c76d/4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67/' /etc/n8nctl/config.yaml
```

```bash
sudo grep -n 'sha256' /etc/n8nctl/config.yaml
```

## 2. Before you switch

- Pick a time when no n8nctl run goes on, and not when the backup timer runs (`backup.schedule`).
  A run that holds the lock makes `n8c ctl install` stop with exit 1.
- Keep a copy of the config:

```bash
sudo cp -p /etc/n8nctl/config.yaml /root/config.yaml.before-n8c
```

- If n8nctl was installed with `--config` and a path other than `/etc/n8nctl/config.yaml`, pass
  the same `--config` to every `n8c ctl` command below. The backup service names the config path of
  the `install` run that wrote it.

## 3. Install n8c

Build the server binary, check its sha256 and install it as `/usr/local/bin/n8c`, as in section 2
of [install.md](install.md):

```bash
sudo install -m 755 -o root -g root /tmp/n8c-linux-x86_64 /usr/local/bin/n8c
```

```bash
n8c --version
```

Expected: `0.8.0`.

## 4. The dry run lists one step

```bash
sudo n8c ctl install --dry-run
```

It must list exactly one step, `backup timer units`, and skip every other one (`skip  <step>`).
The lines that matter:

```text
would backup timer units: /etc/systemd/system/n8nctl-backup.service differs from the config
dry run: 1 steps would run, <N> already done
```

`<N>` is the number of steps that `sudo n8nctl install --dry-run` showed as done.

If it lists any other step, stop and do not run `install`: the host does not match the config. Run
`sudo n8nctl install --dry-run` with the old binary. It must list 0 steps; if it does not, the host
is not on 0.5.1 or the config was edited. Fix that first.

## 5. Switch

```bash
sudo n8c ctl install
```

It shows the plan and asks `Proceed? [y/N]`; type `y`. It applies `backup timer units`: it writes
the new `n8nctl-backup.service` and reloads systemd. The timer's schedule did not change, so the
timer is not restarted. n8n, Postgres, qdrant and nginx are not touched. It ends with the status
report.

Check the service's command line:

```bash
systemctl cat n8nctl-backup.service | grep ExecStart
```

Expected: `ExecStart=/usr/local/bin/n8c ctl backup --config /etc/n8nctl/config.yaml`.

A second dry run has nothing to do. Expected last line: `dry run: 0 steps would run, <N> already
done`.

```bash
sudo n8c ctl install --dry-run
```

To see a backup made through n8c now rather than at the next scheduled time, start the service
once. It makes a full backup, so pick a quiet hour.

```bash
sudo systemctl start n8nctl-backup.service
```

```bash
journalctl -u n8nctl-backup -n 20 --no-pager
```

Then `status`. Expected last line: `all checks passed`.

```bash
sudo n8c ctl status
```

## 6. Backups made by n8nctl

The backups that n8nctl 0.3.0 to 0.5.1 made stay in `backup.directory`. They count for
`backup.keep` and for the `newest backup` check like the ones n8c makes, and `n8c ctl restore` and
`n8c ctl rollback` take them. Their manifests keep the field `n8nctlVersion` with n8nctl's version;
the backups n8c makes have the same field with n8c's version. The last upgrade that n8nctl recorded
in the state file stays the rollback point.

## 7. The old binary

`/usr/local/bin/n8nctl` stays until you remove it. Nothing runs it after the switch. Do not run
`n8nctl install` again: it would write its own `ExecStart` back into the backup service. Once the
first nightly backup through n8c has run, remove it:

```bash
sudo rm /usr/local/bin/n8nctl
```

No `n8nctl` command or alias is installed by `n8c ctl`. Scripts of your own that call `n8nctl`
need `n8c ctl` instead, for example `n8c ctl status` for `n8nctl status`.

## 8. Going back

While `/usr/local/bin/n8nctl` is still there, `sudo n8nctl install` writes n8nctl's `ExecStart`
back, and n8nctl 0.5.1 runs the host again. Backups that n8c made carry n8c's version in their
manifest; restoring them with n8nctl 0.5.1 is not tested.

## 9. Known limits

- `npm run e2e:ctl:switch` checks the switch in a container: a host installed by the n8nctl 0.5.1
  binary, with a backup, then n8c. No test switches a real server.
- A switch straight from an n8nctl older than 0.5.1 is not supported.
