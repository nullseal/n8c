/** Where the n8c server binary is installed. */
export const N8C_BIN = "/usr/local/bin/n8c";

/** `n8c-backup.service`: one backup run, started by the timer. */
export function backupService(v: { configPath: string }): string {
  return `# Managed by n8c ctl.
[Unit]
Description=n8c ctl backup of n8n, Postgres and qdrant

[Service]
Type=oneshot
ExecStart=${N8C_BIN} ctl backup --config ${v.configPath}
Nice=10
IOSchedulingClass=idle
`;
}

/**
 * `n8c-backup.timer`: runs the service on `backup.schedule` (a systemd OnCalendar value).
 * `takesOver` is for the moment in which `install` renames the timer of 0.11.0: the start of this one
 * then stops that one, in one transaction of systemd, and a boot never starts both.
 */
export function backupTimer(v: { schedule: string }, takesOver?: string): string {
  return `# Managed by n8c ctl.
[Unit]
Description=Scheduled n8c ctl backup
${takesOver ? `Conflicts=${takesOver}\nAfter=${takesOver}\n` : ""}
[Timer]
OnCalendar=${v.schedule}
Persistent=true

[Install]
WantedBy=timers.target
`;
}
