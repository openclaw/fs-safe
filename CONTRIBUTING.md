# Contributing to @openclaw/fs-safe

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
need Rust and WebAssembly-capable LLVM tools (`clang` and `llvm-ar`). For
package checks, install the .NET SDK pinned in `global.json` to build the
Windows helper. See [builder setup](docs/contributing.md#build).

```bash
rustup target add wasm32-unknown-unknown
pnpm install --frozen-lockfile
pnpm check
```

For a focused test, follow the [test prerequisites](docs/contributing.md#build)
and pass the file path to `pnpm test`. Build the host binding before checking
native behavior. For documentation changes, also run [the site and link checks](docs/contributing.md#docs).

Windows release builds preserve napi's `CARGO_BUILD_RUSTFLAGS` fallback. When
environment flags do not override Cargo configuration, a dependency-free Cargo
check reads Cargo's resolved target/cfg/build flags through its documented
build-script environment before adding hybrid CRT flags. This build-only probe
does not ship, parse configuration itself, or change compiler wrappers.

## Crabbox Validation

Install the [canonical Crabbox skill](https://github.com/openclaw/crabbox/blob/6b3bbea1b6b999e440c5f945280e2a58841602f9/skills/crabbox/SKILL.md)
at user scope with [GitHub CLI](https://cli.github.com/manual/gh_skill_install).
Before installing, move any existing `crabbox` skill directory or symlink to a
backup location outside your agent's skill discovery paths. If it is a symlink,
move the link itself to keep its target in place. Run the command once the skill
location is empty.

```sh
gh skill install openclaw/crabbox skills/crabbox \
  --pin 6b3bbea1b6b999e440c5f945280e2a58841602f9 --scope user
```

Select your agent when prompted. Read the complete installed skill and its
required references before use.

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
- Describe user-visible changes in the PR. Maintainers add entries under
  `Unreleased` in `CHANGELOG.md` at landing.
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

Maintainers follow the [release checklist](RELEASE-PREREQS.md). Publication
uses protected tags from `main` and npm trusted publishing. Do not publish
locally or add an npm automation token.
