import { describe, expect, it, vi } from 'vitest';
import compressResponse, {
  createEdgeCompression,
  isIdentityRefused,
  mergeVary,
  negotiateEncoding,
  resolveCompression,
  weakenEtag,
} from '@adapters/compression';
import type { ICompressionOptions } from '@adapters/compression';

const origin = 'https://example.com';

const decompress = (response: Response, format: 'deflate' | 'gzip'): Promise<string> =>
  new Response(response.body!.pipeThrough(new DecompressionStream(format))).text();

describe('adapter compression', () => {
  it('negotiates and streams gzip without folding cookies', async () => {
    const headers = new Headers({ 'Content-Length': '7' });

    headers.append('Set-Cookie', 'one=1; Path=/');
    headers.append('Set-Cookie', 'two=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/');

    const response = compressResponse(
      new Request('https://example.com', {
        headers: { 'Accept-Encoding': 'br, gzip;q=0.8, deflate;q=0.5' },
      }),
      new Response('payload', { headers }),
      { threshold: 0 },
    );

    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
    expect(response.headers.getSetCookie()).toEqual([
      'one=1; Path=/',
      'two=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/',
    ]);
    await expect(decompress(response, 'gzip')).resolves.toBe('payload');
  });

  it('keeps the original Response when compression is disabled or unsupported', () => {
    const response = new Response('payload');

    expect(compressResponse(new Request('https://example.com'), response)).toBe(response);

    const negotiated = compressResponse(
      new Request('https://example.com', { headers: { 'Accept-Encoding': 'gzip;q=0' } }),
      response,
      true,
    );

    expect(negotiated.headers.get('content-encoding')).toBeNull();
    expect(negotiated.headers.get('vary')).toBe('Accept-Encoding');
  });

  it('does not recompress encoded, partial or no-transform responses', () => {
    const request = new Request('https://example.com', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    const encoded = new Response('payload', { headers: { 'Content-Encoding': 'br' } });
    const partial = new Response('payload', { status: 206 });
    const noTransform = new Response('payload', {
      headers: { 'Cache-Control': 'private, no-transform' },
    });

    expect(compressResponse(request, encoded, true)).toBe(encoded);
    expect(compressResponse(request, partial, true)).toBe(partial);
    expect(compressResponse(request, noTransform, true)).toBe(noTransform);
  });
  it('does not compress bodies below the threshold but still varies', () => {
    const request = new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } });
    const response = compressResponse(
      request,
      new Response('payload', { headers: { 'Content-Length': '7' } }),
      true,
    );

    expect(response.headers.get('content-encoding')).toBeNull();
    expect(response.headers.get('content-length')).toBe('7');
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
  });

  it('compresses bodies of unknown length regardless of the threshold', () => {
    const response = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } }),
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('x'));
            controller.close();
          },
        }),
      ),
      true,
    );

    expect(response.headers.get('content-encoding')).toBe('gzip');
  });

  it('skips event streams and incompressible types', () => {
    const headers = { 'Accept-Encoding': 'gzip' };
    const sse = new Response('data: 1\n\n', {
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });
    const image = new Response('png', { headers: { 'Content-Type': 'image/png' } });

    expect(compressResponse(new Request(origin, { headers }), sse, true)).toBe(sse);
    expect(compressResponse(new Request(origin, { headers }), image, true)).toBe(image);
  });

  it('gives HEAD the headers of the encoded GET and no identity body', () => {
    const original = new Response('x'.repeat(2048), {
      headers: { ETag: '"a"', 'Content-Type': 'text/html' },
    });
    const response = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip' }, method: 'HEAD' }),
      original,
      true,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
    expect(response.headers.get('etag')).toBe('W/"a"');
    expect(response.body).toBeNull();
  });

  it('describes the encoded GET for a bodiless HEAD of unknown length', () => {
    const response = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip' }, method: 'HEAD' }),
      new Response(null, { headers: { ETag: '"a"', 'Content-Type': 'text/html' } }),
      true,
    );

    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('etag')).toBe('W/"a"');
    expect(response.body).toBeNull();
  });

  it('keeps HEAD identity when the GET would stay identity', () => {
    const cases = [
      // A small body negotiates gzip but stays identity, with the weak tag of its variant.
      ['gzip', new Response(null, { headers: { ETag: '"a"', 'Content-Length': '10' } }), 'W/"a"'],
      ['identity', new Response('x'.repeat(4096), { headers: { ETag: '"a"' } }), '"a"'],
    ] as const;

    cases.forEach(([accept, original, etag]) => {
      const response = compressResponse(
        new Request(origin, { headers: { 'Accept-Encoding': accept }, method: 'HEAD' }),
        original,
        true,
      );

      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('content-length')).toBe(original.headers.get('content-length'));
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
      expect(response.headers.get('etag')).toBe(etag);
    });
  });

  it('gives a small identity GET and its 304 the same validator', async () => {
    const request = new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } });
    const get = compressResponse(
      request,
      new Response('0123456789', { headers: { ETag: '"a"', 'Content-Length': '10' } }),
      true,
    );
    const notModified = compressResponse(
      request,
      new Response(null, { status: 304, headers: { ETag: '"a"' } }),
      true,
    );

    expect(get.headers.get('content-encoding')).toBeNull();
    expect(get.headers.get('content-length')).toBe('10');
    expect(await get.text()).toBe('0123456789');
    expect(get.headers.get('etag')).toBe('W/"a"');
    expect(notModified.headers.get('etag')).toBe(get.headers.get('etag'));
  });

  it('weakens the ETag of a 304 whose GET would be encoded, without Content-Encoding', () => {
    const encoded = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } }),
      new Response(null, { status: 304, headers: { ETag: '"a"' } }),
      true,
    );
    const identity = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'identity' } }),
      new Response(null, { status: 304, headers: { ETag: '"a"' } }),
      true,
    );

    expect(encoded.status).toBe(304);
    expect(encoded.headers.get('content-encoding')).toBeNull();
    expect(encoded.headers.get('etag')).toBe('W/"a"');
    expect(encoded.headers.get('vary')).toBe('Accept-Encoding');
    expect(identity.headers.get('etag')).toBe('"a"');
    expect(identity.headers.get('vary')).toBe('Accept-Encoding');
  });

  it('varies a bodiless GET without encoding it', () => {
    const response = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } }),
      new Response(null, { headers: { ETag: '"a"' } }),
      true,
    );

    expect(response.headers.get('content-encoding')).toBeNull();
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
    expect(response.headers.get('etag')).toBe('"a"');
  });

  it('weakens a strong ETag only when it negotiates a coding', async () => {
    const request = new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } });
    const strong = compressResponse(
      request,
      new Response('x'.repeat(2048), { headers: { ETag: '"v1"' } }),
      true,
    );
    const weak = compressResponse(
      request,
      new Response('x'.repeat(2048), { headers: { ETag: 'W/"v1"' } }),
      true,
    );

    expect(strong.headers.get('etag')).toBe('W/"v1"');
    expect(weak.headers.get('etag')).toBe('W/"v1"');
    await expect(decompress(strong, 'gzip')).resolves.toBe('x'.repeat(2048));
  });

  it('keeps a merged Vary from the original response', () => {
    const response = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } }),
      new Response('x'.repeat(2048), { headers: { Vary: 'Origin' } }),
      true,
    );

    expect(response.headers.get('vary')).toBe('Origin, Accept-Encoding');
  });

  it.each(['text/html; charset=utf-8', 'application/json', 'application/ld+json', 'image/svg+xml'])(
    'compresses %s',
    (type) => {
      const response = compressResponse(
        new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } }),
        new Response('x'.repeat(2048), { headers: { 'Content-Type': type } }),
        true,
      );

      expect(response.headers.get('content-encoding')).toBe('gzip');
    },
  );

  it('honours a pinned format', () => {
    const response = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip, deflate' } }),
      new Response('x'.repeat(2048)),
      { format: 'deflate' },
    );

    expect(response.headers.get('content-encoding')).toBe('deflate');
  });

  it('answers 406 when the client refuses identity and every offered coding', async () => {
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      cancel,
      pull: (controller) => controller.enqueue(new Uint8Array(2048)),
    });
    const original = new Response(source, {
      headers: {
        ETag: '"a"',
        'Content-Length': '2048',
        'Content-Type': 'text/html',
        'Set-Cookie': 'one=1; Path=/',
      },
    });
    const response = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'br, *;q=0' } }),
      original,
      true,
    );
    const body = 'Not Acceptable. Available content codings: gzip, deflate.';

    expect(response.status).toBe(406);
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(response.headers.get('etag')).toBeNull();
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('content-length')).toBe(String(body.length));
    expect(response.headers.getSetCookie()).toEqual(['one=1; Path=/']);
    expect(await response.text()).toBe(body);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('answers a refused HEAD with a bodiless 406 and names only the pinned format', () => {
    const response = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'deflate, *;q=0' }, method: 'HEAD' }),
      new Response(null, { headers: { 'Content-Type': 'text/html' } }),
      { format: 'gzip' },
    );

    expect(response.status).toBe(406);
    expect(response.headers.get('content-length')).toBe(
      String('Not Acceptable. Available content codings: gzip.'.length),
    );
    expect(response.body).toBeNull();
  });

  it('encodes a small body when identity is refused', async () => {
    const response = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip, identity;q=0' } }),
      new Response('small', { headers: { 'Content-Length': '5' } }),
      true,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('content-length')).toBeNull();
    expect(await decompress(response, 'gzip')).toBe('small');
  });

  it('keeps redirects, errors and other methods when identity is refused', async () => {
    const headers = { 'Accept-Encoding': 'identity;q=0' };
    const cases = [
      new Response('moved', { status: 302, headers: { Location: '/next' } }),
      new Response('missing', { status: 404 }),
    ];

    cases.forEach((original) => {
      const response = compressResponse(new Request(origin, { headers }), original, true);

      expect(response.status).toBe(original.status);
      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
    });

    const created = compressResponse(
      new Request(origin, { body: 'item', headers, method: 'POST' }),
      new Response('created', {
        status: 201,
        headers: { Location: '/items/1', 'Content-Length': '7' },
      }),
      true,
    );

    expect(created.status).toBe(201);
    expect(created.headers.get('location')).toBe('/items/1');
    expect(created.headers.get('content-length')).toBe('7');
    expect(await created.text()).toBe('created');
  });

  it('keeps a 304 when identity is refused, whatever its GET would get', () => {
    const request = new Request(origin, { headers: { 'Accept-Encoding': 'br, *;q=0' } });
    const html = { 'Content-Type': 'text/html', ETag: '"a"' };
    const preEncoded = new Response('x'.repeat(2048), {
      headers: { ...html, 'Content-Encoding': 'br' },
    });
    const image = new Response('png', { headers: { 'Content-Type': 'image/png', ETag: '"b"' } });

    expect(compressResponse(request, preEncoded, true)).toBe(preEncoded);
    expect(compressResponse(request, image, true)).toBe(image);
    expect(
      compressResponse(request, new Response('x'.repeat(2048), { headers: html }), true).status,
    ).toBe(406);

    [html, { ETag: '"b"' }].forEach((headers) => {
      const notModified = compressResponse(
        request,
        new Response(null, { status: 304, headers }),
        true,
      );

      expect(notModified.status).toBe(304);
      expect(notModified.headers.get('etag')).toBe(headers.ETag);
      expect(notModified.headers.get('vary')).toBe('Accept-Encoding');
    });
  });

  it('drops digests of the original bytes from a 406 and an encoded answer', () => {
    const digests = { 'Content-Digest': 'sha-256=:a:', 'Repr-Digest': 'sha-256=:a:' };
    const create = (): Response => new Response('x'.repeat(2048), { headers: digests });
    const answer = (accept: string): Response =>
      compressResponse(
        new Request(origin, { headers: { 'Accept-Encoding': accept } }),
        create(),
        true,
      );
    const refused = answer('br, *;q=0');
    const encoded = answer('gzip');
    const identity = answer('identity');

    expect(refused.status).toBe(406);
    expect(encoded.headers.get('content-encoding')).toBe('gzip');
    [refused, encoded].forEach((response) => {
      expect(response.headers.get('content-digest')).toBeNull();
      expect(response.headers.get('repr-digest')).toBeNull();
    });
    expect(identity.headers.get('content-digest')).toBe(digests['Content-Digest']);
    expect(identity.headers.get('repr-digest')).toBe(digests['Repr-Digest']);
  });

  it('gives a GET and its HEAD the same answer when identity is refused', () => {
    const cases = [
      // Unknown length: negotiated as if it had content.
      [null, null, 406],
      // Declared empty content is negotiated as well.
      ['', '0', 406],
      ['x'.repeat(2048), '2048', 406],
    ] as const;

    cases.forEach(([body, length, status]) => {
      const headers: HeadersInit = length === null ? {} : { 'Content-Length': length };

      ['GET', 'HEAD'].forEach((method) => {
        const response = compressResponse(
          new Request(origin, { headers: { 'Accept-Encoding': '*;q=0' }, method }),
          new Response(method === 'HEAD' ? null : body, { headers }),
          true,
        );

        expect(response.status, `${method} ${String(length)}`).toBe(status);
        expect(response.headers.get('content-encoding')).toBeNull();
      });
    });
  });

  it('refuses an empty GET and a HEAD that omits its length alike', () => {
    const answer = (method: string, response: Response): number =>
      compressResponse(
        new Request(origin, { headers: { 'Accept-Encoding': '*;q=0' }, method }),
        response,
        true,
      ).status;

    expect(answer('GET', new Response('', { headers: { 'Content-Length': '0' } }))).toBe(406);
    expect(answer('HEAD', new Response(null))).toBe(406);
  });

  it('encodes a bodiless GET like its HEAD when identity is refused', async () => {
    const answer = (method: string): Response =>
      compressResponse(
        new Request(origin, { headers: { 'Accept-Encoding': 'gzip, identity;q=0' }, method }),
        new Response(null, { headers: { ETag: '"a"' } }),
        true,
      );
    const get = answer('GET');
    const head = answer('HEAD');

    [get, head].forEach((response) => {
      expect(response.status).toBe(200);
      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(response.headers.get('etag')).toBe('W/"a"');
    });
    expect(head.body).toBeNull();
    expect(await decompress(get, 'gzip')).toBe('');
  });

  it('encodes declared empty content when identity is refused', async () => {
    const response = compressResponse(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip, identity;q=0' } }),
      new Response('', { headers: { 'Content-Length': '0' } }),
      true,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('content-length')).toBeNull();
    expect(await decompress(response, 'gzip')).toBe('');
  });

  it('passes untouched responses through when identity is refused', () => {
    const image = new Response('png', { headers: { 'Content-Type': 'image/png' } });

    expect(
      compressResponse(
        new Request(origin, { headers: { 'Accept-Encoding': '*;q=0' } }),
        image,
        true,
      ),
    ).toBe(image);
  });
});

describe('isIdentityRefused', () => {
  it.each([
    [null, false],
    ['', false],
    ['gzip', false],
    ['identity', false],
    ['identity;q=0', true],
    ['IDENTITY;Q=0', true],
    ['identity;q=0.0', true],
    ['identity;q=0, identity;q=0.5', false],
    ['*;q=0', true],
    ['gzip, *;q=0', true],
    ['*;q=0, identity', false],
    ['*;q=0, identity;q=0.1', false],
    ['*;q=0.5, identity;q=0', true],
    ['identity;q=abc', true],
  ])('reads %j as %j', (header, expected) => {
    expect(isIdentityRefused(header)).toBe(expected);
  });
});

describe('negotiateEncoding', () => {
  const all = ['br', 'gzip', 'deflate'] as const;

  it.each([
    [null, undefined],
    ['', undefined],
    ['identity', undefined],
    ['br', 'br'],
    ['BR', 'br'],
    ['gzip, deflate, br', 'br'],
    ['gzip, deflate, br;q=0', 'gzip'],
    ['gzip;q=0.5, br;q=0.4', 'gzip'],
    ['gzip;q=0.5, br;q=0.5', 'br'],
    ['deflate;q=0.5, gzip;q=0.5', 'gzip'],
    ['*', 'br'],
    ['*;q=0.1, gzip', 'gzip'],
    ['*, br;q=0', 'gzip'],
    ['gzip;q=abc, deflate', 'deflate'],
    ['gzip;q=-1, deflate;q=0.1', 'deflate'],
    ['gzip;q=5', undefined],
    ['gzip;q=1.5, deflate;q=0.2', 'deflate'],
    ['gzip;q=0.1234, deflate;q=0.2', 'deflate'],
    ['gzip;q=0.5', 'gzip'],
    ['x-gzip', 'gzip'],
    ['X-GZIP;q=0.9, deflate;q=0.8', 'gzip'],
    ['identity, gzip;q=0.5', undefined],
    ['identity;q=1, gzip;q=0.1', undefined],
    ['identity;q=0.5, gzip', 'gzip'],
    ['identity;q=0.5, gzip;q=0.5', 'gzip'],
    ['identity, *;q=0.5', undefined],
    ['*;q=0.5, identity;q=0', 'br'],
    ['gzip;q=0, gzip;q=0.8', 'gzip'],
    ['br;q=0.2, br;q=0.9, gzip;q=0.5', 'br'],
    ['gzip;q=0, deflate;q=0, br;q=0', undefined],
    [' gzip ; q=0.9 , br ; q=0.8 ', 'gzip'],
    ['gzip;q, br;q=0.5', 'br'],
    ['gzip;q =0, br;q=0.5', 'br'],
    ['gzip;q = 0.9, br;q=0.5', 'gzip'],
    ['gzip;q=, deflate;q=0.5', 'deflate'],
    ['gzip;qux=1', 'gzip'],
    ['*;q=0', undefined],
    ['identity;q=0', undefined],
    ['gzip;q=0, identity;q=0', undefined],
    ['gzip, identity;q=0', 'gzip'],
  ])('negotiates %j as %j', (header, expected) => {
    expect(negotiateEncoding(header, all)).toBe(expected);
  });

  it('only offers supported codings', () => {
    expect(negotiateEncoding('br', ['gzip', 'deflate'])).toBeUndefined();
    expect(negotiateEncoding('br, gzip;q=0.1', ['gzip', 'deflate'])).toBe('gzip');
  });
});

describe('mergeVary', () => {
  it.each([
    [null, 'Accept-Encoding'],
    ['', 'Accept-Encoding'],
    ['Cookie', 'Cookie, Accept-Encoding'],
    ['cookie, accept-encoding', 'cookie, accept-encoding'],
    ['*', '*'],
  ])('merges %j', (current, expected) => {
    expect(mergeVary(current, 'Accept-Encoding')).toBe(expected);
  });
});

describe('weakenEtag', () => {
  it.each([
    ['"a"', 'W/"a"'],
    ['W/"a"', 'W/"a"'],
  ])('weakens %j', (etag, expected) => {
    expect(weakenEtag(etag)).toBe(expected);
  });
});

describe('compression options', () => {
  it.each([
    [{ format: 'br' } as unknown as ICompressionOptions, /Unsupported compression format: br/],
    [{ threshold: -1 }, /Invalid compression threshold: -1/],
    [{ threshold: Number.NaN }, /Invalid compression threshold: NaN/],
    [{ threshold: Number.POSITIVE_INFINITY }, /Invalid compression threshold: Infinity/],
  ])('rejects %j at construction', (options, message) => {
    expect(() => resolveCompression(options, ['gzip', 'deflate'])).toThrow(message);
    expect(() => createEdgeCompression(options)).toThrow(TypeError);
  });

  it('returns undefined when compression is off and the options otherwise', () => {
    expect(resolveCompression(false, ['gzip'])).toBeUndefined();
    expect(resolveCompression(undefined, ['gzip'])).toBeUndefined();
    expect(resolveCompression(true, ['gzip'])).toEqual({});
    expect(resolveCompression({ format: 'gzip', threshold: 0 }, ['gzip'])).toEqual({
      format: 'gzip',
      threshold: 0,
    });
  });

  it('copies the options so later caller edits change nothing', async () => {
    const options: ICompressionOptions = { threshold: 0 };
    const compress = createEdgeCompression(options);

    expect(resolveCompression(options, ['gzip'])).not.toBe(options);

    options.threshold = 1_000_000;

    const response = compress(
      new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } }),
      new Response('abc', { headers: { 'Content-Length': '3' } }),
    );

    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(await decompress(response, 'gzip')).toBe('abc');
  });

  it('passes responses through when compression is off', () => {
    const response = new Response('x'.repeat(2048));

    expect(
      createEdgeCompression()(
        new Request(origin, { headers: { 'Accept-Encoding': 'gzip' } }),
        response,
      ),
    ).toBe(response);
  });
});
