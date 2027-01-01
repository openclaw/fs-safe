import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkDetachedGuestProof } from "../scripts/qualify-linux-guest.mjs";

const digest = "a".repeat(64);
const operations = ["read", "readdir", "mkdirp", "write", "create", "copy", "remove"];
const listing = JSON.stringify([{ name: "item", isDirectory: false, isFile: true }]);

function proof(advertised: string[], entries: string, installedDigest = digest, protocolVersion = 1) {
  return [JSON.stringify({ protocolVersion, operations: advertised }), entries, installedDigest].join("\0") + "\n";
}

describe("detached Linux guest qualification", () => {
  it("accepts the seven-operation contract independently of its commit history", () => {
    expect(checkDetachedGuestProof(proof([...operations, "rename"].reverse(), listing), digest, true))
      .toBe("qualified");
  });

  it("recognizes only known historical contracts when legacy qualification is allowed", () => {
    const historical = proof(operations.slice(0, -1), "");
    expect(checkDetachedGuestProof(historical, digest, true)).toBe("not-applicable");
    expect(() => checkDetachedGuestProof(historical, digest, false)).toThrow("missing guest operation: remove");
    expect(() => checkDetachedGuestProof(proof(["read", "mkdirp"], ""), digest, true))
      .toThrow("missing guest operation: readdir");
  });

  it("rejects missing proof, an invalid contract and a mismatched installed digest", () => {
    expect(() => checkDetachedGuestProof("", digest, true)).toThrow("malformed detached guest proof");
    expect(() => checkDetachedGuestProof(proof(operations, listing, digest, 2), digest, true)).toThrow();
    expect(() => checkDetachedGuestProof(proof(operations, "[]"), digest, true)).toThrow();
    expect(() => checkDetachedGuestProof(proof(["read"], "", "b".repeat(64)), digest, true))
      .toThrow("detached guest executable digest changed");
  });

  it("checks the event checkout and uploads only successful qualification", () => {
    const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
      .replace(/\r\n?/gu, "\n");
    const guest = workflow.slice(
      workflow.indexOf("      - name: Check out exact standalone guest candidate"),
      workflow.indexOf("  native-musl:"),
    );
    expect(guest).toContain("ref: ${{ github.event.pull_request.head.sha || github.sha }}");
    expect(guest).toContain("FS_SAFE_EXPECTED_SOURCE_COMMIT: ${{ github.event.pull_request.head.sha || github.sha }}");
    expect(guest).toContain("id: qualify_guest\n        working-directory: guest-source");
    expect(guest.match(/^        if: .*$/gmu)).toEqual(["        if: steps.qualify_guest.outputs.guest == 'qualified'"]);
    expect(guest).toContain("if-no-files-found: error");
  });
});
