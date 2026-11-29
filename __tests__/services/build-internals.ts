// @vitest-environment node
import childProcess from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Build from '@services/build';
import { DEFAULT_INCLUDE } from '@services/precompress';
type TBuildPrivate = Record<string, any>;

const {
  resolveConfigMock,
  getPluginConfigMock,
  viteResetCacheMock,
  createDevMarkerMock,
  processStopMock,
  ssrManifestBuildMock,
  precompressMock,
} = vi.hoisted(() => ({
  resolveConfigMock: vi.fn(),
  getPluginConfigMock: vi.fn(),
  viteResetCacheMock: vi.fn(),
  createDevMarkerMock: vi.fn(),
  processStopMock: vi.fn(),
  ssrManifestBuildMock: vi.fn(),
  precompressMock: vi.fn(),
}));

vi.mock('vite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vite')>();

  return {
    ...actual,
    resolveConfig: resolveConfigMock,
  };
});
vi.mock('@helpers/plugin-config', () => ({
  default: getPluginConfigMock,
}));
vi.mock('@cli/helpers/vite-reset-cache', () => ({
  default: viteResetCacheMock,
}));
vi.mock('@helpers/dev-marker', () => ({
  createDevMarker: createDevMarkerMock,
}));
vi.mock('@helpers/process-stop', () => ({
  default: processStopMock,
}));
vi.mock('@services/precompress', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@services/precompress')>()),
  default: precompressMock,
}));
vi.mock('@services/ssr-manifest', () => ({
  default: {
    get: vi.fn(() => ({
      buildRoutesManifest: ssrManifestBuildMock,
    })),
  },
}));

describe('Build internals', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    delete process.env.NODE_ENV;
  });

  const prepareService = (params: Record<string, any> = {}) => {
    const service = new Build({ mode: 'production', ...params }) as unknown as TBuildPrivate;
    service.viteConfig = {
      root: '/root',
      base: '/',
      build: { outDir: 'dist' },
      resolve: { alias: [] },
      experimental: {},
    } as any;
    service.pluginConfig = {
      clientFile: 'client.ts',
      serverFile: 'server.ts',
      entrypoint: [{ name: 'worker', type: 'spa', buildOptions: '--minify' }],
    } as any;
    service.buildDir = '/root/dist';
    service.isProd = true;
    service.nodeEnv = 'production';
    service.abortController = new AbortController();
    service.runningBuild = [];

    return service;
  };

  it('should make config and expose getters', async () => {
    process.env.NODE_ENV = 'production';
    resolveConfigMock.mockResolvedValue({
      root: '/root',
      base: '/',
      build: { outDir: 'dist' },
      resolve: { alias: [] },
      experimental: {},
    });
    getPluginConfigMock.mockReturnValue({ serverFile: 'server.ts' });

    const service = new Build({ mode: 'production' }) as unknown as TBuildPrivate;
    await service.makeConfig();

    expect(service.getIsProd()).toBe(true);
    expect(service.getNodeEnv()).toBe('production');
  });

  it('should clear build folder, unlock robots, eject and create serverless', () => {
    const service = prepareService();
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const rmSync = vi.spyOn(fs, 'rmSync').mockImplementation(() => undefined);
    const readFileSync = vi.spyOn(fs, 'readFileSync').mockReturnValue('Disallow: /' as never);
    const writeFileSync = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);

    service.clearBuildFolder();
    service.unlockRobots();
    service.eject();
    service.createServerless();

    expect(rmSync).toHaveBeenCalled();
    expect(readFileSync).toHaveBeenCalled();
    expect(writeFileSync).toHaveBeenCalled();
    // ONLY_CLIENT must reach run-prod through an option it still accepts.
    expect(writeFileSync.mock.calls[1][1]).toContain("focusOnly: ONLY_CLIENT === '1' ? 'client'");
    expect(writeFileSync.mock.calls[1][1]).toContain(
      "buildDir: fileURLToPath(new URL('..', import.meta.url))",
    );
  });

  it('should promisify process and detect warnings', async () => {
    const service = prepareService();
    let exitHandler!: (code: number) => void;
    let closeHandler!: (code: number) => void;
    let errorHandler!: (message: string) => void;
    const stderrDataHandlers: ((buff: Uint8Array) => void)[] = [];
    const command = {
      on: vi.fn((event: string, handler: (...args: any[]) => void) => {
        if (event === 'exit') exitHandler = handler as never;
        if (event === 'close') closeHandler = handler as never;
        if (event === 'error') errorHandler = handler as never;
      }),
      stdout: { pipe: vi.fn(), on: vi.fn() },
      stderr: {
        pipe: vi.fn(),
        on: vi.fn((event: string, handler: (buff: Uint8Array) => void) => {
          if (event === 'data') stderrDataHandlers.push(handler);
        }),
      },
    };

    const result = service.promisifyProcess(command as never, true);
    stderrDataHandlers.forEach((handler) =>
      handler(new TextEncoder().encode('WARNING SSR_BOOST_OUTLET_')),
    );
    stderrDataHandlers.forEach((handler) =>
      handler(new TextEncoder().encode('MISSING cookie=secret-build-data')),
    );
    expect([...service.diagnosticCodes]).toEqual(['SSR_BOOST_OUTLET_MISSING']);
    exitHandler(0);
    closeHandler(0);
    errorHandler('err');

    await expect(result.promise).resolves.toBe(1);
  });

  it('should spawn builds, wait latest and preview watch mode', async () => {
    const service = prepareService({ mode: 'development', onFinish: vi.fn() });
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    const writeFile = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    const stdout = {
      pipe: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
    };
    const stderr = {
      pipe: vi.fn(),
      on: vi.fn(),
    };
    vi.spyOn(childProcess, 'spawn').mockReturnValue({
      on: vi.fn((event, handler) => {
        if (event === 'exit') handler(0);
        if (event === 'close') handler(0);
      }),
      stdout,
      stderr,
    } as never);

    await service.spawnBuild('client', '--outDir dist/client', {
      shouldWait: true,
      focusOnly: 'client',
    });
    expect(service.getRunningBuildNames()).toEqual(['client']);
    expect(processStopMock).toHaveBeenCalled();

    service.runPreviewMode();
    stdout.on.mock.calls.forEach(([, listener]) =>
      listener(new TextEncoder().encode('built in 123ms')),
    );
    expect(createDevMarkerMock).toHaveBeenCalled();
    expect(writeFile).toHaveBeenCalledWith('/root/dist/server/ssr-boost.json', expect.any(String));
  });

  it('writes resolved serving options without retaining source paths or executable plugin options', () => {
    const service = prepareService();
    service.pluginConfig.indexFile = 'shop.html';
    service.pluginConfig.serverFile = 'entries/shop.tsx';
    service.pluginConfig.customShortcuts = [{ action: () => undefined }];
    service.viteConfig.base = '/shop/';
    service.viteConfig.mode = 'staging';
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    const writeFile = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);

    service.writeProductionConfig();

    expect(JSON.parse(String(writeFile.mock.calls[0][1]))).toEqual({
      version: 1,
      root: '..',
      base: '/shop/',
      mode: 'staging',
      publicDir: 'client',
      indexFile: 'client/shop.html',
      serverFile: 'server/shop.js',
    });
  });

  it('persists the selected managed server so start can pick it without the plugin', () => {
    const service = prepareService();
    service.pluginConfig.managedServer = 'node';
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    const writeFile = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);

    service.writeProductionConfig();

    expect(JSON.parse(String(writeFile.mock.calls[0][1]))).toMatchObject({
      version: 1,
      managedServer: 'node',
    });
  });

  it.each([
    {
      label: 'empty',
      codes: [],
      expected: '{\n  "codes": []\n}',
    },
    {
      label: 'existing split warning',
      codes: ['SSR_BOOST_OUTLET_MISSING'],
      expected: '{\n  "codes": [\n    "SSR_BOOST_OUTLET_MISSING"\n  ]\n}',
    },
    {
      label: 'all known codes in discovery order with duplicates',
      codes: [
        'SSR_BOOST_LOADER_NOT_SERIALIZABLE',
        'SSR_BOOST_STATE_NOT_SERIALIZABLE',
        'SSR_BOOST_OUTLET_MISSING',
        'SSR_BOOST_HYDRATION_STATE_MISSING',
        'SSR_BOOST_DUPLICATE_OUTPUT',
        'SSR_BOOST_ONRESPONSE_INVALID_RETURN',
        'SSR_BOOST_OUTLET_MISSING',
      ],
      expected: `{
  "codes": [
    "SSR_BOOST_DUPLICATE_OUTPUT",
    "SSR_BOOST_HYDRATION_STATE_MISSING",
    "SSR_BOOST_LOADER_NOT_SERIALIZABLE",
    "SSR_BOOST_ONRESPONSE_INVALID_RETURN",
    "SSR_BOOST_OUTLET_MISSING",
    "SSR_BOOST_STATE_NOT_SERIALIZABLE"
  ]
}`,
    },
  ])(
    'should preserve diagnostic manifest bytes through the full build: $label',
    async ({ codes, expected }) => {
      vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
      const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
      const service = prepareService({
        focusOnly: 'all',
        isUnlockRobots: true,
        onFinish: vi.fn(),
      });
      vi.spyOn(service, 'makeConfig').mockResolvedValue(undefined);
      vi.spyOn(service, 'clearBuildFolder').mockImplementation(() => undefined);
      vi.spyOn(service, 'spawnBuild').mockImplementation(async () => {
        codes.forEach((code) => service.diagnosticCodes.add(code));
      });
      vi.spyOn(service, 'buildManifest').mockImplementation(() => undefined);
      vi.spyOn(service, 'unlockRobots').mockImplementation(() => undefined);

      await service.build();
      expect(write).toHaveBeenCalledWith('/root/dist/ssr-boost-diagnostics.json', expected);

      expect(viteResetCacheMock).toHaveBeenCalled();
      expect(service.spawnBuild).toHaveBeenCalled();
      expect(service.buildManifest).toHaveBeenCalled();
      expect(service.unlockRobots).toHaveBeenCalled();
      expect(createDevMarkerMock).toHaveBeenCalled();
    },
  );

  describe('compress', () => {
    const STATS = {
      files: 2,
      bytes: 4096,
      written: { br: { files: 2, bytes: 900 }, gzip: { files: 1, bytes: 600 } },
    };

    /**
     * A full build with spawning and file writes stubbed; returns the written ssr-boost.json.
     */
    const runBuild = async (
      compress: unknown,
      params: Record<string, any> = {},
      onSpawn: () => void = () => undefined,
    ): Promise<{ service: TBuildPrivate; config: Record<string, unknown> }> => {
      vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
      const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
      vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const service = prepareService({ focusOnly: 'app', ...params });
      service.pluginConfig.indexFile = 'shop.html';
      service.pluginConfig.compress = compress;
      vi.spyOn(service, 'makeConfig').mockResolvedValue(undefined);
      vi.spyOn(service, 'clearBuildFolder').mockImplementation(() => undefined);
      vi.spyOn(service, 'spawnBuild').mockImplementation(async () => onSpawn());
      vi.spyOn(service, 'buildManifest').mockImplementation(() => undefined);
      precompressMock.mockResolvedValue(STATS);

      await service.build();

      const call = write.mock.calls.find(([file]) => String(file).endsWith('ssr-boost.json'));

      return { service, config: JSON.parse(String(call?.[1])) };
    };

    it('leaves the client files and the descriptor alone by default', async () => {
      const { config } = await runBuild(false);

      expect(precompressMock).not.toHaveBeenCalled();
      expect(config).not.toHaveProperty('precompressed');
    });

    it('precompresses an SSR build without its shell and records the codings', async () => {
      const { config } = await runBuild(true);

      expect(precompressMock).toHaveBeenCalledWith('/root/dist/client', {
        algorithms: ['br', 'gzip'],
        threshold: 1024,
        include: DEFAULT_INCLUDE,
        exclude: ['shop.html'],
      });
      expect(config.precompressed).toEqual(['br', 'gzip']);
      expect(console.info).toHaveBeenCalledWith(
        expect.stringContaining(
          'Precompressed 2 client files (4.0 kB), new variants: br: 2 files, 0.9 kB; gzip: 1 files, 0.6 kB.',
        ),
      );
    });

    it('passes custom options and records only the chosen codings', async () => {
      const options = { algorithms: ['gzip'], threshold: 0, include: ['js'] };
      const { config } = await runBuild(options);

      expect(precompressMock).toHaveBeenCalledWith('/root/dist/client', {
        ...options,
        exclude: ['shop.html'],
      });
      expect(config.precompressed).toEqual(['gzip']);
    });

    it('compresses with the options checked at the start of the build', async () => {
      const options = { algorithms: ['gzip'], threshold: 0, include: ['js'] };
      const { config } = await runBuild(options, {}, () => {
        // A later change, such as a plugin hook editing the config, reaches no step of this build.
        options.algorithms.push('zstd');
        options.threshold = -1;
        options.include.push('png');
      });

      expect(precompressMock).toHaveBeenCalledWith('/root/dist/client', {
        algorithms: ['gzip'],
        threshold: 0,
        include: ['js'],
        exclude: ['shop.html'],
      });
      expect(config.precompressed).toEqual(['gzip']);
    });

    it('compresses the shell of a client-only build, which serves it as a file', async () => {
      await runBuild(true, { focusOnly: 'client' });

      expect(precompressMock).toHaveBeenCalledWith(
        '/root/dist/client',
        expect.objectContaining({ exclude: [] }),
      );
    });

    it('skips a server-only build, which has no client files', async () => {
      const { config } = await runBuild(true, { focusOnly: 'server' });

      expect(precompressMock).not.toHaveBeenCalled();
      expect(config).not.toHaveProperty('precompressed');
    });

    it('rejects invalid options before any build starts', async () => {
      const service = prepareService({ focusOnly: 'app' });
      service.pluginConfig.compress = { algorithms: ['zstd'] };
      vi.spyOn(service, 'makeConfig').mockResolvedValue(undefined);
      vi.spyOn(service, 'clearBuildFolder').mockImplementation(() => undefined);
      vi.spyOn(service, 'spawnBuild').mockResolvedValue(undefined);

      await expect(service.build()).rejects.toThrow('Unsupported precompressed encoding: zstd');
      expect(viteResetCacheMock).not.toHaveBeenCalled();
      expect(service.clearBuildFolder).not.toHaveBeenCalled();
      expect(service.spawnBuild).not.toHaveBeenCalled();
    });

    it('logs when precompression writes nothing new', async () => {
      vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
      vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
      vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const service = prepareService({ focusOnly: 'app' });
      service.pluginConfig.compress = true;
      vi.spyOn(service, 'makeConfig').mockResolvedValue(undefined);
      vi.spyOn(service, 'clearBuildFolder').mockImplementation(() => undefined);
      vi.spyOn(service, 'spawnBuild').mockResolvedValue(undefined);
      vi.spyOn(service, 'buildManifest').mockImplementation(() => undefined);
      precompressMock.mockResolvedValue({
        files: 0,
        bytes: 0,
        written: { br: { files: 0, bytes: 0 }, gzip: { files: 0, bytes: 0 } },
      });

      await service.build();

      expect(console.info).toHaveBeenCalledWith(
        expect.stringContaining('Precompressed 0 client files (0.0 kB), new variants: none.'),
      );
    });

    it('stops the build when precompression fails', async () => {
      const error = new Error('disk full');

      precompressMock.mockRejectedValueOnce(error);
      vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
      const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
      const service = prepareService({ focusOnly: 'app' });
      service.pluginConfig.compress = true;
      vi.spyOn(service, 'makeConfig').mockResolvedValue(undefined);
      vi.spyOn(service, 'clearBuildFolder').mockImplementation(() => undefined);
      vi.spyOn(service, 'spawnBuild').mockResolvedValue(undefined);
      vi.spyOn(service, 'buildManifest').mockImplementation(() => undefined);

      await expect(service.build()).rejects.toBe(error);
      expect(write).not.toHaveBeenCalled();
    });
  });

  it('should run manifest builder directly', () => {
    const service = prepareService();

    service.buildManifest();

    expect(ssrManifestBuildMock).toHaveBeenCalled();
  });
});
