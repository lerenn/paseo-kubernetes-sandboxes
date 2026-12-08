export type VerificationOptions = { parallel?: boolean; signal?: AbortSignal };
const verificationWorkers = 4;

export async function verifyModules<Module>(
  modules: readonly Module[],
  { parallel, signal }: VerificationOptions,
  verify: (module: Module) => Promise<void>,
) {
  let next = 0;
  let failed = false;
  const worker = async () => {
    try {
      while (!failed && next < modules.length) {
        signal?.throwIfAborted();
        await verify(modules[next++]!);
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  };

  // Drain commands already in flight before the caller can release its reservation lock
  // or retire the checkout. Stop taking new modules on failure or cancellation.
  const results = await Promise.allSettled(Array.from(
    { length: Math.min(modules.length, parallel ? verificationWorkers : 1) }, worker,
  ));
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  signal?.throwIfAborted();
}
