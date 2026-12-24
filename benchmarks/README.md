# Filesystem benchmarks

Build each checkout with `pnpm install --frozen-lockfile`, `pnpm build` and
`pnpm native:build`. Skip the last step for `--mode off`. Use an idle machine
and the same filesystem for both builds.

## Node baseline comparison

```sh
pnpm benchmark:node --json samples.json --markdown summary.md
pnpm benchmark:node --filter copyIn --compare-dist ../base/dist --samples 6
```

The first command compares public operations with plain Node in separate
native-off and native-required processes. Node uses trusted paths and does
less work. Read each row's caveat before interpreting the difference. Use
`--temp-root` to select real storage for durable writes. On Linux, `--syscalls`
runs a separate instrumented pass with strace.

The second command measures two fs-safe builds. Keep each `dist` beside its
own dependencies and native package. The current build is the candidate
(override with `--dist`). Each block times both builds and repeats each as
an A/A control. The next block reverses order. The table shows median
nanoseconds per operation. A ratio of 0.80 means the candidate took 20%
less time. If identical calls vary by that much too, repeat the comparison.
JSON retains all samples, actual iterations, host details and artifact hashes.

For Linux, macOS and Windows, dispatch **benchmarks** in Actions with a full
baseline commit SHA in `compare_ref`. The selected workflow revision supplies
the harness and, unless you set `candidate_ref` to another full SHA, the
candidate. Use trusted revisions only. Pick a platform, native mode and
optional operation substring. Read the job summary or download the results
for the two revisions, table and samples.

## Focused workloads

- `pnpm benchmark:methods --mode off --iterations 1 --samples 1 --warmup 0`
  runs CI's checked Root reads and writes, lock acquisition and release,
  1,000-file walks, tree copies and 100-file TAR, gzip and ZIP extractions.
  Use `--compare-dist ../base/dist --samples 6 --json methods.json` to alternate
  two builds and record microseconds per call. Filter with `--filter extractArchive/`
  or try `--filter copyTree/ --copy-shape nested --copy-files 1000 --copy-concurrency 1,4`.
- `node benchmarks/clone.mjs SOURCE DESTINATION_PARENT 3 auto` compares worker
  counts on your own immutable tree. It keeps the copies for inspection.
- `node benchmarks/plugin-source-capture.mjs ../base/dist/advanced.js`
  copies and hashes 6,000 synthetic plugin files, comparing individual and
  batched copies with the baseline.
- `node benchmarks/watch.mjs --mode=poll --sizes=500,4000 --ticks=3`
  measures idle reconciliation after admission. The **watch performance**
  workflow compares poll and auto with native off and required. Compare CPU,
  wall time and event-loop delay for the same tree and actual transport.
