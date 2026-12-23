// Node's runtime lazily probes the TSC frequency and the online CPU list on any
// thread, whenever that thread first needs them. These exact read-only sysfs
// accesses are unrelated to the fixture tree. Keep all other I/O in the budget.
export function isRuntimeCpuProbe(line) {
  return /^\d+\s+openat\(AT_FDCWD(?:<[^>\n]*>)?, "\/sys\/devices\/system\/cpu\/(?:cpu0\/tsc_freq_khz|online)", O_RDONLY\|O_CLOEXEC(?:\)| <unfinished \.\.\.>$)/.test(line) ||
    /^\d+\s+(?:read|close)\(\d+<\/sys\/devices\/system\/cpu\/online>[,) ]/.test(line);
}

export function canonicalizeBudgetSyscalls(counts, arch) {
  const aliases = arch === "arm64" ? { readlinkat: "readlink", mkdirat: "mkdir" } : {};
  const canonical = {};
  for (const [name, count] of Object.entries(counts)) {
    const key = aliases[name] ?? name;
    canonical[key] = (canonical[key] ?? 0) + count;
  }
  return canonical;
}
