import { resolve } from "node:path";
import { expect, test } from "vitest";
import { configuredRustflagsOutput, nativeBuildOutput, nativeTestExecutable } from "../scripts/build-native.mjs";

test("collects Cargo's test executable without assuming the target/deps layout", () => {
  const executable = resolve("target", "aarch64-linux-android", "debug", "build", "fs-safe-native", "hash", "out", "fs_safe_native-hash");
  const output = messages({ ...artifact(resolve("ignored.so")), profile: { test: true }, executable });
  expect(nativeTestExecutable(output, manifest)).toBe(executable);
  expect(() => nativeTestExecutable(messages({ ...artifact(resolve("ignored.so")), profile: { test: false }, executable }), manifest))
    .toThrow("exactly one native test executable");
});

test("selects the Android cdylib reported by Cargo rather than a host library", () => {
  const android = resolve("android-target", "aarch64-linux-android", "release", "libfs_safe_native.so");
  const host = resolve("host-target", "release", "libdependency.so");
  expect(nativeBuildOutput(messages(artifact(host, resolve("dependency", "Cargo.toml")), artifact(android)), manifest, ".so").artifact).toBe(android);
  expect(() => nativeBuildOutput(messages(artifact(resolve("host.dylib"))), manifest, ".so")).toThrow("exactly one native shared library");
});

const manifest = resolve("native", "Cargo.toml");
const artifact = (file: string, source = manifest) => ({
  reason: "compiler-artifact", manifest_path: source,
  target: { crate_types: ["cdylib"] }, filenames: [file],
});
const messages = (...records: object[]) => records.map(record => JSON.stringify(record)).join("\n") + "\n";

test("selects Cargo's emitted DLL from redirected output rather than a stale default-directory DLL", () => {
  const redirected = resolve("configured-target", "x86_64-pc-windows-msvc", "release", "fs_safe_native.dll");
  const stale = resolve("target", "x86_64-pc-windows-msvc", "release", "fs_safe_native.dll");
  const output = messages(artifact(stale, resolve("other-crate", "Cargo.toml")), artifact(redirected),
    { reason: "build-finished", success: true });
  expect(nativeBuildOutput(output, manifest).artifact).toBe(redirected);
});

test("does not fall back to a default artifact when Cargo reports no matching DLL", () => {
  const stale = resolve("target", "release", "fs_safe_native.dll");
  expect(() => nativeBuildOutput(messages(artifact(stale, resolve("other-crate", "Cargo.toml"))), manifest))
    .toThrow("exactly one native DLL");
  expect(() => nativeBuildOutput(messages(artifact(resolve("target", "fs_safe_native.lib"))), manifest))
    .toThrow("exactly one native DLL");
});

test("rejects ambiguous or relative native artifact reports", () => {
  expect(() => nativeBuildOutput(messages(artifact(resolve("first.dll")), artifact(resolve("second.dll"))), manifest))
    .toThrow("exactly one native DLL");
  expect(() => nativeBuildOutput(messages(artifact("relative.dll")), manifest)).toThrow("exactly one native DLL");
});

test("retains rendered compiler diagnostics while selecting the actual native artifact", () => {
  const output = messages({ reason: "compiler-message", message: { rendered: "warning: native build diagnostic\n" } },
    artifact(resolve("configured-target", "fs_safe_native.dll")));
  expect(nativeBuildOutput(output, manifest).diagnostics).toEqual(["warning: native build diagnostic\n"]);
});

test("reads Cargo-resolved encoded flags from its build-script receipt without losing argument boundaries", () => {
  const flags = "-C\x1flink-arg=/LIBPATH:directory with spaces";
  const receipt = { reason: "build-script-executed", env: [
    ["FS_SAFE_CONFIGURED_RUSTFLAGS_HEX", Buffer.from(flags).toString("hex")],
  ] };
  expect(configuredRustflagsOutput(messages(receipt))).toBe(flags);
  expect(configuredRustflagsOutput(messages({ ...receipt, env: [["FS_SAFE_CONFIGURED_RUSTFLAGS_HEX", ""]] }))).toBe("");
  expect(() => configuredRustflagsOutput(messages(receipt, receipt))).toThrow("exactly one valid");
  expect(() => configuredRustflagsOutput(messages({ ...receipt, env: [] }))).toThrow("exactly one valid");
  expect(() => configuredRustflagsOutput(messages({ ...receipt, env: [["FS_SAFE_CONFIGURED_RUSTFLAGS_HEX", "xyz"]] })))
    .toThrow("exactly one valid");
});
