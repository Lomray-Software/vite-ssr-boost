# Plugin

## Import

```ts
import SsrBoost from '@lomray/vite-ssr-boost/plugin';
```

## Minimal usage

```ts
plugins: [SsrBoost(), react()];
```

## Options

```ts
interface IPluginOptions {
  indexFile?: string;
  serverFile?: string;
  clientFile?: string;
  routesPath?: string;
  spaIndex?: boolean | {
    filename?: string;
    rootId?: string;
  };
  tsconfigAliases?: boolean | {
    root?: string;
    tsconfig?: string;
  };
  customShortcuts?: {
    key: string;
    description: string;
    action: (cliContext) => Promise<void> | void;
    isOnlyDev?: boolean;
  }[];
  entrypoint?: IBuildEntrypoint[];
  managedServer?: 'node' | 'express';
  compress?: boolean | {
    algorithms?: ('br' | 'gzip')[];
    threshold?: number;
    include?: string[];
  };
}
```

## Defaults

```ts
{
  indexFile: 'index.html',
  serverFile: 'server.ts',
  clientFile: 'client.ts',
  tsconfigAliases: true,
  spaIndex: false,
  managedServer: 'express',
  compress: false,
}
```

## `managedServer`

Selects the server `ssr-boost dev`, `start` and `preview` run. `'express'` keeps the Express
server and the Express entry. `'node'` runs `node:http` without Express and mounts a
`defineEntry` default export; see [Managed node server](/guide/runtime-adapters#managed-node-server).
The build records the value in `server/ssr-boost.json`, so `start` needs no Vite config; the CLI
`--server` flag overrides it.

## `compress`

Writes a Brotli (`.br`, quality 11) and a gzip (`.gz`, level 9) file next to each client file
after `ssr-boost build`, so the managed node server sends them without compressing at request
time.

```ts
SsrBoost({ compress: true });

SsrBoost({
  compress: {
    algorithms: ['br', 'gzip'], // Default
    threshold: 1024, // Bytes; smaller files get no variant
    include: ['js', 'mjs', 'css', 'html', 'svg', 'json', 'txt', 'xml', 'wasm'], // Default
  },
});
```

`include` lists extensions, matched in any letter case, with or without the leading dot. A
variant is written only when it is smaller than the file. A variant that already exists is kept
when it decodes to the file, so a CDN pipeline or a Vite compression plugin can produce its own at
any level; a stale or broken one is rebuilt with a warning, or removed when it no longer pays off
or its file is now below `threshold`. A variant that is a symbolic link is checked the same way,
and one whose target is gone is rebuilt. A variant the build cannot read (for example `EACCES`),
or one that is not a regular file (a link to a directory or a pipe), stops the build and stays as
it is. Each variant is written to a short temporary dot file in the output root and linked into
place whole, so a build killed midway leaves no stray file in a served folder such as
`.well-known/`. On a file system without hard links it is copied into place with an exclusive
create instead, which never overwrites a file but lets a reader see a partial copy for a moment,
so do not serve the directory while it builds there; a copy that fails leaves no file. A variant that another process creates while the build writes
the same one stops the build. Symbolic links get no variant. Paths that start with a dot are skipped, except under `.well-known/`. In SSR builds the HTML shell gets no variant, since it
is only a template for the renderer; an SPA build compresses its `index.html`. The build prints
how many files got new variants and their size per algorithm (`new variants: none` when every
variant was already current), and records the algorithms in `server/ssr-boost.json`, from which
[`prepareProduction`](/api/node-production#precompressed-files) serves the variants.
Unsupported values, such as `algorithms: ['zstd']`, stop the build before Vite runs and before
the previous build output is cleared. The option
runs on `ssr-boost build` and not in watch mode.

The managed Express server ignores the variants; its `compression` middleware is unchanged.

## What the plugin does

At a high level it:

- sets `__IS_SSR__`
- prepares SSR build config behavior
- enables tsconfig alias import support
- can generate an extra SPA index
- can swap client entrypoints for custom builds
- normalizes route handling for manifest generation

## `spaIndex`

Set `spaIndex: true` to emit `index-spa.html`.

Custom form:

```ts
SsrBoost({
  spaIndex: {
    filename: 'index-spa.html',
    rootId: 'root',
  },
});
```

The generated file marks the root with `data-force-spa="1"` so the browser entry mounts instead of hydrating.

## `tsconfigAliases`

Enabled by default.

Use `false` if you do not want aliases from tsconfig copied into Vite config. Use the object form if your alias resolution needs custom parameters from the alias plugin.

## `entrypoint`

`entrypoint` defines additional app surfaces for build time.

```ts
interface IBuildEntrypoint {
  name: string;
  type: 'spa' | 'ssr';
  indexFile?: string;
  clientFile?: string;
  serverFile?: string;
  buildOptions?: string;
}
```

Example:

```ts
SsrBoost({
  entrypoint: [
    {
      name: 'mobile',
      type: 'spa',
      clientFile: './src/mobile.tsx',
      buildOptions: '--mode mobile',
    },
  ],
});
```

## `customShortcuts`

Lets you extend interactive CLI keyboard actions in development.

Use this when your team has dev-only restart, cache or environment actions that should be one keypress away from the running dev process.
