import { readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import typescript from '@rollup/plugin-typescript';
import terser from '@rollup/plugin-terser';
import peerDepsExternal from 'rollup-plugin-peer-deps-external';
import { folderInput } from 'rollup-plugin-folder-input';
import { preserveShebangs } from 'rollup-plugin-preserve-shebangs';
import { replaceTscAliasPaths } from 'tsc-alias';

const dest = 'lib';

// Do not publish stale modules or declarations from earlier builds.
rmSync(dest, { force: true, recursive: true });

export default {
  input: [
    'src/**/*.ts*',
  ],
  output: {
    dir: dest,
    format: 'es',
    sourcemap: true,
    preserveModules: true,
    preserveModulesRoot: 'src',
    exports: 'auto',
  },
  external: [
    'fs',
    'path',
    'url',
    'compression',
    'express',
    'react',
    'readline',
    'hjson',
    'node:perf_hooks',
    'node:path',
    'node:dns',
    'node:os',
    'node:process',
    'node:child_process',
    'node:fs',
    'node:fs/promises',
    'node:stream',
    'node:zlib',
    'node:url',
    'node:util',
    'node:http',
    'node:module',
    'node:https',
    'node:events',
    '@babel/types',
  ],
  plugins: [
    folderInput(),
    peerDepsExternal({
      includeDependencies: true,
    }),
    typescript({ tsconfig: './tsconfig.build.json', filterRoot: '.' }),
    preserveShebangs(),
    terser(),
    {
      name: 'copy-package-files',
      generateBundle() {
        const metadata = JSON.parse(readFileSync('package.json', 'utf8'));

        // Published consumers and directory packing do not need checkout Git hooks.
        delete metadata.scripts.prepare;

        this.emitFile({
          type: 'asset',
          fileName: 'package.json',
          source: `${JSON.stringify(metadata, null, 2)}\n`,
        });

        const files = [
          'README.md',
          'SECURITY.md',
          'LICENSE',
          ...readdirSync('workflow', { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => path.join(entry.parentPath, entry.name)),
        ];

        for (const fileName of files) {
          this.emitFile({
            type: 'asset',
            fileName: fileName.split(path.sep).join('/'),
            source: readFileSync(fileName),
          });
        }
      },
    },
    {
      name: 'resolve-declaration-imports',
      async writeBundle() {
        await replaceTscAliasPaths({
          configFile: './tsconfig.build.json',
          resolveFullPaths: true,
          resolveFullExtension: '.js',
        });
      },
    },
  ],
};
