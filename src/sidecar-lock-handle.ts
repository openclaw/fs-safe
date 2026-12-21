import type { HeldSidecarLock } from "./sidecar-lock-admission.js";
import { sidecarLockSnapshotStillPresent } from "./sidecar-lock-reclaim.js";
import type { SidecarLockHandle } from "./sidecar-lock-types.js";

export function stopSidecarLockMonitoring(held: { compromiseTimer?: NodeJS.Timeout }): void {
  const timer = held.compromiseTimer;
  held.compromiseTimer = undefined;
  if (timer) clearInterval(timer);
}

export function createHeldSidecarLockHandle(params: {
  normalizedTargetPath: string;
  held: Pick<HeldSidecarLock, "lockPath" | "snapshot" | "lockRoot" | "parsePayload">;
  release: (options?: { retry?: boolean }) => Promise<unknown>;
}): SidecarLockHandle {
  let released = false;
  let releasePromise: Promise<void> | undefined;
  let releaseStarted = false;
  const release = async (): Promise<void> => {
    if (released) return;
    if (!releasePromise) {
      const retry = releaseStarted;
      releaseStarted = true;
      releasePromise = (async () => {
        await params.release({ retry });
        released = true;
      })();
    }
    try {
      await releasePromise;
    } finally {
      releasePromise = undefined;
    }
  };
  return {
    lockPath: params.held.lockPath,
    normalizedTargetPath: params.normalizedTargetPath,
    verifyStillHeld: async () =>
      await sidecarLockSnapshotStillPresent(params.held.lockPath, params.held.snapshot, {
        lockRoot: params.held.lockRoot,
        parsePayload: params.held.parsePayload,
      }),
    release,
    [Symbol.asyncDispose]: release,
  };
}
