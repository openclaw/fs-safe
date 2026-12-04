import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function assertAndroidElf(output) {
  if (!/^\s*Class:\s+ELF64\s*$/mu.test(output) || !/^\s*Machine:\s+AArch64\s*$/mu.test(output) ||
      !/^\s*Data:.*little endian\s*$/mu.test(output)) {
    throw new Error("Android binding must be an arm64 ELF library");
  }
  const loads = output.split(/\r?\n/u).filter(line => /^\s*LOAD\s/u.test(line));
  if (!loads.length) throw new Error("Android binding has no ELF load segments");
  for (const line of loads) {
    const fields = line.trim().split(/\s+/u);
    const offset = BigInt(fields[1]);
    const address = BigInt(fields[2]);
    const alignment = BigInt(fields.at(-1));
    if (alignment < 16384n || offset % 16384n !== address % 16384n) {
      throw new Error("Android binding must support 16 KiB page alignment");
    }
  }
  return loads.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , readelf, artifact] = process.argv;
  if (!readelf || !artifact || process.argv.length !== 4) throw new Error("usage: check-android-elf.mjs <llvm-readelf> <artifact>");
  const count = assertAndroidElf(execFileSync(readelf, ["--file-header", "--program-headers", "--wide", artifact], { encoding: "utf8" }));
  console.log(`Verified Android arm64 ELF: ${count} load segments support 16 KiB pages`);
}
