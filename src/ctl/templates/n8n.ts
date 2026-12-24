import type { Config } from "../core/config.ts";
import { compareVersions, parseVersion, type Version3 } from "../core/version.ts";

type EnvParts = Pick<Config, "n8n" | "postgres">;
/** The part of the config that the env file is made from. */
export type EnvConfig = {
  [K in keyof EnvParts]: K extends "n8n" ? Omit<EnvParts["n8n"], "memoryHigh" | "memoryMax"> : EnvParts[K];
};

/** Secrets that go into the n8n env file. Never log them or put them in a command line. */
export interface N8nEnvSecrets {
  dbPassword: string;
  encryptionKey: string;
  /** Only used when `n8n.smtp` is set. */
  smtpPassword?: string;
  /** `n8nEnv` of the secrets file. */
  extra?: Record<string, string>;
}

/**
 * Every setting the env file below can write itself, with what the operator changes to set it
 * (null: nothing does). `n8n.env` and `n8nEnv` refuse these names. `n8nEnv()` can only write a name
 * that is listed here, so the list cannot fall behind it.
 */
const TEMPLATE_SETTINGS = {
  NODE_ENV: null,
  N8N_USER_FOLDER: null,
  N8N_ENCRYPTION_KEY: "n8c ctl keeps it in /etc/n8n/encryption-key",
  DB_TYPE: null,
  DB_POSTGRESDB_HOST: null,
  DB_POSTGRESDB_PORT: null,
  DB_POSTGRESDB_DATABASE: "set postgres.database",
  DB_POSTGRESDB_USER: "set postgres.user",
  DB_POSTGRESDB_PASSWORD: null,
  N8N_HOST: "set n8n.domain",
  N8N_LISTEN_ADDRESS: "set n8n.listenAddress",
  N8N_PORT: "set n8n.port",
  N8N_PROTOCOL: null,
  N8N_EDITOR_BASE_URL: "set n8n.domain",
  N8N_WEBHOOK_URL: "set n8n.domain",
  WEBHOOK_URL: "set n8n.domain",
  N8N_PROXY_HOPS: null,
  N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: null,
  N8N_BLOCK_ENV_ACCESS_IN_NODE: null,
  N8N_EMAIL_MODE: "set n8n.smtp",
  N8N_SMTP_HOST: "set n8n.smtp.host",
  N8N_SMTP_PORT: "set n8n.smtp.port",
  N8N_SMTP_USER: "set n8n.smtp.user",
  N8N_SMTP_PASS: "set smtpPassword in /etc/n8nctl/secrets.yaml",
  N8N_SMTP_SENDER: "set n8n.smtp.sender",
  N8N_SMTP_SSL: "set n8n.smtp.ssl",
};

/**
 * The template's setting that `name` sets, or null. `<name>_FILE` is n8n's other way to give
 * `<name>`.
 */
export function templateSetting(name: string): { name: string; set: string | null } | null {
  const own = [name, name.replace(/_FILE$/, "")].find((n) =>
    Object.hasOwn(TEMPLATE_SETTINGS, n)
  ) as keyof typeof TEMPLATE_SETTINGS | undefined;
  return own ? { name: own, set: TEMPLATE_SETTINGS[own] } : null;
}

/**
 * Quote a value for a systemd EnvironmentFile: inside double quotes systemd
 * unescapes `\"`, `\\`, `` \` `` and `\$`, and expands nothing.
 */
export function envQuote(value: string): string {
  return `"${value.replace(/[\\"`$]/g, (c) => `\\${c}`)}"`;
}

/** The first n8n that reads N8N_WEBHOOK_URL (n8n PR 33312). Older ones read only WEBHOOK_URL. */
const N8N_WEBHOOK_URL_SINCE: Version3 = [2, 30, 0];

/**
 * The variable that gives n8n `version` its public webhook address. Without it n8n builds the
 * address from N8N_PROTOCOL, N8N_HOST and N8N_PORT, which adds n8n's own port (:5678). From
 * 2.30.0 on, WEBHOOK_URL still works but makes n8n log a deprecation at start.
 */
export function webhookUrlName(version: string): "WEBHOOK_URL" | "N8N_WEBHOOK_URL" {
  const v = parseVersion(version);
  return v !== null && compareVersions(v, N8N_WEBHOOK_URL_SINCE) < 0
    ? "WEBHOOK_URL"
    : "N8N_WEBHOOK_URL";
}

/**
 * The n8n env file (`/etc/n8n/n8n.env`, root:root 600), read by systemd (as root)
 * through `EnvironmentFile=`; n8n gets the values from its environment. The database password (hex)
 * and the encryption key are written unquoted (`readDbPassword` reads the password back from here;
 * install refuses a key that systemd would change, see `encryptionKeyTrouble`); SMTP
 * values come from the operator and are quoted. N8N_SMTP_STARTTLS is left at
 * n8n's default (true), which suits STARTTLS on port 587. The webhook address goes under the name
 * that `n8n.version` reads (`webhookUrlName`), so the file changes when an upgrade or a rollback
 * crosses 2.30.0.
 */
export function n8nEnv(cfg: EnvConfig, s: N8nEnvSecrets): string {
  const url = `https://${cfg.n8n.domain}/`;
  const set = (name: keyof typeof TEMPLATE_SETTINGS, value: string | number | boolean) =>
    `${name}=${value}`;
  const lines = [
    "# Managed by n8nctl; changes here are overwritten by `n8nctl install`.",
    set("NODE_ENV", "production"),
    set("N8N_USER_FOLDER", "/var/lib/n8n"),
    set("N8N_ENCRYPTION_KEY", s.encryptionKey),
    "",
    set("DB_TYPE", "postgresdb"),
    set("DB_POSTGRESDB_HOST", "127.0.0.1"),
    set("DB_POSTGRESDB_PORT", 5432),
    set("DB_POSTGRESDB_DATABASE", cfg.postgres.database),
    set("DB_POSTGRESDB_USER", cfg.postgres.user),
    set("DB_POSTGRESDB_PASSWORD", s.dbPassword),
    "",
    set("N8N_HOST", cfg.n8n.domain),
    set("N8N_LISTEN_ADDRESS", cfg.n8n.listenAddress),
    set("N8N_PORT", cfg.n8n.port),
    set("N8N_PROTOCOL", "https"),
    set("N8N_EDITOR_BASE_URL", url),
    // Task runners are always on in n8n 2.x: N8N_RUNNERS_ENABLED is deprecated, and n8n logs a
    // deprecation at start when it is set.
    set(webhookUrlName(cfg.n8n.version), url),
    set("N8N_PROXY_HOPS", 1),
    set("N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS", true),
    // Workflows (Code nodes, expressions) cannot read n8n's environment, which holds the
    // database password, the encryption key and the SMTP password.
    set("N8N_BLOCK_ENV_ACCESS_IN_NODE", true),
  ];
  const smtp = cfg.n8n.smtp;
  if (smtp) {
    if (s.smtpPassword === undefined) throw new Error("n8n.smtp is set but no SMTP password");
    lines.push(
      "",
      set("N8N_EMAIL_MODE", "smtp"),
      set("N8N_SMTP_HOST", envQuote(smtp.host)),
      set("N8N_SMTP_PORT", smtp.port),
      set("N8N_SMTP_USER", envQuote(smtp.user)),
      set("N8N_SMTP_PASS", envQuote(s.smtpPassword)),
      set("N8N_SMTP_SENDER", envQuote(smtp.sender)),
      set("N8N_SMTP_SSL", smtp.ssl),
    );
  }
  // The two files hold different names (the env file step refuses one that is in both).
  const extra = Object.entries({ ...cfg.n8n.env, ...s.extra }).sort(([a], [b]) => a < b ? -1 : 1);
  if (extra.length > 0) {
    lines.push(
      "",
      "# Extra settings: n8n.env of the config and n8nEnv of /etc/n8nctl/secrets.yaml.",
      ...extra.map(([name, value]) => `${name}=${envQuote(value)}`),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The systemd unit `n8n.service`. `execPath` is the npm global n8n binary. */
export function n8nUnit(cfg: Config, execPath: string): string {
  return `[Unit]
Description=n8n workflow automation
Documentation=https://docs.n8n.io/
After=network-online.target postgresql.service
Wants=network-online.target postgresql.service

[Service]
Type=simple
User=n8n
Group=n8n
EnvironmentFile=/etc/n8n/n8n.env
WorkingDirectory=/var/lib/n8n
ExecStart=${execPath} start
Restart=on-failure
RestartSec=5
TimeoutStopSec=60
MemoryHigh=${cfg.n8n.memoryHigh}
MemoryMax=${cfg.n8n.memoryMax}
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
`;
}
