/** Values for the n8n vhost; all come from the validated config. */
export interface NginxVhostValues {
  domain: string;
  /** n8n's port on 127.0.0.1. */
  port: number;
  certificate: string;
  certificateKey: string;
  /** nginx size, for example "16m". */
  clientMaxBodySize: string;
  /** The kernel supports IPv6: listen on [::] as well. */
  ipv6: boolean;
}

/**
 * The n8n vhost, `/etc/nginx/sites-available/n8n`: port 80 redirects to https;
 * port 443 terminates TLS and proxies everything, websockets and server-sent
 * events included, to n8n on 127.0.0.1.
 *
 * The upgrade map has an n8n-specific name, because a map variable defined twice
 * in the http block makes `nginx -t` fail. HSTS has no includeSubDomains: other
 * hosts under the same domain may not serve https. Without `ipv6` there are no
 * `[::]` lines: nginx refuses them when the kernel has no IPv6.
 */
export function nginxVhost(v: NginxVhostValues): string {
  const v6 = (port: string) => v.ipv6 ? `\n    listen [::]:${port};` : "";
  return `# Managed by n8c ctl; changes here are overwritten by the next install.
map $http_upgrade $n8n_connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;${v6("80")}
    server_name ${v.domain};
    server_tokens off;

    access_log /var/log/nginx/n8n_access.log;
    error_log /var/log/nginx/n8n_error.log;

    return 301 https://${v.domain}$request_uri;
}

server {
    listen 443 ssl http2;${v6("443 ssl http2")}
    server_name ${v.domain};
    server_tokens off;

    ssl_certificate ${v.certificate};
    ssl_certificate_key ${v.certificateKey};
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:n8n_ssl:10m;
    ssl_session_timeout 1d;
    ssl_session_tickets off;

    add_header Strict-Transport-Security "max-age=63072000" always;

    access_log /var/log/nginx/n8n_access.log;
    error_log /var/log/nginx/n8n_error.log;

    client_max_body_size ${v.clientMaxBodySize};

    location / {
        proxy_pass http://127.0.0.1:${v.port};
        proxy_http_version 1.1;

        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $n8n_connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Websockets and server-sent events stay open; do not buffer or cut them.
        proxy_buffering off;
        proxy_cache off;
        proxy_redirect off;
        proxy_connect_timeout 60s;
        proxy_send_timeout 3600s;
        proxy_read_timeout 3600s;
    }
}
`;
}
