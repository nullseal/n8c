/**
 * Where the n8c server binary is installed. The units keep n8nctl's names, like every other
 * name on the host; only the command they run is n8c's.
 */
export const N8C_BIN = "/usr/local/bin/n8c";

/** `n8nctl-backup.service`: one backup run, started by the timer. */
export function backupService(v: { configPath: string }): string {
  return `# Managed by n8nctl.
[Unit]
Description=n8nctl backup of n8n, Postgres and qdrant

[Service]
Type=oneshot
ExecStart=${N8C_BIN} ctl backup --config ${v.configPath}
Nice=10
IOSchedulingClass=idle
`;
}

/** `n8nctl-backup.timer`: runs the service on `backup.schedule` (a systemd OnCalendar value). */
export function backupTimer(v: { schedule: string }): string {
  return `# Managed by n8nctl.
[Unit]
Description=Scheduled n8nctl backup

[Timer]
OnCalendar=${v.schedule}
Persistent=true

[Install]
WantedBy=timers.target
`;
}
