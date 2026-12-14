import { AsyncLocalStorage } from "node:async_hooks";

// Root.create also publishes reclaim guards. Bind the check to this attempt's token-bearing record.
export const sidecarPublicationAdmission = new AsyncLocalStorage<{ raw: string; assertCurrent(): void }>();
