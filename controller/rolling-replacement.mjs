// A deployment can restart while the finalizer is still retiring the session writer. Persist the
// active handoff before deleting the pod so the next leader observes the same serialization fence.
// Every call that advances the queue must run under the controller's mutation permit.
export function createStaleReplacementQueue({ load, save, clear }) {
  const pending = new Map();
  let running = false;

  async function run(workspace, replace, eligible = () => true) {
    if (running) return { state: "busy" };
    running = true;
    try {
      let handoff = await load();
      if (handoff && workspace !== undefined && handoff.workspace !== workspace) return { state: "busy" };
      const item = handoff ?? (workspace === undefined ? [...pending.values()].find(eligible) : pending.get(workspace));
      if (!item) return { state: "idle" };
      const result = await replace(item, {
        started: Boolean(handoff),
        async begin() {
          await save(item);
          handoff = item;
        },
      });
      if (!result?.pending && !result?.retry) {
        if (handoff) await clear();
        pending.delete(item.workspace);
      }
      return { state: "processed", result };
    } finally {
      running = false;
    }
  }

  return {
    enqueue(item) { pending.set(item.workspace, item); },
    remove(workspace) { pending.delete(workspace); },
    has(workspace) { return pending.has(workspace); },
    async handoffFor(workspace) {
      const handoff = await load();
      return handoff?.workspace === workspace ? handoff : undefined;
    },
    run,
    runNext: (replace, eligible) => run(undefined, replace, eligible),
  };
}

// A DELETE acknowledgement and even a missing Pod object are insufficient evidence of retirement.
// The normal pod finalizer hands the workspace back before clearing the old pod's slot binding.
export async function staleHandoffComplete(item, currentPod, storage) {
  return currentPod?.metadata.uid !== item.podUid && await storage.boundPod(item.workspace) !== item.podName;
}
