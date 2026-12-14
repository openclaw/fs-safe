import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { sidecarParentDefersUnlink } from "../src/sidecar-lock-filesystem.js";
import { __setFsSafeTestHooksForTest } from "../src/test-hooks.js";
import { __loadBundledNativeForTest } from "../src/native.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platform);
  __setFsSafeTestHooksForTest(undefined);
});
const linux = () => Object.defineProperty(process, "platform", { value: "linux" });

it("does not probe Linux block devices, including extended major numbers", () => {
  linux();
  const statfs = vi.spyOn(fs, "statfsSync");
  expect(sidecarParentDefersUnlink("/state/lock", 0x801n)).toBe(false);
  expect(sidecarParentDefersUnlink("/state/lock", 1n << 44n)).toBe(false);
  expect(statfs).not.toHaveBeenCalled();
});

it("caches only negative evidence for anonymous Linux devices", () => {
  linux();
  const statfs = vi.spyOn(fs, "statfsSync").mockReturnValue({ type: 0xef53n } as fs.BigIntStatsFs);
  for (let i = 0; i < 10; i++) expect(sidecarParentDefersUnlink("/state/lock", 51n)).toBe(false);
  expect(statfs).toHaveBeenCalledOnce();
  statfs.mockReturnValue({ type: 0x6969n } as fs.BigIntStatsFs);
  for (let i = 0; i < 2; i++) expect(sidecarParentDefersUnlink("/state/lock", 52n)).toBe(true);
  expect(statfs).toHaveBeenCalledTimes(3);
});

it("does not cache a failed probe", () => {
  linux();
  const statfs = vi.spyOn(fs, "statfsSync").mockImplementationOnce(() => { throw new Error("I/O error"); })
    .mockReturnValue({ type: 0x6969n } as fs.BigIntStatsFs);
  expect(sidecarParentDefersUnlink("/state/lock", 53n)).toBe(false);
  expect(sidecarParentDefersUnlink("/state/lock", 53n)).toBe(true);
  expect(statfs).toHaveBeenCalledTimes(2);
});

it("uses the retained native parent on macOS and caches negative evidence", () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const probe = vi.fn(() => false), statfs = vi.spyOn(fs, "statfsSync");
  const native = { fd: 42, binding: { isNfsFilesystem: probe } };
  for (let i = 0; i < 10; i++) expect(sidecarParentDefersUnlink("/state/lock", 54n, native)).toBe(false);
  expect(probe).toHaveBeenCalledExactlyOnceWith(42);
  probe.mockReturnValue(true);
  expect(sidecarParentDefersUnlink("/state/lock", 55n, native)).toBe(true);
  expect(statfs).not.toHaveBeenCalled();
});

it("does not infer macOS NFS from its numeric statfs type without a native probe", () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const statfs = vi.spyOn(fs, "statfsSync");
  expect(sidecarParentDefersUnlink("/state/lock", 56n)).toBe(false);
  expect(statfs).not.toHaveBeenCalled();
});

let native: ReturnType<typeof __loadBundledNativeForTest>;
try { native = __loadBundledNativeForTest(); } catch { /* Optional in JS-only lanes. */ }
it.runIf(Boolean(native) && (process.platform === "linux" || process.platform === "darwin"))(
  "probes the real retained parent and rejects invalid descriptors", async () => {
  const directory = await tempRoot("fs-safe-nfs-probe-");
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    expect(typeof native!.isNfsFilesystem).toBe("function");
    // These fixtures live on local storage; Linux's magic additionally checks the detector.
    const expected = process.platform === "linux" && fs.statfsSync(directory, { bigint: true }).type === 0x6969n;
    expect(native!.isNfsFilesystem!(fd)).toBe(expected);
    expect(() => native!.isNfsFilesystem!(-1)).toThrow();
    const stat = fs.statSync(directory, { bigint: true });
    expect(sidecarParentDefersUnlink(path.join(directory, "lock"), stat.dev, { fd, binding: native! })).toBe(expected);
  } finally { fs.closeSync(fd); }
});
