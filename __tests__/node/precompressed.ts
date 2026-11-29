// @vitest-environment node
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import serveStatic from '@node/serve-static';
import type { IServeStaticOptions } from '@node/serve-static';
import { sendError } from '@node/server-kit';

interface IReply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

const SCRIPT = 'export const value = "precompressed";\n'.repeat(64);
const PAGE = '<!doctype html><title>page</title>'.repeat(32);

/**
 * Send one request without decoding the body, so the coded bytes can be compared.
 */
const request = (
  url: string,
  headers: Record<string, string> = {},
  method = 'GET',
): Promise<IReply> => {
  const { origin } = new URL(url);

  return new Promise((resolve, reject) => {
    const outgoing = http.request(
      origin,
      { path: url.slice(origin.length), method, headers },
      (response) => {
        const chunks: Buffer[] = [];

        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode!,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );

    outgoing.on('error', reject);
    outgoing.end();
  });
};

/**
 * Write a file with its `.br` and `.gz` variants.
 */
const writeVariants = async (file: string, content: string): Promise<void> => {
  await writeFile(file, content);
  await writeFile(`${file}.br`, brotliCompressSync(content));
  await writeFile(`${file}.gz`, gzipSync(content));
};

describe('node serveStatic precompressed', () => {
  let root: string;
  let servers: Server[] = [];

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'ssr-precompressed-'));
    await mkdir(path.join(root, 'assets'));
    await mkdir(path.join(root, '.well-known'));
    await writeVariants(path.join(root, 'assets', 'app.js'), SCRIPT);
    await writeVariants(path.join(root, 'assets', 'index-AbCd1234.js'), SCRIPT);
    await writeVariants(path.join(root, 'about.html'), PAGE);
    await writeVariants(path.join(root, 'index.html'), PAGE);
    await writeVariants(path.join(root, '.well-known', 'assetlinks.json'), '[]'.repeat(64));
    await writeFile(path.join(root, 'assets', 'only-gzip.css'), SCRIPT);
    await writeFile(path.join(root, 'assets', 'only-gzip.css.gz'), gzipSync(SCRIPT));
    await writeFile(path.join(root, 'robots.txt'), 'public-file');
  });

  afterEach(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    servers = [];
    await rm(root, { recursive: true, force: true });
  });

  /**
   * Start the node kit middleware behind an SSR fallback and return the mounted origin.
   */
  const start = async (options: Partial<IServeStaticOptions> = {}): Promise<string> => {
    const middleware = serveStatic({
      root,
      basename: '/base',
      precompressed: ['br', 'gzip'],
      ...options,
    });
    const server = http.createServer((req, res) => {
      middleware(req, res, (error) => {
        // Errors take the kit's final answer, as in the managed server.
        if (error) {
          sendError(res, error, { error: () => undefined });

          return;
        }

        res.statusCode = 200;
        res.end('SSR');
      });
    });

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();

    return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/base`;
  };

  it('sends the best accepted variant with the original type, its own length and Vary', async () => {
    const base = await start();
    const identity = await request(`${base}/assets/app.js`);
    const br = await request(`${base}/assets/app.js`, { 'Accept-Encoding': 'gzip, deflate, br' });
    const gzip = await request(`${base}/assets/app.js`, { 'Accept-Encoding': 'gzip' });

    expect(identity.headers['content-encoding']).toBeUndefined();
    expect(identity.headers.vary).toBe('Accept-Encoding');
    expect(identity.body.toString()).toBe(SCRIPT);

    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['content-type']).toBe(identity.headers['content-type']);
    expect(br.headers['content-length']).toBe(String(br.body.length));
    expect(br.headers.vary).toBe('Accept-Encoding');
    expect(br.body.length).toBeLessThan(SCRIPT.length);
    expect(brotliDecompressSync(br.body).toString()).toBe(SCRIPT);

    expect(gzip.headers['content-encoding']).toBe('gzip');
    expect(gzip.headers['content-type']).toBe(identity.headers['content-type']);
    expect(gzip.headers['content-length']).toBe(String(gzip.body.length));
    expect(gunzipSync(gzip.body).toString()).toBe(SCRIPT);
  });

  it.each([
    ['br;q=0.5, gzip', 'gzip'],
    ['br, gzip;q=0.9', 'br'],
    ['gzip, br', 'br'],
    ['br;q=0, gzip;q=0.1', 'gzip'],
    ['*', 'br'],
    ['*;q=0.5, br;q=0', 'gzip'],
    ['br', 'br'],
    ['identity', undefined],
    ['deflate', undefined],
    ['br;q=0, gzip;q=0', undefined],
    ['', undefined],
    ['x-gzip', 'gzip'],
    ['identity;q=0.5, gzip', 'gzip'],
    ['identity, gzip;q=0.5', undefined],
    ['gzip;q=5', undefined],
    ['br;q=1.000, gzip;q=0.9', 'br'],
    // A qvalue has at most three decimals; a malformed one rules the coding out.
    ['br;q=1.0000, gzip', 'gzip'],
    ['BR;Q=0.8, gzip;q=0.7', 'br'],
    ['br;q=0.2, br;q=0.9, gzip;q=0.5', 'br'],
  ])('negotiates Accept-Encoding %j to %s', async (accept, expected) => {
    const base = await start();
    const reply = await request(`${base}/assets/app.js`, { 'Accept-Encoding': accept });

    expect(reply.status).toBe(200);
    expect(reply.headers['content-encoding']).toBe(expected);
    expect(reply.headers.vary).toBe('Accept-Encoding');
  });

  it('offers only the codings a file was built with and the option lists', async () => {
    const base = await start();
    const css = await request(`${base}/assets/only-gzip.css`, { 'Accept-Encoding': 'br, gzip' });
    const brOnly = await request(`${base}/assets/only-gzip.css`, { 'Accept-Encoding': 'br' });
    const gzipOnly = await start({ precompressed: ['gzip'] });
    const listed = await request(`${gzipOnly}/assets/app.js`, { 'Accept-Encoding': 'br, gzip' });
    const reordered = await start({ precompressed: ['gzip', 'br', 'gzip'] });
    const tie = await request(`${reordered}/assets/app.js`, { 'Accept-Encoding': 'gzip, br' });

    expect(css.headers['content-encoding']).toBe('gzip');
    expect(brOnly.headers['content-encoding']).toBeUndefined();
    expect(brOnly.body.toString()).toBe(SCRIPT);
    expect(listed.headers['content-encoding']).toBe('gzip');
    // Equal client quality goes to the smaller coding, whatever order the option lists.
    expect(tie.headers['content-encoding']).toBe('br');
  });

  it('gives each coding its own weak ETag and revalidates it per coding', async () => {
    const base = await start();
    const url = `${base}/assets/app.js`;
    const tags = await Promise.all(
      ['br', 'gzip', 'identity'].map(
        async (accept) => (await request(url, { 'Accept-Encoding': accept })).headers.etag!,
      ),
    );

    expect(new Set(tags).size).toBe(3);
    tags.forEach((tag) => expect(tag).toMatch(/^W\/"/));

    const cached = await request(url, { 'Accept-Encoding': 'br', 'If-None-Match': tags[0] });

    expect(cached.status).toBe(304);
    expect(cached.headers.vary).toBe('Accept-Encoding');
    expect(cached.headers.etag).toBe(tags[0]);
    expect(cached.headers['content-encoding']).toBeUndefined();

    const other = await request(url, { 'Accept-Encoding': 'gzip', 'If-None-Match': tags[0] });

    expect(other.status).toBe(200);
    expect(other.headers['content-encoding']).toBe('gzip');
  });

  it.each([
    ['If-Match', (tag: string) => tag],
    ['If-Unmodified-Since', () => new Date(0).toUTCString()],
  ])(
    'fails a variant precondition (%s) without leaking coded or plain bytes',
    async (header, value) => {
      const base = await start();
      const url = `${base}/assets/app.js`;
      const identity = await request(url);
      const reply = await request(url, {
        'Accept-Encoding': 'br',
        [header]: value(identity.headers.etag!),
      });

      expect(reply.status).toBe(412);
      expect(reply.headers['content-encoding']).toBeUndefined();
      expect(reply.headers.etag).toBeUndefined();
      expect(reply.headers['last-modified']).toBeUndefined();
      expect(reply.headers['accept-ranges']).toBeUndefined();
      expect(reply.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(Number(reply.headers['content-length'])).toBe(reply.body.length);
      expect(reply.body.toString()).not.toContain('precompressed');
    },
  );

  it('drops the variant file headers before a bare error handler answers', async () => {
    const middleware = serveStatic({ root, basename: '/base', precompressed: ['br', 'gzip'] });
    const server = http.createServer((req, res) => {
      middleware(req, res, (error) => {
        // A plain handler that keeps whatever headers the file server left.
        res.statusCode = (error as { status?: number } | undefined)?.status ?? 404;
        res.end('failed');
      });
    });

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/base/assets/app.js`;
    const reply = await request(url, {
      'Accept-Encoding': 'br',
      'If-Unmodified-Since': new Date(0).toUTCString(),
    });

    expect(reply.status).toBe(412);
    expect(reply.body.toString()).toBe('failed');
    expect(reply.headers['content-encoding']).toBeUndefined();
    expect(reply.headers.etag).toBeUndefined();
    expect(reply.headers['last-modified']).toBeUndefined();
    expect(reply.headers['accept-ranges']).toBeUndefined();
  });

  it('derives the variant ETag and Vary from the caller header hook', async () => {
    const base = await start({
      setHeaders: (res) => {
        res.setHeader('Vary', 'Origin');
        res.setHeader('ETag', '"build-42"');
      },
    });
    const url = `${base}/assets/app.js`;
    const br = await request(url, { 'Accept-Encoding': 'br' });
    const identity = await request(url);

    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers.vary).toBe('Origin, Accept-Encoding');
    expect(br.headers.etag).toBe('W/"build-42-br"');
    expect(identity.headers.vary).toBe('Origin, Accept-Encoding');
    expect(identity.headers.etag).toBe('"build-42"');
  });

  it('leaves the ETag out when the caller turned it off', async () => {
    const base = await start({ etag: false });
    const reply = await request(`${base}/assets/app.js`, { 'Accept-Encoding': 'br' });

    expect(reply.headers['content-encoding']).toBe('br');
    expect(reply.headers.etag).toBeUndefined();
  });

  it('answers a Range request from the original and never ranges coded bytes', async () => {
    const base = await start();
    const url = `${base}/assets/app.js`;
    const ranged = await request(url, { 'Accept-Encoding': 'br', Range: 'bytes=0-5' });
    const variant = await request(url, { 'Accept-Encoding': 'br' });

    expect(ranged.status).toBe(206);
    expect(ranged.headers['content-encoding']).toBeUndefined();
    expect(ranged.headers['content-range']).toBe(`bytes 0-5/${SCRIPT.length}`);
    expect(ranged.body.toString()).toBe(SCRIPT.slice(0, 6));
    expect(variant.headers['accept-ranges']).toBe('none');
  });

  it('answers HEAD with the headers of the variant and no body', async () => {
    const base = await start();
    const url = `${base}/assets/app.js`;
    const head = await request(url, { 'Accept-Encoding': 'br' }, 'HEAD');
    const get = await request(url, { 'Accept-Encoding': 'br' });

    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    expect(head.headers['content-encoding']).toBe('br');
    expect(head.headers['content-length']).toBe(get.headers['content-length']);
    expect(head.headers.etag).toBe(get.headers.etag);
  });

  it('keeps the cache policy of the original file', async () => {
    const base = await start({ immutableFiles: ['assets/index-AbCd1234.js'] });
    const hashed = await request(`${base}/assets/index-AbCd1234.js`, { 'Accept-Encoding': 'br' });
    const plain = await request(`${base}/assets/app.js`, { 'Accept-Encoding': 'br' });

    expect(hashed.headers['content-encoding']).toBe('br');
    expect(hashed.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(plain.headers['cache-control']).toBe('public, max-age=0');
  });

  it('passes the original path to the caller header hook', async () => {
    const seen: string[] = [];
    const base = await start({
      setHeaders: (_, filePath) => seen.push(path.relative(root, filePath)),
    });

    await request(`${base}/assets/app.js`, { 'Accept-Encoding': 'br' });

    expect(seen).toEqual([path.join('assets', 'app.js')]);
  });

  it('keeps the SSR shell and its variants hidden', async () => {
    let isAllowed = false;
    const base = await start({ hasAccessIndexHtml: () => isAllowed });

    for (const pathname of ['/', '/index.html', '/index.html.br', '/INDEX.HTML.GZ']) {
      const reply = await request(`${base}${pathname}`, { 'Accept-Encoding': 'br, gzip' });

      expect(reply.body.toString(), pathname).toBe('SSR');
      expect(reply.headers['content-encoding'], pathname).toBeUndefined();
    }

    isAllowed = true;

    const granted = await request(`${base}/index.html`, { 'Accept-Encoding': 'br' });

    expect(granted.headers['content-encoding']).toBeUndefined();
    expect(granted.body.toString()).toBe(PAGE);
  });

  it('hides the shell variants whatever codings the server serves', async () => {
    const base = await start({ precompressed: ['gzip'] });

    for (const pathname of ['/index.html.br', '/index.html.gz']) {
      const reply = await request(`${base}${pathname}`, { 'Accept-Encoding': 'br, gzip' });

      expect(reply.body.toString(), pathname).toBe('SSR');
    }
  });

  it('hides the shell variants behind an extension alias', async () => {
    const base = await start({ extensions: ['html.br', 'html.gz', 'br'] });

    for (const pathname of ['/index', '/index.html']) {
      const reply = await request(`${base}${pathname}`, { 'Accept-Encoding': 'br, gzip' });

      expect(reply.body.toString(), pathname).toBe('SSR');
      expect(reply.headers['content-encoding'], pathname).toBeUndefined();
    }
  });

  it.each([
    '/assets/%2e%2e/index.html',
    '/assets/..%2findex.html.br',
    '/index.html%00',
    '/index.html.br%00',
  ])('never serves the shell or its variants for %s', async (pathname) => {
    const base = await start();
    const reply = await request(`${base}${pathname}`, { 'Accept-Encoding': 'br, gzip' });

    expect(reply.headers['content-encoding']).toBeUndefined();
    expect(reply.body.toString()).not.toContain('<title>page</title>');
    expect(reply.body.equals(brotliCompressSync(PAGE))).toBe(false);
  });

  it('sends the SPA document variant for the directory index with no-cache', async () => {
    const base = await start({ isSPA: true, immutableFiles: ['index.html'] });
    const reply = await request(`${base}/`, { 'Accept-Encoding': 'br' });

    expect(reply.headers['content-encoding']).toBe('br');
    expect(reply.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(reply.headers['cache-control']).toBe('no-cache');
    expect(brotliDecompressSync(reply.body).toString()).toBe(PAGE);
  });

  it('resolves an extensionless path to the variant of the file send would open', async () => {
    const base = await start({ extensions: ['html'] });
    const reply = await request(`${base}/about`, { 'Accept-Encoding': 'gzip' });

    expect(reply.headers['content-encoding']).toBe('gzip');
    expect(reply.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(gunzipSync(reply.body).toString()).toBe(PAGE);
  });

  it('serves well-known variants by their extensionless name', async () => {
    const base = await start();
    const reply = await request(`${base}/.well-known/assetlinks`, { 'Accept-Encoding': 'br' });

    expect(reply.headers['content-encoding']).toBe('br');
    expect(reply.headers['content-type']).toBe('application/json; charset=utf-8');
  });

  it('keeps the query and an encoded spelling of the path', async () => {
    const base = await start();
    const reply = await request(`${base}/%61ssets/app.js?v=1`, { 'Accept-Encoding': 'br' });

    expect(reply.status).toBe(200);
    expect(reply.headers['content-encoding']).toBe('br');
  });

  it('sends a variant requested by its own name as a plain file', async () => {
    const base = await start();
    const reply = await request(`${base}/assets/app.js.br`, { 'Accept-Encoding': 'br' });

    expect(reply.status).toBe(200);
    expect(reply.headers['content-encoding']).toBeUndefined();
    expect(reply.headers.vary).toBeUndefined();
    expect(brotliDecompressSync(reply.body).toString()).toBe(SCRIPT);
  });

  it.each([true, false])(
    'falls back to the original when a variant vanished after startup (fallthrough: %s)',
    async (fallthrough) => {
      const base = await start({ fallthrough });

      await rm(path.join(root, 'assets', 'app.js.br'));

      const reply = await request(`${base}/assets/app.js`, { 'Accept-Encoding': 'br' });

      expect(reply.status).toBe(200);
      expect(reply.headers['content-encoding']).toBeUndefined();
      expect(reply.body.toString()).toBe(SCRIPT);
    },
  );

  it('leaves other methods and unknown files to the router', async () => {
    const base = await start();
    const post = await request(`${base}/assets/app.js`, { 'Accept-Encoding': 'br' }, 'POST');
    const missing = await request(`${base}/assets/missing.js`, { 'Accept-Encoding': 'br' });

    expect(post.body.toString()).toBe('SSR');
    expect(missing.body.toString()).toBe('SSR');
  });

  it('changes nothing when the option is not set', async () => {
    const base = await start({ precompressed: undefined });
    const reply = await request(`${base}/assets/app.js`, { 'Accept-Encoding': 'br, gzip' });

    expect(reply.headers['content-encoding']).toBeUndefined();
    expect(reply.headers.vary).toBeUndefined();
    expect(reply.body.toString()).toBe(SCRIPT);
  });

  it('rejects an unsupported coding at startup', () => {
    expect(() =>
      serveStatic({
        root,
        precompressed: ['br', 'zstd'] as unknown as IServeStaticOptions['precompressed'],
      }),
    ).toThrow(/Unsupported precompressed encoding: zstd/);
  });
});
