export {
  DEFAULT_ROOT_MAX_BYTES,
  openLocalFileSafely,
  readLocalFileSafely,
  resolveOpenedFileRealPathForHandle,
  root,
  type Root,
} from "./root-impl.js";
export type * from "./root-public-types.js";
export { captureSubtreeDenial } from "./subtree-denial.js";
