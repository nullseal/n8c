import type { QdrantConfig } from "../core/config.ts";
/** Paths of the qdrant install; the templates and the install steps share them. */
export const QDRANT_BIN = "/usr/local/bin/qdrant";
export const QDRANT_CONFIG_DIR = "/etc/qdrant";
export const QDRANT_CONFIG_PATH = `${QDRANT_CONFIG_DIR}/config.yaml`;
export const QDRANT_KEY_PATH = `${QDRANT_CONFIG_DIR}/api-key`;
export const QDRANT_ENV_PATH = `${QDRANT_CONFIG_DIR}/qdrant.env`;
export const QDRANT_HOME = "/var/lib/qdrant";
export const QDRANT_STORAGE = `${QDRANT_HOME}/storage`;
export const QDRANT_SNAPSHOTS = `${QDRANT_HOME}/snapshots`;
/**
 * The qdrant Web UI (0.2.2): one folder per qdrant-web-ui version below this one, root-owned
 * and world-readable. The unit's ProtectSystem=full keeps /usr read-only for qdrant anyway.
 */
export const QDRANT_WEB_UI_ROOT = "/usr/local/share/qdrant-web-ui";

/** The folder of one qdrant-web-ui version, the `static_content_dir` of the qdrant config. */
export function qdrantWebUiDir(version: string): string {
  return `${QDRANT_WEB_UI_ROOT}/${version}`;
}

/**
 * `/etc/qdrant/config.yaml`. It holds no secret: the API key reaches qdrant as
 * QDRANT__SERVICE__API_KEY from the env file (see `qdrantEnv`). With `webUi`, qdrant serves
 * that version's folder at /dashboard; without it the text is exactly the one of 0.2.1.
 */
export function qdrantConfig(v: Pick<QdrantConfig, "httpPort" | "grpcPort" | "webUi">): string {
  const webUi = v.webUi
    ? `  # The qdrant Web UI (qdrant-web-ui ${v.webUi.version}), served at /dashboard; installed by n8c ctl.
  enable_static_content: true
  static_content_dir: ${qdrantWebUiDir(v.webUi.version)}
`
    : "";
  return `# Written by n8c ctl install; local changes are overwritten.
# The API key is not in this file: systemd passes it to qdrant as
# QDRANT__SERVICE__API_KEY from ${QDRANT_ENV_PATH}.
log_level: INFO

storage:
  storage_path: ${QDRANT_STORAGE}
  snapshots_path: ${QDRANT_SNAPSHOTS}

service:
  host: 127.0.0.1
  http_port: ${v.httpPort}
  grpc_port: ${v.grpcPort}
${webUi}
telemetry_disabled: true
`;
}

/**
 * `/etc/qdrant/qdrant.env` (root 600), read by systemd for the unit. Holds the
 * API key: write it only with `runner.writeFile`, never log it.
 */
export function qdrantEnv(apiKey: string): string {
  return `# Written by n8c ctl install from ${QDRANT_KEY_PATH}; read by systemd for qdrant.service.
QDRANT__SERVICE__API_KEY=${apiKey}
`;
}

/** `/etc/systemd/system/qdrant.service`. */
export function qdrantUnit(): string {
  return `# Written by n8c ctl install; local changes are overwritten.
[Unit]
Description=Qdrant vector search engine
Documentation=https://qdrant.tech/documentation/
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=qdrant
Group=qdrant
WorkingDirectory=${QDRANT_HOME}
EnvironmentFile=${QDRANT_ENV_PATH}
ExecStart=${QDRANT_BIN} --config-path ${QDRANT_CONFIG_PATH}
Restart=on-failure
RestartSec=5
LimitNOFILE=65535
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=${QDRANT_HOME}

[Install]
WantedBy=multi-user.target
`;
}
