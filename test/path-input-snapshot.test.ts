import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertCanonicalPathWithinBase,
  resolveSafeInstallDir,
} from "../src/install-path.js";
import { movePathWithCopyFallback } from "../src/move-path.js";
import { getNativeBinding, type NativeBinding } from "../src/native.js";
import { openPinnedFileSync } from "../src/pinned-open.js";
import {
  appendRegularFile,
  appendRegularFileSync,
  readRegularFile,
  readRegularFileSync,
} from "../src/regular-file.js";
import { replaceDirectoryAtomic } from "../src/replace-directory.js";
import { replaceFileAtomic, replaceFileAtomicSync } from "../src/replace-file.js";
import { createSecretFileAtomic, writeSecretFileAtomic } from "../src/secret-file.js";
import { readSecureFile } from "../src/secure-file.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

let directoryReplacementNative: NativeBinding | undefined;
try {
  const native = getNativeBinding();
  if (typeof native?.renameNoReplaceWithIdentity === "function") {
    directoryReplacementNative = native;
  }
} catch (error) {
  if (process.env.FS_SAFE_NATIVE_MODE === "require") throw error;
}

function changingPath(first: string, later: string) {
  return vi.fn(() => later).mockReturnValueOnce(first);
}

describe("owned caller pathname snapshots", () => {
  it.each([
    { kind: "async", read: readRegularFile, append: appendRegularFile },
    { kind: "sync", read: readRegularFileSync, append: appendRegularFileSync },
  ])("keeps $kind regular reads and appends on their first pathname", async ({ kind, read, append }) => {
    const root = await tempRoot(`fs-safe-path-snapshot-regular-${kind}-`);
    const readPath = path.join(root, "read.txt");
    const appendPath = path.join(root, "append.txt");
    const decoyPath = path.join(root, "decoy.txt");
    await fs.writeFile(readPath, "read-first");
    await fs.writeFile(appendPath, "append-first");
    await fs.writeFile(decoyPath, "decoy");

    const getReadPath = changingPath(readPath, decoyPath);
    const result = await read({ get filePath() { return getReadPath(); } });
    expect(result.buffer.toString()).toBe("read-first");
    expect(getReadPath).toHaveBeenCalledTimes(1);

    const getAppendPath = changingPath(appendPath, decoyPath);
    await append({
      get filePath() { return getAppendPath(); },
      content: ":updated",
    });
    expect(getAppendPath).toHaveBeenCalledTimes(1);
    await expect(fs.readFile(appendPath, "utf8")).resolves.toBe("append-first:updated");
    await expect(fs.readFile(decoyPath, "utf8")).resolves.toBe("decoy");
  });

  it("keeps synchronous pinned opens on their first pathname", async () => {
    const root = await tempRoot("fs-safe-path-snapshot-pinned-");
    const pinnedPath = path.join(root, "pinned.txt");
    const decoyPath = path.join(root, "decoy.txt");
    await fs.writeFile(pinnedPath, "pinned-first");
    await fs.writeFile(decoyPath, "decoy");

    const getPinnedPath = changingPath(pinnedPath, decoyPath);
    const pinned = openPinnedFileSync({ get filePath() { return getPinnedPath(); } });
    expect(getPinnedPath).toHaveBeenCalledTimes(1);
    expect(pinned.ok).toBe(true);
    if (!pinned.ok) throw new Error("expected a pinned file");
    try {
      expect(fsSync.readFileSync(pinned.fd, "utf8")).toBe("pinned-first");
    } finally {
      fsSync.closeSync(pinned.fd);
    }
    expect(fsSync.readFileSync(decoyPath, "utf8")).toBe("decoy");
  });

  it("owns secure-file paths, trust containers, and trusted directory values", async () => {
    const root = await tempRoot("fs-safe-path-snapshot-secure-");
    const outside = await tempRoot("fs-safe-path-snapshot-secure-outside-");
    const filePath = path.join(root, "secure.txt");
    const decoyPath = path.join(outside, "decoy.txt");
    await fs.writeFile(filePath, "secure-first");
    await fs.writeFile(decoyPath, "decoy");

    const getFilePath = changingPath(filePath, decoyPath);
    let trustCalls = 0;
    let trustedDirsCalls = 0;
    const firstTrust = {
      get trustedDirs() {
        trustedDirsCalls += 1;
        return trustedDirsCalls === 1 ? [root] : [outside];
      },
    };
    const result = await readSecureFile({
      get filePath() { return getFilePath(); },
      get trust() {
        trustCalls += 1;
        return trustCalls === 1 ? firstTrust : { trustedDirs: [outside] };
      },
      permissions: { allowInsecure: true },
    });

    expect(result.buffer.toString()).toBe("secure-first");
    expect(getFilePath).toHaveBeenCalledTimes(1);
    expect(trustCalls).toBe(1);
    expect(trustedDirsCalls).toBe(1);
    await expect(fs.readFile(decoyPath, "utf8")).resolves.toBe("decoy");
  });

  it.each([
    ["write", writeSecretFileAtomic],
    ["create", createSecretFileAtomic],
  ] as const)("keeps %s secret publication on its first root and file", async (_kind, write) => {
    const root = await tempRoot("fs-safe-path-snapshot-secret-");
    const outside = await tempRoot("fs-safe-path-snapshot-secret-outside-");
    const filePath = path.join(root, "nested", "secret.txt");
    const decoyPath = path.join(outside, "decoy.txt");
    const getRoot = changingPath(root, outside);
    const getFilePath = changingPath(filePath, decoyPath);

    await write({
      get rootDir() { return getRoot(); },
      get filePath() { return getFilePath(); },
      content: "secret-first",
    });

    expect(getRoot).toHaveBeenCalledTimes(1);
    expect(getFilePath).toHaveBeenCalledTimes(1);
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("secret-first");
    await expect(fs.stat(decoyPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps move source and destination endpoints on their first values", async () => {
    const root = await tempRoot("fs-safe-path-snapshot-move-");
    const source = path.join(root, "source.txt");
    const target = path.join(root, "target.txt");
    const decoySource = path.join(root, "decoy-source.txt");
    const decoyTarget = path.join(root, "decoy-target.txt");
    await fs.writeFile(source, "source-first");
    await fs.writeFile(decoySource, "decoy");
    let fromCalls = 0;
    let toCalls = 0;
    let callbackGetterCalls = 0;
    let selectedSource = source;
    let selectedTarget = target;

    await movePathWithCopyFallback({
      get from() {
        fromCalls += 1;
        return selectedSource;
      },
      get to() {
        toCalls += 1;
        return selectedTarget;
      },
      get assertBeforeRename() {
        callbackGetterCalls += 1;
        selectedSource = decoySource;
        selectedTarget = decoyTarget;
        return undefined;
      },
    });

    expect(fromCalls).toBe(1);
    expect(toCalls).toBe(1);
    expect(callbackGetterCalls).toBe(1);
    await expect(fs.readFile(target, "utf8")).resolves.toBe("source-first");
    await expect(fs.readFile(decoySource, "utf8")).resolves.toBe("decoy");
    await expect(fs.stat(decoyTarget)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps directory replacement endpoints on their first values", async () => {
    const root = await tempRoot("fs-safe-path-snapshot-replace-dir-");
    const staged = path.join(root, "staged");
    const target = path.join(root, "target");
    const decoyStaged = path.join(root, "decoy-staged");
    const decoyTarget = path.join(root, "decoy-target");
    for (const directory of [staged, decoyStaged, decoyTarget]) {
      await fs.mkdir(directory);
    }
    await fs.writeFile(path.join(staged, "value.txt"), "staged-first");
    await fs.writeFile(path.join(decoyStaged, "value.txt"), "decoy-staged");
    await fs.writeFile(path.join(decoyTarget, "value.txt"), "decoy-target");
    const getStaged = changingPath(staged, decoyStaged);
    const getTarget = changingPath(target, decoyTarget);

    const replacement = replaceDirectoryAtomic({
      get stagedDir() { return getStaged(); },
      get targetDir() { return getTarget(); },
    });

    if (directoryReplacementNative) {
      await expect(replacement).resolves.toBeUndefined();
    } else {
      await expect(replacement).rejects.toMatchObject({ code: "helper-unavailable" });
    }
    expect(getStaged).toHaveBeenCalledTimes(1);
    expect(getTarget).toHaveBeenCalledTimes(1);
    if (directoryReplacementNative) {
      await expect(fs.readFile(path.join(target, "value.txt"), "utf8"))
        .resolves.toBe("staged-first");
      await expect(fs.stat(staged)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(path.join(staged, "value.txt"), "utf8"))
        .resolves.toBe("staged-first");
    }
    await expect(fs.readFile(path.join(decoyStaged, "value.txt"), "utf8"))
      .resolves.toBe("decoy-staged");
    await expect(fs.readFile(path.join(decoyTarget, "value.txt"), "utf8"))
      .resolves.toBe("decoy-target");
  });

  it.each([
    ["async", replaceFileAtomic],
    ["sync", replaceFileAtomicSync],
  ] as const)("passes the first %s replace-file path through mode inheritance and publication", async (kind, replace) => {
    const root = await tempRoot(`fs-safe-path-snapshot-replace-file-${kind}-`);
    const target = path.join(root, "target.txt");
    const decoy = path.join(root, "decoy.txt");
    await fs.writeFile(target, "target-old");
    await fs.writeFile(decoy, "decoy");
    const getFilePath = changingPath(target, decoy);

    await replace({
      get filePath() { return getFilePath(); },
      content: "target-new",
      preserveExistingMode: true,
    });

    expect(getFilePath).toHaveBeenCalledTimes(1);
    await expect(fs.readFile(target, "utf8")).resolves.toBe("target-new");
    await expect(fs.readFile(decoy, "utf8")).resolves.toBe("decoy");
  });

  it("captures install bases and canonical candidates before encoder or I/O access", async () => {
    const root = await tempRoot("fs-safe-path-snapshot-install-");
    const outside = await tempRoot("fs-safe-path-snapshot-install-outside-");
    const candidate = path.join(root, "candidate");
    await fs.mkdir(candidate);
    const getResolveBase = changingPath(root, outside);
    const resolved = resolveSafeInstallDir({
      get baseDir() { return getResolveBase(); },
      id: "package",
      invalidNameMessage: "invalid package",
    });
    expect(getResolveBase).toHaveBeenCalledTimes(1);
    expect(resolved).toEqual({ ok: true, path: path.join(root, "package") });

    const getBase = changingPath(root, outside);
    const getCandidate = changingPath(candidate, outside);
    await expect(assertCanonicalPathWithinBase({
      get baseDir() { return getBase(); },
      get candidatePath() { return getCandidate(); },
      boundaryLabel: "install directory",
    })).resolves.toBeUndefined();
    expect(getBase).toHaveBeenCalledTimes(1);
    expect(getCandidate).toHaveBeenCalledTimes(1);
  });
});
