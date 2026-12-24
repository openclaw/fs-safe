import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { parse } from "acorn";
import { rolldown } from "rolldown";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const entries = Object.values(pkg.exports).flatMap(target =>
  target.default ? [basename(target.default, ".js")] : []);
const workers = ["watch-io-worker", "owner-dacl-batch-worker"];
const privateEntries = ["native", "native-config", "watch-io", "permission-exec", "windows-security-command"];
const input = Object.fromEntries([...entries, ...workers, ...privateEntries].map(name => [name, `dist/esm/${name}.js`]));
input.internal = "scripts/built-internals.mjs";

// Probes observe or fingerprint the implementation itself, including V8's script URL.
const observed = ["root-impl.js", "file-hash.js", "realpath.js", "path-prefix.js",
  "temp-target.js", "sidecar-lock-retained.js", "secure-file-windows.js"];

function group(...roots) {
  return { name: roots[0], test: id => roots.includes(basename(id, ".js")) };
}

// Each group claims its static dependencies. Keep config independent of native initialization
// and partition focused APIs before coalescing the remaining small shared chunks.
const groups = [
  group("errors"), group("native-config", "lock-config"), group("config"), group("file-identity"),
  group("native", "test-hooks", "create-owned-file"), group("realpath"), group("path"),
  group("regular-file"), group("permission-exec"), group("directory-guard", "root-path"),
  group("permissions-public"), group("secure-file-windows"),
  group("root-directory-list", "root-handle-context", "mutation-authority", "pinned-operation"),
  group("copy"), group("temp-cleanup", "root-file", "directory-mode-node"),
  group("durability"), group("file-io"),
  { name: "shared", entriesAware: true, entriesAwareMergeThreshold: 8192, minShareCount: 2 },
];

// Rolldown otherwise drops ordinary comments. Only mark tokens, never strings or templates.
function preserveComments(code, id) {
  if (id.startsWith("\0")) return;
  const comments = [];
  parse(code, { ecmaVersion: "latest", sourceType: "module", onComment: comments });
  let result = "", offset = 0;
  for (const { start, end, type, value } of comments) {
    if (type !== "Line" || value.startsWith("!")) continue;
    result += code.slice(offset, start) + `/**${value.replaceAll("*/", "* /")} */`;
    offset = end;
  }
  return result + code.slice(offset);
}

const bundle = await rolldown({
  input,
  platform: "node",
  external: ["jszip"],
  preserveEntrySignatures: "strict",
  plugins: [{ name: "preserve-comments", transform: preserveComments }],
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
