// @vitest-environment node
import { Readable } from 'node:stream';
import { brotliDecompressSync, constants, createBrotliDecompress, gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import compressResponse, { createNodeCompression } from '@node/compress-response';

const origin = 'https://example.com';

describe('Node streaming compression', () => {
  it.each(['gzip', 'deflate'] as const)(
    'flushes usable %s content before the source closes',
    async (format) => {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          source = controller;
          controller.enqueue(new TextEncoder().encode('shell'));
        },
      });
      const compressed = compressResponse(
        new Request('https://example.com', { headers: { 'Accept-Encoding': format } }),
        new Response(body),
        true,
      );
      const reader = compressed.body!.pipeThrough(new DecompressionStream(format)).getReader();

      try {
        const chunk = await reader.read();

        expect(new TextDecoder().decode(chunk.value)).toBe('shell');
        source.enqueue(new TextEncoder().encode('-footer'));
        source.close();
        const rest = await reader.read();

        expect(new TextDecoder().decode(rest.value)).toBe('-footer');
        expect((await reader.read()).done).toBe(true);
      } finally {
        await reader.cancel();
      }
    },
  );
  it('prefers Brotli and flushes written chunks before the source closes', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        controller.enqueue(new TextEncoder().encode('shell'));
      },
    });
    const compressed = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip, deflate, br' } }),
      new Response(body, { headers: { 'Content-Type': 'text/html' } }),
      true,
    );

    expect(compressed.headers.get('content-encoding')).toBe('br');
    expect(compressed.headers.get('vary')).toBe('Accept-Encoding');

    const decoder = createBrotliDecompress();
    const chunks: string[] = [];
    const ended = new Promise((resolve) => decoder.on('end', resolve));

    Readable.fromWeb(compressed.body as never).pipe(decoder);
    decoder.on('data', (chunk: Buffer) => chunks.push(chunk.toString()));

    await expect.poll(() => chunks.join('')).toBe('shell');
    source.enqueue(new TextEncoder().encode('-footer'));
    source.close();
    await ended;
    expect(chunks.join('')).toBe('shell-footer');
  });

  it.each([
    ['gzip', (data: Buffer) => gunzipSync(data, { finishFlush: constants.Z_SYNC_FLUSH })],
    [
      'br',
      (data: Buffer) =>
        brotliDecompressSync(data, { finishFlush: constants.BROTLI_OPERATION_FLUSH }),
    ],
  ] as const)(
    'flushes a synchronous %s burst as one block before the source closes',
    async (format, decode) => {
      const parts = Array.from({ length: 50 }, (_, index) => `<li>item ${index}</li>`);
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          source = controller;
          parts.forEach((part) => controller.enqueue(new TextEncoder().encode(part)));
        },
      });
      const compressed = compressResponse(
        new Request(origin, { headers: { 'Accept-Encoding': format } }),
        new Response(body, { headers: { 'Content-Type': 'text/html' } }),
        true,
      );
      const reader = compressed.body!.getReader();
      const received: Buffer[] = [];

      try {
        while (decode(Buffer.concat(received)).toString() !== parts.join('')) {
          const { value, done } = await reader.read();

          expect(done).toBe(false);
          received.push(Buffer.from(value!));
        }

        // One block for the whole burst, plus at most the stream header.
        expect(received.length).toBeLessThanOrEqual(2);
        source.close();
        expect((await reader.read()).done).toBe(false);
      } finally {
        await reader.cancel();
      }
    },
  );

  it('serves Brotli to Brotli-only clients and identity when nothing is acceptable', () => {
    const brOnly = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'br' } }),
      new Response('x'.repeat(2048)),
      true,
    );
    const none = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'identity' } }),
      new Response('x'.repeat(2048)),
      true,
    );

    expect(brOnly.headers.get('content-encoding')).toBe('br');
    expect(none.headers.get('content-encoding')).toBeNull();
    expect(none.headers.get('vary')).toBe('Accept-Encoding');
  });

  it('answers 406 when identity is refused and no Node coding fits', async () => {
    const all = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'identity;q=0' } }),
      new Response('x'.repeat(2048)),
      true,
    );
    const pinned = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'br, *;q=0' } }),
      new Response('x'.repeat(2048)),
      { format: 'gzip' },
    );
    const brOnly = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'br, *;q=0' } }),
      new Response('x'.repeat(2048)),
      true,
    );

    expect(all.status).toBe(406);
    expect(await all.text()).toBe('Not Acceptable. Available content codings: br, gzip, deflate.');
    expect(pinned.status).toBe(406);
    expect(await pinned.text()).toBe('Not Acceptable. Available content codings: gzip.');
    expect(brOnly.status).toBe(200);
    expect(brOnly.headers.get('content-encoding')).toBe('br');
    await brOnly.body?.cancel();
  });

  it('applies the configured Brotli quality and gzip level', async () => {
    const html = `<html><body>${'<div class="row">content</div>'.repeat(2000)}</body></html>`;
    /**
     * Compressed size for the given options and coding.
     */
    const size = async (encoding: string, options: object): Promise<number> => {
      const response = compressResponse(
        new Request(origin, { headers: { 'Accept-Encoding': encoding } }),
        new Response(html),
        options,
      );

      return (await response.arrayBuffer()).byteLength;
    };

    expect(await size('br', { brotliQuality: 11 })).toBeLessThan(
      await size('br', { brotliQuality: 0 }),
    );
    expect(await size('gzip', { gzipLevel: 9 })).toBeLessThan(await size('gzip', { gzipLevel: 1 }));
  });

  it('describes the encoded GET on HEAD and 304 without encoding or sending a body', async () => {
    const compress = createNodeCompression(true);
    const head = compress(
      new Request(origin, { headers: { 'Accept-Encoding': 'br' }, method: 'HEAD' }),
      new Response('x'.repeat(4096), { headers: { ETag: '"v"', 'Content-Length': '4096' } }),
    );
    const notModified = compress(
      new Request(origin, { headers: { 'Accept-Encoding': 'br' } }),
      new Response(null, { status: 304, headers: { ETag: '"v"' } }),
    );

    expect(head.headers.get('content-encoding')).toBe('br');
    expect(head.headers.get('content-length')).toBeNull();
    expect(head.headers.get('etag')).toBe('W/"v"');
    expect(head.body).toBeNull();
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('content-encoding')).toBeNull();
    expect(notModified.headers.get('etag')).toBe('W/"v"');
  });

  it('copies the options so later caller edits change nothing', () => {
    const options = { format: 'gzip' as const, threshold: 0 };
    const compress = createNodeCompression(options);

    Object.assign(options, { format: 'zstd', threshold: 1_000_000 });

    const response = compress(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip, br' } }),
      new Response('abc', { headers: { 'Content-Length': '3' } }),
    );

    expect(response.headers.get('content-encoding')).toBe('gzip');
  });

  it('stays off by default', () => {
    const response = new Response('payload');

    expect(
      compressResponse(new Request(origin, { headers: { 'Accept-Encoding': 'br' } }), response),
    ).toBe(response);
  });

  it('cancels the rendering source when the client goes away', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('shell'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const compressed = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } }),
      new Response(body),
      true,
    );
    const reader = compressed.body!.getReader();

    await reader.read();
    await reader.cancel();
    await expect.poll(() => cancelled).toBe(true);
    // The flush scheduled for the last write finds a destroyed stream and does nothing.
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('completes when the source closes in the turn of its last write', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('shell'));
        controller.enqueue(new TextEncoder().encode('-footer'));
        controller.close();
      },
    });
    const compressed = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } }),
      new Response(body),
      true,
    );

    expect(gunzipSync(Buffer.from(await compressed.arrayBuffer())).toString()).toBe('shell-footer');
  });

  it('flushes again for writes in later turns', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
    });
    const compressed = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'br' } }),
      new Response(body),
      true,
    );
    const decoder = createBrotliDecompress();
    const chunks: string[] = [];

    Readable.fromWeb(compressed.body as never).pipe(decoder);
    decoder.on('data', (chunk: Buffer) => chunks.push(chunk.toString()));

    for (const part of ['one', 'two', 'three']) {
      source.enqueue(new TextEncoder().encode(part));
      await new Promise((resolve) => setTimeout(resolve, 5));
      source.enqueue(new TextEncoder().encode('|'));
      await expect.poll(() => chunks.join('').endsWith(`${part}|`)).toBe(true);
    }

    source.close();
    await new Promise((resolve) => decoder.on('end', resolve));
    expect(chunks.join('')).toBe('one|two|three|');
  });

  it('keeps every byte when the reader pauses and resumes', async () => {
    const parts = Array.from({ length: 200 }, (_, index) => `${index}:${'x'.repeat(index % 97)};`);
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index === parts.length) {
          controller.close();

          return;
        }

        controller.enqueue(new TextEncoder().encode(parts[index++]));

        if (index % 20 === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      },
    });
    const compressed = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } }),
      new Response(body),
      true,
    );
    const reader = compressed.body!.getReader();
    const received: Buffer[] = [];

    for (;;) {
      const { value, done } = await reader.read();

      if (done) {
        break;
      }

      received.push(Buffer.from(value));

      if (received.length % 3 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }

    expect(gunzipSync(Buffer.concat(received)).toString()).toBe(parts.join(''));
  });

  it.each([
    [{ brotliQuality: 12 }, /Invalid compression brotliQuality: 12/],
    [{ brotliQuality: -1 }, /Invalid compression brotliQuality: -1/],
    [{ gzipLevel: 1.5 }, /Invalid compression gzipLevel: 1.5/],
    [{ gzipLevel: 10 }, /Invalid compression gzipLevel: 10/],
    [{ threshold: -1 }, /Invalid compression threshold: -1/],
    [{ format: 'zstd' }, /Unsupported compression format: zstd/],
  ])('rejects %j when the compression step is built', (options, message) => {
    expect(() => createNodeCompression(options as never)).toThrow(message);
  });

  it('accepts the level bounds', () => {
    expect(() =>
      createNodeCompression({ brotliQuality: 0, gzipLevel: 0, threshold: 0 }),
    ).not.toThrow();
    expect(() => createNodeCompression({ brotliQuality: 11, gzipLevel: 9 })).not.toThrow();
  });
});
