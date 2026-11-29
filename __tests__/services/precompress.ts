// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  gunzipSync,
  gzipSync,
} from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import precompress, { DEFAULT_INCLUDE, resolvePrecompressOptions } from '@services/precompress';

const fsMocks = vi.hoisted(() => ({
  linkMock: vi.fn(),
  readFileMock: vi.fn(),
  copyFileMock: vi.fn(),
  real: undefined as unknown as typeof import('node:fs/promises'),
}));
const { linkMock, readFileMock, copyFileMock } = fsMocks;

/**
 * The real hard link, kept apart from the mock.
 */
const realLink: typeof import('node:fs/promises').link = (...args) => fsMocks.real.link(...args);

/**
 * The real file read, kept apart from the mock.
 */
const realReadFile = ((...args: Parameters<typeof import('node:fs/promises').readFile>) =>
  fsMocks.real.readFile(...args)) as typeof import('node:fs/promises').readFile;

/**
 * The real copy, kept apart from the mock.
 */
const realCopyFile: typeof import('node:fs/promises').copyFile = (...args) =>
  fsMocks.real.copyFile(...args);

/**
 * Let every mocked call reach the file system again.
 */
const restoreFs = (): void => {
  linkMock.mockReset();
  linkMock.mockImplementation(realLink);
  readFileMock.mockReset();
  readFileMock.mockImplementation(realReadFile);
  copyFileMock.mockReset();
  copyFileMock.mockImplementation(realCopyFile);
};

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  const mocked = {
    link: fsMocks.linkMock,
    readFile: fsMocks.readFileMock,
    copyFile: fsMocks.copyFileMock,
  };

  fsMocks.real = original;
  fsMocks.linkMock.mockImplementation(original.link);
  fsMocks.readFileMock.mockImplementation(original.readFile);
  fsMocks.copyFileMock.mockImplementation(original.copyFile);

  return { ...original, ...mocked, default: { ...original, ...mocked } };
});

const SCRIPT = 'export const value = "precompressed";\n'.repeat(64);

describe('precompress', () => {
  let root: string;

  /**
   * Write a file below the temporary root, creating its directories.
   */
  const put = async (file: string, data: string | Buffer = SCRIPT): Promise<void> => {
    const filename = path.join(root, file);

    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, data);
  };

  /**
   * Every file below the root, sorted and `/`-separated.
   */
  const list = async (): Promise<string[]> =>
    (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'),
      )
      .sort();

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'ssr-boost-precompress-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    restoreFs();
    await rm(root, { recursive: true, force: true });
  });

  it('writes br and gzip variants that decode to the original', async () => {
    await put('assets/app.js');

    const stats = await precompress(root);

    expect(await list()).toEqual(['assets/app.js', 'assets/app.js.br', 'assets/app.js.gz']);
    expect(
      brotliDecompressSync(await readFile(path.join(root, 'assets/app.js.br'))).toString(),
    ).toBe(SCRIPT);
    expect(gunzipSync(await readFile(path.join(root, 'assets/app.js.gz'))).toString()).toBe(SCRIPT);
    expect(stats.files).toBe(1);
    expect(stats.bytes).toBe(Buffer.byteLength(SCRIPT));
    expect(stats.written.br?.files).toBe(1);
    expect(stats.written.gzip?.files).toBe(1);
    expect(stats.written.br!.bytes).toBeLessThan(stats.written.gzip!.bytes);
  });

  it('writes only the configured codings', async () => {
    await put('app.css');

    const stats = await precompress(root, { algorithms: ['gzip'] });

    expect(await list()).toEqual(['app.css', 'app.css.gz']);
    expect(stats.written).toEqual({ gzip: { files: 1, bytes: expect.any(Number) } });
  });

  it('skips files under the threshold and honours a custom one', async () => {
    // Under the default threshold, yet compressible, so only the threshold keeps it plain.
    await put('small.js', 'export const a = 1;\n'.repeat(20));
    await put('large.js');

    await precompress(root);
    expect(await list()).toEqual(['large.js', 'large.js.br', 'large.js.gz', 'small.js']);

    await precompress(root, { threshold: 0 });
    expect(await list()).toContain('small.js.gz');
  });

  it('keeps no variant that is not smaller than the original', async () => {
    await put('noise.json', randomBytes(4096));

    const stats = await precompress(root);

    expect(await list()).toEqual(['noise.json']);
    expect(stats.files).toBe(0);
    expect(stats.written).toEqual({ br: { files: 0, bytes: 0 }, gzip: { files: 0, bytes: 0 } });
  });

  it('rebuilds a stale variant with a warning and adds the missing one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await put('app.js');
    await put('app.js.br', 'custom');

    const stats = await precompress(root);

    expect(brotliDecompressSync(await readFile(path.join(root, 'app.js.br'))).toString()).toBe(
      SCRIPT,
    );
    expect(await list()).toEqual(['app.js', 'app.js.br', 'app.js.gz']);
    expect(warn).toHaveBeenCalledWith(
      'Precompress: app.js.br does not match app.js, rebuilding it.',
    );
    expect(stats.files).toBe(1);
    expect(stats.written.br?.files).toBe(1);
    expect(stats.written.gzip?.files).toBe(1);
  });

  it('removes a stale variant of a file now under the threshold and keeps a current one', async () => {
    const small = 'export const a = 1;\n'.repeat(20);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await put('small.js', small);
    await put('small.js.gz', gzipSync('export const old = 1;\n'.repeat(20)));
    await put('small.js.br', brotliCompressSync(small));

    const stats = await precompress(root);

    expect(await list()).toEqual(['small.js', 'small.js.br']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Precompress: small.js.gz does not match small.js, removing it.',
    );
    expect(stats.files).toBe(0);
  });

  it('removes a stale variant that no longer pays off', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await put('noise.json', randomBytes(4096));
    await put('noise.json.br', brotliCompressSync(SCRIPT));

    const stats = await precompress(root);

    expect(await list()).toEqual(['noise.json']);
    expect(stats.files).toBe(0);
  });

  it('keeps a current variant byte for byte, whatever level made it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const br = brotliCompressSync(SCRIPT, { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } });
    const gz = gzipSync(SCRIPT, { level: 1 });

    await put('app.js');
    await put('app.js.br', br);
    await put('app.js.gz', gz);

    const stats = await precompress(root);

    expect((await readFile(path.join(root, 'app.js.br'))).equals(br)).toBe(true);
    expect((await readFile(path.join(root, 'app.js.gz'))).equals(gz)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(stats.files).toBe(0);
  });

  it('verifies the variants of a second run and writes nothing new', async () => {
    await put('app.js');
    await precompress(root);

    const stats = await precompress(root);

    expect(await list()).toEqual(['app.js', 'app.js.br', 'app.js.gz']);
    expect(stats).toEqual({
      files: 0,
      bytes: 0,
      written: { br: { files: 0, bytes: 0 }, gzip: { files: 0, bytes: 0 } },
    });
  });

  it.each(['EPERM', 'EISDIR', 'EINVAL'])(
    'publishes by exclusive copy where hard links fail (%s)',
    async (code) => {
      linkMock.mockRejectedValue(Object.assign(new Error('no links'), { code }));
      await put('app.js');

      await precompress(root);

      expect(await list()).toEqual(['app.js', 'app.js.br', 'app.js.gz']);
      expect(gunzipSync(await readFile(path.join(root, 'app.js.gz'))).toString()).toBe(SCRIPT);
    },
  );

  it('never overwrites a competing variant when it publishes by copy', async () => {
    linkMock.mockImplementation(async (_from, to) => {
      await writeFile(String(to), 'other writer');

      throw Object.assign(new Error('no links'), { code: 'EPERM' });
    });
    await put('app.js');

    await expect(precompress(root, { algorithms: ['gzip'] })).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect((await readFile(path.join(root, 'app.js.gz'))).toString()).toBe('other writer');
    expect((await list()).filter((file) => file.endsWith('.tmp'))).toEqual([]);
  });

  it('removes a copy that failed and leaves no temporary file', async () => {
    linkMock.mockRejectedValue(Object.assign(new Error('no links'), { code: 'EPERM' }));
    copyFileMock.mockImplementation(async (_from, to) => {
      await writeFile(String(to), 'trunc');

      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    await put('app.js');

    await expect(precompress(root, { algorithms: ['gzip'] })).rejects.toMatchObject({
      code: 'ENOSPC',
    });
    expect(await list()).toEqual(['app.js']);
  });

  it('writes a short dot-named temporary file in the output root, even for a long name', async () => {
    const name = `.well-known/${'a'.repeat(200)}.js`;
    const temporaries: string[] = [];

    linkMock.mockImplementation(async (from, to) => {
      temporaries.push(String(from));
      await realLink(from, to);
    });
    await put(name);

    await precompress(root);

    expect(await list()).toEqual([name, `${name}.br`, `${name}.gz`]);
    expect(temporaries).toHaveLength(2);
    temporaries.forEach((temporary) => {
      expect(path.dirname(temporary)).toBe(root);
      expect(path.basename(temporary)).toMatch(/^\.[\da-f]{12}\.tmp$/);
    });
  });

  it('fails the build on an unreadable variant and leaves it in place', async () => {
    const gz = gzipSync('old');

    readFileMock.mockImplementation((file: string, ...rest: unknown[]) =>
      String(file).endsWith('app.js.gz')
        ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
        : realReadFile(file, ...(rest as [])),
    );
    await put('app.js');
    await put('app.js.gz', gz);

    await expect(precompress(root)).rejects.toMatchObject({ code: 'EACCES' });
    restoreFs();
    expect((await readFile(path.join(root, 'app.js.gz'))).equals(gz)).toBe(true);
  });

  it('fails the build on a variant that links to a directory and leaves it in place', async () => {
    await put('app.js');
    await mkdir(path.join(root, 'folder'));
    await symlink(path.join(root, 'folder'), path.join(root, 'app.js.gz'));

    await expect(precompress(root, { algorithms: ['gzip'] })).rejects.toThrow(
      'is not a regular file',
    );
    expect((await lstat(path.join(root, 'app.js.gz'))).isSymbolicLink()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'fails the build on a variant that links to a pipe instead of waiting on it',
    async () => {
      const pipe = path.join(root, 'pipe');

      await put('app.js');
      execFileSync('mkfifo', [pipe]);
      await symlink(pipe, path.join(root, 'app.js.gz'));

      await expect(precompress(root, { algorithms: ['gzip'] })).rejects.toThrow(
        'is not a regular file',
      );
    },
  );

  it('rebuilds a variant that is a dangling symbolic link', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await put('app.js');
    await symlink(path.join(root, 'missing.gz'), path.join(root, 'app.js.gz'));

    const stats = await precompress(root, { algorithms: ['gzip'] });

    expect((await lstat(path.join(root, 'app.js.gz'))).isFile()).toBe(true);
    expect(gunzipSync(await readFile(path.join(root, 'app.js.gz'))).toString()).toBe(SCRIPT);
    expect(stats.written.gzip?.files).toBe(1);
  });

  it('verifies a variant that is a symbolic link and keeps it when current', async () => {
    const target = path.join(root, 'cdn', 'app.js.gz');

    await put('app.js');
    await put('cdn/app.js.gz', gzipSync(SCRIPT));
    await symlink(target, path.join(root, 'app.js.gz'));

    const stats = await precompress(root, { algorithms: ['gzip'] });

    expect((await lstat(path.join(root, 'app.js.gz'))).isSymbolicLink()).toBe(true);
    expect(stats.written.gzip?.files).toBe(0);
  });

  it('fails on a variant another writer created meanwhile and leaves no temporary file', async () => {
    linkMock.mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'EEXIST' }));
    await put('app.js');

    await expect(precompress(root)).rejects.toMatchObject({ code: 'EEXIST' });
    expect((await list()).filter((file) => file.endsWith('.tmp'))).toEqual([]);
  });

  it('reports a failed write only after its sibling write settled', async () => {
    let isSiblingDone = false;

    linkMock.mockImplementation(async (from, to) => {
      if (String(to).endsWith('.br')) {
        throw Object.assign(new Error('disk full'), { code: 'EEXIST' });
      }

      await new Promise((resolve) => setTimeout(resolve, 30));
      await realLink(from, to);
      isSiblingDone = true;
    });
    await put('app.js');

    await expect(precompress(root)).rejects.toThrow('disk full');
    expect(isSiblingDone).toBe(true);
    expect(await list()).toEqual(['app.js', 'app.js.gz']);
  });

  it('starts no new file once a coding failed, while its sibling is still running', async () => {
    const count = 24;
    const sources = new Set<string>();
    let failed: string | undefined;
    let isReleased = false;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = () => {
        isReleased = true;
        resolve();
      };
    });

    readFileMock.mockImplementation((file: string, ...rest: unknown[]) => {
      if (/file-\d+\.js$/.test(String(file))) {
        sources.add(path.basename(String(file)));
      }

      return realReadFile(file, ...(rest as []));
    });
    linkMock.mockImplementation(async (from, to) => {
      const source = path.basename(String(to)).replace(/\.(br|gz)$/, '');

      if (failed === undefined) {
        failed = source;
        // The sibling coding of the failing file stays open well past the failure.
        setTimeout(release, 50);

        throw Object.assign(new Error('disk full'), { code: 'EEXIST' });
      }

      if (source === failed) {
        await held;
      }

      await realLink(from, to);
    });
    await Promise.all(Array.from({ length: count }, (_, index) => put(`file-${index}.js`)));

    await expect(precompress(root)).rejects.toThrow('disk full');

    // No file finished before the first link failed, so each worker had read at most one file,
    // and none read another while the failing file's sibling was still held.
    expect(isReleased).toBe(true);
    expect(sources).toContain(failed);
    expect(sources.size).toBeLessThanOrEqual(Math.min(availableParallelism(), 4));
  });

  it('skips excluded files such as the SSR shell', async () => {
    await put('index.html');
    await put('nested/index.html');

    await precompress(root, { exclude: ['./index.html'] });

    expect(await list()).toEqual([
      'index.html',
      'nested/index.html',
      'nested/index.html.br',
      'nested/index.html.gz',
    ]);
  });

  it('skips dot paths except the well-known prefix', async () => {
    await put('.hidden.js');
    await put('.git/config.js');
    await put('a/.cache/b.js');
    await put('.well-known/data.json');

    await precompress(root);

    expect((await list()).filter((file) => /\.(br|gz)$/.test(file))).toEqual([
      '.well-known/data.json.br',
      '.well-known/data.json.gz',
    ]);
  });

  it('matches included extensions without case or a leading dot', async () => {
    await put('APP.JS');
    await put('photo.png', SCRIPT);
    await put('readme.md');

    await precompress(root, { include: ['.Js', 'md'] });

    expect(await list()).toEqual([
      'APP.JS',
      'APP.JS.br',
      'APP.JS.gz',
      'photo.png',
      'readme.md',
      'readme.md.br',
      'readme.md.gz',
    ]);
  });

  it('compresses every default extension and ignores other files', async () => {
    await Promise.all(DEFAULT_INCLUDE.map((extension) => put(`file.${extension}`)));
    await put('image.png');

    const stats = await precompress(root);

    expect(stats.files).toBe(DEFAULT_INCLUDE.length);
    expect(await list()).not.toContain('image.png.gz');
  });

  it('handles more files than the pool size', async () => {
    await Promise.all(Array.from({ length: 40 }, (_, index) => put(`chunks/${index}.js`)));

    const stats = await precompress(root, { algorithms: ['gzip'] });

    expect(stats.written.gzip?.files).toBe(40);
  });

  it('rejects when the directory is missing', async () => {
    await expect(precompress(path.join(root, 'missing'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each([
    [{ algorithms: ['zstd'] }, 'Unsupported precompressed encoding: zstd'],
    [{ threshold: -1 }, 'Invalid compress threshold: -1'],
    [{ threshold: Number.NaN }, 'Invalid compress threshold: NaN'],
    [{ threshold: '1024' }, 'Invalid compress threshold: 1024'],
    [{ include: 'js' }, 'Invalid compress include'],
    [{ include: [1] }, 'Invalid compress include'],
    [{ include: ['js', '.GZ'] }, 'Invalid compress include: gz files are variants'],
    [{ include: ['br'] }, 'Invalid compress include: br files are variants'],
  ])('rejects invalid options %o', async (options, message) => {
    expect(() => resolvePrecompressOptions(options as never)).toThrow(message);
    await expect(precompress(root, options as never)).rejects.toThrow(message);
  });

  it('resolves defaults and removes repeated codings', () => {
    expect(resolvePrecompressOptions({ algorithms: ['gzip', 'br', 'gzip'] })).toEqual({
      algorithms: ['gzip', 'br'],
      threshold: 1024,
      include: new Set(DEFAULT_INCLUDE),
    });
  });
});
