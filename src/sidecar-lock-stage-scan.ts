import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { sameFileIdentityForCleanup, sha256Hex } from "./file-identity.js";
import type { NativeWriteParent } from "./pinned-write-types.js";

export function stagingPrefix(target: string): string {
  return `.fs-safe-lock-${sha256Hex(`${os.hostname()}\0${path.basename(target)}`).slice(0, 16)}-`;
}

function ownerAbsent(pid: number): boolean {
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  return false;
}

// Bound opportunistic cleanup to 64 entries plus one exact publication link.
// Never remove the final lock, live owners, or unverifiable identities.
export function cleanCandidates(
  target: string, assertCurrent: (candidate?: string) => void, native?: NativeWriteParent,
  onlyStage?: { name: string; identity: fs.BigIntStats },
): void {
  const directory = path.dirname(target), prefix = stagingPrefix(target);
  let entries: fs.Dir | undefined;
  let authorityFailure: { error: unknown } | undefined;
  const assertAuthority = (candidate?: string) => {
    try { assertCurrent(candidate); }
    catch (error) { authorityFailure = { error }; throw error; }
  };
  try {
    assertAuthority();
    if (!onlyStage) entries = fs.opendirSync(directory);
    for (let count = 0; count < (onlyStage ? 1 : 64); count++) {
      const entry = onlyStage ?? entries!.readSync();
      if (!entry) break;
      if (!entry.name.startsWith(prefix)) continue;
      const suffix = entry.name.slice(prefix.length);
      const match = /^([1-9]\d*)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/.exec(suffix);
      if (!match) continue;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || !ownerAbsent(pid)) continue;
      const candidate = path.join(directory, entry.name);
      let fd: number | undefined;
      try {
        assertAuthority(candidate);
        const before = fs.lstatSync(candidate, { bigint: true });
        if (onlyStage && !sameFileIdentityForCleanup(before, onlyStage.identity)) continue;
        if (!before.isFile() || before.isSymbolicLink() || before.nlink > 2n ||
          (process.getuid && before.uid !== BigInt(process.getuid()))) continue;
        fd = fs.openSync(candidate, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        const held = fs.fstatSync(fd, { bigint: true });
        if (!sameFileIdentityForCleanup(before, held)) continue;
        assertAuthority(candidate);
        const current = fs.lstatSync(candidate, { bigint: true });
        if (!sameFileIdentityForCleanup(current, held) || !ownerAbsent(pid)) continue;
        if (native?.binding.removeStagedFile) native.binding.removeStagedFile(native.fd, entry.name, fd);
        else fs.unlinkSync(candidate);
      } catch {
        if (authorityFailure) throw authorityFailure.error;
        // Cleanup is optional; the unique new stage does not depend on it.
      } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* Best effort. */ } }
    }
  } catch {
    if (authorityFailure) throw authorityFailure.error;
    // Denied enumeration must not turn a working exclusive create into a failure.
  } finally { try { entries?.closeSync(); } catch { /* Best effort. */ } }
}

type StageOptions = { requireStage?: boolean; identity?: { dev: bigint; ino: bigint } };
type OnStage = (name: string, identity: fs.BigIntStats) => void;

export function publicationProbe(target: string, options: StageOptions) {
  const current = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!current) return !options.requireStage;
  if (options.identity && !sameFileIdentityForCleanup(current, options.identity)) return false;
  if (!current.isFile() || current.isSymbolicLink()) return false;
  if (current.nlink === 1n) return !options.requireStage;
  if (current.nlink !== 2n) return false;
  const prefix = stagingPrefix(target);
  return {
    current,
    candidate(name: string) {
      if (!name.startsWith(prefix) || !/^[1-9]\d*-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/.test(name.slice(prefix.length))) return undefined;
      return path.join(path.dirname(target), name);
    },
    matches(stage: fs.BigIntStats | undefined) {
      return stage?.isFile() && !stage.isSymbolicLink() && sameFileIdentityForCleanup(stage, current);
    },
    changed() {
      const after = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      return !options.requireStage && (!after || !sameFileIdentityForCleanup(after, current) || after.nlink === 1n);
    },
  };
}

async function findPublicationLink(
  target: string, probe: Exclude<ReturnType<typeof publicationProbe>, boolean>, onStage?: OnStage,
): Promise<boolean> {
  let match: string | undefined;
  try {
    // Dir.read() synchronously stats entries when the filesystem omits their types.
    const names = await fsp.readdir(path.dirname(target));
    for (let i = 0; i < names.length; i++) {
      if (i > 0 && i % 256 === 0) await yieldToEventLoop();
      const name = names[i]!;
      const candidate = probe.candidate(name);
      if (!candidate) continue;
      try {
        if (probe.matches(await fsp.lstat(candidate, { bigint: true }))) { match = name; break; }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
    }
    // The candidate lookup yielded. Recheck both links before authorizing cleanup.
    if (!match) return probe.changed();
    const stage = fs.lstatSync(path.join(path.dirname(target), match), { bigint: true, throwIfNoEntry: false });
    if (!probe.matches(stage)) return probe.changed();
    const current = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (current?.nlink !== 2n || !sameFileIdentityForCleanup(current, probe.current)) return probe.changed();
  } catch { return false; }
  onStage?.(match, probe.current);
  return true;
}

export function checkAsyncPublication(target: string, options: StageOptions = {}, onStage?: OnStage): boolean | Promise<boolean> {
  try {
    const probe = publicationProbe(target, options);
    return typeof probe === "boolean" ? probe : findPublicationLink(target, probe, onStage);
  } catch { return false; }
}

export function cleanAsyncStages(target: string, assertCurrent: (candidate?: string) => void, native?: NativeWriteParent) {
  cleanCandidates(target, assertCurrent, native);
  return checkAsyncPublication(target, {}, (name, identity) => cleanCandidates(target, assertCurrent, native, { name, identity }));
}
