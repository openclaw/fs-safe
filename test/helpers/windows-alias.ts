import { afterEach, vi } from "vitest";

export const aliasError = {
  code: "invalid-path",
  details: { reason: "windows-path-alias" },
};

export function useWindowsPlatform() {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", descriptor);
  });
  return () => Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
}
