# Contributing to @openclaw/fs-safe

Thanks for helping improve the filesystem safety primitives used by OpenClaw
and other Node.js applications.

By participating, you agree to follow the
[Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately as
described in [SECURITY.md](SECURITY.md).

## Before You Start

- Bugs and small fixes can go directly to a focused pull request.
- Discuss breaking API changes or new security-policy behavior in an issue
  before implementation.
- Search existing issues and pull requests before opening a duplicate.

## Development Setup

Use the Node.js and pnpm versions declared by the repository. Source builds also
need Rust and a WebAssembly-capable LLVM toolchain (`clang` and `llvm-ar`); see
the [builder setup](docs/contributing.md#build) for Linux, macOS, and Windows.

```bash
rustup target add wasm32-unknown-unknown
pnpm install --frozen-lockfile
pnpm check
```

Use the smallest relevant command while iterating:

```bash
pnpm build
pnpm test
pnpm test:security
pnpm pack:check
```

The complete development and documentation guide lives at
[`docs/contributing.md`](docs/contributing.md).

Windows release builds preserve napi's `CARGO_BUILD_RUSTFLAGS` fallback. When
environment flags do not override Cargo configuration, a dependency-free Cargo
check reads Cargo's resolved target/cfg/build flags through its documented
build-script environment before adding hybrid CRT flags. This build-only probe
does not ship, parse configuration itself, or change compiler wrappers.

## Crabbox Validation

Install the canonical Crabbox skill using the
[shared installation instructions](https://github.com/openclaw/agent-skills#codex-and-claude),
then read the complete installed skill and its required references before use.
The [portable procedure](https://github.com/openclaw/agent-skills/tree/main/skills/crabbox)
is maintained in that catalog. Installation guidance follows
[agent-skills#416](https://github.com/openclaw/agent-skills/pull/416).
Existing installation targets are skipped; review them before explicit replacement.

Repository validation commands, toolchain requirements, and approval rules remain
in force. Keep targeted local checks within the current task's authority; inherited
local mode or unavailable remote capacity does not authorize broad host checks.
Resolve the provider from this checkout's configuration unless the operator
explicitly selects another backend. Installation grants no credentials or live
operation authority.

With pnpm 12, pass options directly after a script name. An extra `--` is forwarded
to the invoked command and can turn its options into workload arguments. Keep
Crabbox's own workload separator, for example `--shell -- "pnpm check"`.
The [optional Linux Testbox instructions](docs/contributing.md#optional-linux-testbox)
own this repository's prepared toolchain, source-proof, and lease cleanup rules.

## Pull Requests

- Keep one logical change per pull request.
- Use `type(scope): <what changes for the person affected>` for PR titles.
  Types: `feat`, `fix`, `improve`, `refactor`, `docs`, `chore`. Name the affected
  task and symptom or outcome, not just the implementation. For internal-only
  work, name the real developer or operator workflow without inventing an
  end-user benefit; for example, `fix(root): reject replaced parent directory`.
- Explain the problem, chosen solution, and security or compatibility impact.
- Add focused regression tests for behavior changes.
- Update docs and exports together for new public APIs.
- Update `CHANGELOG.md` for public, security, compatibility, package, or
  operational changes.
- Run `pnpm check` and report the exact validation performed.

Path handling, filesystem identity, exported types, error codes, option
defaults, and package subpaths are public compatibility surfaces. Prefer
additive changes and call out deliberate breaks explicitly.

## Reporting Bugs

Use the bug report template and include:

- the exact package version or commit
- Node.js version, operating system, and filesystem type
- a minimal reproduction
- expected and actual behavior
- relevant redacted logs or filesystem observations

Never include credentials, private hostnames, personal paths, or sensitive file
contents.

## Release Process

Maintainers publish from a protected `vX.Y.Z` tag on `main` through the trusted
publishing workflow. The tag, package version, and dated `CHANGELOG.md` section
must match. Do not publish locally or add an npm automation token.
