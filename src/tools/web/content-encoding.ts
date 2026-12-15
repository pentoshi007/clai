import { PassThrough, Readable, pipeline } from "node:stream";
import { createBrotliDecompress, createInflate, createInflateRaw, createGunzip } from "node:zlib";

function decompressor(name: string, first: number) {
  switch (name) {
    case "br": return createBrotliDecompress();
    case "gzip":
    case "x-gzip": return first === 0x1f ? createGunzip() : undefined;
    case "deflate": return (first & 15) === 8 ? createInflate() : createInflateRaw();
    default: throw new Error(`Unsupported Content-Encoding: ${name}`);
  }
}

async function* inflate(source: AsyncIterable<Uint8Array>, name: string): AsyncGenerator<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done) return;
  const stream = Readable.from((async function* () {
    yield first.value;
    yield* { [Symbol.asyncIterator]: () => iterator };
  })(), { objectMode: false });
  try {
    const decoder = decompressor(name, first.value[0] ?? 0);
    if (!decoder) {
      yield* stream;
      return;
    }
    const output = new PassThrough();
    pipeline(stream, decoder, output, (error) => {
      if (error) output.destroy(error);
    });
    yield* output;
  } finally {
    stream.destroy();
    await iterator.return?.();
  }
}

export function decodeContentEncoding(source: AsyncIterable<Uint8Array>, header?: string): AsyncIterable<Uint8Array> {
  const names = (header ?? "").toLowerCase().split(",").map((s) => s.trim()).filter((s) => s && s !== "identity");
  if (names.length > 5) throw new Error("Too many Content-Encoding layers");
  return names.reverse().reduce<AsyncIterable<Uint8Array>>(inflate, source);
}
