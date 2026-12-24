import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE } from "../src/guest.js";
import { guestSuccess, runGuest } from "./helpers/guest-filesystem.js";
import { useRealTempDirs } from "./helpers/vitest.js";

const { tempRoot } = useRealTempDirs();

function renameFailure(platform: string, failure: string) {
  const method = platform === "linux" ? "renameat2" : "renameatx_np";
  return [
    "import ctypes",
    `sys.platform = '${platform}'`,
    "class FailedRename:",
    "    def __call__(self, *args):",
    `        ctypes.set_errno(errno.${failure === "missing" ? "ENOSYS" : failure})`,
    "        return -1",
    "class Libc:",
    failure === "missing" ? "    pass" : `    ${method} = FailedRename()`,
    "ctypes.CDLL = lambda *args, **kwargs: Libc()",
  ];
}

describe.skipIf(process.platform === "win32")("guest exclusive publication", () => {
  it("creates a long basename privately and preserves an existing destination", async () => {
    const root = await tempRoot("fs-safe-guest-create-");
    const basename = "n".repeat(240);
    guestSuccess(["create", root, "", basename, "0"], "original");
    expect((await fs.stat(path.join(root, basename))).mode & 0o777).toBe(0o600);

    const collision = runGuest(["create", root, "", basename, "0"]);
    expect(GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE).toBe(17);
    expect(collision.status).toBe(GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE);
    expect(await fs.readFile(path.join(root, basename), "utf8")).toBe("original");
    expect(await fs.readdir(root)).toEqual([basename]);
  });

  it.each(["native", "missing-renameat2", "unsupported-renameat2"])(
    "preserves a destination raced into %s publication",
    async (strategy) => {
      const root = await tempRoot("fs-safe-guest-create-race-");
      const setup = [
        ...(strategy === "native" ? [] : renameFailure("linux", strategy === "missing-renameat2" ? "missing" : "ENOSYS")),
        "import stat",
        "original_fsync = os.fsync",
        "raced = False",
        "def publish_competitor(fd):",
        "    global raced",
        "    if not raced and stat.S_ISREG(os.fstat(fd).st_mode):",
        "        raced = True",
        "        with open(os.path.join(sys.argv[2], sys.argv[4]), 'xb') as competitor:",
        "            competitor.write(b'competitor')",
        "    return original_fsync(fd)",
        "os.fsync = publish_competitor",
      ].join("\n");
      const result = runGuest(["create", root, "", "value", "0"], "our payload", setup);
      expect(result.status, result.stderr.toString()).toBe(GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE);
      expect(await fs.readFile(path.join(root, "value"), "utf8")).toBe("competitor");
      expect(await fs.readdir(root)).toEqual(["value"]);
    },
  );

  it.each(["missing", "ENOSYS", "EINVAL", "ENOTSUP", "EOPNOTSUPP"])("publishes through the Linux %s renameat2 fallback", async (scenario) => {
    const root = await tempRoot("fs-safe-guest-link-fallback-");
    const setup = renameFailure("linux", scenario).join("\n");
    guestSuccess(["create", root, "", "value", "0"], "payload", setup);
    expect(await fs.readFile(path.join(root, "value"), "utf8")).toBe("payload");
    expect((await fs.stat(path.join(root, "value"))).nlink).toBe(1);
    expect(await fs.readdir(root)).toEqual(["value"]);
  });

  it.each([
    ["linux", "EACCES"],
    ["linux", "EIO"],
    ["darwin", "ENOSYS"],
    ["darwin", "missing"],
  ])("does not fall back after %s rename reports %s", async (platform, failure) => {
    const root = await tempRoot("fs-safe-guest-rename-failure-");
    const setup = [
      "import json",
      "sys.excepthook = lambda kind, error, trace: print(json.dumps({'code': errno.errorcode.get(getattr(error, 'errno', None)), 'message': str(error)}), file=sys.stderr)",
      ...renameFailure(platform, failure),
      "def unexpected_link(*args, **kwargs):",
      "    raise AssertionError('unexpected hardlink fallback')",
      "os.link = unexpected_link",
    ].join("\n");

    const result = runGuest(["create", root, "", "value", "0"], "payload", setup);
    expect(result.status).toBe(1);
    const error = JSON.parse(result.stderr.toString());
    expect(error.code).toBe(failure === "missing" ? "ENOSYS" : failure);
    if (failure === "missing") expect(error.message).toContain("atomic no-replace rename is unavailable");
    expect(await fs.readdir(root)).toEqual([]);
  });

  it.each(["replacement", "third-link"])("preserves create staging after fallback %s interference", async fault => {
    const root = await tempRoot("fs-safe-guest-create-link-race-");
    const setup = [
      ...renameFailure("linux", "missing"),
      "original_link = os.link",
      "def race(src, dst, **kwargs):",
      "    original_link(src, dst, **kwargs)",
      ...(fault === "third-link" ? [
        "    original_link(src, 'third', src_dir_fd=kwargs['src_dir_fd'], dst_dir_fd=kwargs['src_dir_fd'])",
      ] : [
        "    os.rename(src, 'saved', src_dir_fd=kwargs['src_dir_fd'], dst_dir_fd=kwargs['src_dir_fd'])",
        "    fd = os.open(src, os.O_CREAT | os.O_WRONLY, 0o600, dir_fd=kwargs['src_dir_fd'])",
        "    os.write(fd, b'replacement')",
        "    os.close(fd)",
      ]),
      "os.link = race",
    ].join("\n");
    const result = runGuest(["create", root, "", "value", "0"], "original", setup);
    expect(result.status).toBe(1);
    expect(result.stderr.toString()).toContain("changed");
    const entries = await fs.readdir(root);
    expect(entries).toHaveLength(2);
    const staging = entries.find(name => name.startsWith(".openclaw-create-"))!;
    expect(await fs.readFile(path.join(root, staging, "payload"), "utf8")).toBe(fault === "replacement" ? "replacement" : "original");
    expect(await fs.readFile(path.join(root, "value"), "utf8")).toBe("original");
  });

  it.each(["write", "create"])("cleans %s staging after a prepublication failure", async (operation) => {
    const root = await tempRoot("fs-safe-guest-write-failure-");
    if (operation === "write") await fs.writeFile(path.join(root, "value"), "original");
    const setup = [
      "import stat",
      "original_fsync = os.fsync",
      "def fail_payload_sync(fd):",
      "    if stat.S_ISREG(os.fstat(fd).st_mode):",
      "        raise OSError(errno.ENOSPC, 'injected payload failure')",
      "    return original_fsync(fd)",
      "os.fsync = fail_payload_sync",
    ].join("\n");
    const result = runGuest([operation, root, "", "value", "0"], "partial", setup);
    expect(result.status).not.toBe(0);
    expect(result.stderr.toString()).toContain("injected payload failure");
    expect(await fs.readdir(root)).toEqual(operation === "write" ? ["value"] : []);
    if (operation === "write") expect(await fs.readFile(path.join(root, "value"), "utf8")).toBe("original");
  });

  it("removes an admitted staging directory when opening it fails", async () => {
    const root = await tempRoot("fs-safe-guest-staging-open-");
    const setup = [
      "original_open = os.open",
      "def fail_staging_open(name, *args, **kwargs):",
      "    if isinstance(name, str) and name.startswith('.openclaw-create-'):",
      "        raise OSError(errno.EACCES, 'injected staging open failure')",
      "    return original_open(name, *args, **kwargs)",
      "os.open = fail_staging_open",
    ].join("\n");

    const result = runGuest(["create", root, "", "value", "0"], undefined, setup);
    expect(result.status).toBe(1);
    expect(result.stderr.toString()).toContain("injected staging open failure");
    expect(await fs.readdir(root)).toEqual([]);
  });
});

const deferredUnlinkSetup = [
  ...renameFailure("linux", "EINVAL"),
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
    guestSuccess(["create", root, "", "value", "0"], "complete payload", deferredUnlinkSetup);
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
});

it.skipIf(process.platform === "win32").each([true, false])(
  "flushes each Linux rename parent once (same=%s)", async same => {
    const root = await tempRoot("fs-safe-guest-rename-");
    await fs.mkdir(path.join(root, "other"));
    await fs.writeFile(path.join(root, "file"), "content");
    const output = guestSuccess(["rename", root, "", "file", root, same ? "" : "other", "moved", "0"], "", [
      "sys.platform = 'linux'",
      "sync = os.fsync",
      "def record(fd):",
      "    print(os.fstat(fd).st_ino)",
      "    sync(fd)",
      "os.fsync = record",
    ].join("\n"));
    const parents = same ? [root] : [path.join(root, "other"), root];
    expect(output.toString().trim().split("\n")).toEqual(await Promise.all(parents.map(async dir =>
      String((await fs.stat(dir, { bigint: true })).ino))));
  },
);
