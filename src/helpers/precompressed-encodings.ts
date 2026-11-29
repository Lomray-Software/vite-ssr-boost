/**
 * Codings a build can ship next to its files.
 */
export type TPrecompressedEncoding = 'br' | 'gzip';

/**
 * File suffix of each coding's variant, appended to the original's name.
 */
const PRECOMPRESSED_SUFFIXES: Readonly<Record<TPrecompressedEncoding, string>> = {
  br: '.br',
  gzip: '.gz',
};

/**
 * True when the value names a coding a build can ship.
 */
const isPrecompressedEncoding = (value: unknown): value is TPrecompressedEncoding =>
  typeof value === 'string' && Object.hasOwn(PRECOMPRESSED_SUFFIXES, value);

/**
 * Configured codings in the given order without repeats, checked once so a typo fails early.
 */
const readPrecompressedEncodings = (encodings: Iterable<unknown>): TPrecompressedEncoding[] => {
  const read = [...new Set(encodings)];
  const unknown = read.filter((encoding) => !isPrecompressedEncoding(encoding));

  if (unknown.length) {
    throw new TypeError(
      `Unsupported precompressed encoding: ${unknown.map(String).join(', ')}. Use "br" and/or "gzip".`,
    );
  }

  return read as TPrecompressedEncoding[];
};

export { PRECOMPRESSED_SUFFIXES, isPrecompressedEncoding };

export default readPrecompressedEncodings;
