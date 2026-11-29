import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, link, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, brotliDecompress, constants, gunzip, gzip } from 'node:zlib';
import readPrecompressedEncodings, {
  PRECOMPRESSED_SUFFIXES,
} from '@helpers/precompressed-encodings';
import type { TPrecompressedEncoding } from '@helpers/precompressed-encodings';

export interface IPrecompressOptions {
  /** Codings to write next to each file. Default: `['br', 'gzip']`. */
  algorithms?: readonly TPrecompressedEncoding[];
  /** Smallest file, in bytes, worth a variant. Default: 1024. */
  threshold?: number;
  /** Extensions to compress, without the dot. Default: text formats and wasm. */
  include?: readonly string[];
}

export interface IPrecompressRun extends IPrecompressOptions {
  /** Files relative to the directory that never get a variant, such as the SSR HTML shell. */
  exclude?: readonly string[];
}

export interface IPrecompressStats {
  /** Originals that got at least one new variant in this run. */
  files: number;
  /** Their total size in bytes. */
  bytes: number;
  /** Variants written per coding and their total size in bytes. */
  written: Partial<Record<TPrecompressedEncoding, { files: number; bytes: number }>>;
}

export interface IResolvedPrecompressOptions {
  algorithms: TPrecompressedEncoding[];
  threshold: number;
  include: Set<string>;
}

const DEFAULT_ALGORITHMS: readonly TPrecompressedEncoding[] = ['br', 'gzip'];

const DEFAULT_INCLUDE = ['js', 'mjs', 'css', 'html', 'svg', 'json', 'txt', 'xml', 'wasm'];

const DEFAULT_THRESHOLD = 1024;

const WELL_KNOWN = '.well-known/';

const compressBrotli = promisify(brotliCompress);

const compressGzip = promisify(gzip);

const decompressBrotli = promisify(brotliDecompress);

const decompressGzip = promisify(gunzip);

/** Files compressed at once; each holds its original and variants in memory. */
const CONCURRENCY = Math.min(availableParallelism(), 4);

/**
 * Check the options once, so a typo fails the build before any file is read.
 */
const resolveOptions = ({
  algorithms = DEFAULT_ALGORITHMS,
  threshold = DEFAULT_THRESHOLD,
  include = DEFAULT_INCLUDE,
}: IPrecompressOptions): IResolvedPrecompressOptions => {
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0) {
    throw new TypeError(`Invalid compress threshold: ${String(threshold)}. Use bytes, 0 or more.`);
  }

  if (!Array.isArray(include) || include.some((extension) => typeof extension !== 'string')) {
    throw new TypeError('Invalid compress include: use a list of file extensions.');
  }

  const extensions = new Set(
    include.map((extension: string) => extension.replace(/^\./, '').toLowerCase()),
  );
  const variants = Object.values(PRECOMPRESSED_SUFFIXES).map((suffix) => suffix.slice(1));
  const compressed = variants.filter((extension) => extensions.has(extension));

  if (compressed.length) {
    throw new TypeError(
      `Invalid compress include: ${compressed.join(', ')} files are variants, not sources.`,
    );
  }

  return {
    algorithms: readPrecompressedEncodings(algorithms),
    threshold,
    include: extensions,
  };
};

/**
 * Best coding the format allows: these files are compressed once and served many times.
 */
const encode = (
  encoding: TPrecompressedEncoding,
  data: Buffer,
  extension: string,
): Promise<Buffer> => {
  if (encoding === 'gzip') {
    return compressGzip(data, { level: constants.Z_BEST_COMPRESSION });
  }

  return compressBrotli(data, {
    params: {
      [constants.BROTLI_PARAM_MODE]:
        extension === 'wasm' ? constants.BROTLI_MODE_GENERIC : constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      [constants.BROTLI_PARAM_SIZE_HINT]: data.length,
    },
  });
};

/**
 * Original bytes of a variant, capped one byte past the original so a wrong file stops early.
 */
const decode = (encoding: TPrecompressedEncoding, data: Buffer, limit: number): Promise<Buffer> =>
  encoding === 'gzip'
    ? decompressGzip(data, { maxOutputLength: limit })
    : decompressBrotli(data, { maxOutputLength: limit });

/**
 * True when the variant on disk decodes to the original; a stale, broken or vanished one (a
 * dangling link included) is rebuilt. A variant that is not a regular file, such as a link to a
 * directory or a pipe, and any other read error (EACCES, EIO) fail the build instead of replacing
 * the file.
 */
const isCurrent = async (
  encoding: TPrecompressedEncoding,
  filename: string,
  original: Buffer,
): Promise<boolean> => {
  let data: Buffer;

  try {
    // Follows a link, so a pipe behind it is refused before a read could block the build.
    if (!(await stat(filename)).isFile()) {
      throw new Error(`Precompress: ${filename} is not a regular file.`);
    }

    data = await readFile(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }

    throw error;
  }

  try {
    const decoded = await decode(encoding, data, original.length + 1);

    return decoded.equals(original);
  } catch {
    return false;
  }
};

/**
 * Publish a variant whole: it is written to a short, dot-named temporary file in the output root
 * and linked into place, so no reader or crash leaves a partial variant and a file that appeared
 * meanwhile is never overwritten. The root keeps a temporary file left by a killed build out of
 * served paths such as `.well-known/`. A stale variant is replaced by rename. Where the file system
 * cannot hard-link, the variant is copied with an exclusive create, which still never overwrites,
 * though a reader may briefly see a partial copy; a copy that fails is removed. A variant that
 * another writer created after the scan fails the build (EEXIST) instead of being replaced: two
 * writers in one output directory are a setup error.
 */
const publish = async (
  directory: string,
  filename: string,
  data: Buffer,
  shouldReplace: boolean,
): Promise<void> => {
  const temporary = path.join(directory, `.${randomBytes(6).toString('hex')}.tmp`);

  try {
    await writeFile(temporary, data, { flag: 'wx' });
  } catch (error) {
    // A name clash leaves the other file alone; a failed write removes the file it created.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      await rm(temporary, { force: true });
    }

    throw error;
  }

  try {
    if (shouldReplace) {
      await rename(temporary, filename);

      return;
    }

    try {
      await link(temporary, filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw error;
      }

      try {
        await copyFile(temporary, filename, fsConstants.COPYFILE_EXCL);
      } catch (copyError) {
        // A clash leaves the other file alone; a failed copy leaves no truncated variant.
        if ((copyError as NodeJS.ErrnoException).code !== 'EEXIST') {
          await rm(filename, { force: true });
        }

        throw copyError;
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
};

/**
 * Wait for every task, then reject with the first failure, so no write is still running when
 * the caller sees the error.
 */
const settle = async (tasks: readonly Promise<unknown>[]): Promise<void> => {
  const failure = (await Promise.allSettled(tasks)).find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );

  if (failure) {
    throw failure.reason;
  }
};

/**
 * Run the work for every item with at most `limit` in flight. The first failure stops new work,
 * also one the work reports early through `stop`; the work already started finishes before the
 * failure is reported.
 */
const runBounded = async <TItem>(
  items: readonly TItem[],
  limit: number,
  work: (item: TItem, stop: () => void) => Promise<void>,
): Promise<void> => {
  let next = 0;
  let isStopped = false;

  /**
   * Start no further item.
   */
  const stop = (): void => {
    isStopped = true;
  };

  /**
   * Take items until none remain or one failed.
   */
  const worker = async (): Promise<void> => {
    while (!isStopped && next < items.length) {
      const item = items[next];

      next += 1;

      try {
        await work(item, stop);
      } catch (error) {
        stop();

        throw error;
      }
    }
  };

  await settle(Array.from({ length: Math.min(limit, items.length) }, worker));
};

/**
 * Write `.br` and `.gz` files next to the matching files below a directory, so a server can send
 * them without compressing at request time. A variant is kept only when it is smaller than the
 * original. A variant already on disk is kept when it decodes to the original; a stale or broken
 * one is rebuilt with a warning. A file now under the threshold loses its stale variants. Symbolic
 * links get no variant, but a variant that is a symbolic link is checked like any other.
 */
const precompress = async (
  directory: string,
  { exclude = [], ...options }: IPrecompressRun = {},
): Promise<IPrecompressStats> => {
  const { algorithms, threshold, include } = resolveOptions(options);
  const stats: IPrecompressStats = { files: 0, bytes: 0, written: {} };
  const excluded = new Set(exclude.map((file) => path.posix.normalize(file)));
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  /**
   * Path of an entry relative to the directory, `/`-separated.
   */
  const toFile = (entry: (typeof entries)[number]): string =>
    path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
  const files = new Set(entries.filter((entry) => entry.isFile()).map(toFile));
  // Variants may be links a pipeline placed; they are verified, never taken for missing.
  const present = new Set(
    entries.filter((entry) => entry.isFile() || entry.isSymbolicLink()).map(toFile),
  );
  const candidates = [...files].filter((file) => {
    const extension = path.posix.extname(file).slice(1).toLowerCase();

    return (
      include.has(extension) &&
      !excluded.has(file) &&
      // Dot paths are never served, except the well-known prefix.
      (file.startsWith(WELL_KNOWN) || !file.split('/').some((part) => part.startsWith('.')))
    );
  });

  algorithms.forEach((encoding) => {
    stats.written[encoding] = { files: 0, bytes: 0 };
  });

  await runBounded(candidates, CONCURRENCY, async (file, stop) => {
    /**
     * Stop the other workers on the first failure of this file, not when all its codings settled.
     */
    const guard = <TResult>(task: Promise<TResult>): Promise<TResult> =>
      task.catch((error: unknown) => {
        stop();

        throw error;
      });
    const filename = path.join(directory, file);
    const existing = algorithms.filter((encoding) =>
      present.has(`${file}${PRECOMPRESSED_SUFFIXES[encoding]}`),
    );
    const { size } = await stat(filename);
    const isLarge = size >= threshold;

    // A small file is read only to check variants it already has.
    if (!existing.length && !isLarge) {
      return;
    }

    const data = await readFile(filename);
    const stale = new Set<TPrecompressedEncoding>();

    await settle(
      existing.map((encoding) =>
        guard(
          (async () => {
            if (
              !(await isCurrent(encoding, `${filename}${PRECOMPRESSED_SUFFIXES[encoding]}`, data))
            ) {
              stale.add(encoding);
            }
          })(),
        ),
      ),
    );

    const pending = algorithms.filter(
      (encoding) => stale.has(encoding) || (isLarge && !existing.includes(encoding)),
    );
    const published: TPrecompressedEncoding[] = [];

    await settle(
      pending.map((encoding) =>
        guard(
          (async () => {
            const variant = `${filename}${PRECOMPRESSED_SUFFIXES[encoding]}`;
            const isStale = stale.has(encoding);
            /**
             * Say why a variant on disk changes.
             */
            const warn = (action: string): void =>
              console.warn(
                `Precompress: ${file}${PRECOMPRESSED_SUFFIXES[encoding]} does not match ${file}, ${action} it.`,
              );
            const encoded = isLarge
              ? await encode(encoding, data, path.posix.extname(file).slice(1).toLowerCase())
              : undefined;

            if (!encoded || encoded.length >= data.length) {
              // A stale variant of a small file, or one that no longer pays off, is removed.
              if (isStale) {
                warn('removing');
                await rm(variant, { force: true });
              }

              return;
            }

            if (isStale) {
              warn('rebuilding');
            }

            await publish(directory, variant, encoded, isStale);

            const written = stats.written[encoding]!;

            written.files += 1;
            written.bytes += encoded.length;
            published.push(encoding);
          })(),
        ),
      ),
    );

    if (published.length) {
      stats.files += 1;
      stats.bytes += data.length;
    }
  });

  return stats;
};

export { DEFAULT_INCLUDE, resolveOptions as resolvePrecompressOptions };

export default precompress;
