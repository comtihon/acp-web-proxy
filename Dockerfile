# Images of acp-web-proxy. Three targets from one build:
#
#   (default)   proxy only. Agent images install it with `npm i -g acp-web-proxy`
#               (or COPY --from this image) next to their agent.
#   agent-base  the proxy on a runtime with the tools a coding agent expects
#               (git, ssh, ripgrep) and tini as PID 1. images/claude and
#               images/codex build on it; see docs/images.md.
#
#   docker build -t acp-web-proxy .
#   docker build --target agent-base -t acp-web-proxy:agent-base .
FROM node:25-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
COPY scripts ./scripts
# No .git in the build context: pass the commit in (--build-arg ACP_WEB_PROXY_COMMIT=$(git rev-parse HEAD)).
ARG ACP_WEB_PROXY_COMMIT=""
ENV ACP_WEB_PROXY_COMMIT=$ACP_WEB_PROXY_COMMIT
RUN npm run build && npm prune --omit=dev

FROM node:25-slim AS agent-base
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git openssh-client ripgrep tini \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/acp-web-proxy
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY package.json ./
RUN ln -s /opt/acp-web-proxy/dist/cli.js /usr/local/bin/acp-web-proxy && chmod +x dist/cli.js \
    && install -d -o node -g node /workspace /var/lib/acp-web-proxy
# Runner mode (`acp-web-proxy run`) keeps config, credentials and device key
# here: mount a volume (or secrets) at this path.
ENV ACP_WEB_PROXY_HOME=/var/lib/acp-web-proxy
WORKDIR /workspace
EXPOSE 8000
# Stays root so agent images can npm install; they end with USER node.
ENTRYPOINT ["/usr/bin/tini", "--", "acp-web-proxy"]
CMD ["--config", "/etc/acp-web-proxy/config.yaml"]

FROM node:25-slim
WORKDIR /opt/acp-web-proxy
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY package.json ./
RUN ln -s /opt/acp-web-proxy/dist/cli.js /usr/local/bin/acp-web-proxy && chmod +x dist/cli.js
USER node
EXPOSE 8000
ENTRYPOINT ["acp-web-proxy"]
CMD ["--config", "/etc/acp-web-proxy/config.yaml"]
