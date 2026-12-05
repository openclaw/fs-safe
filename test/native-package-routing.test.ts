import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { nativePackageDirectory, nativeTargets } from "../scripts/native-targets.mjs";
import { __nativeTargetForTest } from "../src/native.js";

it("routes only to declared, version-matched optional platform packages", () => {
  const root = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const build = JSON.parse(readFileSync(new URL("../native/package.json", import.meta.url), "utf8"));
  for (const target of nativeTargets) {
    const pkg = JSON.parse(readFileSync(new URL("package.json", nativePackageDirectory(target)), "utf8"));
    expect(__nativeTargetForTest(target.os, target.cpu, target.libc === "musl")).toBe(target.label);
    expect(pkg).toMatchObject({ name: target.package, version: root.version, main: "fs-safe-native.node",
      os: [target.os], cpu: [target.cpu], files: ["fs-safe-native.node"],
      publishConfig: { access: "public", provenance: true } });
    expect(root.optionalDependencies[target.package]).toBe(root.version);
    expect(build.napi.targets).toContain(target.rust);
  }
  expect(build.napi.targets).toHaveLength(nativeTargets.length);
  expect(Object.keys(root.optionalDependencies).filter(name => name.startsWith("@openclaw/fs-safe-"))).toHaveLength(nativeTargets.length);
});
