# Codex as an ACP agent behind acp-web-proxy (docs/images.md).
#
#   docker build --target agent-base -t acp-web-proxy:agent-base .
#   docker build -f images/codex/Dockerfile -t acp-web-proxy:codex .
#
# Login: CODEX_API_KEY / OPENAI_API_KEY as env at run time (the client has to
# select it, see docs/images.md), or a ChatGPT login
# (`codex login --device-auth`) whose auth.json lives in a writable, persistent
# volume at $CODEX_HOME: it refreshes itself. Nothing is baked into the image.
ARG BASE_IMAGE=acp-web-proxy:agent-base
FROM ${BASE_IMAGE}

# The adapter drives a Codex binary: at least the `minimumCodexVersion` of its
# package.json, best the version it depends on. CODEX_PATH names the pinned one;
# the adapter's own copy (~430 MB, version range) is removed, because a global
# install brings it in spite of --omit=optional.
ARG CODEX_VERSION=0.180.0
ARG CODEX_ACP_VERSION=2.18.0
RUN npm install -g "@openai/codex@${CODEX_VERSION}" \
    && npm install -g "@agentclientprotocol/codex-acp@${CODEX_ACP_VERSION}" \
    && rm -r "$(npm root -g)/@agentclientprotocol/codex-acp/node_modules/@openai" \
    && npm cache clean --force \
    && install -d -o node -g node /home/node/.codex

COPY images/codex/config.yaml /etc/acp-web-proxy/config.yaml
ENV CODEX_HOME=/home/node/.codex CODEX_PATH=/usr/local/bin/codex
# The client approves risky actions, not Codex itself. Here and not only in
# config.yaml, because a mounted config, or a runner's from an older image, may
# not say it. An agent's own `env` in config.yaml wins.
ENV CODEX_CONFIG='{"approvals_reviewer":"user"}'
USER node
