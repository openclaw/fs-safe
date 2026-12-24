import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { finishBenchmarkInvocation } from "./runner-cleanup.mjs";

export function hash(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export async function loadBuild(directory, mode, modules) {
  const api = {};
  for (const sub of modules) {
    Object.assign(api, await import(pathToFileURL(path.join(directory, `${sub}.js`))));
  }
  api.configureFsSafeNative({ mode });
  const { getNativeBinding } = await import(pathToFileURL(path.join(directory, "native.js")));
  const binding = getNativeBinding();
  assert(mode !== "require" || binding, "Native require must load a binding");
  const addon = binding && Object.values(createRequire(import.meta.url).cache)
    .find(m => m?.filename.endsWith(".node") && m.exports === binding);
  assert(!binding || addon, "Cannot identify loaded native artifact");
  const files = fs.readdirSync(directory).filter(name => /\.(js|wasm)$/u.test(name)).sort();
  const distSha256 = createHash("sha256")
    .update(files.map(name => name + hash(path.join(directory, name))).join("\n")).digest("hex");
  return { api, distSha256, nativeLoaded: Boolean(binding), nativeSha256: addon ? hash(addon.filename) : null };
}

export async function measure(row, args, roles, observeResources = false) {
  async function once(role, observe = false, trace = false) {
    const implementation = role === "rawControl" ? "raw" : role === "safeControl" ? "safe" : role;
    const input = await row.before?.(implementation);
    let output;
    let elapsed;
    const errors = [];
    const resources = {};
    const hook = observe ? createHook({ init(_, type) { resources[type] = (resources[type] ?? 0) + 1; } }) : undefined;
    try {
      if (trace) fs.writeSync(2, `TRACE_START ${row.operation} ${implementation}\n`);
      hook?.enable();
      const start = process.hrtime.bigint();
      try {
        // Keep each build at a separate call site.
        if (implementation === "raw") output = row.sync ? row.raw(input) : await row.raw(input);
        else output = row.sync ? row.safe(input) : await row.safe(input);
      } finally {
        elapsed = Number(process.hrtime.bigint() - start);
        hook?.disable();
      }
      if (trace) fs.writeSync(2, `TRACE_END ${row.operation} ${implementation}\n`);
      row.verify(output, implementation, input);
    } catch (error) {
      errors.push(error);
    }
    await finishBenchmarkInvocation(errors, () => row.after?.(output, implementation, input),
      `${row.operation} invocation/cleanup failed`);
    return { elapsed, resources };
  }

  if (args["trace-only"]) {
    for (const trace of [false, true]) {
      for (const role of ["raw", "safe"]) await once(role, false, trace);
    }
    return;
  }
  const iterations = Math.min(row.iterations ?? args.iterations, args.iterations);
  for (const role of roles) {
    for (let i = 0; i < Math.max(1, args.warmup); i++) await once(role);
  }
  const samples = Object.fromEntries(roles.map(role => [role, []]));
  for (let block = 0; block < args.samples; block++) {
    for (const role of block % 2 ? [...roles].reverse() : roles) {
      let elapsed = 0;
      for (let i = 0; i < iterations; i++) elapsed += (await once(role)).elapsed;
      samples[role].push(elapsed / iterations);
    }
  }
  const resources = {};
  if (observeResources) {
    for (const role of ["raw", "safe"]) resources[role] = (await once(role, true)).resources;
  }
  return { iterations, samples, resources };
}
