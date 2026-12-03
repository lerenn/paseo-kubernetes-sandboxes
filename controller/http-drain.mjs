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

export async function drainServer(server, connections, graceMs, releaseLeadership) {
  await new Promise((resolve) => {
    const deadline = setTimeout(() => {
      connections.destroy();
      server.closeAllConnections?.();
      resolve();
    }, graceMs);
    server.close(() => {
      clearTimeout(deadline);
      resolve();
    });
    connections.closeIdleSessions();
  });
  // The socket deadline only bounds streams. A writer must finish its admitted mutations and
  // complete the Lease handoff before the caller can exit normally.
  await releaseLeadership;
}
