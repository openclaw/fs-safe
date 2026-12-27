export {
  FsSafeError,
  categorizeFsSafeError,
  isNoReplaceUnsupported,
} from "./errors.js";
export type * from "./errors.js";
export {
  DEFAULT_ROOT_MAX_BYTES,
  captureSubtreeDenial,
  root,
  type Root,
} from "./root.js";
export type * from "./root-public-types.js";
export {
  configureFsSafeNative,
  getFsSafeNativeConfig,
} from "./native-config.js";
export { getFsSafeNativeStatus } from "./config.js";
export type * from "./config.js";
export {
  writeExternalFileWithinRoot,
} from "./output.js";
export type * from "./output.js";
export {
  configureFsSafeLocks,
  getFsSafeLockConfig,
} from "./lock-config.js";
