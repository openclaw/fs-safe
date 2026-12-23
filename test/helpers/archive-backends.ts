import { configureFsSafeNative, __resetFsSafeNativeConfigForTest } from "../../src/native-config.js";
import { __setNativeLoaderForTest, __resetNativeLoaderForTest } from "../../src/native.js";
import { loadTestNative } from "./native-probe.js";

export function archiveBackends(policy: "optional" | "required-env") {
  const native = loadTestNative(policy);
  const backends = native ? ["native", "javascript"] as const : ["javascript"] as const;
  function useBackend(backend: "native" | "javascript") {
    if (backend === "native") __setNativeLoaderForTest(() => native!);
    configureFsSafeNative({ mode: backend === "native" ? "require" : "off" });
  }
  function resetBackend() {
    __resetFsSafeNativeConfigForTest();
    __resetNativeLoaderForTest();
  }
  return { native, backends, useBackend, resetBackend };
}
