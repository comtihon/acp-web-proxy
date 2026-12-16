# Claude Code as an ACP agent behind acp-web-proxy (docs/images.md).
#
#   docker build --target agent-base -t acp-web-proxy:agent-base .
#   docker build -f images/claude/Dockerfile -t acp-web-proxy:claude .
#
# Login: CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`, a Claude
# subscription) or ANTHROPIC_API_KEY, passed as env at run time. Nothing is
# baked into the image.
ARG BASE_IMAGE=acp-web-proxy:agent-base
FROM ${BASE_IMAGE}

ARG CLAUDE_CODE_VERSION=2.1.348
ARG CLAUDE_AGENT_ACP_VERSION=0.118.1
RUN npm install -g \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_VERSION}" \
    && npm cache clean --force

COPY images/claude/config.yaml /etc/acp-web-proxy/config.yaml
# The image is the version: no self-updates of Claude Code inside a container.
ENV DISABLE_AUTOUPDATER=1
USER node
