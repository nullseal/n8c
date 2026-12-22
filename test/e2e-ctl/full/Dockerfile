# Full e2e host for `n8c ctl`: Ubuntu 24.04 booting systemd as PID 1, with real postgresql,
# nginx, node and qdrant, and a STAND-IN for n8n (see n8n-standin/). Test use only.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive container=docker

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      systemd systemd-sysv dbus iproute2 ca-certificates curl openssl \
      postgresql nginx nodejs \
 && rm -rf /var/lib/apt/lists/*

# Real qdrant from the official GitHub release, checksum verified. The checksums are the
# sha256 digests of the v1.18.1 release assets (the static musl builds).
ARG QDRANT_VERSION=1.18.1
RUN set -eu; \
    case "$(uname -m)" in \
      aarch64) asset=qdrant-aarch64-unknown-linux-musl.tar.gz; \
               sum=4220475986fafa389059360955f7998c8e95dfee4ceb13fb820938352d1979be ;; \
      x86_64)  asset=qdrant-x86_64-unknown-linux-musl.tar.gz; \
               sum=4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67 ;; \
      *) echo "no qdrant build for $(uname -m)" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/qdrant.tar.gz \
      "https://github.com/qdrant/qdrant/releases/download/v${QDRANT_VERSION}/${asset}"; \
    echo "${sum}  /tmp/qdrant.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/qdrant.tar.gz -C /usr/local/bin qdrant; \
    rm /tmp/qdrant.tar.gz; \
    useradd --system --home-dir /var/lib/qdrant --create-home qdrant

# Self-signed certificate for nginx on 443, made at build time.
RUN openssl req -x509 -nodes -newkey rsa:2048 -days 3650 -subj "/CN=n8n.example.test" \
      -keyout /etc/ssl/private/n8n-e2e.key -out /etc/ssl/certs/n8n-e2e.crt 2>/dev/null
# Without IPv6 in the kernel nginx refuses a [::] listen line, as n8c ctl knows: the test site
# drops its own, and the distro default site (listen [::]:80) is taken out, as n8c ctl does.
COPY nginx-e2e.conf /etc/nginx/sites-available/n8n-e2e
RUN ln -s /etc/nginx/sites-available/n8n-e2e /etc/nginx/sites-enabled/n8n-e2e \
 && { [ -e /proc/net/if_inet6 ] || { sed -i '/\[::\]/d' /etc/nginx/sites-available/n8n-e2e; \
      rm -f /etc/nginx/sites-enabled/default; }; } \
 && nginx -t

# STAND-IN for n8n: a tiny node HTTP server, not the real n8n. Its source has no .js ending
# because `node --test` runs every .js file below test/.
COPY n8n-standin/server /opt/n8n-standin/server.js
COPY n8n-standin/package.json /usr/lib/node_modules/n8n/package.json
COPY n8n-standin/n8n.service /etc/systemd/system/n8n.service

COPY qdrant.service n8nctl-backup.service n8nctl-backup.timer e2e-seed-backup.service \
     /etc/systemd/system/
COPY e2e-seed-backup.sh /usr/local/sbin/e2e-seed-backup
RUN chmod 0755 /usr/local/sbin/e2e-seed-backup \
 && install -d -m 0700 /var/backups/n8n \
 && systemctl enable n8n.service qdrant.service n8nctl-backup.timer e2e-seed-backup.service \
 && systemctl mask systemd-logind.service getty.target console-getty.service \
 && useradd --create-home e2euser

COPY config.yaml /etc/n8nctl/config.yaml
COPY n8c /usr/local/bin/n8c

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
