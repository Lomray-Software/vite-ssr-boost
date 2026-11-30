// @vitest-environment node
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough, Transform } from 'node:stream';
import { runInNewContext } from 'node:vm';
import {
  brotliDecompressSync,
  createBrotliDecompress,
  gunzipSync,
  inflateSync,
} from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import compressResponse from '@node/compress-response';
import { bindNodeBody, takeNodeBody } from '@node/node-body';
import writeFetchResponse from '@node/write-fetch-response';

const encoder = new TextEncoder();
const servers: http.Server[] = [];

/**
 * Serve every request through the Node transport with streaming compression on.
 */
const serve = async (
  respond: () => Response,
  rewrap: (response: Response) => Response = (response) => response,
): Promise<number> => {
  const server = http.createServer((req, res) => {
    const request = new Request(`http://localhost${req.url ?? '/'}`, {
      headers: { 'Accept-Encoding': String(req.headers['accept-encoding'] ?? '') },
    });

    void writeFetchResponse(res, rewrap(compressResponse(request, respond(), true)));
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return (server.address() as AddressInfo).port;
};

/**
 * Request the document as a Brotli-capable browser.
 */
const get = (port: number): Promise<http.IncomingMessage> =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/', headers: { 'Accept-Encoding': 'gzip, br' } }, resolve)
      .once('error', reject);
  });

/**
 * A fake Node response; by default it reports a full transport on its first write.
 */
const createFullResponse = ({ isFullOnFirstWrite = true } = {}) => {
  const chunks: Buffer[] = [];

  return Object.assign(new EventEmitter(), {
    chunks,
    appendHeader: vi.fn(),
    destroy: vi.fn(function destroy(this: { destroyed: boolean }) {
      this.destroyed = true;
    }),
    destroyed: false,
    end: vi.fn(function end(this: { writableEnded: boolean }) {
      this.writableEnded = true;
    }),
    headersSent: false,
    setHeader: vi.fn(),
    statusCode: 0,
    writableEnded: false,
    write: vi.fn((chunk: Buffer) => {
      chunks.push(chunk);

      return !isFullOnFirstWrite || chunks.length !== 1;
    }),
  });
};

/**
 * A compressed response for a client that accepts only the given coding.
 */
const compress = (encoding: string, response: Response): Response =>
  compressResponse(
    new Request('http://localhost/', { headers: { 'Accept-Encoding': encoding } }),
    response,
    true,
  );

/**
 * Decode a whole compressed body.
 */
const decode = (encoding: string, chunks: Uint8Array[]): string => {
  const decoders: Record<string, (input: Buffer) => Buffer> = {
    br: brotliDecompressSync,
    deflate: inflateSync,
  };
  const decompress = decoders[encoding] ?? gunzipSync;

  return decompress(Buffer.concat(chunks)).toString();
};

/**
 * Collect a Node stream until it ends.
 */
const collect = async (stream: AsyncIterable<Buffer>): Promise<Buffer[]> => {
  const chunks: Buffer[] = [];

  for await (const chunk of stream) {
    chunks.push(chunk);
  }

  return chunks;
};

/**
 * Let the event loop run the given number of turns.
 */
const turns = async (count: number): Promise<void> => {
  for (let index = 0; index < count; index++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const html = { 'Content-Type': 'text/html' };

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe('Compressed bodies on the Node transport', () => {
  it('delivers a decodable Brotli shell before the rendering source ends', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const port = await serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              source = controller;
              controller.enqueue(encoder.encode('<html>shell'));
            },
          }),
          { headers: html },
        ),
    );
    const response = await get(port);
    const decoder = createBrotliDecompress();
    const decoded: string[] = [];
    const ended = new Promise((resolve) => decoder.once('end', resolve));

    expect(response.headers['content-encoding']).toBe('br');
    decoder.on('data', (chunk: Buffer) => decoded.push(chunk.toString()));
    response.pipe(decoder);

    await expect.poll(() => decoded.join('')).toBe('<html>shell');
    source.enqueue(encoder.encode('-footer</html>'));
    source.close();
    await ended;
    expect(decoded.join('')).toBe('<html>shell-footer</html>');
  });

  it('holds the renderer while a slow client reads Brotli and keeps every byte', async () => {
    const parts = Array.from({ length: 128 }, () => randomBytes(48 * 1024).toString('base64'));
    const expected = createHash('sha256').update(parts.join('')).digest('hex');
    let pulled = 0;
    const port = await serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (pulled === parts.length) {
                controller.close();

                return;
              }

              controller.enqueue(encoder.encode(parts[pulled++]));
            },
          }),
          { headers: html },
        ),
    );
    const response = await get(port);

    response.pause();

    let previous = -1;

    while (previous !== pulled) {
      previous = pulled;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(pulled).toBeLessThan(parts.length);

    const decoder = createBrotliDecompress();
    const hash = createHash('sha256');
    const ended = new Promise((resolve) => decoder.once('end', resolve));

    decoder.on('data', (chunk: Buffer) => hash.update(chunk));
    response.pipe(decoder);
    await ended;
    expect(hash.digest('hex')).toBe(expected);
  });

  it('cancels the rendering source when the client goes away mid-stream', async () => {
    let isCancelled = false;
    const port = await serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('<html>shell'));
            },
            cancel() {
              isCancelled = true;
            },
          }),
          { headers: html },
        ),
    );
    const response = await get(port);

    await new Promise((resolve) => response.once('data', resolve));
    response.destroy();
    await expect.poll(() => isCancelled).toBe(true);
  });

  it('serves a rewrapped compressed body through the reader loop', async () => {
    const port = await serve(
      () => new Response('<html>wrapped</html>', { headers: html }),
      (compressed) =>
        new Response(compressed.body!.pipeThrough(new TransformStream()), {
          headers: compressed.headers,
        }),
    );
    const response = await get(port);
    const decoder = createBrotliDecompress();
    const decoded: string[] = [];
    const ended = new Promise((resolve) => decoder.once('end', resolve));

    expect(response.headers['content-encoding']).toBe('br');
    decoder.on('data', (chunk: Buffer) => decoded.push(chunk.toString()));
    response.pipe(decoder);
    await ended;
    expect(decoded.join('')).toBe('<html>wrapped</html>');
  });

  it('pipes a bound Node body without reading the Web body and pauses until drain', async () => {
    const source = new PassThrough();
    const body = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('The Web body must stay unread.');
      },
    });
    const res = createFullResponse();

    bindNodeBody(body, () => source);

    const pending = writeFetchResponse(res as never, new Response(body));

    source.write('one');
    await vi.waitFor(() => expect(res.write).toHaveBeenCalledOnce());
    expect(source.isPaused()).toBe(true);
    source.end('two');
    await new Promise((resolve) => setImmediate(resolve));
    expect(res.write).toHaveBeenCalledOnce();

    res.emit('drain');
    await pending;

    expect(Buffer.concat(res.chunks).toString()).toBe('onetwo');
    expect(res.end).toHaveBeenCalledOnce();
    expect(res.destroy).not.toHaveBeenCalled();
  });

  it('fails the response when the bound body closes before it ends', async () => {
    const source = new PassThrough();
    const body = new ReadableStream<Uint8Array>();
    const res = createFullResponse();

    bindNodeBody(body, () => source);

    const pending = writeFetchResponse(res as never, new Response(body));

    source.destroy();
    await pending;

    expect(res.destroy).toHaveBeenCalledWith(expect.any(Error));
    expect(res.end).not.toHaveBeenCalled();
  });

  it('hands a bound body over once and never a locked or foreign one', () => {
    const source = new PassThrough();
    const bound = new ReadableStream<Uint8Array>();
    const locked = new ReadableStream<Uint8Array>();

    bindNodeBody(bound, () => source);
    bindNodeBody(locked, () => new PassThrough());
    locked.getReader();

    expect(takeNodeBody(new ReadableStream<Uint8Array>())).toBeUndefined();
    expect(takeNodeBody(locked)).toBeUndefined();
    expect(takeNodeBody(bound)).toBe(source);
    expect(takeNodeBody(bound)).toBeUndefined();
  });

  it.each(['br', 'gzip', 'deflate'])(
    'hands the %s encoder of a compressed body over and locks the Web body',
    async (encoding) => {
      const compressed = compress(encoding, new Response('<html>direct</html>', { headers: html }));
      const body = compressed.body!;

      // A later layer may claim the body turns after it was made: nothing may have read it since.
      await new Promise((resolve) => setImmediate(resolve));

      const stream = takeNodeBody(body);

      expect(compressed.headers.get('Content-Encoding')).toBe(encoding);
      expect(stream).toBeInstanceOf(Transform);
      // The Web side never started reading: every encoded byte is still the claimer's.
      expect(stream!.listenerCount('data')).toBe(0);
      expect(body.locked).toBe(true);
      expect(() => compressed.clone()).toThrow(TypeError);
      await expect(body.cancel()).rejects.toThrow(TypeError);
      expect(takeNodeBody(body)).toBeUndefined();
      expect(decode(encoding, await collect(stream!))).toBe('<html>direct</html>');
    },
  );

  it('never hands over a body that was read once and released', async () => {
    const parts = ['<html>first', '-second</html>'];
    let pulled = 0;
    const compressed = compress(
      'br',
      new Response(
        new ReadableStream<string>({
          async pull(controller) {
            if (pulled === parts.length) {
              controller.close();

              return;
            }

            await turns(2);
            controller.enqueue(parts[pulled++]);
          },
        }),
        { headers: html },
      ),
    );
    const reader = compressed.body!.getReader();
    const first = await reader.read();

    reader.releaseLock();
    expect(takeNodeBody(compressed.body!)).toBeUndefined();

    const res = createFullResponse({ isFullOnFirstWrite: false });

    await writeFetchResponse(res as never, compressed);

    expect(decode('br', [first.value!, ...res.chunks])).toBe('<html>first-second</html>');
    expect(res.end).toHaveBeenCalledOnce();
  });

  it('encodes string chunks as UTF-8', async () => {
    const compressed = compress(
      'br',
      new Response(
        new ReadableStream<string>({
          start(controller) {
            controller.enqueue('<html>');
            controller.enqueue('héllo</html>');
            controller.close();
          },
        }),
        { headers: html },
      ),
    );

    expect(decode('br', await collect(takeNodeBody(compressed.body!)!))).toBe('<html>héllo</html>');
  });

  it('resolves two pending Web reads across separately flushed chunks', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const compressed = compress(
      'br',
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            source = controller;
          },
        }),
        { headers: html },
      ),
    );
    const reader = compressed.body!.getReader();
    const reads = [reader.read(), reader.read()];

    source.enqueue(encoder.encode('<html>one'));
    await turns(3);
    source.enqueue(encoder.encode('-two</html>'));
    await turns(3);

    const [first, second] = await Promise.all(reads);

    expect(first.done).toBe(false);
    expect(second.done).toBe(false);
    source.close();

    const chunks = [first.value!, second.value!];

    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      chunks.push(chunk.value);
    }

    expect(decode('br', chunks)).toBe('<html>one-two</html>');
  });

  it('gives every Web read a chunk of its own the reader may transfer', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const compressed = compress(
      'br',
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            source = controller;
          },
        }),
        { headers: html },
      ),
    );
    const reader = compressed.body!.getReader();
    const chunks: Uint8Array[] = [];
    const reading = (async () => {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        // Transferring detaches the buffer: it must not be the encoder's own output buffer.
        const buffer = structuredClone(chunk.value.buffer, { transfer: [chunk.value.buffer] });

        chunks.push(new Uint8Array(buffer));
      }
    })();

    for (const part of ['<html>one', '-two', '-three</html>']) {
      source.enqueue(encoder.encode(part));
      await turns(3);
    }

    source.close();
    await reading;
    expect(decode('br', chunks)).toBe('<html>one-two-three</html>');
  });

  it('cancels the rendering source when the response is gone before the body is written', async () => {
    let isCancelled = false;
    const res = createFullResponse();
    const compressed = compress(
      'br',
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('<html>shell'));
          },
          cancel() {
            isCancelled = true;
          },
        }),
        { headers: html },
      ),
    );

    res.destroyed = true;
    await writeFetchResponse(res as never, compressed);

    await expect.poll(() => isCancelled).toBe(true);
    expect(res.write).not.toHaveBeenCalled();
  });

  it('fails the response at once when the bound body failed before the pipe', async () => {
    const failure = new Error('encoder failed');
    const source = new PassThrough();
    const body = new ReadableStream<Uint8Array>();
    const res = createFullResponse();

    source.on('error', () => undefined);
    source.destroy(failure);
    await turns(1);
    bindNodeBody(body, () => source);
    await writeFetchResponse(res as never, new Response(body));

    expect(res.destroy).toHaveBeenCalledWith(failure);
    expect(res.write).not.toHaveBeenCalled();
  });

  it('drops the encoder when the response errors while waiting for drain', async () => {
    const source = new PassThrough();
    const body = new ReadableStream<Uint8Array>();
    const res = createFullResponse();
    const failure = new Error('socket reset');

    bindNodeBody(body, () => source);

    const pending = writeFetchResponse(res as never, new Response(body));

    source.write('one');
    await vi.waitFor(() => expect(source.isPaused()).toBe(true));
    res.emit('error', failure);
    res.emit('error', new Error('late'));
    await pending;

    expect(source.destroyed).toBe(true);
    expect(res.destroy).toHaveBeenCalledWith(failure);
    expect(res.end).not.toHaveBeenCalled();
  });

  it('cancels the rendering source with the encoder failure', async () => {
    const failure = new Error('zlib failed');
    let reason: unknown;
    const compressed = compress(
      'br',
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('<html>shell'));
          },
          cancel(cause) {
            reason = cause;
          },
        }),
        { headers: html },
      ),
    );
    const stream = takeNodeBody(compressed.body!)!;

    stream.on('error', () => undefined);
    await turns(2);
    stream.destroy(failure);

    await expect.poll(() => reason).toBe(failure);
  });

  it('cancels the rendering source with the socket error that failed the pipe', async () => {
    const failure = new Error('socket reset');
    let reason: unknown;
    const res = createFullResponse();
    const compressed = compress(
      'br',
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('<html>shell'));
          },
          cancel(cause) {
            reason = cause;
          },
        }),
        { headers: html },
      ),
    );
    const pending = writeFetchResponse(res as never, compressed);

    await vi.waitFor(() => expect(res.write).toHaveBeenCalledOnce());
    res.emit('error', failure);
    await pending;

    await expect.poll(() => reason).toBe(failure);
    expect(res.destroy).toHaveBeenCalledWith(failure);
    expect(res.end).not.toHaveBeenCalled();
  });

  it('fails a piped response and cancels the renderer on a chunk that is not bytes', async () => {
    let reason: unknown;
    const res = createFullResponse({ isFullOnFirstWrite: false });
    const compressed = compress(
      'br',
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(42 as never);
          },
          cancel(cause) {
            reason = cause;
          },
        }),
        { headers: html },
      ),
    );

    await writeFetchResponse(res as never, compressed);

    expect(res.destroy).toHaveBeenCalledWith(expect.any(TypeError));
    expect(res.end).not.toHaveBeenCalled();
    await expect.poll(() => reason).toBeInstanceOf(TypeError);
  });

  it('fails a piped response that already sent its shell on a later chunk that is not bytes', async () => {
    let reason: unknown;
    const res = createFullResponse({ isFullOnFirstWrite: false });
    const compressed = compress(
      'br',
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<html><body>shell'));
          },
          async pull(controller) {
            await vi.waitFor(() => expect(res.write).toHaveBeenCalled());
            controller.enqueue(42 as never);
          },
          cancel(cause) {
            reason = cause;
          },
        }),
        { headers: html },
      ),
    );

    await writeFetchResponse(res as never, compressed);
    // A flush scheduled for the shell runs after the failure and must stay silent.
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.chunks.length).toBeGreaterThan(0);
    expect(res.destroy).toHaveBeenCalledWith(expect.any(TypeError));
    expect(res.end).not.toHaveBeenCalled();
    await expect.poll(() => reason).toBeInstanceOf(TypeError);
  });

  it('fails a Web read of a body whose chunk is not bytes', async () => {
    const compressed = compress(
      'gzip',
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(42 as never);
          },
        }),
        { headers: html },
      ),
    );
    const reader = compressed.body!.getReader();

    await expect(reader.read()).rejects.toThrow(TypeError);
  });

  it('encodes an ArrayBuffer chunk from another realm', async () => {
    const buffer = runInNewContext(
      'Uint8Array.from("<html>realm</html>", (char) => char.charCodeAt(0)).buffer',
    ) as ArrayBuffer;
    const compressed = compress(
      'br',
      new Response(
        new ReadableStream<ArrayBuffer>({
          start(controller) {
            controller.enqueue(buffer);
            controller.close();
          },
        }),
        { headers: html },
      ),
    );

    expect(buffer instanceof ArrayBuffer).toBe(false);
    expect(decode('br', await collect(takeNodeBody(compressed.body!)!))).toBe('<html>realm</html>');
  });

  it('fails the response and drops the encoder when a socket write throws', async () => {
    const failure = new Error('write failed');
    const source = new PassThrough();
    const body = new ReadableStream<Uint8Array>();
    const res = createFullResponse();

    res.write.mockImplementation(() => {
      throw failure;
    });
    bindNodeBody(body, () => source);

    const pending = writeFetchResponse(res as never, new Response(body));

    source.write('one');
    await pending;

    expect(source.destroyed).toBe(true);
    expect(res.destroy).toHaveBeenCalledWith(failure);
    expect(res.end).not.toHaveBeenCalled();
  });

  it('drops the encoder and leaves the response alone when the client closes during drain', async () => {
    const source = new PassThrough();
    const body = new ReadableStream<Uint8Array>();
    const res = createFullResponse();

    bindNodeBody(body, () => source);

    const pending = writeFetchResponse(res as never, new Response(body));

    source.write('one');
    await vi.waitFor(() => expect(source.isPaused()).toBe(true));
    res.emit('close');
    await pending;

    expect(source.destroyed).toBe(true);
    expect(res.end).not.toHaveBeenCalled();
    expect(res.destroy).not.toHaveBeenCalled();
    expect(['close', 'drain', 'error'].map((event) => res.listenerCount(event))).toEqual([0, 0, 0]);
  });

  it('guards the response until it closed, then releases every listener', async () => {
    const source = new PassThrough();
    const body = new ReadableStream<Uint8Array>();
    const res = createFullResponse({ isFullOnFirstWrite: false });

    bindNodeBody(body, () => source);

    const pending = writeFetchResponse(res as never, new Response(body));

    source.end('done');
    await pending;

    expect(res.end).toHaveBeenCalledOnce();
    // Ending is not finishing: a failure of the final write still has a listener.
    expect(() => res.emit('error', new Error('final write failed'))).not.toThrow();

    res.emit('finish');
    res.emit('close');

    expect(['close', 'drain', 'error'].map((event) => res.listenerCount(event))).toEqual([0, 0, 0]);
  });

  it('destroys the response when ending it throws', async () => {
    const failure = new Error('end failed');
    const source = new PassThrough();
    const body = new ReadableStream<Uint8Array>();
    const res = createFullResponse({ isFullOnFirstWrite: false });

    res.end.mockImplementation(() => {
      throw failure;
    });
    // Like a Node response, a destroyed one reports its error asynchronously, then closes.
    res.destroy.mockImplementation(function destroy(this: typeof res, error?: Error) {
      this.destroyed = true;
      process.nextTick(() => {
        this.emit('error', error);
        this.emit('close');
      });
    });
    bindNodeBody(body, () => source);

    const pending = writeFetchResponse(res as never, new Response(body));
    const closed = new Promise((resolve) => res.once('close', resolve));

    source.end('done');
    await pending;
    await closed;

    expect(res.destroy).toHaveBeenCalledWith(failure);
    expect(res.listenerCount('error')).toBe(0);
  });
});
