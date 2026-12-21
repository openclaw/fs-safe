import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE } from "../src/guest.js";
import { runGuest } from "./helpers/guest-filesystem.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

const deferredUnlinkSetup = [
  "import ctypes",
  "sys.platform = 'linux'",
  "class UnsupportedRename:",
  "    def __call__(self, *args):",
  "        ctypes.set_errno(errno.EINVAL)",
  "        return -1",
  "class Libc:",
  "    renameat2 = UnsupportedRename()",
  "ctypes.CDLL = lambda *args, **kwargs: Libc()",
  "original_open, original_close, original_unlink = os.open, os.close, os.unlink",
  "payload_fd = None",
  "deferred_parent = None",
  "def track_payload(name, *args, **kwargs):",
  "    global payload_fd",
  "    fd = original_open(name, *args, **kwargs)",
  "    if name == 'payload': payload_fd = fd",
  "    return fd",
  "def defer_open_unlink(name, *, dir_fd=None):",
  "    global deferred_parent",
  "    if name == 'payload' and payload_fd is not None:",
  "        os.rename(name, '.nfs-test', src_dir_fd=dir_fd, dst_dir_fd=dir_fd)",
  "        deferred_parent = dir_fd",
  "        return",
  "    return original_unlink(name, dir_fd=dir_fd)",
  "def finish_close(fd):",
  "    global payload_fd, deferred_parent",
  "    original_close(fd)",
  "    if fd == payload_fd:",
  "        payload_fd = None",
  "        if deferred_parent is not None:",
  "            original_unlink('.nfs-test', dir_fd=deferred_parent)",
  "            deferred_parent = None",
  "os.open, os.close, os.unlink = track_payload, finish_close, defer_open_unlink",
].join("\n");

describe.skipIf(process.platform === "win32")("guest NFS publication", () => {
  it("closes the synced payload before a deferred-unlink fallback can leave two links", async () => {
    const root = await tempRoot("fs-safe-guest-nfs-");
    const result = runGuest(["create", root, "", "value", "0"], "complete payload", deferredUnlinkSetup);

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr.toString()).toBe(0);
    expect(await fs.readFile(path.join(root, "value"), "utf8")).toBe("complete payload");
    expect((await fs.stat(path.join(root, "value"))).nlink).toBe(1);
    expect(await fs.readdir(root)).toEqual(["value"]);

    const collision = runGuest(["create", root, "", "value", "0"], "replacement", deferredUnlinkSetup);
    expect(collision.status, collision.stderr.toString()).toBe(GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE);
    expect(await fs.readFile(path.join(root, "value"), "utf8")).toBe("complete payload");
    expect(await fs.readdir(root)).toEqual(["value"]);
  });

  it("does not publish or retry a payload close that fails after releasing the descriptor", async () => {
    const root = await tempRoot("fs-safe-guest-close-");
    const setup = [
      deferredUnlinkSetup,
      "tracked_close = os.close",
      "failed_fd = None",
      "def fail_payload_close(fd):",
      "    global failed_fd",
      "    if fd == failed_fd:",
      "        raise RuntimeError('payload close retried')",
      "    is_payload = fd == payload_fd",
      "    tracked_close(fd)",
      "    if is_payload:",
      "        failed_fd = fd",
      "        raise OSError(errno.EIO, 'injected payload close failure')",
      "os.close = fail_payload_close",
    ].join("\n");
    const result = runGuest(["create", root, "", "value", "0"], "payload", setup);

    expect(result.status).toBe(1);
    expect(result.stderr.toString()).toContain("injected payload close failure");
    expect(result.stderr.toString()).not.toContain("payload close retried");
    expect(await fs.readdir(root)).toEqual([]);
  });

  function fakeLinuxFsMagicSetup(magicHex: string, forbidLink = true): string {
    return [
      "import ctypes, struct",
      "sys.platform = 'linux'",
      "class FakeFstatfs:",
      "    def __call__(self, _fd, buf):",
      `        raw = struct.pack('@L', ${magicHex})`,
      "        ctypes.memmove(buf, raw, len(raw))",
      "        return 0",
      "class UnsupportedRenameAt2:",
      "    def __call__(self, *args):",
      "        ctypes.set_errno(errno.EINVAL)",
      "        return -1",
      "class FakeLibc:",
      "    fstatfs = FakeFstatfs()",
      "    renameat2 = UnsupportedRenameAt2()",
      "ctypes.CDLL = lambda *args, **kwargs: FakeLibc()",
      ...(forbidLink
        ? [
            "def _forbid_link(*args, **kwargs):",
            "    raise OSError(errno.ESTALE, 'os.link must not run on NFS/9p exclusive copy fallback')",
            "os.link = _forbid_link",
          ]
        : []),
    ].join("\n");
  }

  it.each([
    ["NFS (0x6969)", "0x6969"],
    ["gVisor 9p (0x01021997)", "0x01021997"],
    ["SMB2 (0xFE534D42)", "0xFE534D42"],
    ["FUSE (0x65735546)", "0x65735546"],
  ])(
    "stages privately then publishes via O_CREAT|O_EXCL|O_NOFOLLOW copy without os.link on %s mounts",
    async (_label, magicHex) => {
      const root = await tempRoot("fs-safe-guest-direct-fs-");
      const setup = fakeLinuxFsMagicSetup(magicHex, true);
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      const dotfile = runGuest(["create", root, "media", ".gitignore", "1"], "*\n", setup);
      expect(dotfile.status, dotfile.stderr.toString()).toBe(0);

      const media = runGuest(["create", root, "media", "photo.png", "1"], pngBytes, setup);
      expect(media.status, media.stderr.toString()).toBe(0);

      const mediaDir = path.join(root, "media");
      expect((await fs.readdir(mediaDir)).toSorted()).toEqual([".gitignore", "photo.png"]);
      const pngStat = await fs.lstat(path.join(mediaDir, "photo.png"));
      expect(pngStat.isFile()).toBe(true);
      expect(pngStat.nlink).toBe(1);
      expect(pngStat.mode & 0o777).toBe(0o600);
      expect(await fs.readFile(path.join(mediaDir, "photo.png"))).toEqual(pngBytes);

      const readBack = runGuest(["read", root, "media", "photo.png"]);
      expect(readBack.status, readBack.stderr.toString()).toBe(0);
      expect(readBack.stdout).toEqual(pngBytes);
    },
  );

  it("keeps the destination absent while stdin is still streaming on NFS/9p mounts", async () => {
    const root = await tempRoot("fs-safe-guest-staged-visibility-");
    const setup = [
      fakeLinuxFsMagicSetup("0x01021997", true),
      "orig_stdin = sys.stdin",
      "class PausingStdinBuffer:",
      "    def __init__(self):",
      "        self.calls = 0",
      "    def read(self, _n=-1):",
      "        self.calls += 1",
      "        if self.calls == 1:",
      "            return b'first-half-'",
      "        if self.calls == 2:",
      "            if os.path.exists(os.path.join(sys.argv[2], sys.argv[4])):",
      "                raise AssertionError('destination became visible before stdin completed')",
      "            return b'second-half'",
      "        return b''",
      "class FakeStdin:",
      "    buffer = PausingStdinBuffer()",
      "sys.stdin = FakeStdin()",
    ].join("\n");

    const result = runGuest(["create", root, "", "photo.png", "0"], "", setup);
    expect(result.status, result.stderr.toString()).toBe(0);
    expect(await fs.readFile(path.join(root, "photo.png"), "utf8")).toBe("first-half-second-half");
    expect(await fs.readdir(root)).toEqual(["photo.png"]);
  });

  it("rejects post-write destination hardlinking and replacement on NFS/9p exclusive copy", async () => {
    for (const fault of ["extra-link", "replaced"] as const) {
      const root = await tempRoot(`fs-safe-guest-copy-${fault}-`);
      const setup = [
        fakeLinuxFsMagicSetup("0x6969", false),
        "import stat",
        "original_fsync = os.fsync",
        "real_link = os.link",
        "injected = False",
        "def tamper_on_target_fsync(fd):",
        "    global injected",
        "    res = original_fsync(fd)",
        "    dst_path = os.path.join(sys.argv[2], sys.argv[4])",
        "    if not injected and stat.S_ISREG(os.fstat(fd).st_mode) and os.path.exists(dst_path):",
        "        injected = True",
        ...(fault === "extra-link"
          ? ["        real_link(dst_path, os.path.join(sys.argv[2], 'sneaky-link'))"]
          : [
              "        os.rename(dst_path, os.path.join(sys.argv[2], 'saved-original'))",
              "        with open(dst_path, 'wb') as f: f.write(b'swapped')",
            ]),
        "    return res",
        "os.fsync = tamper_on_target_fsync",
      ].join("\n");

      const result = runGuest(["create", root, "", "target.bin", "0"], "good-payload", setup);
      expect(result.status).toBe(1);
      expect(result.stderr.toString()).toContain(
        fault === "extra-link" ? "link count changed" : "identity changed",
      );
      if (fault === "replaced") {
        // Must not unlink a peer's replacement file during rollback.
        expect(await fs.readFile(path.join(root, "target.bin"), "utf8")).toBe("swapped");
      }
    }
  });

  it("refuses collisions and symlinks fail-closed on NFS/9p exclusive copy", async () => {
    const root = await tempRoot("fs-safe-guest-direct-collision-");
    const outside = await tempRoot("fs-safe-guest-direct-outside-");
    const setup = fakeLinuxFsMagicSetup("0x01021997", true);

    await fs.writeFile(path.join(root, "existing.txt"), "keep", "utf8");
    const existing = runGuest(["create", root, "", "existing.txt", "0"], "overwrite", setup);
    expect(existing.status).toBe(GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE);
    expect(await fs.readFile(path.join(root, "existing.txt"), "utf8")).toBe("keep");

    const secret = path.join(outside, "secret.txt");
    await fs.writeFile(secret, "untouched", "utf8");
    await fs.symlink(secret, path.join(root, "link.txt"));
    const symlinkHit = runGuest(["create", root, "", "link.txt", "0"], "clobber", setup);
    expect(symlinkHit.status).toBe(GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE);
    expect((await fs.lstat(path.join(root, "link.txt"))).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(secret, "utf8")).toBe("untouched");

    const danglingTarget = path.join(outside, "must-not-exist.txt");
    await fs.symlink(danglingTarget, path.join(root, "dangling.txt"));
    const danglingHit = runGuest(["create", root, "", "dangling.txt", "0"], "clobber", setup);
    expect(danglingHit.status).toBe(GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE);
    await expect(fs.lstat(danglingTarget)).rejects.toThrow();
  });

  it("cleans up a partially written copy target and staging dir on target fsync failure", async () => {
    const root = await tempRoot("fs-safe-guest-direct-rollback-");
    const setup = [
      fakeLinuxFsMagicSetup("0x6969", true),
      "import stat",
      "original_fsync = os.fsync",
      "def fail_target_fsync(fd):",
      "    dst_path = os.path.join(sys.argv[2], sys.argv[4])",
      "    if stat.S_ISREG(os.fstat(fd).st_mode) and os.path.exists(dst_path):",
      "        raise OSError(errno.ENOSPC, 'injected copy fsync failure')",
      "    return original_fsync(fd)",
      "os.fsync = fail_target_fsync",
    ].join("\n");

    const result = runGuest(["create", root, "", "partial.bin", "0"], "partial payload", setup);
    expect(result.status).toBe(1);
    expect(result.stderr.toString()).toContain("injected copy fsync failure");
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("preserves the completed target when parent directory fsync fails after publication", async () => {
    const root = await tempRoot("fs-safe-guest-parent-fsync-eio-");
    const setup = [
      fakeLinuxFsMagicSetup("0x6969", true),
      "import stat",
      "original_fsync = os.fsync",
      "failed_parent = False",
      "def fail_parent_fsync_once(fd):",
      "    global failed_parent",
      "    dst_path = os.path.join(sys.argv[2], sys.argv[4])",
      "    if not failed_parent and stat.S_ISDIR(os.fstat(fd).st_mode) and os.path.exists(dst_path):",
      "        failed_parent = True",
      "        raise OSError(errno.EIO, 'injected parent dir fsync failure')",
      "    return original_fsync(fd)",
      "os.fsync = fail_parent_fsync_once",
    ].join("\n");

    const result = runGuest(["create", root, "", "durable.bin", "0"], "complete payload", setup);
    expect(result.status).toBe(1);
    expect(result.stderr.toString()).toContain("injected parent dir fsync failure");
    expect(await fs.readdir(root)).toEqual(["durable.bin"]);
    const st = await fs.lstat(path.join(root, "durable.bin"));
    expect(st.nlink).toBe(1);
    expect(st.mode & 0o777).toBe(0o600);
    expect(await fs.readFile(path.join(root, "durable.bin"), "utf8")).toBe("complete payload");
  });

  it("seals the destination at mode 000 during the fallback copy until fsync completes", async () => {
    const root = await tempRoot("fs-safe-guest-copy-mode000-");
    const setup = [
      fakeLinuxFsMagicSetup("0x01021997", true),
      "import stat",
      "original_fchmod = os.fchmod",
      "observed_mode = None",
      "def spy_fchmod(fd, mode):",
      "    global observed_mode",
      "    observed_mode = stat.S_IMODE(os.fstat(fd).st_mode)",
      "    return original_fchmod(fd, mode)",
      "os.fchmod = spy_fchmod",
      "__import__('atexit').register(lambda: sys.stderr.write('PRE_CHMOD_MODE=' + oct(observed_mode) + '\\n') if observed_mode is not None else None)",
    ].join("\n");

    const payload = Buffer.alloc(131_072, 0x41);
    const result = runGuest(["create", root, "", "large.bin", "0"], payload, setup);
    expect(result.status, result.stderr.toString()).toBe(0);
    expect(result.stderr.toString()).toContain("PRE_CHMOD_MODE=0o0");
    const st = await fs.lstat(path.join(root, "large.bin"));
    expect(st.mode & 0o777).toBe(0o600);
    expect(st.size).toBe(131_072);
  });

  it("prefers atomic renameat2(RENAME_NOREPLACE) on NFS/FUSE mounts that support it", async () => {
    const root = await tempRoot("fs-safe-guest-nfs-renameat2-");
    const setup = [
      "import ctypes, struct",
      "sys.platform = 'linux'",
      "renameat2_called = False",
      "class FakeFstatfs:",
      "    def __call__(self, _fd, buf):",
      "        raw = struct.pack('@L', 0x6969)",
      "        ctypes.memmove(buf, raw, len(raw))",
      "        return 0",
      "class WorkingRenameAt2:",
      "    def __call__(self, src_dir_fd, src_name, dst_dir_fd, dst_name, flags):",
      "        global renameat2_called",
      "        renameat2_called = True",
      "        os.rename(os.fsdecode(src_name), os.fsdecode(dst_name), src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)",
      "        return 0",
      "class FakeLibc:",
      "    fstatfs = FakeFstatfs()",
      "    renameat2 = WorkingRenameAt2()",
      "ctypes.CDLL = lambda *args, **kwargs: FakeLibc()",
      "def _forbid_copy(*args, **kwargs):",
      "    raise AssertionError('copy fallback must not run when renameat2 succeeds')",
      "_publish_staged_exclusive_copy = _forbid_copy",
      "atexit_check = __import__('atexit')",
      "atexit_check.register(lambda: sys.stderr.write('RENAMEAT2=' + str(renameat2_called) + '\\n'))",
    ].join("\n");

    const result = runGuest(["create", root, "", "atomic.txt", "0"], "atomic payload", setup);
    expect(result.status, result.stderr.toString()).toBe(0);
    expect(result.stderr.toString()).toContain("RENAMEAT2=True");
    expect(await fs.readFile(path.join(root, "atomic.txt"), "utf8")).toBe("atomic payload");
  });

  it("keeps local filesystems (ext4 0xEF53) on the staged rename_no_replace path", async () => {
    const root = await tempRoot("fs-safe-guest-local-ext4-");
    const setup = [
      fakeLinuxFsMagicSetup("0xEF53", false),
      "link_called = False",
      "original_link = os.link",
      "def track_link(*args, **kwargs):",
      "    global link_called",
      "    link_called = True",
      "    return original_link(*args, **kwargs)",
      "os.link = track_link",
      "atexit_check = __import__('atexit')",
      "atexit_check.register(lambda: sys.stderr.write('LINK_CALLED=' + str(link_called) + '\\n'))",
    ].join("\n");

    const result = runGuest(["create", root, "", "local.txt", "0"], "local payload", setup);
    expect(result.status, result.stderr.toString()).toBe(0);
    expect(result.stderr.toString()).toContain("LINK_CALLED=True");
    expect(await fs.readFile(path.join(root, "local.txt"), "utf8")).toBe("local payload");
  });
});
