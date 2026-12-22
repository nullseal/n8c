import type { Config } from "../core/config.ts";
import { compareVersions, parseVersion, type Version3 } from "../core/version.ts";

/** Secrets that go into the n8n env file. Never log them or put them in a command line. */
export interface N8nEnvSecrets {
  dbPassword: string;
  encryptionKey: string;
  /** Only used when `n8n.smtp` is set. */
  smtpPassword?: string;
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
export function n8nEnv(cfg: Config, s: N8nEnvSecrets): string {
  const url = `https://${cfg.n8n.domain}/`;
  const lines = [
    "# Managed by n8nctl; changes here are overwritten by `n8nctl install`.",
    "NODE_ENV=production",
    "N8N_USER_FOLDER=/var/lib/n8n",
    `N8N_ENCRYPTION_KEY=${s.encryptionKey}`,
    "",
    "DB_TYPE=postgresdb",
    "DB_POSTGRESDB_HOST=127.0.0.1",
    "DB_POSTGRESDB_PORT=5432",
    `DB_POSTGRESDB_DATABASE=${cfg.postgres.database}`,
    `DB_POSTGRESDB_USER=${cfg.postgres.user}`,
    `DB_POSTGRESDB_PASSWORD=${s.dbPassword}`,
    "",
    `N8N_HOST=${cfg.n8n.domain}`,
    `N8N_LISTEN_ADDRESS=${cfg.n8n.listenAddress}`,
    `N8N_PORT=${cfg.n8n.port}`,
    "N8N_PROTOCOL=https",
    `N8N_EDITOR_BASE_URL=${url}`,
    // Task runners are always on in n8n 2.x: N8N_RUNNERS_ENABLED is deprecated, and n8n logs a
    // deprecation at start when it is set.
    `${webhookUrlName(cfg.n8n.version)}=${url}`,
    "N8N_PROXY_HOPS=1",
    "N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true",
    // Workflows (Code nodes, expressions) cannot read n8n's environment, which holds the
    // database password, the encryption key and the SMTP password.
    "N8N_BLOCK_ENV_ACCESS_IN_NODE=true",
  ];
  const smtp = cfg.n8n.smtp;
  if (smtp) {
    if (s.smtpPassword === undefined) throw new Error("n8n.smtp is set but no SMTP password");
    lines.push(
      "",
      "N8N_EMAIL_MODE=smtp",
      `N8N_SMTP_HOST=${envQuote(smtp.host)}`,
      `N8N_SMTP_PORT=${smtp.port}`,
      `N8N_SMTP_USER=${envQuote(smtp.user)}`,
      `N8N_SMTP_PASS=${envQuote(s.smtpPassword)}`,
      `N8N_SMTP_SENDER=${envQuote(smtp.sender)}`,
      `N8N_SMTP_SSL=${smtp.ssl}`,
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
