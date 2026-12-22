# Smoke test host for `n8c ctl`: a bare Ubuntu with the server binary and the example config.
ARG UBUNTU=24.04
FROM ubuntu:${UBUNTU}
COPY n8c /usr/local/bin/n8c
COPY config.yaml /etc/n8nctl/config.yaml
