import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { root, type Root } from "../src/root.js";
import { mockDirectoryInode } from "./root-inode-fixture.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platform);
});

const cases = [
  { method: "entries", order: "filesystem" },
  { method: "entries", order: "sorted" },
  { method: "walk", order: "filesystem" },
  { method: "walk", order: "sorted" },
] as const;

async function beginIteration(
  capability: Root,
  method: "entries" | "walk",
  order: "filesystem" | "sorted",
  relativePath = "nested",
) {
  const iterator = method === "entries"
    ? capability.entries(relativePath, { order, maxEntries: 33 })
    : capability.walk(relativePath, { order, maxEntries: 33, symlinkPolicy: "skip" });
  // Sorted walks capture metadata in batches; inspect the next batch's fence.
  const firstBatch = method === "walk" && order === "sorted" ? 32 : 1;
  for (let index = 0; index < firstBatch; index++) await iterator.next();
  return iterator;
}

async function fixture(relativePath = "nested") {
  const base = await tempRoot("fs-safe-stream-identity-");
  const directory = path.join(base, "root");
  const listedDirectory = path.join(directory, relativePath);
  await fs.mkdir(listedDirectory, { recursive: true });
  await Promise.all(Array.from({ length: 33 }, (_, index) =>
    fs.writeFile(path.join(listedDirectory, `entry-${String(index).padStart(2, "0")}`), "x")));
  return { directory, listedDirectory };
}

it.skipIf(process.platform === "win32").each(cases)(
  "$method $order rechecks safe directory identities without repeated bigint metadata",
  async ({ method, order }) => {
    const f = await fixture();
    const capability = await root(f.directory);
    const iterator = await beginIteration(capability, method, order);
    const original = fsSync.lstatSync.bind(fsSync);
    const observations: boolean[] = [];
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      if (String(args[0]) === f.directory || String(args[0]) === f.listedDirectory) {
        observations.push(args[1]?.bigint === true);
      }
      return original(...args);
    });
    try {
      expect((await iterator.next()).done).toBe(false);
      expect(observations.length).toBeGreaterThan(0);
      expect(observations).not.toContain(true);
    } finally { await iterator.return(); }
  },
);

it.each(cases)(
  "$method $order rejects a replaced directory whose exact inode rounds to the old inode",
  async ({ method, order }) => {
    const f = await fixture();
    const first = 9007199254740992n;
    const second = first + 1n;
    expect(Number(first)).toBe(Number(second));
    let changed = false;
    const original = fsSync.lstatSync.bind(fsSync);
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const stat = original(...args);
      if (String(args[0]) !== f.listedDirectory) return stat;
      const ino = changed ? second : first;
      return Object.assign(Object.create(stat), { ino: typeof stat.ino === "bigint" ? ino : Number(ino) });
    });
    const iterator = await beginIteration(await root(f.directory), method, order);
    try {
      await fs.rename(f.listedDirectory, `${f.listedDirectory}-original`);
      await fs.mkdir(f.listedDirectory);
      await fs.writeFile(path.join(f.listedDirectory, "b"), "replacement");
      changed = true;
      await expect(iterator.next()).rejects.toMatchObject({ code: "path-mismatch" });
    } finally { await iterator.return(); }
  },
);

it.each(cases)(
  "$method $order rejects a replaced root whose exact inode rounds to the old inode",
  async ({ method, order }) => {
    // Windows allows renaming the streamed directory, but not its ancestor.
    const relativePath = order === "filesystem" ? "" : "nested";
    const f = await fixture(relativePath);
    const first = 9007199254740992n;
    let changed = false;
    mockDirectoryInode(f.directory, () => changed ? first + 1n : first);
    const iterator = await beginIteration(await root(f.directory), method, order, relativePath);
    try {
      await fs.rename(f.directory, `${f.directory}-original`);
      await fs.mkdir(f.listedDirectory, { recursive: true });
      await fs.writeFile(path.join(f.listedDirectory, "replacement"), "replacement");
      changed = true;
      await expect(iterator.next()).rejects.toMatchObject({ code: "path-mismatch" });
    } finally { await iterator.return(); }
  },
);

it.each(cases.flatMap(testCase => [false, true].map(recovers => ({ ...testCase, recovers }))))(
  "$method $order bounds unknown Windows directory retries (recovers=$recovers)",
  async ({ method, order, recovers }) => {
    const f = await fixture();
    const iterator = await beginIteration(await root(f.directory), method, order);
    Object.defineProperty(process, "platform", { value: "win32" });
    const original = fsSync.lstatSync.bind(fsSync);
    let attempts = 0;
    const exact: boolean[] = [];
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const stat = original(...args);
      if (String(args[0]) !== f.listedDirectory) return stat;
      attempts += 1;
      exact.push(args[1]?.bigint === true);
      if (recovers && attempts > 1) return stat;
      return Object.assign(Object.create(stat), { ino: typeof stat.ino === "bigint" ? 0n : 0 });
    });
    try {
      if (recovers) expect((await iterator.next()).done).toBe(false);
      else await expect(iterator.next()).rejects.toMatchObject({ code: "path-mismatch" });
      expect(attempts).toBe(recovers ? (order === "filesystem" ? 4 : 3) : 2);
      expect(exact.every(Boolean)).toBe(true);
    } finally { await iterator.return(); }
  },
);

const scans: [string, (scoped: Root) => Promise<unknown>][] = [
  ["list names", scoped => scoped.list("")],
  ["list metadata", scoped => scoped.list("", { withFileTypes: true })],
  ...(["filesystem", "sorted"] as const).flatMap(order => [
    [`entries ${order}`, (scoped: Root) => Array.fromAsync(scoped.entries("", { order }))],
    [`bounded entries ${order}`, (scoped: Root) => Array.fromAsync(scoped.entries("", { order, maxEntries: 10 }))],
    [`walk ${order}`, (scoped: Root) => Array.fromAsync(scoped.walk("", { order, symlinkPolicy: "skip" }))],
  ] as [string, (scoped: Root) => Promise<unknown>][]),
];

describe.skipIf(process.platform !== "linux")("Root directory filename decoding", () => {
  it.each(scans)("rejects invalid UTF-8 before %s can alias another entry", async (_name, scan) => {
    const directory = await tempRoot("fs-safe-directory-utf8-");
    const invalid = Buffer.concat([Buffer.from(`${directory}${path.sep}`), Buffer.from([0xff])]);
    await fs.writeFile(invalid, "raw bytes");
    await fs.writeFile(path.join(directory, "\ufffd"), "different file");
    const scoped = await root(directory);

    await expect(scan(scoped)).rejects.toMatchObject({ code: "invalid-path" });
    expect(await fs.readFile(invalid, "utf8")).toBe("raw bytes");
    expect(await fs.readFile(path.join(directory, "\ufffd"), "utf8")).toBe("different file");
  });
});

it.each(["filesystem", "sorted"] as const)("preserves valid Unicode names and metadata (%s)", async order => {
  const directory = await tempRoot("fs-safe-directory-unicode-");
  const names = ["\ufffd", "caf\u00e9", "日本語", "~", "internal space", "\ufeffBOM", "😀", "\ue000"];
  for (const [index, name] of names.entries()) await fs.writeFile(path.join(directory, name), "x".repeat(index + 1));
  const scoped = await root(directory);
  expect(await scoped.list("")).toEqual([...names].sort());
  const listed = await scoped.list("", { withFileTypes: true });
  expect(listed.map(entry => entry.name)).toEqual([...names].sort());
  for (const entry of listed) expect(entry.size).toBe(names.indexOf(entry.name) + 1);
  const entries = await Array.fromAsync(scoped.entries("", { order, maxEntries: 10 }));
  expect(entries.map(entry => entry.name).sort()).toEqual([...names].sort());
  for (const entry of entries) expect(entry.size).toBe(names.indexOf(entry.name) + 1);
  const walked = await Array.fromAsync(scoped.walk("", { order, symlinkPolicy: "skip" }));
  expect(walked.map(entry => entry.relativePath).sort()).toEqual([...names].sort());
});
