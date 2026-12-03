export function trackConnections(server) {
  const connections = new Set();
  server.on("connection", (connection) => {
    connections.add(connection);
    connection.once("close", () => connections.delete(connection));
  });
  return connections;
}

export function drainGrace(value, fallback) {
  const graceMs = Number(value ?? fallback);
  if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > 3_540_000) {
    throw new Error("Drain grace must be an integer between 0 and 3540000 milliseconds.");
  }
  return graceMs;
}

export function drainServer(server, connections, graceMs, releaseLeadership) {
  return new Promise((resolve) => {
    const deadline = setTimeout(() => {
      for (const connection of connections) connection.destroy();
      server.closeAllConnections?.();
      resolve();
    }, graceMs);
    const closed = new Promise((done) => server.close(done));
    void Promise.allSettled([closed, releaseLeadership]).then(() => {
      clearTimeout(deadline);
      resolve();
    });
  });
}
