# Codex as an ACP agent behind acp-web-proxy (docs/images.md).
#
#   docker build --target agent-base -t acp-web-proxy:agent-base .
#   docker build -f images/codex/Dockerfile -t acp-web-proxy:codex .
#
# Login: CODEX_API_KEY / OPENAI_API_KEY as env at run time, or a ChatGPT login
# (`codex login --device-auth`) whose auth.json lives in a writable, persistent
# volume at $CODEX_HOME: it refreshes itself. Nothing is baked into the image.
ARG BASE_IMAGE=acp-web-proxy:agent-base
FROM ${BASE_IMAGE}

ARG CODEX_VERSION=0.178.0
ARG CODEX_ACP_VERSION=0.16.0
RUN npm install -g \
      "@openai/codex@${CODEX_VERSION}" \
      "@zed-industries/codex-acp@${CODEX_ACP_VERSION}" \
    && npm cache clean --force \
    && install -d -o node -g node /home/node/.codex

COPY images/codex/config.yaml /etc/acp-web-proxy/config.yaml
ENV CODEX_HOME=/home/node/.codex
USER node
