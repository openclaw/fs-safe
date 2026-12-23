import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { TarMeterLimits } from "../../src/archive-limits.js";
import { TarParserStream, type AdmittedTarMember } from "../../src/archive-tar-wasm.js";

export async function meterTar(
  bytes: Buffer, chunkSize: number, limits: TarMeterLimits, onMember?: (entry: AdmittedTarMember) => void,
): Promise<Buffer> {
  function* chunks() {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) yield bytes.subarray(offset, offset + chunkSize);
  }
  const output: Buffer[] = [];
  await pipeline(Readable.from(chunks()), new TarParserStream(limits, onMember), new Writable({
    write(chunk: Buffer, _encoding, callback) { output.push(chunk); callback(); },
  }));
  return Buffer.concat(output);
}
