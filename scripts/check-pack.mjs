import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveNpmCli } from "./npm-cli.mjs";
import { normalizePackResult } from "./npm-pack-result.mjs";
import { validateArchiveWasm } from "./archive-wasm-build-tools.mjs";
import { WINDOWS_COMMAND_ASSETS } from "./windows-command-assets.mjs";
import { verifyWindowsHelper } from "./windows-runtime.mjs";
import { assertPackedRuntimeFiles } from "./packed-runtime-files.mjs";
import {
  assertPublicApi,
  inspectPublicApi,
  writePublicApiManifest,
} from "./public-api-surface.mjs";

const { values } = parseArgs({ options: {
  "guest-cross-device": { type: "boolean" },
  "update-public-api": { type: "boolean" },
  "candidate-compiler": { type: "string" },
} });
const workdir = mkdtempSync(join(tmpdir(), "fs-safe-pack-"));
const npmCommand = resolveNpmCli();
const npmEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.toLowerCase().startsWith("npm_config_")),
);

/**
 * @param {string[]} args
 * @param {import("node:child_process").ExecFileSyncOptionsWithStringEncoding} options
 * @returns {string}
 */
function runNpm(args, options) {
  return execFileSync(process.execPath, [npmCommand, ...args], {
    ...options,
    env: npmEnv,
  });
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function collectExportTargets(value) {
  if (typeof value === "string") {
    return value.startsWith("./") ? [value.slice(2)] : [];
  }
  if (!value || typeof value !== "object") {
    return [];
  }
  return Object.values(value).flatMap(collectExportTargets);
}

// OpenClaw's sealed worker transforms these expressions by exact path and text.
function checkWorkerTransforms(paths, installed) {
  const sources = [...paths].filter(file => file.startsWith("dist/") && file.endsWith(".js"))
    .map(file => [file, readFileSync(join(installed, file), "utf8")]);
  for (const [owner, expression] of [
    ["dist/native.js", 'getModuleRequire()("../package.json")'],
    ["dist/native.js", "runNativeInitialization(() => getModuleRequire()(nativePackageForTarget(target)))"],
    ["dist/watch-io.js", 'new URL("./watch-io-worker.js", import.meta.url)'],
    ["dist/windows-security-command.js", "./owner-dacl-batch-worker.js"],
  ]) {
    const matches = sources.flatMap(([file, code]) => code.split(expression).slice(1).map(() => file));
    assert.deepEqual(matches, [owner], `worker transform must match once in ${owner}: ${expression}`);
  }
  const launchers = sources.filter(([, code]) => code.includes("node:child_process")).map(([file]) => file);
  assert.deepEqual(launchers.sort(), ["dist/permission-exec.js", "dist/windows-security-command.js"]);
}

try {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const output = runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", workdir], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  const { filename, files } = normalizePackResult(JSON.parse(output), pkg.name);
  const paths = new Set(files.map((file) => file.path));
  const expected = new Set([
    "CHANGELOG.md",
    "dist/archive-parser.wasm",
    "dist/watch-io-worker.js",
    "dist/owner-dacl-batch-worker.js",
    ...WINDOWS_COMMAND_ASSETS.map((name) => `dist/${name}`),
    "docs/assets/readme-banner.jpg",
    "LICENSE",
    "README.md",
    "SECURITY.md",
    "package.json",
    ...collectExportTargets(pkg.exports),
  ]);
  const missing = [...expected].filter((path) => !paths.has(path)).toSorted();
  if (missing.length > 0) {
    throw new Error(`packed package is missing: ${missing.join(", ")}`);
  }
  if ([...paths].some(path => /\.(?:node|dll|exe)$/iu.test(path) && path !== "dist/windows-security-helper.exe")) {
    throw new Error("unrecognized shipped Windows binary requires an explicit runtime policy");
  }

  // Declaration maps target src/, which the published package intentionally excludes.
  const forbidden = [...paths].filter((path) =>
    /^(?:\.agents|\.github|scripts|src|test)\//.test(path) || path.endsWith(".d.ts.map"),
  );
  if (forbidden.length > 0) {
    throw new Error(`packed package contains repository-only files: ${forbidden.join(", ")}`);
  }
  if (pkg.name !== "@openclaw/fs-safe") {
    throw new Error(`unexpected package name: ${pkg.name}`);
  }

  const archive = join(workdir, filename);
  await assertPackedRuntimeFiles(archive);
  writeFileSync(join(workdir, "package.json"), '{"private":true,"type":"module"}\n');
  runNpm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", archive], {
    cwd: workdir,
    encoding: "utf8",
    stdio: "pipe",
  });
  const installedPackage = join(workdir, "node_modules", "@openclaw", "fs-safe");
  checkWorkerTransforms(paths, installedPackage);
  validateArchiveWasm(readFileSync(join(installedPackage, "dist", "archive-parser.wasm")));
  for (const name of WINDOWS_COMMAND_ASSETS) {
    const installed = join(installedPackage, "dist", name);
    verifyWindowsHelper(readFileSync(installed));
    if (!readFileSync(installed).equals(readFileSync(new URL(`../src/${name}`, import.meta.url)))) {
      throw new Error(`packaged Windows command asset differs from its source: ${name}`);
    }
  }

  const smoke = "entry-state-package-smoke.mjs";
  copyFileSync(join(import.meta.dirname, smoke), join(workdir, smoke));
  execFileSync(process.execPath, [smoke], {
    cwd: workdir, stdio: "inherit", env: { ...npmEnv, NODE_ENV: "test", FS_SAFE_NATIVE_MODE: "auto" },
  });
  const guestSmokeArgs = [join(import.meta.dirname, "guest-package-smoke.mjs"), workdir];
  if (values["guest-cross-device"]) guestSmokeArgs.push("--cross-device");
  execFileSync(process.execPath, guestSmokeArgs, {
    cwd: workdir,
    stdio: "inherit",
  });
  execFileSync(
    process.execPath,
    [join(import.meta.dirname, "directory-receipt-package-smoke.mjs"), workdir],
    { cwd: workdir, stdio: "inherit" },
  );
  const consumerArgs = [join(import.meta.dirname, "installed-consumer-check.mjs"), workdir];
  if (values["candidate-compiler"]) consumerArgs.push(resolve(values["candidate-compiler"]));
  execFileSync(process.execPath, consumerArgs, { cwd: workdir, stdio: "inherit" });
  execFileSync(process.execPath, [join(import.meta.dirname, "focused-imports-package-smoke.mjs"), workdir], {
    cwd: workdir, stdio: "inherit",
  });
  const publicApi = inspectPublicApi({
    packageName: pkg.name,
    packageSubpaths: Object.keys(pkg.exports),
    workdir,
  });
  if (values["update-public-api"]) {
    writePublicApiManifest(publicApi);
  } else {
    assertPublicApi(publicApi);
  }
} finally {
  rmSync(workdir, { force: true, recursive: true });
}
