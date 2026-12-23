import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { acquireFileLock, acquireFileLockSync } from "../src/file-lock.js";
import { configureFsSafeNative } from "../src/native-config.js";
import { root } from "../src/root.js";
import { openSidecarRoot } from "../src/sidecar-lock-root.js";
import { sidecarStagingPath } from "../src/sidecar-lock-staging.js";
import * as timing from "../src/timing.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();
afterEach(() => {
  vi.restoreAllMocks();
  configureFsSafeNative({ mode: "auto" });
});

async function paths(mode: "auto" | "off" = "off") {
  configureFsSafeNative({ mode });
  const directory = await tempRoot("fs-safe-linked-publication-");
  const target = path.join(directory, "state");
  const final = `${target}.lock`;
  return { directory, target, final, guard: `${final}.reclaim` };
}

function publish(final: string, owner: string) {
  const stage = sidecarStagingPath(final);
  fs.writeFileSync(stage, JSON.stringify({ owner }));
  fs.linkSync(stage, final);
  return stage;
}

function finishOnRetry(stage: string, linked: string, check: () => void) {
  const finish = vi.fn(() => {
    check();
    expect(fs.statSync(linked).nlink).toBe(2);
    fs.unlinkSync(stage);
    fs.unlinkSync(linked);
  });
  vi.spyOn(timing, "sleep").mockImplementation(async () => { finish(); });
  vi.spyOn(timing, "sleepSync").mockImplementation(finish);
  return finish;
}

const retryOnce = { timeoutMs: Infinity, retry: { retries: 1, minTimeout: 1, maxTimeout: 1 } };

it.each(["async", "sync"] as const)("Root %s retries a publication hardlink without parsing or reclaiming it", async kind => {
  const { directory, target, final } = await paths();
  const stage = publish(final, "publisher");
  const parsePayload = vi.fn(JSON.parse), shouldReclaim = vi.fn(() => true);
  const finishPublisher = finishOnRetry(stage, final, () => {
    expect(parsePayload).not.toHaveBeenCalled();
    expect(shouldReclaim).not.toHaveBeenCalled();
  });
  const options = {
    lockRoot: await root(directory), payload: () => ({ owner: "waiter" }),
    parsePayload, shouldReclaim, staleMs: 0, ...retryOnce,
  };
  const owner = kind === "async" ? await acquireFileLock(target, options) : acquireFileLockSync(target, options);
  try {
    expect(finishPublisher).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(final, "utf8"))).toEqual({ owner: "waiter" });
    expect(await owner.verifyStillHeld()).toBe(true);
  } finally { await owner.release(); }
});

it.each(["async", "sync"] as const)("Root %s still rejects a foreign hardlink", async kind => {
  const { directory, target, final } = await paths();
  const foreign = path.join(directory, "foreign");
  fs.writeFileSync(foreign, '{"owner":"foreign"}');
  fs.linkSync(foreign, final);
  const options = { lockRoot: await root(directory), payload: () => ({}), retry: { retries: 0 } };
  let error: unknown;
  try {
    if (kind === "async") await acquireFileLock(target, options);
    else acquireFileLockSync(target, options);
  } catch (caught) { error = caught; }
  expect(error).toMatchObject({ code: kind === "async" ? "path-alias" : "hardlink" });
  expect(fs.readFileSync(final, "utf8")).toBe('{"owner":"foreign"}');
  expect(fs.statSync(foreign).nlink).toBe(2);
});

it("Root readers discard a linked publication but do not admit it as a held owner", async () => {
  const { directory, final } = await paths();
  const capability = await root(directory);
  const stage = publish(final, "publisher");
  expect(await openSidecarRoot(capability, "state.lock", "changed")).toBeNull();
  await expect(openSidecarRoot(capability, "state.lock")).rejects.toMatchObject({ code: "hardlink" });
  fs.unlinkSync(stage);
  const opened = await openSidecarRoot(capability, "state.lock", "changed");
  expect(opened).not.toBeNull();
  await opened?.handle.close();
});

it("Root sync release preserves a distinct successor during its publication interval", async () => {
  const { directory, target, final } = await paths();
  const owner = acquireFileLockSync(target, { lockRoot: await root(directory), payload: () => ({ owner: "original" }) });
  const stage = sidecarStagingPath(final), raw = '{"owner":"successor"}';
  fs.writeFileSync(stage, raw);
  const unlink = fs.unlinkSync;
  vi.spyOn(fs, "unlinkSync").mockImplementation(candidate => {
    unlink(candidate);
    if (candidate === final) fs.linkSync(stage, final);
  });
  expect(() => owner.release()).not.toThrow();
  expect(fs.readFileSync(final, "utf8")).toBe(raw);
  expect(fs.statSync(final).nlink).toBe(2);
});

it("requires current Root mutation authority before cleaning an abandoned publication link", async () => {
  const { directory, target, final } = await paths();
  const stage = publish(final, "abandoned");
  const failure = new Error("revoked cleanup authority");
  const capability = await root(directory, { assertBeforeMutation() { throw failure; } });
  vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("dead"), { code: "ESRCH" }); });
  await expect(acquireFileLock(target, { lockRoot: capability, payload: () => ({}) })).rejects.toBe(failure);
  expect(fs.statSync(final).nlink).toBe(2);
  expect(fs.readFileSync(stage, "utf8")).toBe('{"owner":"abandoned"}');
});

it("retries a publication that appears between the two Root create preflight checks", async () => {
  const { directory, target, final } = await paths();
  const capability = await root(directory), stage = sidecarStagingPath(final);
  fs.writeFileSync(stage, '{"owner":"publisher"}');
  const stat = fs.statSync;
  let published = false;
  vi.spyOn(fs, "statSync").mockImplementation((...args) => {
    if (args[0] === final && args[1]?.throwIfNoEntry === false && !published) {
      published = true;
      fs.linkSync(stage, final);
    }
    return Reflect.apply(stat, fs, args);
  });
  const finish = vi.spyOn(timing, "sleep").mockImplementation(async () => {
    fs.unlinkSync(stage);
    fs.unlinkSync(final);
  });
  const owner = await acquireFileLock(target, {
    lockRoot: capability, payload: () => ({ owner: "waiter" }),
    retry: { retries: 1, minTimeout: 0, maxTimeout: 0 }, timeoutMs: Infinity, staleMs: Infinity,
  });
  try {
    expect(published).toBe(true);
    expect(finish).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(final, "utf8"))).toEqual({ owner: "waiter" });
  } finally { await owner.release(); }
});

it.each(["async", "sync"] as const)("Root %s waits for a reclaim guard's complete publication", async kind => {
  const { directory, target, guard } = await paths();
  const stage = publish(guard, "reclaimer");
  const payload = vi.fn(() => ({ owner: "waiter" }));
  const finish = finishOnRetry(stage, guard, () => {
    expect(payload).not.toHaveBeenCalled();
  });
  const options = { lockRoot: await root(directory), payload, ...retryOnce };
  const owner = kind === "async" ? await acquireFileLock(target, options) : acquireFileLockSync(target, options);
  try {
    expect(finish).toHaveBeenCalledOnce();
    expect(await owner.verifyStillHeld()).toBe(true);
  } finally { await owner.release(); }
});

it("Root sync still rejects a foreign hardlinked reclaim guard", async () => {
  const { directory, target, guard } = await paths();
  const foreign = path.join(directory, "foreign");
  fs.writeFileSync(foreign, "foreign owner");
  fs.linkSync(foreign, guard);
  const lockRoot = await root(directory);
  expect(() => acquireFileLockSync(target, { lockRoot, payload: () => ({}) })).toThrow(expect.objectContaining({ code: "hardlink" }));
  expect(fs.readFileSync(foreign, "utf8")).toBe("foreign owner");
});

for (const mode of ["auto", "off"] as const) {
  it.each(["async", "sync"].flatMap(kind => [false, true].map(linked => ({ kind, linked }))))(
    `Root $kind protects denied abandoned stages (linked=$linked, native=${mode})`, async ({ kind, linked }) => {
      const { directory, target, final } = await paths(mode);
      const stage = sidecarStagingPath(final), bytes = '{"owner":"abandoned"}';
      fs.writeFileSync(stage, bytes);
      if (linked) fs.linkSync(stage, final);
      const capability = await root(directory, { denyMutations: { paths: [stage] } });
      vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("absent"), { code: "ESRCH" }); });
      const options = {
        lockRoot: capability, payload: () => ({ owner: "new" }),
        retry: { retries: 0 }, timeoutMs: 0,
      };
      const acquire = async () => kind === "async" ? await acquireFileLock(target, options) : acquireFileLockSync(target, options);
      await expect(acquire()).rejects.toMatchObject({ code: "denied-path" });
      expect(fs.readFileSync(stage, "utf8")).toBe(bytes);
      expect(fs.statSync(stage).nlink).toBe(linked ? 2 : 1);
      expect(fs.existsSync(final)).toBe(linked);
    },
  );
}
