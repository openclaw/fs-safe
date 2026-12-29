import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const workflow = readFileSync(".github/workflows/clawsweeper-dispatch.yml", "utf8").replaceAll("\r\n", "\n");
const behaviorIt = process.platform === "win32" ? it.skip : it;
const fixtureTimeoutMs = 10_000;

function startFixture(
  scriptPath: string,
  env: NodeJS.ProcessEnv,
  armDeadline: (callback: () => void, ms: number) => NodeJS.Timeout = setTimeout,
) {
  const child = spawn("bash", [scriptPath], {
    cwd: process.cwd(), env, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  let closed = false;
  let stopping = false;
  let timedOut = false;
  let error: Error | undefined;
  let bytes = 0;
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const stop = () => {
    if (closed || stopping || child.pid === undefined) return;
    stopping = true;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (reason) {
      if ((reason as NodeJS.ErrnoException).code !== "ESRCH") error = reason as Error;
    }
  };
  const deadline = armDeadline(() => { timedOut = true; stop(); }, fixtureTimeoutMs);
  for (const name of ["stdout", "stderr"] as const) {
    child[name].on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 1_048_576) output[name].push(chunk);
      else { error ??= new Error("dispatch fixture output exceeded 1 MiB"); stop(); }
    });
  }
  child.on("error", (reason) => { error = reason; stop(); });
  // A descendant may hold the pipes after Bash exits; keep the deadline until close.
  const result = new Promise<{
    status: number | null; signal: NodeJS.Signals | null; timedOut: boolean;
    error?: Error; stdout: string; stderr: string;
  }>((resolve) => child.once("close", (status, signal) => {
    closed = true;
    clearTimeout(deadline);
    resolve({ status, signal, timedOut, error,
      stdout: Buffer.concat(output.stdout).toString("utf8"),
      stderr: Buffer.concat(output.stderr).toString("utf8"),
    });
  }));
  return { child, result, stop };
}

function workflowStep(workflow: string, name: string) {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = workflow.indexOf("\n      - name: ", start + 1);
  return workflow.slice(start, end === -1 ? undefined : end);
}

function stepRun(workflow: string, name: string) {
  const match = workflowStep(workflow, name).match(/\n        run: \|\r?\n([\s\S]*)$/u);
  expect(match).not.toBeNull();
  return (match?.[1] ?? "")
    .split(/\r?\n/u)
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n")
    .trimEnd();
}

function dispatchRun(workflow: string, prepare: string) {
  return [
    stepRun(workflow, prepare),
    `CLIENT_PAYLOAD="$(sed -n 's/^client_payload=//p' "$GITHUB_OUTPUT")"`,
    stepRun(workflow, "Dispatch ClawSweeper event"),
  ].join("\n");
}

async function executeExactReview(
  run: string, event: object, environment: Record<string, string>, expectedStatus = 0,
) {
  const directory = mkdtempSync(join(tmpdir(), "fs-safe-clawsweeper-dispatch-"));
  const eventPath = join(directory, "event.json");
  const capturePath = join(directory, "dispatch.json");
  const scriptPath = join(directory, "dispatch.sh");
  const curlPath = join(directory, "curl");

  try {
    // The extensionless curl stub uses require even when tmpdir() is under an ESM project.
    writeFileSync(join(directory, "package.json"), '{"type":"commonjs"}');
    writeFileSync(eventPath, JSON.stringify(event), "utf8");
    writeFileSync(scriptPath, `#!/usr/bin/env bash\nset -euo pipefail\n${run}\n`, "utf8");
    writeFileSync(
      curlPath,
      [
        "#!/usr/bin/env node",
        'const assert = require("node:assert/strict");',
        'const fs = require("node:fs");',
        "const args = process.argv.slice(2);",
        "const value = (flag) => args[args.indexOf(flag) + 1];",
        'if (args.at(-1) === process.env.ACTIONS_ID_TOKEN_REQUEST_URL) {',
        '  assert.ok(args.includes("--get"));',
        '  assert.equal(value("--header"), "Authorization: bearer proof-request-token");',
        '  assert.equal(value("--data-urlencode"), "audience=" + process.env.TARGET_DISPATCH_URL);',
        '  process.stdout.write(JSON.stringify({ value: "proof-oidc-token" }));',
        "} else {",
        '  assert.equal(args.at(-1), process.env.TARGET_DISPATCH_URL);',
        '  assert.equal(value("--request"), "POST");',
        '  assert.equal(value("--header"), "authorization: Bearer proof-oidc-token");',
        '  fs.writeFileSync(process.env.DISPATCH_CAPTURE, value("--data"));',
        '  fs.writeFileSync(value("--output"), process.env.PROOF_HTTP_BODY || JSON.stringify({ ok: true, queued: true }));',
        '  process.stdout.write(process.env.PROOF_HTTP_STATUS || "202");',
        "}",
      ].join("\n"),
      "utf8",
    );
    chmodSync(scriptPath, 0o755);
    chmodSync(curlPath, 0o755);

    const result = await startFixture(scriptPath, {
      ...process.env,
      ...environment,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.invalid/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "proof-request-token",
      DISPATCH_CAPTURE: capturePath,
      TARGET_DISPATCH_URL: "https://queue.example.invalid/github/target-dispatch",
      RUNNER_TEMP: directory,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: join(directory, "output"),
      PATH: `${directory}:${process.env.PATH ?? ""}`,
      SUPERSEDES_IN_PROGRESS: "false",
    }).result;
    expect(result.timedOut, `dispatch fixture timed out after ${fixtureTimeoutMs}ms (${result.status}/${result.signal}): ${result.stdout}\n${result.stderr}`).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(expectedStatus);
    return {
      payload: JSON.parse(readFileSync(capturePath, "utf8")) as Record<string, unknown>,
      stdout: result.stdout,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("ClawSweeper dispatch workflow", () => {
  it("carries trusted branch authority and canonical PR ingress identity", () => {
    const exactReview = workflowStep(workflow, "Prepare exact ClawSweeper review");

    expect(exactReview).toContain(
      "if: ${{ steps.trust.outputs.allowed == 'true' && github.event_name != 'issue_comment' }}",
    );
    expect(exactReview).toContain(
      "TARGET_BRANCH: ${{ github.event.repository.default_branch }}",
    );
    expect(exactReview).toContain('--arg target_branch "$TARGET_BRANCH"');
    expect(exactReview).toContain("target_branch:$target_branch");
    expect(exactReview).toContain('process.env.ITEM_KIND !== "pull_request"');
    expect(exactReview).toContain('/^[0-9a-f]{40}$/.test(headSha)');
    expect(exactReview).toContain("version: 1");
    expect(exactReview).toContain(
      'target_repo: String(process.env.TARGET_REPO || "").toLowerCase()',
    );
    expect(exactReview).toContain("item_number: Number(process.env.ITEM_NUMBER)");
    expect(exactReview).toContain('action: String(process.env.SOURCE_ACTION || "")');
    expect(exactReview).toContain("head_sha: headSha");
    expect(exactReview).toContain("updated_at: updatedAt");
    expect(exactReview).toContain(
      'body: typeof pullRequest.body === "string" ? pullRequest.body : ""',
    );
    expect(exactReview).toContain('label: String(event.label?.name || "")');
    expect(exactReview).toContain('result.ingress_route = "target_dispatcher"');
    expect(exactReview).toContain("result.ingress_fingerprint = crypto");
    expect(exactReview).toContain(" + $source_identity");
    expect(workflow).not.toContain("CLAWSWEEPER_APP_PRIVATE_KEY");
    expect(workflow).not.toContain("create-github-app-token");
    expect(workflow).toContain("id-token: write");
    expect(workflow).toContain("github.repository == 'openclaw/fs-safe' && github.event.repository.visibility == 'public'");
    expect(workflow).toContain("clawsweeper-proof-nudge");
    expect(workflow.match(/audience=\$TARGET_DISPATCH_URL/gu)).toHaveLength(1);
    expect(workflow).toContain("steps.trust.outputs.allowed == 'true' &&\n            github.event_name == 'issue_comment'");
    expect(exactReview).not.toContain('target_branch || "main"');
  });

  it("keeps direct intake for pull requests targeting any base branch", () => {
    const admission = workflow.match(/^    if: \$\{\{ (.+) \}\}$/mu)?.[1];
    expect(admission).toBeDefined();
    const allows = (eventName: string, base: string) => runInNewContext(admission!, {
      github: {
        repository: "openclaw/fs-safe", event_name: eventName, actor: "maintainer",
        event: {
          action: "edited", repository: { visibility: "public", default_branch: "trunk" },
          pull_request: { base: { ref: base } },
        },
      },
      endsWith: (value: string, suffix: string) => value.endsWith(suffix),
    });
    expect(allows("pull_request_target", "trunk")).toBe(true);
    expect(allows("pull_request_target", "feature")).toBe(true);
    expect(allows("pull_request_target", "Trunk")).toBe(true);
    expect(allows("issues", "")).toBe(true);
    expect(allows("issue_comment", "")).toBe(true);
  });

  it("keeps rejected issue edits from cancelling admitted label dispatches", () => {
    const group = workflow.match(/^  group: (.+)$/mu)?.[1];
    expect(group).toBeDefined();
    const groupFor = (action: string, actor: string) => group!.replace(/\$\{\{(.+?)\}\}/gu, (_, expression: string) =>
      String(runInNewContext(expression, {
        github: {
          repository: "openclaw/fs-safe", event_name: "issues", actor, run_id: 123,
          event: { action, issue: { number: 445, author_association: "NONE" }, comment: {}, pull_request: {} },
        },
        endsWith: (value: string, suffix: string) => value.endsWith(suffix),
      })),
    );
    const labels = groupFor("labeled", "maintainer");
    expect(groupFor("unlabeled", "maintainer")).toBe(labels);
    expect(groupFor("edited", "contributor")).not.toBe(labels);
    expect(groupFor("labeled", "clawsweeper[bot]")).not.toBe(labels);
  });

  behaviorIt("serializes PR identity and leaves issue dispatches unpaired", async () => {
    const run = dispatchRun(workflow, "Prepare exact ClawSweeper review");
    const pullRequest = {
      head: { sha: "B".repeat(40) },
      base: { ref: "feature", sha: "C".repeat(40) },
      updated_at: "2026-08-10T22:00:00Z",
      body: "proof body",
    };
    const { payload: prPayload } = await executeExactReview(
      run,
      { pull_request: pullRequest, label: { name: "proof: sufficient" } },
      {
        TARGET_REPO: "openclaw/fs-safe",
        TARGET_BRANCH: "stable",
        ITEM_NUMBER: "445",
        ITEM_KIND: "pull_request",
        SOURCE_EVENT: "pull_request_target",
        SOURCE_ACTION: "synchronize",
      },
    );
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          version: 1,
          target_repo: "openclaw/fs-safe",
          item_number: 445,
          action: "synchronize",
          head_sha: "b".repeat(40),
          updated_at: pullRequest.updated_at,
          body: pullRequest.body,
          label: "proof: sufficient",
        }),
      )
      .digest("hex");
    expect(prPayload).toEqual({
      target_repo: "openclaw/fs-safe",
      target_branch: "stable",
      item_number: 445,
      item_kind: "pull_request",
      source_event: "pull_request_target",
      source_action: "synchronize",
      supersedes_in_progress: false,
      ingress_route: "target_dispatcher",
      ingress_fingerprint: fingerprint,
      queue_claim: {
        source_head_sha: "b".repeat(40),
        source_base_sha: "c".repeat(40),
        source_updated_at: pullRequest.updated_at,
      },
    });

    const { payload: issuePayload } = await executeExactReview(
      run,
      { issue: { number: 446 } },
      {
        TARGET_REPO: "openclaw/fs-safe",
        TARGET_BRANCH: "stable",
        ITEM_NUMBER: "446",
        ITEM_KIND: "issue",
        SOURCE_EVENT: "issues",
        SOURCE_ACTION: "opened",
      },
    );
    expect(issuePayload).toEqual({
      target_repo: "openclaw/fs-safe",
      target_branch: "stable",
      item_number: 446,
      item_kind: "issue",
      source_event: "issues",
      source_action: "opened",
      supersedes_in_progress: false,
      queue_claim: {},
    });
  }, 2 * fixtureTimeoutMs + 1_000);

  behaviorIt("dispatches comments and rejects authentication, routing and transient failures", async () => {
    const run = dispatchRun(workflow, "Prepare ClawSweeper comment");
    const environment = {
      TARGET_REPO: "openclaw/fs-safe", ITEM_NUMBER: "446", COMMENT_ID: "773", SOURCE_ACTION: "created",
    };
    const { payload, stdout } = await executeExactReview(run, {}, environment);
    expect(stdout).toContain('"queued":true');
    expect(payload).toEqual({
      target_repo: "openclaw/fs-safe", item_number: 446, comment_id: 773,
      source_event: "issue_comment", source_action: "created",
    });
    const declined = await executeExactReview(run, {}, {
      ...environment, PROOF_HTTP_BODY: JSON.stringify({ ok: true, accepted: false, reason: "requester_not_authorized" }),
    });
    expect(declined.stdout).toContain("ClawSweeper intake declined");
    expect(declined.stdout).toContain("requester_not_authorized");
    expect(declined.stdout).not.toContain("Queued ClawSweeper");
    const unsupported = await executeExactReview(run, {}, {
      ...environment, PROOF_HTTP_STATUS: "422", PROOF_HTTP_BODY: JSON.stringify({ error: "private_target_unsupported" }),
    }, 1);
    expect(unsupported.stdout).toContain("hosted registry eligibility");
    await executeExactReview(run, {}, { ...environment, PROOF_HTTP_BODY: "<html>unavailable</html>" }, 1);
    for (const [httpStatus, error, expectedStatus] of [
      ["401", "unauthorized", 1],
      ["404", "not_found", 1],
      ["422", "invalid_payload", 1],
      ["429", "rate_limited", 1],
      ["503", "unavailable", 1],
    ] as const) {
      await executeExactReview(run, {}, {
        ...environment, PROOF_HTTP_STATUS: httpStatus, PROOF_HTTP_BODY: JSON.stringify({ error }),
      }, expectedStatus);
    }
  }, 9 * fixtureTimeoutMs + 1_000);

  behaviorIt("kills descendants holding pipes after the shell exits and reports a timeout", async () => {
    const directory = mkdtempSync(join(tmpdir(), "fs-safe-dispatch-watchdog-"));
    const scriptPath = join(directory, "hang.sh");
    writeFileSync(scriptPath, '\"$FIXTURE_NODE\" -e \'process.on("SIGTERM", () => {}); console.log("READY"); setInterval(() => {}, 1000)\' &\n');
    let expire = () => {};
    const armDeadline = vi.fn((callback: () => void, ms: number) => {
      expire = callback;
      return setTimeout(callback, ms);
    });
    const fixture = startFixture(scriptPath, { ...process.env, FIXTURE_NODE: process.execPath }, armDeadline);
    try {
      await Promise.race([
        Promise.all([once(fixture.child, "exit"), once(fixture.child.stdout, "data")]),
        fixture.result.then(() => { throw new Error("fixture closed before readiness"); }),
      ]);
      expect(fixture.child.exitCode).toBe(0);
      expect(armDeadline).toHaveBeenCalledWith(expect.any(Function), fixtureTimeoutMs);
      expire();
      const result = await fixture.result;
      expect(result.timedOut).toBe(true);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("READY");
      expect(result.error).toBeUndefined();
    } finally {
      fixture.stop();
      await fixture.result;
      rmSync(directory, { recursive: true, force: true });
    }
  }, fixtureTimeoutMs + 1_000);

  behaviorIt("bounds fixture output and reaps an overflowing child", async () => {
    const directory = mkdtempSync(join(tmpdir(), "fs-safe-dispatch-output-"));
    const scriptPath = join(directory, "overflow.sh");
    writeFileSync(scriptPath, '\"$FIXTURE_NODE\" -e \'process.stdout.write("x".repeat(2 * 1024 * 1024)); setInterval(() => {}, 1000)\'\n');
    const fixture = startFixture(scriptPath, { ...process.env, FIXTURE_NODE: process.execPath });
    try {
      const result = await fixture.result;
      expect(result.error?.message).toBe("dispatch fixture output exceeded 1 MiB");
      expect(result.timedOut).toBe(false);
      expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(1_048_576);
    } finally {
      fixture.stop();
      await fixture.result;
      rmSync(directory, { recursive: true, force: true });
    }
  }, fixtureTimeoutMs + 1_000);
});
