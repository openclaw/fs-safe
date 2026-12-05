// A bionic consumer proof on a Linux runner: fatal unsupported calls, plus f2fs-like link denial.
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>

#define TRAP(n) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_##n, 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_TRAP)

int main(int argc, char **argv) {
  struct sock_filter code[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_AARCH64, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_TRAP),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    TRAP(openat2), TRAP(statx), TRAP(close_range), TRAP(faccessat2),
    TRAP(pidfd_open), TRAP(pidfd_getfd), TRAP(pidfd_send_signal),
    TRAP(name_to_handle_at), TRAP(open_by_handle_at),
    TRAP(fanotify_init), TRAP(fanotify_mark),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_linkat, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | 13), // EACCES
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog filter = { .len = sizeof(code) / sizeof(code[0]), .filter = code };
  if (argc < 2 || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
      prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter)) {
    perror("install Android proof filter");
    return 1;
  }
  if (!strcmp(argv[1], "--probe")) {
    syscall(__NR_openat2, -1, "", NULL, 0);
    return 2;
  }
  execv(argv[1], argv + 1);
  perror("exec Android consumer");
  return 1;
}
