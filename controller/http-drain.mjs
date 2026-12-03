export function trackConnections(server) {
  const sockets = new Set();
  const sessions = new Map();
  let draining = false;

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("session", (session) => {
    sessions.set(session, 0);
    session.once("close", () => sessions.delete(session));
    if (draining) session.close();
  });
  server.on("stream", (stream) => {
    const session = stream.session;
    sessions.set(session, (sessions.get(session) ?? 0) + 1);
    stream.once("close", () => {
      const remaining = sessions.get(session);
      if (remaining === undefined) return;
      sessions.set(session, remaining - 1);
      if (draining && remaining === 1) session.close();
    });
  });
  return {
    closeIdleSessions() {
      draining = true;
      for (const [session, streams] of sessions) if (streams === 0) session.close();
    },
    destroy() {
      for (const session of sessions.keys()) session.destroy();
      for (const socket of sockets) socket.destroy();
    },
  };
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
      connections.destroy();
      server.closeAllConnections?.();
      resolve();
    }, graceMs);
    const closed = new Promise((done) => server.close(done));
    connections.closeIdleSessions();
    void Promise.allSettled([closed, releaseLeadership]).then(() => {
      clearTimeout(deadline);
      resolve();
    });
  });
}
