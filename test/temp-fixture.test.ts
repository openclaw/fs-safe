import fs from "node:fs/promises";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { makeTempLayout } from "./helpers/security.js";
import { useTempDirs } from "./helpers/vitest.js";

describe("temp directory fixture", () => {
  const { tempRoot } = useTempDirs();
  let createdDirectory = "";

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await expect(fs.lstat(createdDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cleans up after local mock restoration", async () => {
    createdDirectory = await tempRoot("fs-safe-temp-fixture-order-");
    const rm = vi.spyOn(fs, "rm").mockRejectedValue(new Error("mocked rm must be restored first"));

    expect(rm).not.toHaveBeenCalled();
  });
});

it("tracks the root for cleanup if the outside directory cannot be created", async () => {
  const directories: string[] = [];
  const failure = new Error("outside directory unavailable");
  using create = vi.spyOn(fs, "mkdtemp").mockResolvedValueOnce("first-root").mockRejectedValueOnce(failure);

  await expect(makeTempLayout("fixture", directories)).rejects.toBe(failure);
  expect(directories).toEqual(["first-root"]);
});
