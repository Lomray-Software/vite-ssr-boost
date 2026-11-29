import { Readable, Writable } from 'node:stream';
import type { Transform } from 'node:stream';
import { constants, createBrotliCompress, createDeflate, createGzip } from 'node:zlib';
import type { Zlib } from 'node:zlib';
import { compressWith, resolveCompression } from '@adapters/compression';
import type { ICompressionOptions, TCompress, TEncoding } from '@adapters/compression';

export interface INodeCompressionOptions extends ICompressionOptions<TEncoding> {
  /** Brotli quality for streamed documents (0-11). Default: 4. */
  brotliQuality?: number;
  /** gzip and deflate level for streamed documents (0-9). Default: 6. */
  gzipLevel?: number;
}

export type TNodeCompression = boolean | INodeCompressionOptions;

const NODE_FORMATS: readonly TEncoding[] = ['br', 'gzip', 'deflate'];

interface IEncoder {
  stream: Transform;
  /** Flush that ends the pending block without resetting the window or dictionary. */
  flushKind: number;
}

/**
 * Create a zlib stream for one response coding.
 */
const createEncoder = (
  format: TEncoding,
  { brotliQuality = 4, gzipLevel = 6 }: INodeCompressionOptions,
): IEncoder => {
  if (format === 'br') {
    return {
      stream: createBrotliCompress({
        params: {
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_QUALITY]: brotliQuality,
        },
      }),
      flushKind: constants.BROTLI_OPERATION_FLUSH,
    };
  }

  const create = format === 'gzip' ? createGzip : createDeflate;

  return { stream: create({ level: gzipLevel }), flushKind: constants.Z_SYNC_FLUSH };
};

/**
 * Expose a zlib stream as a web stream pair with byte-sized backpressure.
 * Chunks written in one event-loop turn share one flush: everything the renderer has written is
 * decodable before the loop moves on, and a synchronous burst is not split into tiny blocks.
 */
const toFlushingPair = ({
  stream,
  flushKind,
}: IEncoder): ReadableWritablePair<Uint8Array, BufferSource> => {
  const writer = (Writable.toWeb(stream) as WritableStream<BufferSource>).getWriter();
  let isScheduled = false;

  /**
   * Emit everything written so far as a complete block.
   */
  const flush = (): void => {
    isScheduled = false;

    if (!stream.destroyed && !stream.writableEnded) {
      (stream as Transform & Zlib).flush(flushKind);
    }
  };

  return {
    readable: Readable.toWeb(stream, {
      strategy: {
        highWaterMark: stream.readableHighWaterMark,
        size: (chunk: Uint8Array) => chunk.byteLength,
      },
    }) as ReadableStream<Uint8Array>,
    writable: new WritableStream<BufferSource>({
      /**
       * A destroyed zlib stream (the client went away) errors the writable side, so the pipe
       * cancels the rendering source instead of leaving it suspended.
       */
      start: (controller) => {
        writer.closed.catch((error: unknown) => controller.error(error));
      },
      /**
       * Hand the chunk to zlib and schedule one flush for this turn.
       */
      write: async (chunk) => {
        await writer.write(chunk);

        if (!isScheduled) {
          isScheduled = true;
          setImmediate(flush);
        }
      },
      close: () => writer.close(),
      abort: (reason) => writer.abort(reason),
    }),
  };
};

/**
 * Integer setting within its range, or a startup error naming it.
 */
const assertLevel = (name: string, value: number | undefined, max: number): void => {
  if (value !== undefined && !(Number.isInteger(value) && value >= 0 && value <= max)) {
    throw new TypeError(`Invalid compression ${name}: ${String(value)}. Use an integer 0-${max}.`);
  }
};

/**
 * Check Node compression options once, when the adapter is created. Returns undefined when
 * compression is off.
 */
const resolveNodeCompression = (
  compression: TNodeCompression | undefined,
): INodeCompressionOptions | undefined => {
  const options = resolveCompression<TEncoding>(compression, NODE_FORMATS);

  if (options) {
    const { brotliQuality, gzipLevel } = options as INodeCompressionOptions;

    assertLevel('brotliQuality', brotliQuality, 11);
    assertLevel('gzipLevel', gzipLevel, 9);
  }

  return options;
};

/**
 * Build the Node compression step: Brotli, gzip or deflate streamed with one flush per event-loop
 * turn, so browsers render the shell while React is suspended. Options are checked here, once.
 */
const createNodeCompression = (compression: TNodeCompression | undefined): TCompress => {
  const options = resolveNodeCompression(compression);

  if (!options) {
    return (_request, response) => response;
  }

  const transport = {
    formats: NODE_FORMATS,
    create: (format: TEncoding) => toFlushingPair(createEncoder(format, options)),
  };

  return (request, response) => compressWith(request, response, options, transport);
};

/**
 * Stream-compress one eligible response with Brotli, gzip or deflate.
 */
const compressNodeResponse = (
  request: Request,
  response: Response,
  compression: TNodeCompression = false,
): Response => createNodeCompression(compression)(request, response);

export { createNodeCompression, resolveNodeCompression };

export default compressNodeResponse;
