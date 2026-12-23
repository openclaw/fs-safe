import fs from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { tarFixture } from "./helpers/archive-fuzz.js";
import { extractArchive } from "../src/archive.js";
import { archiveBackends } from "./helpers/archive-backends.js";
import { writeArchive } from "./helpers/archive-input.js";
import { useTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useTempDirs();
const { backends, useBackend, resetBackend } = archiveBackends("optional");
afterEach(resetBackend);

describe.each(backends)("%s portable archive collisions", (backend) => {
  it.each([
    ["case", "Payload.txt", "payload.txt"],
    ["Unicode normalization", "caf\u00e9.txt", "cafe\u0301.txt"],
  ])("rejects %s-equivalent TAR output names", async (_label, firstName, secondName) => {
    useBackend(backend);
    const root = await tempRoot("fs-safe-archive-portable-tar-");
    const input = await writeArchive(root, "payload.tar", tarFixture([
      { path: firstName, body: "first" },
      { path: secondName, body: "second" },
    ]));

    await expect(
      extractArchive({ ...input, kind: "tar", timeoutMs: 15_000 }),
    ).rejects.toMatchObject({ name: "ArchiveSecurityError", code: "entry-path" });
    await expect(fs.readdir(input.destDir)).resolves.toEqual([]);
  });
});
