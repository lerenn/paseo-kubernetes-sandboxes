FROM node:22-bookworm-slim
WORKDIR /controller
COPY controller/package.json controller/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY controller/policy.mjs controller/server.mjs controller/gateway.mjs controller/exec.mjs controller/kubernetes.mjs controller/pod.mjs controller/profile-mounts.mjs controller/warm-pool.mjs controller/tls.mjs controller/mcp-relay.mjs controller/session-storage.mjs controller/sandbox-api.mjs controller/fencing.mjs controller/retire-fenced.mjs controller/ssh.mjs controller/crash.mjs controller/lease.mjs controller/leadership-runtime.mjs controller/http-drain.mjs controller/rolling-replacement.mjs ./
COPY controller/session-bootstrap.sh /controller/session-bootstrap.sh
COPY charts/paseo-sandboxes/files/docker-sidecar.json /charts/paseo-sandboxes/files/docker-sidecar.json
COPY charts/paseo-sandboxes/files/mcp-relay.json /charts/paseo-sandboxes/files/mcp-relay.json
USER node
ENTRYPOINT ["node", "server.mjs"]
