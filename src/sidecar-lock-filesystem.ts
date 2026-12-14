import fs from "node:fs";
import path from "node:path";
import type { NativeWriteParent } from "./pinned-write-types.js";
import { getFsSafeTestHooks } from "./test-hooks.js";

const nonNfsDevices = new Set<bigint>();

/** Negative evidence can only retain strict publication if a device number is reused. */
export function sidecarParentDefersUnlink(target: string, dev: bigint, native?: NativeWriteParent): boolean {
  const observe = getFsSafeTestHooks()?.sidecarPublicationFilesystemType;
  if (!observe) {
    if (process.platform !== "linux" && process.platform !== "darwin") return false;
    // Linux NFS uses anonymous devices (major zero), never block devices.
    if (process.platform === "linux" && (((dev >> 8n) & 0xfffn) !== 0n || ((dev >> 32n) & 0xfffff000n) !== 0n)) return false;
    if (nonNfsDevices.has(dev)) return false;
  }
  try {
    const nfs = observe ? observe(path.dirname(target)) === 0x6969n
      : native?.binding.isNfsFilesystem ? native.binding.isNfsFilesystem(native.fd)
      : process.platform === "linux" ? fs.statfsSync(path.dirname(target), { bigint: true }).type === 0x6969n
      : undefined;
    // Do not cache failures or infer a portable Darwin filesystem type number.
    if (nfs === false && !observe) nonNfsDevices.add(dev);
    return nfs === true;
  } catch { return false; }
}
