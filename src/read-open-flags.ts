import fs from "node:fs";

type ReadOpenFlagConstants = Pick<typeof fs.constants, "O_RDONLY"> &
  Partial<Pick<typeof fs.constants, "O_NOFOLLOW" | "O_NONBLOCK">>;

export function resolveReadOpenFlags(options?: {
  constants?: ReadOpenFlagConstants;
  followSymlinks?: boolean;
}): number {
  const constants = options?.constants ?? fs.constants;
  const noFollow = process.platform !== "win32" && options?.followSymlinks !== true
    ? constants.O_NOFOLLOW : undefined;
  const nonBlocking = process.platform !== "win32" ? constants.O_NONBLOCK : undefined;
  return constants.O_RDONLY |
    (typeof noFollow === "number" ? noFollow : 0) |
    (typeof nonBlocking === "number" ? nonBlocking : 0);
}
