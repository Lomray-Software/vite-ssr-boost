import { finished } from 'node:stream';
import type { Transform } from 'node:stream';
import { types } from 'node:util';
import { constants, createBrotliCompress, createDeflate, createGzip } from 'node:zlib';
import type { Zlib } from 'node:zlib';
import { compressWith, resolveCompression } from '@adapters/compression';
import type { ICompressionOptions, TCompress, TEncoding } from '@adapters/compression';
import { bindNodeBody } from '@node/node-body';

export interface INodeCompressionOptions extends ICompressionOptions<TEncoding> {
  /** Brotli quality for streamed documents (0-11). Default: 4. */
  brotliQuality?: number;
  /** gzip and deflate level for streamed documents (0-9). Default: 6. */
  gzipLevel?: number;
}

export type TNodeCompression = boolean | INodeCompressionOptions;

const NODE_FORMATS: readonly TEncoding[] = ['br', 'gzip', 'deflate'];

const BROTLI_WINDOW_BITS = 19;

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
          // A 512 KiB window (default 4 MiB) costs no compression ratio on documents up to that size
          // and keeps the native encoder small enough not to force full GCs under load.
          [constants.BROTLI_PARAM_LGWIN]: BROTLI_WINDOW_BITS,
        },
      }),
      flushKind: constants.BROTLI_OPERATION_FLUSH,
    };
  }

  const create = format === 'gzip' ? createGzip : createDeflate;

  return { stream: create({ level: gzipLevel }), flushKind: constants.Z_SYNC_FLUSH };
};

/**
 * Error for a zlib stream that closed before the body was fully written.
 */
const closedEarly = (options?: ErrorOptions): Error =>
  new Error('Compression stream closed before the body ended.', options);

/**
 * Why a zlib stream stopped early: its own error, or a premature close.
 */
const failureOf = (stream: Transform): Error => stream.errored ?? closedEarly();

/**
 * Bytes of a body chunk as a Uint8Array view zlib accepts. Strings are encoded as UTF-8, as the
 * Node transport writes them; anything else fails the body instead of encoding nothing.
 */
const toBytes = (chunk: unknown): Uint8Array => {
  if (chunk instanceof Uint8Array) {
    return chunk;
  }

  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }

  // Unlike instanceof, this also accepts buffers from another realm (vm, worker messages).
  if (types.isAnyArrayBuffer(chunk)) {
    return new Uint8Array(chunk);
  }

  if (typeof chunk === 'string') {
    return Buffer.from(chunk);
  }

  throw new TypeError('Response body chunks must be bytes or strings.');
};

/**
 * Feed a zlib stream from the Web body and flush once per event-loop turn.
 * Chunks written in one turn share one flush: everything the renderer has written is decodable
 * before the loop moves on, and a synchronous burst is not split into tiny blocks. A write
 * resolves as soon as zlib accepts the chunk, or on drain when its buffer is full. A rejected
 * write does not abort the sink, so a chunk that cannot be written destroys zlib itself: the
 * readable side, or the Node transport piping it, fails instead of waiting for the end.
 */
const toWritable = ({ stream, flushKind }: IEncoder): WritableStream<BufferSource | string> => {
  let isScheduled = false;

  /**
   * Emit everything written so far as a complete block, unless the body already ended: end()
   * finishes the stream, which flushes anyway.
   */
  const flush = (): void => {
    isScheduled = false;

    if (!stream.destroyed && !stream.writableEnded) {
      (stream as Transform & Zlib).flush(flushKind);
    }
  };

  return new WritableStream<BufferSource | string>({
    /**
     * A zlib stream destroyed before it finished (the client went away) errors the writable
     * side, so the pipe cancels the rendering source instead of leaving it suspended.
     */
    start: (controller) => {
      stream.once('close', () => {
        if (!stream.writableFinished) {
          controller.error(failureOf(stream));
        }
      });
    },
    write: (chunk) => {
      if (stream.destroyed) {
        throw failureOf(stream);
      }

      let hasRoom: boolean;

      try {
        hasRoom = stream.write(toBytes(chunk));
      } catch (error) {
        stream.destroy(error as Error);

        throw error;
      }

      if (!isScheduled) {
        isScheduled = true;
        setImmediate(flush);
      }

      if (hasRoom) {
        return;
      }

      return new Promise<void>((resolve, reject) => {
        /**
         * Settle the pending write once zlib has room again or is gone.
         */
        const settle = (error?: Error): void => {
          stream.off('drain', onDrain);
          stream.off('close', onClose);

          if (error) {
            reject(error);
          } else {
            resolve();
          }
        };
        const onDrain = (): void => settle();
        const onClose = (): void => settle(failureOf(stream));

        stream.once('drain', onDrain);
        stream.once('close', onClose);
      });
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        const cleanup = finished(stream, { readable: false }, (error) => {
          cleanup();

          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });

        stream.end();
      }),
    abort: (reason: unknown) => {
      stream.destroy(
        reason instanceof Error
          ? reason
          : closedEarly(reason === undefined ? undefined : { cause: reason }),
      );
    },
  });
};

/**
 * Expose zlib output as a Web body. The body is lazy: zlib output is read only once the body is
 * read. Until then a Node transport may claim the zlib stream itself with takeNodeBody(), which
 * locks the Web body for good; a body that was read or cancelled is never handed over.
 */
const toReadable = (stream: Transform): ReadableStream<Uint8Array> => {
  let isTouched = false;
  let isSettled = false;

  /**
   * Read zlib one chunk per pull. The stream pauses before the chunk is enqueued, so a read that
   * is still pending pulls again and resumes it.
   */
  const attach = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    stream.on('data', (chunk: Buffer) => {
      if (isSettled) {
        return;
      }

      stream.pause();
      // zlib output is a view into the encoder's own buffer: the reader gets a copy.
      controller.enqueue(new Uint8Array(chunk));
    });
    finished(stream, { writable: false }, (error) => {
      if (isSettled) {
        return;
      }

      isSettled = true;

      if (error) {
        controller.error(error);
      } else {
        controller.close();
      }
    });
  };

  const readable = new ReadableStream<Uint8Array>(
    {
      pull: (controller) => {
        if (!isTouched) {
          isTouched = true;
          attach(controller);
        }

        stream.resume();
      },
      cancel: () => {
        isTouched = true;
        isSettled = true;
        stream.destroy();
      },
    },
    // No pull runs before the first read, so an unread body stays untouched and claimable.
    { highWaterMark: 0 },
  );

  bindNodeBody(readable, () => {
    if (isTouched) {
      return undefined;
    }

    isTouched = true;
    readable.getReader();

    return stream;
  });

  return readable;
};

/**
 * Expose a zlib stream as a Web stream pair whose readable side Node transports can bypass.
 */
const toFlushingPair = (
  encoder: IEncoder,
): ReadableWritablePair<Uint8Array, BufferSource | string> => {
  /**
   * Errors reach the Web sides through write, close and finished(); this listener only keeps an
   * unread stream's error from becoming an uncaught exception.
   */
  encoder.stream.on('error', () => undefined);

  return { readable: toReadable(encoder.stream), writable: toWritable(encoder) };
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
