import path from 'node:path';
import process from 'node:process';
import type { Plugin } from 'vite';
import CliActions from '@constants/cli-actions';
import type { ICliContext } from '@constants/cli-context';
import PLUGIN_NAME from '@constants/plugin-name';
import ViteCreateSPAIndexPlugin from '@plugins/create-spa-index';
import type { IPluginOptions as ICreateSPAIndex } from '@plugins/create-spa-index';
import {
  ViteHandleCustomEntrypointPlugin,
  getCurrentEntrypoint,
} from '@plugins/handle-custom-entrypoint';
import type { IPluginOptions as IMakeAliasesPluginOptions } from '@plugins/make-aliases';
import ViteMakeAliasesPlugin from '@plugins/make-aliases';
import ViteNormalizeRouterPlugin from '@plugins/normalize-route';
import optimizeBrowserDependencies from '@plugins/optimize-browser-dependencies';
import type { IBuildEntrypoint } from '@services/build';
import type { IPrecompressOptions } from '@services/precompress';

export interface IPluginOptions {
  // default: index.html
  indexFile?: string;
  // default: server.ts
  serverFile?: string;
  // default: client.ts
  clientFile?: string;
  // Path contains routes declaration files (need to detect route files). default: undefined, e.g.: /routes/
  routesPath?: string;
  // Create additional SPA entrypoint: index-spa.html
  // Can be used for service worker: createHandlerBoundToURL("index-spa.html")
  spaIndex?: boolean | ICreateSPAIndex;
  // Read aliases from tsconfig
  tsconfigAliases?: boolean | IMakeAliasesPluginOptions;
  customShortcuts?: {
    key: string;
    description: string;
    action: (cliContext: ICliContext) => Promise<void> | void;
    isOnlyDev?: boolean;
  }[];
  // Additional entry points for build
  entrypoint?: IBuildEntrypoint[];
  // Server started by the CLI (dev, start, preview). default: express
  managedServer?: 'node' | 'express';
  // Write .br and .gz files next to client assets at build time. default: false
  compress?: boolean | IPrecompressOptions;
}

const defaultOptions: IPluginOptions = {
  indexFile: 'index.html',
  serverFile: 'server.ts',
  clientFile: 'client.ts',
  tsconfigAliases: true,
  spaIndex: false,
  managedServer: 'express',
  compress: false,
};

/**
 * Init plugin
 * @constructor
 */
function ViteSsrBoostPlugin(options: IPluginOptions = {}): Plugin[] {
  const dirInfo = new URL(import.meta.url);
  const action = (global.viteBoostAction || process.env.SSR_BOOST_ACTION) as CliActions;
  const mergedOptions: IPluginOptions = { ...defaultOptions, ...options };
  const entrypointConfig = getCurrentEntrypoint(mergedOptions.entrypoint ?? []);
  const isSSR = process.env.SSR_BOOST_IS_SSR === '1' || action === CliActions.dev;
  const isBuild = action === CliActions.build;

  const plugins: Plugin[] = [
    {
      name: PLUGIN_NAME,
      enforce: 'pre',
      // @ts-ignore save custom options
      pluginOptions: {
        ...mergedOptions,
        pluginPath: path.dirname(dirInfo.pathname),
        action,
        isDev: action === CliActions.dev,
      },

      config(config, { command, isSsrBuild }) {
        config.define = {
          ...(config.define ?? {}),
          __IS_SSR__: entrypointConfig ? entrypointConfig.type === 'ssr' : isSSR,
        };

        config.build = {
          ...(config.build ?? {}),
        };

        if (!isSsrBuild) {
          if (command === 'serve') {
            config.optimizeDeps = optimizeBrowserDependencies(config.optimizeDeps);
          }

          if (isSSR && isBuild) {
            config.build.manifest = true;
          }

          return config;
        }

        return {
          ...config,
          ...(isBuild ? { appType: 'custom' } : {}),
          publicDir: false,
        };
      },
    },
  ];

  const { tsconfigAliases, routesPath, spaIndex } = mergedOptions;

  if (tsconfigAliases) {
    plugins.push(
      ViteMakeAliasesPlugin(typeof tsconfigAliases === 'boolean' ? undefined : tsconfigAliases),
    );
  }

  if (spaIndex) {
    plugins.push(ViteCreateSPAIndexPlugin(typeof spaIndex === 'boolean' ? undefined : spaIndex));
  }

  if (entrypointConfig) {
    plugins.push(ViteHandleCustomEntrypointPlugin({ entrypoint: entrypointConfig }));
  }

  plugins.push(ViteNormalizeRouterPlugin({ isSSR, isBuild, routesPath }));

  return plugins;
}

export default ViteSsrBoostPlugin;
