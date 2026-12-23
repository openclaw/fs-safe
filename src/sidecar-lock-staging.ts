import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cleanCandidates, publicationProbe, stagingPrefix } from "./sidecar-lock-stage-scan.js";
import type { NativeWriteParent } from "./pinned-write-types.js";

export function sidecarStagingPath(target: string): string {
  return path.join(path.dirname(target), `${stagingPrefix(target)}${process.pid}-${randomUUID()}.tmp`);
}

export function cleanupSidecarStages(
  target: string, assertCurrent: (candidate?: string) => void, native?: NativeWriteParent,
  onlyStage?: { name: string; identity: fs.BigIntStats },
): void {
  cleanCandidates(target, assertCurrent, native, onlyStage);
  if (!onlyStage) sidecarPublicationPending(target, (name, identity) =>
    cleanupSidecarStages(target, assertCurrent, native, { name, identity }));
}
// Readers reject the linked record and retry. Authorized cleanup may handle
// the one matching stage; recognition streams past the opportunistic budget.
export function sidecarPublicationPending(
  target: string, onStage?: (name: string, identity: fs.BigIntStats) => void,
  options: { requireStage?: boolean; identity?: { dev: bigint; ino: bigint } } = {},
): boolean {
  let entries: fs.Dir | undefined;
  let callbackFailure: { error: unknown } | undefined;
  try {
    const probe = publicationProbe(target, options);
    if (typeof probe === "boolean") return probe;
    entries = fs.opendirSync(path.dirname(target));
    for (;;) {
      const entry = entries.readSync();
      if (!entry) break;
      const candidate = probe.candidate(entry.name);
      if (candidate && probe.matches(fs.lstatSync(candidate, { bigint: true, throwIfNoEntry: false }))) {
        try { onStage?.(entry.name, probe.current); }
        catch (error) { callbackFailure = { error }; throw error; }
        return true;
      }
    }
    return probe.changed();
  } catch { if (callbackFailure) throw callbackFailure.error; return false; }
  finally { try { entries?.closeSync(); } catch { /* Observation remains inconclusive. */ } }
}
