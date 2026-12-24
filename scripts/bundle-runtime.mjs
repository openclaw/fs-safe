import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { rolldown } from "rolldown";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const entries = Object.values(pkg.exports).flatMap(target =>
  target.default ? [basename(target.default, ".js")] : []);
const workers = ["watch-io-worker", "owner-dacl-batch-worker"];
const input = Object.fromEntries([...entries, ...workers, "native-config"].map(name => [name, `dist/esm/${name}.js`]));
input.internal = "scripts/built-internals.mjs";

// OpenClaw rewrites the first four files. Probes identify other implementations by URL.
const observed = [
  "native.js", "watch-io.js", "permission-exec.js", "windows-security-command.js",
  "root-impl.js", "realpath.js", "path-prefix.js",
  "temp-target.js", "sidecar-lock-retained.js", "secure-file-windows.js",
];

function group(...roots) {
  return { name: roots[0], test: id => roots.includes(basename(id, ".js")) };
}

// Earlier groups claim dependencies first. The three small entry points must not
// capture native initialization, and the two process launchers need distinct URLs.
const groups = [
  group("errors"), group("config"), group("file-identity"),
  group("native", "test-hooks", "create-owned-file"),
  group("realpath"), group("regular-file"),
  group("permission-exec"), group("windows-security-command"), group("secure-file-windows"),
  group("root-directory-list", "root-handle-context", "mutation-authority", "pinned-operation"),
  group("file-io"),
];

const bundle = await rolldown({
  input,
  platform: "node",
  external: ["jszip"],
  preserveEntrySignatures: "strict",
});
try {
  const { output } = await bundle.write({
    dir: "dist",
    format: "es",
    minify: false,
    minifyInternalExports: false,
    comments: true,
    codeSplitting: { groups },
    chunkFileNames({ moduleIds }) {
      const modules = moduleIds.map(id => basename(id));
      return observed.find(file => modules.includes(file)) ?? "chunk-[hash].js";
    },
  });
  const owners = new Map();
  for (const chunk of output) {
    for (const id of chunk.moduleIds) {
      assert(!owners.has(id), `${id} duplicated in ${owners.get(id)} and ${chunk.fileName}`);
      owners.set(id, chunk.fileName);
    }
  }
  for (const file of observed) {
    assert(output.some(chunk => chunk.fileName === file && chunk.moduleIds.some(id => basename(id) === file)),
      `missing observed implementation: ${file}`);
  }
} finally {
  await bundle.close();
  rmSync("dist/esm", { recursive: true });
}
