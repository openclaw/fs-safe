import { vi } from "vitest";
import type { NativeBinding } from "../../src/native.js";
import { __setFsSafeTestHooksForTest } from "../../src/test-hooks.js";
import * as native from "../../src/watch-native.js";

export function mockWatchHints(register: (emit: (batch: native.NativeWatchBatch) => void) => void) {
  vi.spyOn(native, "watchBinding").mockReturnValue({
    watchRegister: () => 1, watchAdd() {}, watchConfigure() {}, watchUnregister() {},
    watchEntries: () => ({ changed: false, directories: 0 }),
  } as unknown as NativeBinding);
  __setFsSafeTestHooksForTest({ afterWatchBackendCreated: (_, emit) => register(emit) });
}
