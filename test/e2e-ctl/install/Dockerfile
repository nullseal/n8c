# Install e2e host for `n8c ctl`: a bare Ubuntu server booting systemd as PID 1. It holds only
# what a fresh Ubuntu server has (systemd, iproute2, curl, openssl, CA certificates, procps)
# plus a self-signed certificate at the paths the test config names. Nothing that n8c ctl
# installs is here: no Postgres, nginx, Node.js, qdrant or n8n. Test use only.
ARG UBUNTU=24.04
FROM ubuntu:${UBUNTU}

ENV DEBIAN_FRONTEND=noninteractive container=docker

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      systemd systemd-sysv dbus iproute2 procps ca-certificates curl openssl sudo \
 && rm -rf /var/lib/apt/lists/*

RUN openssl req -x509 -nodes -newkey rsa:2048 -days 3650 -subj "/CN=n8n.example.test" \
      -keyout /etc/ssl/private/n8n-e2e.key -out /etc/ssl/certs/n8n-e2e.crt 2>/dev/null \
 && chmod 600 /etc/ssl/private/n8n-e2e.key \
 && systemctl mask systemd-logind.service getty.target console-getty.service

# Ubuntu's image forbids packages to start services at install (policy-rc.d, exit 101); a real
# server does not. Without it apt starts postgresql and nginx as on a server, failures included.
RUN rm -f /usr/sbin/policy-rc.d

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
