export {
  DEFAULT_ROOT_MAX_BYTES,
  openLocalFileSafely,
  readLocalFileSafely,
  resolveOpenedFileRealPathForHandle,
  root,
  type Root,
} from "./root-impl.js";
export { readRootFileFast } from "./root-read-fast.js";
export type * from "./root-public-types.js";
