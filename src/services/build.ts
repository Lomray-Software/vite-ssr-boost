import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import type { ResolvedConfig } from 'vite';
import { resolveConfig } from 'vite';
import DIAGNOSTIC_CODES from '@cli/diagnostic-codes';
import viteResetCache from '@cli/helpers/vite-reset-cache';
import PLUGIN_NAME from '@constants/plugin-name';
import createFocusOnly from '@helpers/create-focus-only';
import { createDevMarker } from '@helpers/dev-marker';
import type { IPluginConfig } from '@helpers/plugin-config';
import getPluginConfig from '@helpers/plugin-config';
import type { TPrecompressedEncoding } from '@helpers/precompressed-encodings';
import processStop from '@helpers/process-stop';
import precompress, { resolvePrecompressOptions } from '@services/precompress';
import type { IPrecompressOptions, IResolvedPrecompressOptions } from '@services/precompress';
import type { IProductionConfig } from '@services/production-config';
import ServerConfig from '@services/server-config';
import SsrManifest from '@services/ssr-manifest';

export interface IBuildParams {
  mode: string;
  onFinish?: () => void;
  clientOptions?: string;
  serverOptions?: string;
  focusOnly?: 'all' | 'app' | 'client' | 'server' | 'entrypoint';
  isWatch?: boolean;
  isUnlockRobots?: boolean;
  isEject?: boolean;
  isServerless?: boolean;
  isNoWarnings?: boolean;
}

interface IBuildProcess {
  promise: Promise<number | null | string>;
  command: childProcess.ChildProcess;
}

interface ISpawnBuildParams {
  shouldWait?: boolean;
  focusOnly?: IBuildParams['focusOnly'];
  env?: Record<string, string>;
}

export interface IBuildEntrypoint {
  // entrypoint name
  name: string;
  type: 'spa' | 'ssr';
  // custom index file, default: indexFile from plugin config
  indexFile?: string;
  // custom entry file for replace in indexFile, default: undefined (do nothing)
  clientFile?: string;
  // custom server file, indexFile and clientFile will be ignored
  serverFile?: string;
  // additional options for vite build command
  buildOptions?: string;
}

/**
 * Build service
 */
class Build {
  /**
   * Is production build
   */
  protected isProd: boolean;

  /**
   * Node environment
   */
  protected nodeEnv: string;

  /**
   * Build folder
   */
  protected buildDir: string;

  /**
   * Vite config
   */
  protected viteConfig: ResolvedConfig;

  /**
   * Plugin config
   */
  protected pluginConfig: IPluginConfig;

  /**
   * Build params
   */
  protected params: IBuildParams = {
    mode: '',
    clientOptions: '',
    serverOptions: '',
    focusOnly: 'app',
    isWatch: false,
    isUnlockRobots: false,
    isEject: false,
    isServerless: false,
    isNoWarnings: false,
  };

  /**
   * Abort controller for builds
   */
  protected abortController: AbortController | null = null;

  /**
   * Running builds
   */
  protected runningBuild: { name: string; buildProcess: IBuildProcess }[] = [];

  /**
   * Listener for preview has attached
   */
  protected hasPreviewModeExitListener = false;

  protected diagnosticCodes = new Set<string>();

  /**
   * Codings written next to the client files by this build
   */
  protected precompressed: TPrecompressedEncoding[] = [];

  /**
   * @constructor
   */
  public constructor(params: IBuildParams) {
    this.params = { ...this.params, ...params };
  }

  /**
   * Make config
   */
  protected async makeConfig(): Promise<void> {
    const { mode } = this.params;

    this.viteConfig = await resolveConfig({}, 'build', mode, 'production');
    this.pluginConfig = getPluginConfig(this.viteConfig);
    this.buildDir = path.resolve(this.viteConfig.root, this.viteConfig.build.outDir);
    this.nodeEnv = process.env.NODE_ENV || 'production';
    this.isProd = this.nodeEnv === 'production';
  }

  /**
   * Clear build folder
   */
  public clearBuildFolder(): void {
    // clear build folder
    if (fs.existsSync(this.buildDir)) {
      fs.rmSync(this.buildDir, { recursive: true });
    }
  }

  /**
   * Return is prod indicator value
   */
  public getIsProd(): boolean {
    return this.isProd;
  }

  /**
   * Return node env value
   */
  public getNodeEnv(): string {
    return this.nodeEnv;
  }

  /**
   * Return build names
   */
  public getRunningBuildNames(): string[] {
    return this.runningBuild.map(({ name }) => name);
  }

  /**
   * Promisify spawn process
   */
  protected promisifyProcess(
    command: childProcess.ChildProcess,
    isRejectWarnings = false,
  ): IBuildProcess {
    const promise = new Promise<number | null | string>((resolve, reject): void => {
      command.on('exit', (code) => {
        resolve(code);
      });

      command.on('close', (code: number): void => {
        resolve(code);
      });

      command.on('error', (message: string): void => {
        reject(message);
      });

      if (isRejectWarnings) {
        command.stderr?.on('data', (buff: Uint8Array): void => {
          const msg = Buffer.from(buff).toString();

          if (msg.includes('warning') || msg.includes('WARNING')) {
            resolve(1);
          }
        });
      }
    });

    command.stdout?.pipe(process.stdout);
    command.stderr?.pipe(process.stderr);

    // Keep only known codes. Payloads can contain request state or source snippets.
    for (const stream of [command.stdout, command.stderr]) {
      let tail = '';

      stream?.on('data', (chunk: Uint8Array) => {
        const text = tail + Buffer.from(chunk).toString();

        DIAGNOSTIC_CODES.filter((code) => text.includes(code)).forEach((code) =>
          this.diagnosticCodes.add(code),
        );
        tail = text.slice(-80);
      });
    }

    return { promise, command };
  }

  /**
   * Build assets manifest file
   */
  protected buildManifest(): void {
    console.info(chalk.blue('Building routes manifest file'));

    const serverConfig = ServerConfig.init(
      { isProd: this.isProd, mode: this.params.mode },
      { root: this.viteConfig.root, clientFile: this.pluginConfig.clientFile },
    );

    SsrManifest.get(serverConfig, {
      buildDir: this.viteConfig.build.outDir,
      viteAliases: this.viteConfig.resolve.alias,
      basename: this.viteConfig.base,
      renderBuiltUrl: this.viteConfig?.experimental?.renderBuiltUrl,
      buildOutput: this.viteConfig.build,
    }).buildRoutesManifest();
  }

  /**
   * Persist only the resolved serving settings, with paths relative to the build output.
   */
  protected writeProductionConfig(): void {
    const { base, mode } = this.viteConfig;
    const { indexFile = 'index.html', serverFile = 'server.ts', managedServer } = this.pluginConfig;
    const config: IProductionConfig = {
      version: 1,
      root: '..',
      base: base ?? '/',
      mode: mode ?? this.params.mode,
      publicDir: 'client',
      indexFile: path.posix.join('client', indexFile),
      serverFile: `server/${path.parse(serverFile).name}.js`,
      ...(managedServer ? { managedServer } : {}),
      ...(this.precompressed.length ? { precompressed: this.precompressed } : {}),
    };
    const directory = path.join(this.buildDir, 'server');

    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'ssr-boost.json'),
      `${JSON.stringify(config, null, 2)}\n`,
    );
  }

  /**
   * Plugin compress option as precompress options; undefined when compression is off.
   */
  protected getPrecompressOptions(): IPrecompressOptions | undefined {
    const { compress } = this.pluginConfig;

    if (!compress) {
      return;
    }

    return compress === true ? {} : compress;
  }

  /**
   * Write .br and .gz files next to the client files. An SSR build keeps its HTML shell as it
   * is: the server renders documents from it and never sends the file itself.
   */
  protected async precompressClient({
    algorithms,
    threshold,
    include,
  }: IResolvedPrecompressOptions): Promise<void> {
    const { indexFile = 'index.html' } = this.pluginConfig;
    const isSPA = createFocusOnly(this.params.focusOnly).isOnlyClient();
    const { files, bytes, written } = await precompress(path.join(this.buildDir, 'client'), {
      algorithms,
      threshold,
      include: [...include],
      exclude: isSPA ? [] : [indexFile],
    });
    const summary = Object.entries(written)
      .filter(([, result]) => result.files > 0)
      .map(
        ([encoding, result]) =>
          `${encoding}: ${result.files} files, ${(result.bytes / 1024).toFixed(1)} kB`,
      )
      .join('; ');

    this.precompressed = algorithms;

    console.info(
      chalk.blue(
        `\nPrecompressed ${files} client files (${(bytes / 1024).toFixed(1)} kB), new variants: ${summary || 'none'}.`,
      ),
    );
  }

  /**
   * Change general directive Disallow to Allow in robots.txt.
   */
  protected unlockRobots(): void {
    const robotsFile = `${this.buildDir}/client/robots.txt`;

    if (!fs.existsSync(robotsFile)) {
      console.warn(`Failed to unlock robots.txt, file not exist: ${robotsFile}`);

      return;
    }

    const data = fs
      .readFileSync(robotsFile, { encoding: 'utf-8' })
      .replace(/Disallow: \/$/m, 'Allow: /');

    fs.writeFileSync(robotsFile, data, { encoding: 'utf-8' });

    console.info(chalk.blue('\nrobots.txt unlocked.'));
  }

  /**
   * Eject cli to run app via node
   */
  protected eject(): void {
    const entrypoint = `${this.buildDir}/server/start.js`;
    const script =
      "import { fileURLToPath } from 'node:url';\n" +
      `import runProd from '${PLUGIN_NAME}/cli/run-prod.js';\n\n` +
      'const VERSION = process.env.VERSION || "1.0.0";\n' +
      'const PORT = process.env.PORT || 3000;\n' +
      'const IS_HOST = process.env.IS_HOST || "0";\n' +
      'const ONLY_CLIENT = process.env.ONLY_CLIENT || "0";\n\n' +
      `await runProd({
        version: VERSION,
        isHost: IS_HOST === '1',
        isPrintInfo: true,
        port: PORT,
        focusOnly: ONLY_CLIENT === '1' ? 'client' : 'app',
        buildDir: fileURLToPath(new URL('..', import.meta.url)),
      });\n`;

    fs.writeFileSync(entrypoint, script, {
      encoding: 'utf-8',
    });
  }

  /**
   * Create serverless entrypoint
   */
  protected createServerless(): void {
    const entrypoint = `${this.buildDir}/server/serverless.js`;
    const script =
      `import runServerless from '${PLUGIN_NAME}/cli/run-serverless.js';\n\n` +
      `export default await runServerless({ version: process.env.VERSION || "1.0.0" });\n`;

    fs.writeFileSync(entrypoint, script, {
      encoding: 'utf-8',
    });
  }

  /**
   * Build specified entrypoint
   */
  protected async spawnBuild(
    name: string,
    buildOptions: string,
    params: ISpawnBuildParams = {},
  ): Promise<void> {
    const { mode, isNoWarnings } = this.params;
    const { focusOnly = this.params.focusOnly, shouldWait = false, env = {} } = params;
    const modeOpt = mode && !buildOptions.includes('--mode') ? `--mode ${mode}` : '';

    const buildProcess = this.promisifyProcess(
      childProcess.spawn(`vite build ${buildOptions} ${modeOpt} --emptyOutDir`, {
        signal: this.abortController!.signal,
        stdio: [process.stdin, 'pipe', 'pipe'],
        shell: true,
        env: {
          ...process.env,
          ...env,
          FORCE_COLOR: '2',
          SSR_BOOST_IS_SSR: createFocusOnly(focusOnly).isOnlyClient() ? '0' : '1',
          SSR_BOOST_ACTION: global.viteBoostAction,
        },
      }),
      isNoWarnings,
    );

    this.runningBuild.push({ name, buildProcess });

    if (!shouldWait) {
      return;
    }

    await this.waitLastBuild();
  }

  /**
   * Wait latest build and stop process in case error
   */
  protected async waitLastBuild(): Promise<void> {
    const latestProcess = this.runningBuild.at(-1);

    if (!latestProcess) {
      return;
    }

    const exitCode = await latestProcess.buildProcess.promise;

    processStop(exitCode, true);
  }

  /**
   * Run preview mode
   */
  protected runPreviewMode(): void {
    if (!this.hasPreviewModeExitListener) {
      process.on('exit', () => {
        this.abortController!.abort();
      });

      this.hasPreviewModeExitListener = true;
    }

    const { onFinish } = this.params;
    let buildCount = this.runningBuild.length;

    /**
     * Detect finished builds for process
     */
    const listener = (buff: Uint8Array): void => {
      const msg = Buffer.from(buff).toString();

      if (msg.includes('built in')) {
        buildCount -= 1;

        if (!buildCount) {
          this.runningBuild.forEach(({ buildProcess }) => {
            buildProcess.command.stdout?.removeListener('data', listener);
          });
          createDevMarker(this.isProd, this.viteConfig);
          this.writeProductionConfig();
          onFinish?.();
        }
      }
    };

    /**
     * Listen output for call onFinish
     */
    this.runningBuild.forEach(({ buildProcess }) => {
      buildProcess.command.stdout?.on('data', listener);
    });
  }

  /**
   * Run app build
   */
  public async build(): Promise<void> {
    await this.makeConfig();

    const compressOptions = this.getPrecompressOptions();
    // Check the options before anything is cleared or built, so a typo fails in seconds and
    // leaves the previous build in place; the build compresses with this snapshot.
    const compressPlan = compressOptions && resolvePrecompressOptions(compressOptions);

    // this is required step - build with different env may cause problems
    await viteResetCache();
    this.clearBuildFolder();
    this.diagnosticCodes.clear();
    this.precompressed = [];

    const {
      clientOptions,
      serverOptions,
      onFinish,
      isWatch,
      focusOnly,
      isEject,
      isServerless,
      isUnlockRobots,
    } = this.params;
    const { outDir } = this.viteConfig.build;
    const focus = createFocusOnly(focusOnly);

    this.abortController = new AbortController();
    this.runningBuild = [];

    if (focus.isClient()) {
      /**
       * Build client
       */
      await this.spawnBuild('client', `${clientOptions} --outDir ${outDir}/client`, {
        shouldWait: !isWatch,
      });
    }

    /**
     * Build server
     */
    if (focus.isServer()) {
      await this.spawnBuild(
        'server',
        `${serverOptions} --outDir ${outDir}/server --ssr ${this.pluginConfig.serverFile}`,
        {
          shouldWait: !isWatch,
        },
      );

      if (!isWatch) {
        this.buildManifest();

        if (isEject) {
          this.eject();
        }

        if (isServerless) {
          this.createServerless();
        }
      }
    }

    /**
     * Build additional entrypoint
     */
    const { entrypoint } = this.pluginConfig;

    if (entrypoint?.length && focus.isEntrypoint()) {
      for (const { name, type, serverFile, buildOptions = '' } of entrypoint) {
        const cliOptions = serverFile && type === 'ssr' ? `--ssr ${serverFile}` : '';

        await this.spawnBuild(name, `${buildOptions} ${cliOptions} --outDir ${outDir}/${name}`, {
          shouldWait: !isWatch,
          focusOnly: type === 'ssr' ? 'server' : 'client',
          env: {
            SSR_BOOST_CUSTOM_ENTRYPOINT_BUILD_NAME: name,
          },
        });
      }
    }

    /**
     * Preview mode
     */
    if (isWatch) {
      this.runPreviewMode();

      return;
    }

    if (isUnlockRobots) {
      this.unlockRobots();
    }

    if (compressPlan && focus.isClient()) {
      await this.precompressClient(compressPlan);
    }

    createDevMarker(this.isProd, this.viteConfig);
    this.writeProductionConfig();
    fs.mkdirSync(this.buildDir, { recursive: true });
    fs.writeFileSync(
      path.join(this.buildDir, 'ssr-boost-diagnostics.json'),
      JSON.stringify(
        { codes: [...this.diagnosticCodes].sort((a, b) => a.localeCompare(b)) },
        null,
        2,
      ),
    );
    onFinish?.();
  }
}

export default Build;
