import path from "node:path";
import { createHash } from "node:crypto";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isPathInside } from "../src/path.js";
import { isForeignWindowsShareOrDevicePath } from "../src/windows-path-alias.js";
import { safePathSegmentHashed } from "../src/install-path.js";
import { sanitizeUntrustedFileName } from "../src/filename.js";

const posixPath = fc.array(fc.constantFrom("a", "ab", ".", "..", "", "é", "two words", "..hidden"), { maxLength: 12 })
  .map((parts) => `/${parts.join("/")}`);

function windowsPathForOracle(input: string): string {
  let resolved = path.win32.resolve(input);
  // Node drops the final separator when a rooted namespace path collapses to its drive root.
  if (/^[/\\]{2}[?.][/\\][A-Za-z]:[/\\][^:]*$/u.test(input) && /^\\\\[?.]\\[A-Za-z]:$/u.test(resolved)) {
    resolved += "\\";
  }
  return path.win32.normalize(resolved)
    .replace(/^\\\\\?\\(UNC\\)?/iu, (_prefix: string, unc: string | undefined) => unc ? "\\\\" : "")
    .toLowerCase();
}

describe("path utility fast paths", () => {
  it.skipIf(process.platform !== "win32")("keeps a namespace path that normalizes to a drive root absolute", () => {
    const root = String.raw`\\?\C:\safe\..`;
    const child = `${root}\\child`;
    expect(windowsPathForOracle(root)).toBe("c:\\");
    expect(windowsPathForOracle(child)).toBe("c:\\child");
    expect(isPathInside(root, child)).toBe(true);
    expect(isPathInside(root, String.raw`D:\child`)).toBe(false);
  });

  it.skipIf(process.platform !== "win32")("matches Windows relative semantics after drive and namespace normalization", async () => {
    const windowsPath = fc.tuple(
      fc.constantFrom("", ".", "C:", "C:\\", "D:\\", "C:\\safe", "C:\\safe ", "\\\\?\\C:\\safe", "\\\\?\\UNC\\server\\share", "\\\\server\\share\\safe"),
      fc.array(fc.constantFrom("a", "A", "ab", ".", "..", "", "é", "İ", "two words", "..hidden", "C:", "D:relative"), { maxLength: 8 }),
      fc.constantFrom("\\", "/"),
    ).map(([base, parts, separator]) => `${base}${separator}${parts.join(separator)}`);
    await fc.assert(fc.property(windowsPath, windowsPath, (root, other) => {
      for (const target of [root, `${root}\\child`, `${root}\\..\\neighbor`, other]) {
        const relative = path.win32.relative(
          windowsPathForOracle(root),
          windowsPathForOracle(target),
        );
        // A share or device the root does not live on is never inside, even when
        // Node's lexical relative path says so (`\\?\UNC\host\..` reaches host).
        const expected = !isForeignWindowsShareOrDevicePath(target, [root], "win32") && (relative === "" ||
          (relative !== ".." && !relative.startsWith("..\\") && !path.win32.isAbsolute(relative)));
        expect(isPathInside(root, target), `${root} -> ${target}`).toBe(expected);
      }
    }), { numRuns: 4000, seed: 1702 });
  });

  it.skipIf(process.platform === "win32")("matches normalized containment for absolute roots with trailing separators", async () => {
    await fc.assert(fc.property(posixPath, posixPath, (root, target) => {
      const relative = path.posix.relative(root, target);
      const expected = relative === "" || (relative !== ".." && !relative.startsWith("../") && !path.posix.isAbsolute(relative));
      expect(isPathInside(root, target), `${root} -> ${target}`).toBe(expected);
      expect(isPathInside(`${root}/`, target), `${root}/ -> ${target}`).toBe(expected);
    }), { numRuns: 4000, seed: 1701 });
  });

  it.skipIf(process.platform === "win32")("checks the segment boundary and parent traversal after a prefix match", () => {
    for (const root of ["/safe", "/safe/", "/safe//", "/safe/./"]) {
      expect(isPathInside(root, "/safe/child")).toBe(true);
      expect(isPathInside(root, "/safe/child/../../outside")).toBe(false);
      expect(isPathInside(root, "/safe-neighbor/file")).toBe(false);
    }
    expect(isPathInside("/", "/any/path")).toBe(true);
  });

  it("keeps ordinary install names exact and preserves collision-resistant suffixes", () => {
    const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 10);
    expect(safePathSegmentHashed(" ordinary-safe-name ")).toBe("ordinary-safe-name");
    expect(safePathSegmentHashed("a".repeat(60))).toBe("a".repeat(60));
    const long = "a".repeat(61);
    expect(safePathSegmentHashed(long)).toBe(`${"a".repeat(50)}-${hash(long)}`);
    expect(safePathSegmentHashed("two names")).toBe(`two-names-${hash("two names")}`);
    expect(safePathSegmentHashed("two/names")).toBe(`two-names-${hash("two/names")}`);
    expect(safePathSegmentHashed("..")).toBe(`skill-${hash("..")}`);
  });

  it("preserves the legacy install encoding for mixed separator, hyphen and UTF-16 runs", async () => {
    const legacyEncode = (input: string): string => {
      const trimmed = input.trim();
      const base = trimmed.replaceAll(/[\\/]/g, "-")
        .replaceAll(/[^a-zA-Z0-9._-]/g, "-")
        .replaceAll(/-+/g, "-").replaceAll(/^-+/g, "").replaceAll(/-+$/g, "");
      const safe = base === "" || base === "." || base === ".." ? "skill" : base;
      return safe !== trimmed || safe.length > 60
        ? `${safe.slice(0, 50)}-${createHash("sha256").update(trimmed).digest("hex").slice(0, 10)}`
        : safe;
    };
    const values = ["", ".", "..", "...", "-", "---", "-.-", "--a--b--", " /-\\_--/ ",
      "a".repeat(60), "a".repeat(61), "-a".repeat(100), "\ud800", "\udc00", "\ud800-\udc00"];
    for (let code = 0; code < 256; code++) {
      const character = String.fromCharCode(code);
      values.push(character, `-${character}--a-/${character}\\-`, character.repeat(64));
    }
    for (const value of values) expect(safePathSegmentHashed(value)).toBe(legacyEncode(value));
    const parts = fc.constantFrom("plain", "-", "--", "/", "\\", " ", "\0", ".", "..", "_",
      "é", "e\u0301", "日本語", "😀", "\ud800", "\udc00", "\n", "\u00a0");
    await fc.assert(fc.property(fc.array(parts, { maxLength: 100 }), (parts) => {
      const value = parts.join("");
      expect(safePathSegmentHashed(value)).toBe(legacyEncode(value));
    }), { numRuns: 5000, seed: 20260919 });
  });

  it("strips every forbidden control without changing ordinary Unicode", () => {
    const controls = Array.from({ length: 0xa0 }, (_, value) => value)
      .filter((value) => value < 0x20 || value >= 0x7f)
      .map((value) => String.fromCharCode(value)).join("");
    expect(sanitizeUntrustedFileName(`report${controls}é😀.txt`, "fallback")).toBe("reporté😀.txt");
    expect(sanitizeUntrustedFileName('re<>:"|?*port.txt', "fallback")).toBe("report.txt");
  });
});
