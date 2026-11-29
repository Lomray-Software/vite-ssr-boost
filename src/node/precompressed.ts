import { readdirSync } from 'node:fs';
import type { Stats } from 'node:fs';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import path from 'node:path';
// The same mime-types copy send uses, so a variant carries the type its original would get.
import mime from 'mime-types';
import { mergeVary, negotiateEncoding } from '@adapters/compression';
import readPrecompressedEncodings, {
  PRECOMPRESSED_SUFFIXES,
} from '@helpers/precompressed-encodings';
import type { TPrecompressedEncoding } from '@helpers/precompressed-encodings';

type TSetHeaders = (res: ServerResponse, path: string, stat: Stats) => void;

/**
 * File server options that shape the variants, declared here so the package declarations need
 * no serve-static types.
 */
interface IPrecompressedFileOptions {
  etag?: boolean;
  index?: boolean | string | string[];
  setHeaders?: TSetHeaders;
}

/**
 * How the file server keys request paths, and the original that is never negotiated.
 */
interface IPrecompressedKeys {
  /** Canonical key of a request path, as the file server matches it on this platform. */
  toKey: (pathname: string) => string;
  /** Key of an original that never gets a variant, such as the SSR HTML shell. */
  hidden?: string;
}

/**
 * Precompressed variants found below one root.
 */
interface IPrecompressedIndex {
  /** Every file below root, `/`-separated and relative to it. */
  files: Set<string>;
  /** Every directory below root, which send redirects instead of trying extensions. */
  directories: Set<string>;
  /** Codings available for each servable original. */
  encodings: Map<string, TPrecompressedEncoding[]>;
  /** Coding of each variant of a servable original. */
  variants: Map<string, TPrecompressedEncoding>;
}

/**
 * The parts of a request that pick its variant.
 */
interface IVariantRequest {
  method?: string;
  /** Mounted URL the file server is about to read. */
  url: string;
  /** Decoded pathname of that URL. */
  pathname: string;
  headers: IncomingHttpHeaders;
  /** Extensions the chosen file server appends to an extensionless path. */
  extensions?: unknown;
}

/**
 * Serving decisions for the precompressed variants of one root.
 */
interface IPrecompressed {
  /**
   * URL of the variant to send for this request, undefined to send the original. A returned URL
   * marks the response, so only a negotiated variant is described with its Content-Encoding.
   */
  rewrite: (res: ServerResponse, request: IVariantRequest) => string | undefined;
  /**
   * True once the response was described as a variant, so its headers already name the coding
   * and only an error may follow, never the original's bytes.
   */
  isDescribed: (res: ServerResponse) => boolean;
  /**
   * Forget the marks when the variant was not sent; a described response also loses the
   * headers that belong to the variant alone.
   */
  release: (res: ServerResponse) => void;
  /** Header hook for every file server of the root. */
  setHeaders: TSetHeaders;
}

/**
 * File headers a described response drops before the error that follows it, so a bare error
 * handler never labels its own body with the variant's coding, validators or ranges.
 */
const VARIANT_HEADERS = ['Content-Encoding', 'Accept-Ranges', 'ETag', 'Last-Modified'] as const;

/**
 * List every file once at startup; the build output does not change while the server runs.
 */
const listFiles = (root: string): Pick<IPrecompressedIndex, 'directories' | 'files'> => {
  const listed = { files: new Set<string>(), directories: new Set<string>() };

  try {
    readdirSync(root, { recursive: true, withFileTypes: true }).forEach((entry) => {
      const relative = path
        .relative(root, path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join('/');

      (entry.isDirectory() ? listed.directories : listed.files).add(relative);
    });
  } catch {
    return { files: new Set(), directories: new Set() };
  }

  return listed;
};

/**
 * Pair each original with the variants built next to it.
 */
const scan = (
  root: string,
  encodings: readonly TPrecompressedEncoding[],
  { toKey, hidden }: IPrecompressedKeys,
): IPrecompressedIndex => {
  const { files, directories } = listFiles(root);
  const index: IPrecompressedIndex = {
    files,
    directories,
    encodings: new Map(),
    variants: new Map(),
  };

  files.forEach((file) => {
    const available = encodings.filter((encoding) =>
      files.has(`${file}${PRECOMPRESSED_SUFFIXES[encoding]}`),
    );

    // The file server hides the shell and every sidecar of it; only negotiation is skipped here.
    if (!available.length || (hidden !== undefined && toKey(`/${file}`) === hidden)) {
      return;
    }

    index.encodings.set(file, available);
    available.forEach((encoding) =>
      index.variants.set(`${file}${PRECOMPRESSED_SUFFIXES[encoding]}`, encoding),
    );
  });

  return index;
};

/**
 * Index files send tries for a directory, in its order.
 */
const getIndexNames = (option: IPrecompressedFileOptions['index']): string[] => {
  if (option === false) {
    return [];
  }

  if (option === undefined || option === true) {
    return ['index.html'];
  }

  return Array.isArray(option) ? option : [option];
};

/**
 * Vary value of a response, whatever shape an earlier hook stored it in.
 */
const readVary = (value: ReturnType<ServerResponse['getHeader']>): string =>
  Array.isArray(value) ? value.join(', ') : String(value ?? '');

/**
 * Serve `.br` and `.gz` files built next to the originals: the variant goes out with the
 * original type, its own length, a per-coding ETag and `Vary: Accept-Encoding`, so nothing is
 * compressed at request time. Range requests get the original, which keeps byte ranges valid.
 * Returns undefined when the root holds no variant of the configured codings.
 */
const createPrecompressed = (
  root: string,
  configured: Iterable<unknown>,
  { etag, index: indexOption, setHeaders }: IPrecompressedFileOptions,
  keys: IPrecompressedKeys,
): IPrecompressed | undefined => {
  const encodings = readPrecompressedEncodings(configured);
  const index = encodings.length ? scan(root, encodings, keys) : undefined;

  if (!index?.variants.size) {
    return undefined;
  }

  const indexNames = getIndexNames(indexOption);
  const negotiated = new WeakSet<ServerResponse>();
  const described = new WeakSet<ServerResponse>();

  /**
   * What send appends to reach the file it opens: an index name for a directory, a configured
   * extension for a missing extensionless path, nothing for a listed file.
   */
  const findOriginal = (relative: string, extensions: unknown): string | undefined => {
    if (relative === '' || relative.endsWith('/')) {
      return indexNames.find((name) => index.files.has(`${relative}${name}`));
    }

    if (index.files.has(relative)) {
      return '';
    }

    if (
      !Array.isArray(extensions) ||
      path.posix.extname(relative) ||
      index.directories.has(relative)
    ) {
      return undefined;
    }

    // send joins each listed extension into the path as a string, so a non-string never matches.
    const extension = (extensions as unknown[]).find(
      (name): name is string => typeof name === 'string' && index.files.has(`${relative}.${name}`),
    );

    return extension === undefined ? undefined : `.${extension}`;
  };

  /**
   * Point a request without a Range at the best variant the client accepts.
   */
  const rewrite: IPrecompressed['rewrite'] = (
    res,
    { method, url, pathname, headers, extensions },
  ) => {
    if (
      (method !== 'GET' && method !== 'HEAD') ||
      headers.range !== undefined ||
      pathname.includes('\\') ||
      pathname.includes('\0') ||
      path.posix.normalize(pathname) !== pathname
    ) {
      return undefined;
    }

    const relative = pathname.slice(1);
    const suffix = findOriginal(relative, extensions);
    const available =
      suffix === undefined ? undefined : index.encodings.get(`${relative}${suffix}`);
    const encoding = available && negotiateEncoding(headers['accept-encoding'], available);

    if (suffix === undefined || !encoding) {
      return undefined;
    }

    const [rawPath = ''] = url.split(/[?#]/, 1);

    negotiated.add(res);

    return `${rawPath}${encodeURIComponent(suffix)}${PRECOMPRESSED_SUFFIXES[encoding]}${url.slice(rawPath.length)}`;
  };

  /**
   * Describe a negotiated variant as its original. The cache policy and the caller's hook run
   * first with the original's path and the variant's stat; the coding headers then win, Vary keeps
   * what the hook added and an ETag the hook set gains the coding like the stat tag does.
   */
  const setVariantHeaders: TSetHeaders = (res, filePath, stat) => {
    const relative = path.relative(root, filePath).split(path.sep).join('/');
    const encoding = negotiated.has(res) ? index.variants.get(relative) : undefined;
    const source = encoding
      ? filePath.slice(0, -PRECOMPRESSED_SUFFIXES[encoding].length)
      : filePath;

    setHeaders?.(res, source, stat);

    if (encoding || index.encodings.has(relative)) {
      res.setHeader('Vary', mergeVary(readVary(res.getHeader('Vary')), 'Accept-Encoding'));
    }

    if (!encoding) {
      return;
    }

    described.add(res);
    res.setHeader('Content-Encoding', encoding);

    // send types the file it opens only when no type is set, which would name the sidecar.
    if (!res.hasHeader('Content-Type')) {
      res.setHeader(
        'Content-Type',
        mime.contentType(path.extname(source)) || 'application/octet-stream',
      );
    }

    // A Range request is answered from the original, so the coded bytes are never ranged.
    res.setHeader('Accept-Ranges', 'none');

    // send keeps an ETag that is already set, so each coding gets its own weak tag here.
    const hookTag = res.getHeader('ETag');

    if (hookTag !== undefined) {
      const inner = String(hookTag)
        .replace(/^W\//, '')
        .replace(/^"(.*)"$/, '$1');

      res.setHeader('ETag', `W/"${inner}-${encoding}"`);
    } else if (etag !== false) {
      res.setHeader(
        'ETag',
        `W/"${stat.size.toString(16)}-${stat.mtime.getTime().toString(16)}-${encoding}"`,
      );
    }
  };

  return {
    rewrite,
    isDescribed: (res) => described.has(res),
    release: (res) => {
      // Whatever handles the error next must not label its own body with the variant's coding.
      if (described.has(res) && !res.headersSent) {
        VARIANT_HEADERS.forEach((name) => res.removeHeader(name));
      }

      negotiated.delete(res);
      described.delete(res);
    },
    setHeaders: setVariantHeaders,
  };
};

export type {
  IPrecompressed,
  IPrecompressedFileOptions,
  IPrecompressedKeys,
  IVariantRequest,
  TPrecompressedEncoding,
};

export default createPrecompressed;
