import fs from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { openRootFileSync, type CopyRootFileSyncOptions } from "../../src/advanced.js";

type CopyFixture = {
  directory: string;
  sourceRoot: string;
  targetRoot: string;
  source: string;
  content: string | Buffer;
  options: CopyRootFileSyncOptions;
};

function identity(file: string) {
  const { dev, ino } = fs.statSync(file, { bigint: true });
  expect(dev).not.toBe(0n);
  expect(ino).not.toBe(0n);
  return { dev, ino };
}

export function expectCopyParentChangeRejected(
  copy: (options: CopyRootFileSyncOptions) => unknown,
  fixture: CopyFixture,
  side: "source" | "destination",
): void {
  const windowsSource = process.platform === "win32" && side === "source";
  const alias = path.join(fixture.directory, "source-junction");
  const replacement = path.join(fixture.directory, "replacement-source");
  let options = fixture.options;
  if (windowsSource) {
    fs.mkdirSync(replacement, { mode: 0o700 });
    fs.writeFileSync(path.join(replacement, "input"), "replacement source");
    fs.symlinkSync(fixture.sourceRoot, alias, "junction");
    expect(fs.realpathSync.native(alias)).toBe(fs.realpathSync.native(fixture.sourceRoot));
    expect(identity(alias)).toEqual(identity(fixture.sourceRoot));
    options = { ...options, source: { rootPath: alias, absolutePath: path.join(alias, "input") } };
  }
  const originalParent = windowsSource ? identity(fixture.sourceRoot) : undefined;
  const replacementParent = windowsSource ? identity(replacement) : undefined;
  const pin = windowsSource
    ? openRootFileSync({ ...fixture.options.source, boundaryLabel: "copy test source" })
    : undefined;
  if (pin?.ok === false) throw pin.error;
  try {
    const pinnedStat = pin?.ok ? fs.fstatSync(pin.fd, { bigint: true }) : undefined;
    const pinnedIdentity = pinnedStat && { dev: pinnedStat.dev, ino: pinnedStat.ino };
    const assertPinned = () => {
      if (!pin?.ok) return;
      expect(fs.fstatSync(pin.fd, { bigint: true })).toMatchObject(pinnedIdentity!);
      const bytes = Buffer.alloc(Buffer.byteLength(fixture.content));
      expect(fs.readSync(pin.fd, bytes, 0, bytes.length, 0)).toBe(bytes.length);
      expect(bytes).toEqual(Buffer.from(fixture.content));
    };
    if (pin?.ok) options = { ...options, expectedSourceIdentity: pinnedIdentity };
    let changed = false;
    expect(() => copy({ ...options, assertBeforeMutation: () => {
      if (changed) return;
      if (windowsSource) {
        assertPinned();
        fs.unlinkSync(alias);
        fs.symlinkSync(replacement, alias, "junction");
        expect(fs.realpathSync.native(alias)).toBe(fs.realpathSync.native(replacement));
        expect(identity(alias)).toEqual(replacementParent);
        expect(identity(alias)).not.toEqual(originalParent);
        expect(identity(fixture.sourceRoot)).toEqual(originalParent);
        assertPinned();
      } else {
        const root = options[side].rootPath;
        fs.renameSync(root, `${root}.original`);
        fs.mkdirSync(root);
        if (side === "source") fs.writeFileSync(fixture.source, "replacement source");
      }
      changed = true;
    } })).toThrow(expect.objectContaining({ code: "path-mismatch" }));
    expect(changed).toBe(true);
    expect(fs.readdirSync(fixture.targetRoot)).toEqual([]);
    if (windowsSource) {
      assertPinned();
      expect(fs.readFileSync(fixture.source)).toEqual(Buffer.from(fixture.content));
      expect(fs.readFileSync(path.join(replacement, "input"), "utf8")).toBe("replacement source");
    }
  } finally {
    if (pin?.ok) {
      if (pin.close) pin.close();
      else fs.closeSync(pin.fd);
    }
  }
}
