const [major, minor, patch] = process.versions.node.split(".").map(Number);
const hasMetadataOverhead = major > 26 || (major === 26 && (minor < 15 || (minor === 15 && patch === 0)));

export function metadataPromiseOverhead(count) {
  return hasMetadataOverhead ? 2 * count : 0;
}
