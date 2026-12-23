import path from "node:path";
import { formatErrorDetail } from "./error-detail.js";

const openMessages = new Map([
  ["EACCES", "permission denied"],
  ["EPERM", "permission denied"],
  ["EROFS", "read-only filesystem"],
  ["ENOSPC", "no space left on device"],
]);

export function writeErrnoMessage(code: string): string | undefined {
  return openMessages.get(code);
}

/** Enrich only an attempted open whose absolute pathname is known by its owner. */
export function annotateNativeOpenError(error: unknown, filePath: string, source: "open" | "copy" = "open"): void {
  if (!(error instanceof Error)) return;
  try {
    const failure = error as NodeJS.ErrnoException & { operation?: string };
    const code = failure.code;
    if (!code || !/^E[A-Z0-9_]+$/.test(code)) return;
    if (source === "copy" && code !== "EROFS" && failure.operation !== "createCopyStage") return;
    if (failure.path !== undefined && failure.path !== filePath &&
        !((failure.operation === "openBeneath" || failure.operation === "openCreateBeneath" || failure.operation === "createCopyStage") &&
          failure.path === path.basename(filePath))) return;
    failure.path = filePath;
    failure.syscall = "open";
    if (code === "EPERM" && process.platform === "win32" && failure.errno === undefined) return;
    const message = writeErrnoMessage(code) ?? failure.message;
    failure.message = `${code}: ${message}, open '${formatErrorDetail(filePath)}'`;
  } catch { /* Diagnostics must not replace the I/O failure. */ }
}
