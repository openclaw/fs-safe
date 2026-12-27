import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMutationDenyMatcher } from "../src/deny-mutation-match.js";
import { assertMutationNotDenied } from "../src/deny-mutations.js";
import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../src/native-config.js";
import { __loadBundledNativeForTest, __resetNativeLoaderForTest } from "../src/native.js";
import { captureSubtreeDenial, root } from "../src/root.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
let nativeAvailable = false;
try {
  __loadBundledNativeForTest();
  nativeAvailable = true;
} catch (error) {
  if (process.env.FS_SAFE_NATIVE_MODE === "require" &&
      process.platform !== "win32" && !process.versions.bun) throw error;
}

afterEach(() => {
  vi.restoreAllMocks();
  __resetFsSafeNativeConfigForTest();
  __resetNativeLoaderForTest();
});

for (const mode of ["off", "require"] as const) {
  describe.runIf(mode === "off" || (!process.versions.bun && nativeAvailable))(
    `${mode} retained denial authority`, () => {
      for (const policyKind of ["legacy", "anchored"] as const) {
        it(`preserves bytes when an append callback moves the opened file into a ${policyKind} denial`, async () => {
          configureFsSafeNative({ mode });
          const directory = await tempRoot("fs-safe-append-retained-denial-");
          const value = path.join(directory, "value");
          const protectedDirectory = path.join(directory, "private");
          const movedValue = path.join(protectedDirectory, "value");
          await fs.mkdir(protectedDirectory);
          await fs.writeFile(value, "original bytes");
          const safe = await root(directory);
          const denyMutations = policyKind === "anchored"
            ? { anchoredSubtrees: [captureSubtreeDenial(safe, ["private"])] }
            : { prefixes: [protectedDirectory] };
          const open = fs.open.bind(fs);
          let opened = false;
          let moved = false;
          vi.spyOn(fs, "open").mockImplementation(async (...args) => {
            const handle = await open(...args);
            if (path.resolve(String(args[0])) === value) opened = true;
            return handle;
          });
          let failure: unknown;
          try {
            await safe.append("value", "forbidden append", {
              durable: false,
              denyMutations,
              assertBeforeMutation() {
                if (!opened || moved) return;
                fsSync.renameSync(value, movedValue);
                moved = true;
              },
            });
          } catch (error) {
            failure = error;
          }
          expect(opened).toBe(true);
          expect(moved).toBe(true);
          expect(await fs.readFile(movedValue, "utf8")).toBe("original bytes");
          expect(failure).toMatchObject({ code: "path-mismatch" });
          await expect(fs.lstat(value)).rejects.toMatchObject({ code: "ENOENT" });
        });
      }

      for (const loss of ["missing alias", "non-directory alias parent"] as const) {
        it(`does not hide ${loss} behind forced removal of an existing target`, async () => {
          configureFsSafeNative({ mode });
          const directory = await tempRoot("fs-safe-force-anchor-loss-");
          const anchor = path.join(directory, "cache");
          const aliasParent = path.join(directory, "aliases");
          const alias = path.join(aliasParent, "cache");
          const value = path.join(directory, "value");
          await fs.mkdir(anchor);
          await fs.mkdir(aliasParent);
          await fs.symlink(anchor, alias, process.platform === "win32" ? "junction" : "dir");
          await fs.writeFile(value, "retained target");
          const denial = captureSubtreeDenial(await root(alias), ["private"]);
          const safe = await root(directory);
          let changed = false;
          let failure: unknown;
          try {
            await safe.remove("value", {
              force: true,
              denyMutations: { anchoredSubtrees: [denial] },
              assertBeforeMutation() {
                if (changed) return;
                if (loss === "missing alias") fsSync.unlinkSync(alias);
                else {
                  fsSync.renameSync(aliasParent, `${aliasParent}-retained`);
                  fsSync.writeFileSync(aliasParent, "not a directory");
                }
                changed = true;
              },
            });
          } catch (error) {
            failure = error;
          }
          expect(changed).toBe(true);
          expect(await fs.readFile(value, "utf8")).toBe("retained target");
          expect(failure).toMatchObject({ code: "path-mismatch" });
        });
      }

      it("still permits forced removal of a genuinely absent target with a live anchor", async () => {
        configureFsSafeNative({ mode });
        const directory = await tempRoot("fs-safe-force-missing-target-");
        const anchor = path.join(directory, "cache");
        await fs.mkdir(anchor);
        const denial = captureSubtreeDenial(await root(anchor), ["private"]);
        const safe = await root(directory);
        await expect(safe.remove("missing", {
          force: true, denyMutations: { anchoredSubtrees: [denial] },
        })).resolves.toBeUndefined();
        expect(await fs.readdir(directory)).toEqual(["cache"]);
      });
    },
  );
}

for (const [name, alternate] of [["CaseEntry", "caseentry"], ["Caf\u00e9", "Cafe\u0301"]]) {
  for (const kind of ["file", "directory"] as const) {
    it(`recognizes a real ${kind} alias ${JSON.stringify(name)} / ${JSON.stringify(alternate)}`, async context => {
      const directory = await tempRoot("fs-safe-existing-deny-alias-");
      const original = path.join(directory, name!);
      const alias = path.join(directory, alternate!);
      if (kind === "file") await fs.writeFile(original, "protected bytes");
      else await fs.mkdir(original);
      const actual = await fs.lstat(original, { bigint: true });
      const other = await fs.lstat(alias, { bigint: true }).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (!other || actual.dev !== other.dev || actual.ino !== other.ino) {
        context.skip("fixture filesystem does not alias these existing names");
      }
      expect(createMutationDenyMatcher()(alias, original, true)).toBe(true);
      expect(() => assertMutationNotDenied(alias, { prefixes: [original] }))
        .toThrow(expect.objectContaining({ code: "denied-path" }));
      configureFsSafeNative({ mode: "off" });
      const safe = await root(directory);
      const denial = captureSubtreeDenial(safe, [name!]);
      await expect(safe.remove(alternate!, {
        denyMutations: { anchoredSubtrees: [denial] },
      })).rejects.toMatchObject({ code: "denied-path" });
      if (kind === "file") expect(await fs.readFile(original, "utf8")).toBe("protected bytes");
      else {
        expect(await fs.readdir(original)).toEqual([]);
        await fs.writeFile(path.join(original, "value"), "protected child bytes");
        await expect(safe.remove(path.join(alternate!, "value"), {
          denyMutations: { anchoredSubtrees: [denial] },
        })).rejects.toMatchObject({ code: "denied-path" });
        expect(await fs.readFile(path.join(original, "value"), "utf8"))
          .toBe("protected child bytes");
      }
    });
  }

  it(`keeps separately named hardlinks ${JSON.stringify(name)} / ${JSON.stringify(alternate)} distinct`, async context => {
    const directory = await tempRoot("fs-safe-existing-deny-hardlinks-");
    const original = path.join(directory, name!);
    const other = path.join(directory, alternate!);
    await fs.writeFile(original, "shared bytes");
    if (fsSync.existsSync(other)) context.skip("fixture filesystem aliases these names");
    await fs.link(original, other);
    const first = await fs.lstat(original, { bigint: true });
    const second = await fs.lstat(other, { bigint: true });
    expect([first.dev, first.ino]).toEqual([second.dev, second.ino]);
    expect((await fs.readdir(directory)).sort()).toEqual([name, alternate].sort());
    expect(createMutationDenyMatcher()(other, original, true)).toBe(false);
    expect(() => assertMutationNotDenied(other, { paths: [original] })).not.toThrow();
    expect(await fs.readFile(other, "utf8")).toBe("shared bytes");
  });

  it(`keeps distinct existing directories ${JSON.stringify(name)} / ${JSON.stringify(alternate)} separate`, async context => {
    const directory = await tempRoot("fs-safe-existing-deny-directories-");
    const original = path.join(directory, name!);
    const other = path.join(directory, alternate!);
    await fs.mkdir(original);
    if (fsSync.existsSync(other)) context.skip("fixture filesystem aliases these directories");
    await fs.mkdir(other);
    await fs.writeFile(path.join(original, "value"), "protected");
    await fs.writeFile(path.join(other, "value"), "ordinary");
    expect(createMutationDenyMatcher()(path.join(other, "value"), original, true)).toBe(false);
    expect(() => assertMutationNotDenied(path.join(other, "value"), { prefixes: [original] })).not.toThrow();
    expect(await fs.readFile(path.join(original, "value"), "utf8")).toBe("protected");
    expect(await fs.readFile(path.join(other, "value"), "utf8")).toBe("ordinary");
  });
}
