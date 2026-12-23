import type { NativeWindowsSecurityFacts } from "../../src/native-binding.js";

export function security(overrides: Partial<NativeWindowsSecurityFacts> = {}): NativeWindowsSecurityFacts {
  return {
    ownerSid: "s-1-5-21-42",
    currentUserSid: "s-1-5-21-42",
    ownerClass: "current-user",
    worldWritable: false,
    groupWritable: false,
    worldReadable: false,
    groupReadable: false,
    fallbackRequired: false,
    daclPresent: true,
    isLocal: true,
    aceListComplete: true,
    unsupportedAceTypes: [],
    aces: [],
    ...overrides,
  };
}

export function identity(dev: bigint, ino: bigint): string {
  return `${dev.toString(16).padStart(8, "0")}:${ino.toString(16).padStart(16, "0")}`;
}
