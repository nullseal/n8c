import { aptInstall, type AptOptions, packageInstalled } from "../core/apt.ts";
import type { CheckItem } from "../core/check.ts";
import type { InstallContext } from "../core/context.ts";
import { failure, runChecked } from "../core/exec.ts";
import { isOwed, owe, settle } from "../core/pending.ts";
import { onlyNameDiffers } from "../core/places.ts";
import type { Runner } from "../core/runner.ts";
import type { CheckResult, Step } from "../core/step.ts";
import { enableAndStart } from "../core/systemd.ts";
import { nginxVhost } from "../templates/nginx.ts";
import { serviceCheck, serviceState, versionCheck } from "./system.ts";
import { NotFoundError } from "../core/errors.ts";

export const NGINX_VHOST = "/etc/nginx/sites-available/n8n";
export const NGINX_VHOST_LINK = "/etc/nginx/sites-enabled/n8n";
export const NGINX_DEFAULT_LINK = "/etc/nginx/sites-enabled/default";
/** Exists only when the kernel supports IPv6 (not with `ipv6.disable=1`). */
export const IPV6_PROBE = "/proc/net/if_inet6";

const DONE: CheckResult = { state: "done" };
const needed = (reason: string): CheckResult => ({ state: "needed", reason });

async function readOrNull(runner: Runner, path: string): Promise<string | null> {
  try {
    return await runner.readFile(path);
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}

/** The target of a symlink, or null when the path is not a symlink (or missing). */
async function linkTarget(runner: Runner, path: string): Promise<string | null> {
  const res = await runner.run("readlink", [path]);
  return res.code === 0 ? res.stdout.trim() : null;
}

/** "ours": a symlink to our vhost. "foreign": anything else at that path. */
async function vhostLinkState(runner: Runner): Promise<"ours" | "missing" | "foreign"> {
  const target = await linkTarget(runner, NGINX_VHOST_LINK);
  if (target === NGINX_VHOST) return "ours";
  if (target !== null) return "foreign";
  return (await runner.exists(NGINX_VHOST_LINK)) ? "foreign" : "missing";
}

/** dpkg states of `nginx` after its start failed: 24.04's nginx starts itself, 22.04's nginx-core. */
const UNCONFIGURED = ["install ok half-configured", "install ok unpacked"];

/**
 * The nginx package's start failed for want of IPv6: the kernel has none, dpkg left nginx
 * unpacked but not configured, and the distro default site (a symlink, `listen [::]:80`) is
 * enabled. A failed download leaves nginx not installed at all, so it never looks like this.
 */
async function startFailedWithoutIpv6(runner: Runner): Promise<boolean> {
  if (await runner.exists(IPV6_PROBE)) return false;
  const res = await runner.run("dpkg-query", ["-W", "-f=${Status}", "nginx"]);
  if (res.code !== 0 || !UNCONFIGURED.includes(res.stdout.trim())) return false;
  return (await linkTarget(runner, NGINX_DEFAULT_LINK)) !== null;
}

const FOREIGN_LINK =
  `${NGINX_VHOST_LINK} exists and is not n8c's link to ${NGINX_VHOST}; n8c will not replace it`;

/** Preflight: the vhost step's refusal of a foreign `sites-enabled/n8n`, or null. */
export async function foreignVhostProblem(runner: Runner): Promise<string | null> {
  return (await vhostLinkState(runner)) === "foreign" ? FOREIGN_LINK : null;
}

/**
 * Install steps for nginx, in order (none when the config has no `nginx` block):
 *
 * 1. `aptInstall(["nginx"])`; records `nginx` right before (see the step). On a
 *    kernel without IPv6 the package's own start of nginx fails, because Ubuntu's
 *    default site listens on `[::]:80` too, and dpkg leaves nginx half-configured
 *    (on 22.04: nginx unpacked, nginx-core half-configured).
 *    Then the default site link is removed (step 2 would remove it anyway) and apt
 *    runs once more to finish the setup.
 * 2. The distro default site link removed, so it does not answer on port 80 and
 *    its `[::]:80` never reaches the `nginx -t` of step 3. A regular file named
 *    `default` is not ours and is left alone.
 * 3. The vhost `/etc/nginx/sites-available/n8n` rendered from
 *    `src/templates/nginx.ts`, linked into `sites-enabled`. It listens on `[::]`
 *    too only when the kernel supports IPv6 (`IPV6_PROBE` exists); a kernel that
 *    gains or loses IPv6 makes the step rewrite the vhost. A file at the link
 *    path that is not our symlink is refused, never replaced. `nginx -t` runs
 *    right after the write; when it fails, the previous vhost is restored (or
 *    ours and its link removed when there was none) and the step fails with
 *    nginx's message.
 * 4. nginx enabled and started; reloaded (after another `nginx -t`) only when
 *    steps 2 or 3 changed something. Steps 2 and 3 record an owed reload
 *    (`src/core/pending.ts`) before they change a file; step 4 settles it after
 *    the reload, so a run that dies in between is caught by the next one.
 */
export function nginxInstallSteps(ctx: InstallContext, opts: { apt?: AptOptions } = {}): Step[] {
  const { runner, cfg } = ctx;
  const nginx = cfg.nginx;
  // No nginx block: an nginx on another host is in front of n8n; nothing to do here.
  if (!nginx) return [];
  const vhost = async () =>
    nginxVhost({
      domain: cfg.n8n.domain,
      port: cfg.n8n.port,
      certificate: nginx.certificate,
      certificateKey: nginx.certificateKey,
      clientMaxBodySize: nginx.clientMaxBodySize,
      ipv6: await runner.exists(IPV6_PROBE),
    });
  const defaultSiteOff: Step = {
    name: "nginx default site off",
    async check() {
      if ((await linkTarget(runner, NGINX_DEFAULT_LINK)) === null) return DONE;
      return needed(`${NGINX_DEFAULT_LINK} is enabled`);
    },
    async apply() {
      await owe(runner, "nginx-reload");
      await runChecked(runner, "rm", ["-f", NGINX_DEFAULT_LINK]);
    },
  };
  return [
    {
      name: "install nginx",
      async check() {
        if (!(await packageInstalled(runner, "nginx"))) return needed("nginx is not installed");
        if (!(await ctx.state.has("nginx"))) {
          return needed("nginx is not recorded in the state file");
        }
        return DONE;
      },
      async apply() {
        // Recorded first: preflight found no nginx, and an apt run that fails halfway
        // may leave one behind that the next run must recognise as its own.
        await ctx.state.record("nginx", ctx.now());
        if (await packageInstalled(runner, "nginx")) return;
        try {
          await aptInstall(runner, ["nginx"], opts.apt);
        } catch (e) {
          if (!(await startFailedWithoutIpv6(runner))) throw e;
          await runChecked(runner, "rm", ["-f", NGINX_DEFAULT_LINK]);
          await aptInstall(runner, ["nginx"], opts.apt);
        }
      },
    },
    defaultSiteOff,
    {
      name: "nginx vhost n8n",
      async check() {
        const link = await vhostLinkState(runner);
        if (link === "foreign") return needed(FOREIGN_LINK);
        const current = await readOrNull(runner, NGINX_VHOST);
        if (current === null) return needed(`${NGINX_VHOST} is missing`);
        const want = await vhost();
        const nameOnly = onlyNameDiffers(current, want);
        if (current !== want && !nameOnly) return needed(`${NGINX_VHOST} differs from the config`);
        if (link === "missing") return needed(`${NGINX_VHOST_LINK} is missing`);
        if (nameOnly) {
          return {
            state: "needed",
            reason: `only n8c's name in the comments of ${NGINX_VHOST} changes; nginx is reloaded`,
            nameOnly,
          };
        }
        return DONE;
      },
      async apply() {
        const link = await vhostLinkState(runner);
        if (link === "foreign") throw new Error(`${FOREIGN_LINK}; move it away and re-run`);
        const previous = await readOrNull(runner, NGINX_VHOST);
        const content = await vhost();
        const fileOpts = { mode: 0o644, owner: "root:root" };
        if (previous !== content || link === "missing") await owe(runner, "nginx-reload");
        if (previous !== content) await runner.writeFile(NGINX_VHOST, content, fileOpts);
        if (link === "missing") {
          await runChecked(runner, "ln", ["-s", NGINX_VHOST, NGINX_VHOST_LINK]);
        }

        const test = await runner.run("nginx", ["-t"]);
        if (test.code !== 0 || test.timedOut) {
          let undo: string;
          if (previous === null) {
            await runner.remove(NGINX_VHOST);
            await runChecked(runner, "rm", ["-f", NGINX_VHOST_LINK]);
            undo = "removed the new vhost";
          } else {
            if (previous !== content) await runner.writeFile(NGINX_VHOST, previous, fileOpts);
            if (link === "missing") await runChecked(runner, "rm", ["-f", NGINX_VHOST_LINK]);
            undo = "restored the previous vhost";
          }
          throw new Error(`${failure("nginx", ["-t"], test)} (${undo})`);
        }
      },
    },
    {
      name: "nginx running",
      async check() {
        const s = await serviceState(runner, "nginx");
        if (!s.active || !s.enabled) {
          return needed(
            `nginx is ${s.active ? "active" : "not active"}, ${
              s.enabled ? "enabled" : "not enabled"
            }`,
          );
        }
        if (await isOwed(runner, "nginx-reload")) {
          return needed("a reload is owed: the nginx config changed");
        }
        return DONE;
      },
      async apply() {
        const before = await serviceState(runner, "nginx");
        // Never load a config nginx itself rejects.
        await runChecked(runner, "nginx", ["-t"]);
        await enableAndStart(runner, "nginx");
        // enable --now leaves a running nginx alone; a stopped one starts with the new config.
        if (before.active && await isOwed(runner, "nginx-reload")) {
          await runChecked(runner, "systemctl", ["reload", "nginx"]);
        }
        await settle(runner, "nginx-reload");
      },
    },
  ];
}

export async function nginxChecks(runner: Runner): Promise<CheckItem[]> {
  return [
    await versionCheck(runner, "nginx", "nginx", ["-v"]),
    await serviceCheck(runner, "nginx"),
  ];
}
