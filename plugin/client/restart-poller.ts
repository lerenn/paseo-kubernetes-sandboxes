// One poll of the daemon's restart record for every workspace badge on the screen: badges subscribe
// and read their workspace from the shared result. Polls only while a badge is shown, every minute
// while some sandbox restarted or crashed, and backs off to 5 minutes while none did, so a restart
// (shown for 10 minutes) is always seen.
export type Restart = { reason: string; short: string; at: string; kept: boolean };
type Restarts = Record<string, Restart>;

export function createRestartPoller(options: {
  fetch(): Promise<Restarts>;
  activeMs?: number;
  idleMaxMs?: number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}) {
  const activeMs = options.activeMs ?? 60_000;
  const idleMaxMs = options.idleMaxMs ?? 5 * 60_000;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const listeners = new Set<(restarts: Restarts) => void>();
  let latest: Restarts = {};
  let timer: unknown;
  let delay = activeMs;
  let fetching = false;

  async function poll() {
    timer = undefined;
    if (!listeners.size || fetching) return;
    fetching = true;
    try {
      latest = await options.fetch();
      for (const listener of listeners) listener(latest);
      delay = Object.keys(latest).length ? activeMs : Math.min(delay * 2, idleMaxMs);
    } catch {
      delay = Math.min(delay * 2, idleMaxMs);
    } finally {
      fetching = false;
    }
    if (listeners.size && timer === undefined) timer = setTimer(() => void poll(), delay);
  }

  return {
    subscribe(listener: (restarts: Restarts) => void) {
      listeners.add(listener);
      listener(latest);
      // The first badge starts polling; later ones share it.
      if (listeners.size === 1 && timer === undefined && !fetching) {
        delay = activeMs;
        void poll();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size && timer !== undefined) {
          clearTimer(timer);
          timer = undefined;
        }
      };
    },
  };
}
