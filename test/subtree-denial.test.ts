import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureSubtreeDenial, root, type AnchoredSubtreeDenial } from "../src/root.js";
import { assertMutationNotDenied, mergeDenyMutationPolicies } from "../src/deny-mutations.js";
import { snapshotPinnedMutationPolicy } from "../src/pinned-mutation-admission.js";
import { captureFileLockSyncRootAuthority } from "../src/file-lock-sync-root.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const directory = await tempRoot("fs-safe-subtree-");
  const anchor = path.join(directory, "cache");
  await fs.mkdir(anchor);
  const denial = captureSubtreeDenial(await root(anchor), ["private/nested"]);
  return { directory, anchor, denial };
}

it("captures immutable serializable denial facts from a genuine Root", async () => {
  const { anchor, denial } = await fixture();
  const stat = await fs.stat(anchor, { bigint: true });
  expect(denial).toEqual({
    version: 1, rootDir: anchor, rootReal: anchor,
    dev: stat.dev.toString(), ino: stat.ino.toString(), prefixes: ["private/nested"],
  });
  expect(Object.isFrozen(denial)).toBe(true);
  expect(Object.isFrozen(denial.prefixes)).toBe(true);
  const clone = structuredClone(denial);
  expect(() => assertMutationNotDenied(path.join(anchor, "private/nested/file"), {
    anchoredSubtrees: [clone],
  })).toThrow(expect.objectContaining({ code: "denied-path" }));
  expect(() => captureSubtreeDenial({ rootDir: anchor } as never, ["private"]))
    .toThrow(expect.objectContaining({ code: "invalid-path" }));
});

it.each(["", ".", "..", "../private", "private/../nested", "/private", "private//nested", "private\\nested", "private\0nested"])(
  "rejects malformed relative prefix %j", async prefix => {
    const { anchor } = await fixture();
    const handle = await root(anchor);
    expect(() => captureSubtreeDenial(handle, [prefix])).toThrow(expect.objectContaining({ code: "invalid-path" }));
  },
);

it.each([
  { version: 2 }, { dev: "0" }, { ino: "0" }, { ino: "1.5" },
  { dev: "9007199254740993garbage" }, { ino: "18446744073709551616" },
  { rootDir: "relative" }, { rootReal: "relative" }, { prefixes: [] },
])("rejects malformed transported anchor %j", async amendment => {
  const { directory, denial } = await fixture();
  const transported = { ...structuredClone(denial), ...amendment } as AnchoredSubtreeDenial;
  expect(() => assertMutationNotDenied(path.join(directory, "ordinary"), {
    anchoredSubtrees: [transported],
  })).toThrow(expect.objectContaining({ code: "invalid-path" }));
});

it("denies the subtree and destructive ancestors without reading the protected suffix", async () => {
  const { directory, anchor, denial } = await fixture();
  const original = fsSync.lstatSync;
  const reads: string[] = [];
  vi.spyOn(fsSync, "lstatSync").mockImplementation(((pathname, ...args) => {
    const value = String(pathname);
    reads.push(value);
    if (value.startsWith(path.join(anchor, "private/nested"))) {
      throw Object.assign(new Error("protected subtree is unreadable"), { code: "EACCES" });
    }
    return Reflect.apply(original, fsSync, [pathname, ...args]);
  }) as typeof fsSync.lstatSync);
  const policy = { anchoredSubtrees: [denial] };
  expect(() => assertMutationNotDenied(path.join(directory, "ordinary"), policy)).not.toThrow();
  for (const target of [anchor, path.join(anchor, "private"), directory]) {
    expect(() => assertMutationNotDenied(target, policy, { protectAncestors: true }))
      .toThrow(expect.objectContaining({ code: "denied-path" }));
  }
  expect(reads.some(value => value.startsWith(path.join(anchor, "private/nested")))).toBe(false);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "permits unrelated cleanup with a real unreadable protected suffix", async () => {
    const { directory, anchor, denial } = await fixture();
    const privateDir = path.join(anchor, "private");
    await fs.mkdir(path.join(privateDir, "nested"), { recursive: true });
    await fs.writeFile(path.join(directory, "ordinary"), "expired");
    await fs.chmod(privateDir, 0);
    try {
      await expect(fs.lstat(path.join(privateDir, "nested"))).rejects.toMatchObject({ code: "EACCES" });
      const scoped = await root(directory);
      await scoped.remove("ordinary", { denyMutations: { anchoredSubtrees: [denial] } });
      await expect(fs.lstat(path.join(directory, "ordinary"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(() => assertMutationNotDenied(path.join(directory, "other"), {
        prefixes: [path.join(privateDir, "nested")],
      })).toThrow(expect.objectContaining({ code: "EACCES" }));
    } finally {
      await fs.chmod(privateDir, 0o700);
    }
  },
);

it("deeply snapshots policy entries for Root merges, pinned writes and sync locks", async () => {
  const { directory, denial } = await fixture();
  const mutable = structuredClone(denial) as { prefixes: string[] } & AnchoredSubtreeDenial;
  const policy = { anchoredSubtrees: [mutable] };
  const merged = mergeDenyMutationPolicies(policy, { paths: [path.join(directory, "other")] })!;
  const pinned = snapshotPinnedMutationPolicy(policy, "reject")!;
  const sync = captureFileLockSyncRootAuthority(await root(directory, { denyMutations: policy }));
  mutable.prefixes[0] = "changed";
  for (const snapshot of [merged, pinned.denyMutations!, sync.denyMutations!]) {
    expect(snapshot.anchoredSubtrees?.[0]?.prefixes).toEqual(["private/nested"]);
    expect(Object.isFrozen(snapshot.anchoredSubtrees)).toBe(true);
    expect(Object.isFrozen(snapshot.anchoredSubtrees?.[0]?.prefixes)).toBe(true);
  }
});

describe.each(["missing", "replaced"])("%s anchor", state => {
  it("refuses an unrelated mutation instead of using stale identity", async () => {
    const { directory, anchor, denial } = await fixture();
    await fs.rename(anchor, `${anchor}-original`);
    if (state === "replaced") await fs.mkdir(anchor);
    expect(() => assertMutationNotDenied(path.join(directory, "ordinary"), {
      anchoredSubtrees: [denial],
    })).toThrow(expect.objectContaining({
      code: "path-mismatch",
      ...(state === "missing" ? { cause: expect.objectContaining({ code: "ENOENT" }) } : {}),
    }));
  });
});
