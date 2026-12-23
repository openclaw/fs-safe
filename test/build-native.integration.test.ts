import { execFileSync } from "node:child_process";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";

test.runIf(process.platform === "win32")("resolves real Cargo member-local flags from the native working directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "fs-safe-cargo-member-"));
  try {
    const scripts = join(root, "scripts");
    const native = join(root, "native");
    mkdirSync(scripts);
    mkdirSync(join(root, ".cargo"));
    mkdirSync(join(native, ".cargo"), { recursive: true });
    for (const file of ["build-native.mjs", "native-targets.mjs", "windows-runtime.mjs"]) {
      copyFileSync(new URL(`../scripts/${file}`, import.meta.url), join(scripts, file));
    }
    cpSync(new URL("../scripts/cargo-rustflags", import.meta.url), join(scripts, "cargo-rustflags"), { recursive: true });
    writeFileSync(join(root, ".cargo", "config.toml"), '[build]\nrustflags = ["--cfg", "fs_safe_root_flags"]\n');
    writeFileSync(join(native, ".cargo", "config.toml"), '[build]\nrustflags = ["--cfg", "fs_safe_member_flags"]\n');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !["RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_BUILD_RUSTFLAGS", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER"]
        .includes(key.toUpperCase()) && !/^CARGO_TARGET_.*_RUSTFLAGS$/u.test(key.toUpperCase())));
    env.CARGO_HOME = join(root, "cargo-home");
    // The isolated fixture is outside the source checkout's directory-scoped rustup override.
    if (!Object.keys(env).some((key) => key.toUpperCase() === "RUSTUP_TOOLCHAIN")) {
      const cwd = fileURLToPath(new URL("../native/", import.meta.url));
      const sysroot = execFileSync("rustc", ["--print", "sysroot"], { cwd, env, encoding: "utf8" }).trim();
      if (!isAbsolute(sysroot)) throw new Error("Rust compiler did not report an absolute sysroot");
      env.RUSTUP_TOOLCHAIN = sysroot;
    }
    const host = execFileSync("rustc", ["-vV"], { cwd: native, env, encoding: "utf8" })
      .match(/^host: (\S+)$/mu)?.[1];
    if (!host) throw new Error("Rust compiler did not report its host target");
    console.info(`Cargo member-local flags fixture uses Rust host ${host}`);
    const { windowsNativeBuildEnv } = await import(pathToFileURL(join(scripts, "build-native.mjs")).href);
    const flags = windowsNativeBuildEnv(host, env).CARGO_ENCODED_RUSTFLAGS.split("\x1f");
    expect(flags).toContain("fs_safe_root_flags");
    expect(flags).toContain("fs_safe_member_flags");
  } finally { rmSync(root, { recursive: true, force: true }); }
  // Cargo compiles a helper crate here; a loaded Windows runner has taken 36 s.
}, 120_000);
