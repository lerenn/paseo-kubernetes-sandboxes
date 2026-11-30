FROM node:22-bookworm-slim
WORKDIR /controller
COPY controller/package.json controller/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY controller/policy.mjs controller/server.mjs controller/gateway.mjs controller/exec.mjs controller/kubernetes.mjs controller/pod.mjs controller/project-mounts.mjs controller/warm-pool.mjs controller/tls.mjs controller/mcp-relay.mjs ./
COPY charts/paseo-sandbox-controller/files/docker-sidecar.json /charts/paseo-sandbox-controller/files/docker-sidecar.json
COPY charts/paseo-sandbox-controller/files/mcp-relay.json /charts/paseo-sandbox-controller/files/mcp-relay.json
USER node
ENTRYPOINT ["node", "server.mjs"]
