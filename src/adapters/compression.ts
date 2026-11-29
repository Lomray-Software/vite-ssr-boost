/**
 * Content codings the kit can produce, in server preference order.
 */
export type TEncoding = 'br' | 'deflate' | 'gzip';

/**
 * Codings available through the Fetch CompressionStream on edge runtimes.
 */
export type TCompressionFormat = 'deflate' | 'gzip';

export interface ICompressionOptions<TFormat extends TEncoding = TCompressionFormat> {
  /** Pin one encoding instead of negotiating every supported one. */
  format?: TFormat;
  /** Leave bodies with a known Content-Length below this many bytes unencoded. Default: 1024. */
  threshold?: number;
}

export type TCompression = boolean | ICompressionOptions;

export interface ICompressionTransport<TFormat extends TEncoding> {
  /** Supported codings, most preferred first. */
  formats: readonly TFormat[];
  create: (format: TFormat) => ReadableWritablePair<Uint8Array, BufferSource>;
}

const DEFAULT_THRESHOLD = 1024;

const ENCODING_ORDER: readonly TEncoding[] = ['br', 'gzip', 'deflate'];

const EDGE_FORMATS: readonly TCompressionFormat[] = ['gzip', 'deflate'];

const COMPRESSIBLE_TYPE =
  /^(?:text\/(?!event-stream)|image\/svg\+xml|application\/(?:[\w.-]+\+)?(?:json|xml|javascript|ecmascript|wasm|graphql)|application\/x-www-form-urlencoded)/i;

/** RFC 9110 qvalue: 0 to 1 with at most three decimals. */
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/** Legacy coding names clients still send, as RFC 9110 maps them. */
const ENCODING_ALIASES: Readonly<Record<string, string>> = { 'x-gzip': 'gzip' };

/**
 * Quality of one Accept-Encoding member; a q parameter without a valid qvalue (`q`, `q=`, `q=2`)
 * makes the coding unacceptable.
 */
const readQuality = (params: string[]): number => {
  const param = params.map((item) => item.trim()).find((item) => /^q\s*(?:=|$)/i.test(item));

  if (param === undefined) {
    return 1;
  }

  const [, value = ''] = /^q\s*=\s*(.*)$/i.exec(param) ?? [];

  return QVALUE.test(value) ? Number(value) : 0;
};

/**
 * Pick the coding with the highest client quality; ties keep the server order. A coding is chosen
 * only when the client rates it at least as high as identity: identity is acceptable unless
 * listed with q=0 or excluded by `*;q=0`, and when unlisted it ranks with the lowest quality the
 * client gave, so `gzip;q=0.5` alone still gets gzip while `identity, gzip;q=0.5` does not.
 * Returns undefined for identity; the kit never answers 406.
 */
const negotiateEncoding = <TFormat extends TEncoding>(
  header: string | null | undefined,
  supported: readonly TFormat[],
): TFormat | undefined => {
  if (!header) {
    return undefined;
  }

  const qualities = new Map<string, number>();

  header.split(',').forEach((part) => {
    const [encoding = '', ...params] = part.split(';');
    const token = encoding.trim().toLowerCase();
    const name = Object.hasOwn(ENCODING_ALIASES, token) ? ENCODING_ALIASES[token] : token;

    if (name) {
      qualities.set(name, Math.max(qualities.get(name) ?? 0, readQuality(params)));
    }
  });

  const wildcard = qualities.get('*');
  const listed = [...qualities.values()].filter((quality) => quality > 0);
  const identity =
    qualities.get('identity') ?? wildcard ?? (listed.length ? Math.min(...listed) : 1);
  let best: TFormat | undefined;
  let bestQuality = 0;

  [...supported]
    .sort((left, right) => ENCODING_ORDER.indexOf(left) - ENCODING_ORDER.indexOf(right))
    .forEach((format) => {
      const quality = qualities.get(format) ?? wildcard ?? 0;

      if (quality > bestQuality) {
        best = format;
        bestQuality = quality;
      }
    });

  return bestQuality >= identity ? best : undefined;
};

/**
 * Merge a token into a Vary header value without duplicating it.
 */
const mergeVary = (current: string | null | undefined, value: string): string => {
  const items =
    current
      ?.split(',')
      .map((item) => item.trim())
      .filter(Boolean) ?? [];
  const lowered = new Set(items.map((item) => item.toLowerCase()));

  if (lowered.has('*') || lowered.has(value.toLowerCase())) {
    return items.join(', ');
  }

  return [...items, value].join(', ');
};

/**
 * Rebuild a response with new headers around the same body.
 */
const withHeaders = (
  response: Response,
  headers: Headers,
  body: BodyInit | null = response.body,
): Response =>
  new Response(body, { headers, status: response.status, statusText: response.statusText });

/**
 * Weak form of an entity tag: encoded bytes differ from the original's, so a strong tag no longer
 * names them.
 */
const weakenEtag = (etag: string): string => (etag.startsWith('W/') ? etag : `W/${etag}`);

/**
 * Check compression options once, when the adapter is created, so a typo fails at startup
 * instead of silently serving identity. Returns undefined when compression is off.
 */
const resolveCompression = <TFormat extends TEncoding>(
  compression: boolean | ICompressionOptions<TFormat> | undefined,
  formats: readonly TFormat[],
): ICompressionOptions<TFormat> | undefined => {
  if (!compression) {
    return undefined;
  }

  const options = compression === true ? {} : { ...compression };
  const { format, threshold } = options;

  if (format !== undefined && !formats.includes(format)) {
    throw new TypeError(
      `Unsupported compression format: ${String(format)}. Use one of: ${formats.join(', ')}.`,
    );
  }

  if (threshold !== undefined && !(Number.isFinite(threshold) && threshold >= 0)) {
    throw new TypeError(
      `Invalid compression threshold: ${String(threshold)}. Use a byte count of 0 or more.`,
    );
  }

  return options;
};

/**
 * Compress an eligible response through the given transport.
 * Informational, empty, partial, already encoded and no-transform responses, event streams and
 * declared types that do not benefit from compression (images, archives) pass through untouched.
 * Every other response varies on Accept-Encoding, HEAD and 304 included, because the matching GET
 * is negotiated. Whenever a coding is negotiated the ETag is weakened, also for a body of known
 * length below the threshold that stays identity, so a GET, its HEAD and its 304 carry the same
 * validator whatever length each one declares. Only a body at or above the threshold, or of
 * unknown length, is encoded. HEAD and 304 then get the headers the encoded GET would carry (no
 * identity Content-Length; HEAD also its Content-Encoding and no body) without encoding anything.
 */
const compressWith = <TFormat extends TEncoding>(
  request: Request,
  response: Response,
  { format: configured, threshold = DEFAULT_THRESHOLD }: ICompressionOptions<TFormat>,
  transport: ICompressionTransport<TFormat>,
): Response => {
  const type = response.headers.get('Content-Type') ?? '';

  if (
    response.bodyUsed ||
    response.status < 200 ||
    [204, 205, 206].includes(response.status) ||
    response.headers.has('Content-Encoding') ||
    response.headers.has('Content-Range') ||
    response.headers.get('Cache-Control')?.toLowerCase().includes('no-transform') ||
    (type !== '' && !COMPRESSIBLE_TYPE.test(type))
  ) {
    return response;
  }

  const headers = new Headers(response.headers);

  headers.set('Vary', mergeVary(headers.get('Vary'), 'Accept-Encoding'));

  const length = Number(response.headers.get('Content-Length') ?? Number.NaN);
  const isHead = request.method === 'HEAD';
  const isNotModified = response.status === 304;
  const formats = configured
    ? transport.formats.filter((format) => format === configured)
    : transport.formats;
  const format =
    !response.body && !isHead && !isNotModified
      ? undefined
      : negotiateEncoding(request.headers.get('Accept-Encoding'), formats);

  if (!format) {
    return withHeaders(response, headers);
  }

  const etag = headers.get('ETag');

  if (etag) {
    headers.set('ETag', weakenEtag(etag));
  }

  // A small body is not worth a coding; it keeps its length and the weak tag of its variant.
  if (Number.isFinite(length) && length < threshold) {
    return withHeaders(response, headers);
  }

  headers.delete('Content-Length');

  // A 304 carries the encoded GET's validator only; Content-Encoding stays a 200 header.
  if (isNotModified) {
    return withHeaders(response, headers);
  }

  headers.set('Content-Encoding', format);

  // A HEAD answer carries no body, so the identity bytes never go out labelled as encoded.
  if (isHead) {
    response.body?.cancel().catch(() => undefined);

    return withHeaders(response, headers, null);
  }

  if (!response.body) {
    return withHeaders(response, headers);
  }

  return withHeaders(response, headers, response.body.pipeThrough(transport.create(format)));
};

/**
 * Compression step of an adapter: the response unchanged, or a negotiated encoded copy.
 */
type TCompress = (request: Request, response: Response) => Response;

/**
 * Build the edge compression step with the runtime CompressionStream (gzip or deflate).
 * Options are checked here, once; runtimes without CompressionStream pass responses through.
 */
const createEdgeCompression = (compression: TCompression = false): TCompress => {
  const options = resolveCompression(compression, EDGE_FORMATS);

  if (!options) {
    return (_request, response) => response;
  }

  const transport: ICompressionTransport<TCompressionFormat> = {
    formats: EDGE_FORMATS,
    create: (format) => new CompressionStream(format),
  };

  return (request, response) =>
    typeof CompressionStream === 'function'
      ? compressWith(request, response, options, transport)
      : response;
};

/**
 * Compress one eligible response with the runtime CompressionStream (gzip or deflate).
 */
const compressResponse = (
  request: Request,
  response: Response,
  compression: TCompression = false,
): Response => createEdgeCompression(compression)(request, response);

export type { TCompress };

export {
  compressWith,
  createEdgeCompression,
  mergeVary,
  negotiateEncoding,
  resolveCompression,
  weakenEtag,
};

export default compressResponse;
