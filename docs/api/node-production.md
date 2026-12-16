# Node production helpers

Use these helpers when your application owns its Node HTTP server and serves a build produced by
the SSR BOOST CLI. `createProductionServer` is a complete `node:http` server; `prepareProduction`
gives you the pieces to mount on your own; `loadHtmlShell` and `createRouteAssetPreparer` supply
the `getHtml` and `prepare` options for `core/handler`.

```ts
import {
  createLifecycle,
  createProductionServer,
  createRouteAssetPreparer,
  loadHtmlShell,
  prepareProduction,
  serveStatic,
} from '@lomray/vite-ssr-boost/node/production';
import type {
  ICreateProductionServerOptions,
  IHtmlShell,
  ILifecycle,
  ILifecycleOptions,
  ILoadHtmlShellOptions,
  IPrepareProductionOptions,
  IProductionApp,
  IProductionPaths,
  IProductionServer,
  IRouteAssetPreparerOptions,
  IServeStaticOptions,
  TRouteAssetsManifest,
  TStaticMiddleware,
} from '@lomray/vite-ssr-boost/node/production';
```

The explicit `.js` import path also works. These helpers use Node's filesystem APIs and need
neither Vite nor Express.

## `createProductionServer`

```ts
interface ICreateProductionServerOptions extends IPrepareProductionOptions, ILifecycleOptions {
  compression?: boolean | INodeCompressionOptions; // Default: false
  https?: https.ServerOptions;
  logger?: IErrorLogger;
}

interface IProductionServer extends IProductionApp {
  server: http.Server | https.Server;
  lifecycle: ILifecycle;
  listen: (port?: number, host?: string) => Promise<AddressInfo | string | null>;
  close: () => Promise<void>;
}

function createProductionServer(options?: ICreateProductionServerOptions): Promise<IProductionServer>;

interface INodeCompressionOptions {
  format?: 'br' | 'gzip' | 'deflate'; // Pin one encoding; default: negotiate all three
  threshold?: number; // Default: 1024 bytes, applied when Content-Length is known
  brotliQuality?: number; // 0-11, default: 4
  gzipLevel?: number; // 0-9 for gzip and deflate, default: 6
}
```

Requests pass through health probes, client files, then SSR, which receives only what the file
server skipped. `compression` encodes rendered documents as they stream. Client files are never
compressed at request time: they are served from the `.br` and `.gz` files the build wrote with the
plugin's [`compress`](/api/plugin#compress) option, as described under
[`serveStatic`](#servestatic). `listen` is `lifecycle.listen`:
it resolves with the bound address, rejects bind errors and rejects once `close()` has started.
`close` is `lifecycle.close`. The server does not subscribe to process signals; call
`lifecycle.handleSignals()` when your process owns them.

Compression never re-encodes an answer the handler already shaped: a response with
`Content-Encoding`, `Content-Range` or `Cache-Control: no-transform`, or a 1xx, 204, 205 or 206
status passes through unchanged. Every other answer keeps its own `Vary` values and every
`Set-Cookie` line, and gains `Vary: Accept-Encoding`, also when it is sent unencoded. Whenever the
client and the server agree on an encoding, a strong `ETag` turns weak (`"v1"` becomes `W/"v1"`),
since the encoded bytes differ from the original's. This holds also for a body below `threshold`,
which is sent unencoded with its `Content-Length`, so a `GET`, its `HEAD` and its 304 always carry
the same validator. An encoded answer drops `Content-Length`. A `HEAD` request and a 304 carry the
headers of the `GET` they stand for without encoding anything: when that `GET` would be encoded,
both lack `Content-Length`, and `HEAD` gets its `Content-Encoding` and no body, so a cache
revalidates the representation it holds. A `GET` without a body stays unencoded.

The encoding is the one with the highest `q` in `Accept-Encoding`, `*` included; at equal `q`,
`br` wins over `gzip`, then `deflate`, so a browser that sends `gzip, deflate, br` gets Brotli and
a client that accepts only `br` gets it too. `q=0` refuses an encoding, and so does a malformed
`q` (`q`, `q=`, more than three decimals, above 1); `x-gzip` counts as `gzip`, and a coding listed twice keeps
its highest `q`. An encoding is chosen only when the client rates it at least as high as identity:
`identity, gzip;q=0.5` stays plain, while `gzip;q=0.5` alone gets gzip, because an unlisted
identity ranks with the lowest `q` the client gave. A client that accepts no offered encoding gets
identity, unless it refuses identity too (`identity;q=0`, or `*;q=0` without an `identity` entry).
Then a `GET` or `HEAD` answered `2xx` gets `406 Not Acceptable`: a `GET` with a short
plain-text body that names the encodings on offer, a `HEAD` with its headers only. Empty and
bodiless answers are no exception: they get an empty encoded body or `406`, so a `GET` and its
`HEAD` always agree. A `304` keeps its status, because its headers cannot show whether the `GET` it
stands for would be encoded, passed through or refused; the client keeps using the copy it holds.
Other methods, redirects, error pages, the responses passed through below and static files served by
`prepareProduction` keep their status. An encoded answer drops `Content-Digest` and `Repr-Digest`,
which describe the original bytes. Event streams (`text/event-stream`) and types that do not shrink,
such as images, fonts and archives, are sent as they are; a response without `Content-Type` is
compressed. A body whose `Content-Length` is below `threshold` stays unencoded unless the client
refuses identity, and a streamed document, which has no length, is always encoded. Everything the
renderer writes is flushed through the encoder before the event loop moves on
(`BROTLI_OPERATION_FLUSH`, `Z_SYNC_FLUSH`, once per turn rather than once per chunk), so the browser
decodes the shell before Suspense resolves, and the response still finishes when `close()` drains
the server. A client that disconnects cancels the renderer. The defaults favour latency for streamed
HTML; raise `brotliQuality` when documents are large and CPU is spare.

Since 8.8.1 the encoder's output is piped straight into the socket with Node backpressure instead
of being read back through a web stream, so a slow client pauses the encoder and, through it, the
renderer. A body that a later layer rewrapped (for example with `pipeThrough`) is still written
through the web reader. Brotli uses a 512 KiB window (`BROTLI_PARAM_LGWIN` 19) instead of the
4 MiB default: documents up to 512 KiB compressed to the same size within a few bytes in our
measurements, larger ones came out about 1% bigger, and each encoder holds far less native
memory, which under concurrent load avoids the full garbage collections the 4 MiB window forced. A
Brotli encoder still holds more memory than a gzip one, so with many concurrent streamed documents
`format: 'gzip'` keeps the lowest peak memory. A body piped this way is locked: a later layer can
no longer read, clone or cancel it.

The options are checked when the server or adapter is created: an unsupported `format`, a negative
or non-finite `threshold`, a `brotliQuality` outside the integers 0-11 or a `gzipLevel` outside
0-9 throws a `TypeError` at startup instead of serving identity.

Error answers carry only safe headers: validators (`ETag`, `Last-Modified`), ranges
(`Accept-Ranges`, `Content-Range`), `Content-Encoding`, `Content-Language`, `Content-Length`,
`Trailer` and `Transfer-Encoding` are dropped. The headers of a thrown error are applied only for a
client error (status below 500), and never its `Content-Encoding`, `Content-Length`, `Trailer` or
`Transfer-Encoding`. A range past the end of a file answers 416 with
`Content-Range: bytes */<size>`.

```ts
const app = await createProductionServer({ buildDir: 'build', compression: true, health: true });

await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
app.lifecycle.handleSignals({ onExit: (code) => process.exit(code) });
```

## `prepareProduction`

```ts
interface IPrepareProductionOptions {
  buildDir?: string; // Default: ./build, then ./dist; an explicit directory must exist
  modulePreload?: boolean; // Default: false
  isSPA?: boolean; // Default: false
  static?:
    | Omit<IServeStaticOptions, 'root' | 'basename' | 'isSPA' | 'shellFile' | 'hasAccessIndexHtml'>
    | false;
  hasAccessIndexHtml?: () => boolean;
  loadEntry?: (file: string) => Promise<unknown>;
}

interface IProductionApp {
  handler: SsrHandler;
  staticMiddleware?: TStaticMiddleware; // Undefined with static: false
  paths: { root: string; base: string; publicDir: string; indexFile: string; serverFile: string };
}

function prepareProduction(options?: IPrepareProductionOptions): Promise<IProductionApp>;
```

Paths come from `server/ssr-boost.json`. The handler mounts the built `defineEntry` default export
with the HTML shell, route assets and Node renderer bound. An Express entry or a missing server
build throws an error naming the file. With `isSPA`, no server entry is loaded and the handler
answers every route with the built document and `Cache-Control: no-cache`; `staticMiddleware`
sends the same policy when `/` or `/index.html` resolves to that document. Mount
`staticMiddleware` before the handler; it calls `next()` for anything that is not a file.

## `serveStatic`

```ts
interface IServeStaticOptions {
  // serve-static options: acceptRanges, cacheControl, dotfiles, etag, extensions, fallthrough,
  // immutable, index, lastModified, maxAge, redirect, setHeaders
  root: string;
  basename?: string;
  isSPA?: boolean;
  immutableFiles?: Iterable<string>; // Paths relative to root
  shellFile?: string; // Absolute or relative to root, default 'index.html'
  hasAccessIndexHtml?: () => boolean;
  precompressed?: readonly ('br' | 'gzip')[]; // Default: none; prepareProduction reads the build
}

function serveStatic(options: IServeStaticOptions): TStaticMiddleware;
```

`IServeStaticOptions` declares the `serve-static` options itself, so `node/production` needs no
`@types/serve-static`; only the Express entry's `middlewares.expressStatic` uses that optional peer.

Connect middleware on [serve-static](https://github.com/expressjs/serve-static) with the managed
Express server's behaviour: validators, ranges, HEAD and directory redirects stay with
serve-static; in SSR builds, URLs outside the client directory's top-level names go straight to
`next()`;
`/.well-known/` is served even though other dotfiles stay hidden, resolving `name` to `name.json`.
SSR builds hide the raw HTML shell unless `hasAccessIndexHtml()` returns true, so that URL reaches
the router. The shell is matched by the file it resolves to: any letter case, dot segments and,
when the file server for that path appends an extension the shell's name ends with
(`extensions`, multi-part ones such as `en.html` included, or `json` under `/.well-known/`), the
extensionless URL. That URL is still resolved by send, only without that extension: a literal
file, a directory redirect or another listed extension is served in send's order, and a miss
reaches the router, also with `fallthrough: false`. `prepareProduction` passes the
`indexFile` from `ssr-boost.json`, so a renamed shell stays hidden too. The match is by path: a
symlink or a copy of the shell under another name in the client directory is served as a file.
On Windows, an NTFS stream suffix such as `::$DATA` and then trailing dots and spaces in a
segment are dropped before the match, as the file system drops them, from the request, the
configured shell name and each listed extension alike, so `/index.html.` and `/index.html::$DATA`
are hidden too. An extensionless URL is matched by the file name send would open after appending
each listed extension. Short 8.3 names such as `INDEX~1.HTM` are not matched; disable them on the
volume that holds the build if that matters.

Files listed in `immutableFiles` get `Cache-Control: public, max-age=31536000, immutable`. Every
other file keeps serve-static's revalidating default, so a stable name such as
`assets/icon-facebook.svg` from `public/` is never pinned for a year. `ssr-boost build` writes the
client files Vite emitted (scripts, styles and imported assets, nested chunks included) to
`server/fingerprinted-files.json`, and `prepareProduction` passes that list unless you give your
own. A build without the file, such as one made before 8.7, revalidates everything. A file is
listed only when its name comes from an `entryFileNames`, `chunkFileNames` or `assetFileNames`
string pattern with `[hash]`, so a stable name such as `assets/app.js` keeps revalidating. Names
from a function pattern are never listed; give your own `immutableFiles` for them. With several
outputs, a kind of file is listed only when every output names it with `[hash]`, since the
manifest does not say which output wrote a file. The list is decided by the name, not by the
content: a plugin that emits a file under an explicit `fileName` shaped like a hashed name, such
as `assets/logo-abcd1234.svg`, is listed too. An ordinary word can fit the default eight
character hash, so `assets/icon-facebook.svg` emitted under that explicit name is listed, while
the same file copied from `public/` is not. Give your own `immutableFiles` when a plugin does
that with stable content. A path is matched as written, case included, so on a case-insensitive
disk a request that changes the case of a hashed name gets the revalidating default instead of
the year-long one. Setting
`maxAge`, `immutable` or `cacheControl: false` hands the policy for every file to you.

With the default `fallthrough` and no `extensions`, SSR builds read the top-level names of the
client directory once, when the middleware is created. A top-level file or folder added later
goes to `next()` until the server restarts; files added under a name that already existed are
served at once. With `fallthrough: false` or `extensions`, requests skip that prefix filter;
the mount and shell checks still run first.

With `isSPA`, the shell file is sent with `Cache-Control: no-cache`, the same policy as the route
fallback, whether it is reached as `/` or by its own name. This differs from the managed Express
server, which serves that file with serve-static's revalidating default.

### Precompressed files

With `precompressed`, a `GET` or `HEAD` for a file that has a `.br` or `.gz` file next to it sends
that file instead, chosen from `Accept-Encoding` as documents are (`br` wins at equal `q`). The
answer keeps the original's `Content-Type` and `Cache-Control`, carries the variant's own
`Content-Length`, `Content-Encoding`, `Accept-Ranges: none` and a weak `ETag` that names the
encoding, so a cache never confuses the encoded and plain bytes. Every file that has a variant gets
`Vary: Accept-Encoding`, also when it goes out plain. `setHeaders` runs first and sees the
original's path; a `Vary` it sets is kept and extended, and an `ETag` it sets names the variant as
`W/"<tag>-br"` (otherwise the tag is `W/"<size>-<mtime>-br"` from the variant file), while the plain
file keeps the tag as set. A conditional request that fails (`If-Match`,
`If-Unmodified-Since`) gets a 412 with neither the variant's headers nor its bytes. A request with `Range` always gets the
original, so byte ranges stay valid. Nothing is compressed at request time.

The client directory is listed once, when the middleware is created; variants added later are not
served until restart. A variant must sit beside its original under the same name, letter case
included, plus `.br` or `.gz`; on a case-insensitive file system a URL in another letter case is
served plain, which caches keep apart. Directory index files and `extensions` resolve to their
variant too.
A URL that names a variant itself, such as `/assets/app.js.br`, is an ordinary file. The SSR shell's
variants stay hidden as the shell does, under every `extensions` spelling and whichever encodings
are enabled.

`prepareProduction` passes the encodings `ssr-boost build` recorded in `ssr-boost.json` when the
plugin's [`compress`](/api/plugin#compress) option is on; pass `static: { precompressed: [] }` to
serve only the originals, or a list to serve variants you produced another way.

## `createLifecycle`

```ts
interface ILifecycleOptions {
  health?: boolean | { livePath?: string; readyPath?: string }; // true: /healthz, /readyz
  drainTimeoutMs?: number; // Default: 30000, per phase
  readinessGraceMs?: number; // Default: 0
  keepAliveTimeoutMs?: number; // Default: Node's
  headersTimeoutMs?: number; // Default: Node's
  requestTimeoutMs?: number; // Default: Node's
  onDrain?: () => Promise<void> | void;
  onClose?: () => Promise<void> | void;
}

interface ILifecycle {
  setReady: () => void;
  isReady: () => boolean;
  isDraining: () => boolean;
  health: (req: IncomingMessage, res: ServerResponse, next: () => void) => void;
  listen: (port?: number, host?: string) => Promise<AddressInfo | string | null>;
  close: () => Promise<void>;
  force: () => void;
  handleSignals: (options?: {
    signals?: NodeJS.Signals[]; // Default: ['SIGTERM', 'SIGINT']
    onSignal?: (signal: NodeJS.Signals) => void;
    onExit?: (code: number) => void;
    shouldHandle?: (signal: NodeJS.Signals) => boolean;
  }) => () => void;
}

function createLifecycle(server: http.Server | https.Server, options?: ILifecycleOptions): ILifecycle;
```

The two health probes need two paths: `createLifecycle` throws a `TypeError` when `livePath` and
`readyPath` resolve to the same path, since liveness would then answer 200 on the readiness URL
while the server drains. A path given as `undefined` keeps its default. `createProductionServer`,
`createDevServer` and the Express `createServer` check this before they start Vite or load the
entry, and keep the paths they checked. A probe matches an absolute-form target such as
`GET http://host/readyz` by its path, written as the client sent it: `.` and `..` segments are
kept in both forms, as `serveStatic` reads them.

Bind through `listen`, not `server.listen`: it applies the timeouts, rejects once `close()` has
started or while an earlier native `server.close()` has not emitted `close`, and `close()` waits
for a bind still in flight within the drain deadline. A bind on a server that is not listening
starts on the next turn of the event loop, so a native `close()` called just before or after it,
even one from before the lifecycle existed or a repeated one on a stopped server, cancels it
instead of leaving a port the promise does not report. When the connection count of the stopped
server cannot be read, `listen` rejects with that error rather than bind while an earlier close may
still drain. A bind that completes after the drain moved on is closed at once, so the port is not
left open.

Health probes are opt-in. The live path answers 200 while the process runs; the ready path answers
200 after `setReady()` and 503 once a drain starts. Both answer `GET` and `HEAD` with
`Cache-Control: no-store`; other methods get 405.

`close()` is idempotent: every caller shares one drain. It stops accepting connections, closes idle
keep-alive sockets, sends `Connection: close` on responses still in flight and resolves once every
socket is gone. A response that has ended but whose bytes still wait in the socket buffer, sent to a
client that reads slowly, keeps its socket until Node has handed all of them to the operating
system, so the process does not exit on a truncated body. A native `server.close()` called outside
the lifecycle does not get this protection. Upgraded and tunnelled sockets (WebSocket, HMR, `CONNECT`) are tracked too and
destroyed once no HTTP response is active. A response the application answers from its own
`checkContinue` or `checkExpectation` listener counts as active too. `onDrain` runs after the
readiness grace, beside the socket drain, and `onClose` after it.

`drainTimeoutMs` bounds each phase on its own: the socket drain, flushes to slow clients included,
with `onDrain`, then `onClose`.
When a phase runs out, its remaining sockets are destroyed and a hook still running makes `close()`
reject with a message naming the hook, so a stuck dependency cannot hold the process forever.
Sockets accepted before the lifecycle was created are not tracked; when they still keep the server
open shortly after the deadline, `close()` rejects instead of waiting for them.
`force()` ends the drain at once: it destroys every socket, stops waiting for the hooks and starts
the drain when none is under way.

`readinessGraceMs` keeps the server accepting for that long after readiness turns 503, so a load
balancer or a Kubernetes readiness probe takes the instance out of rotation before the port closes.
Set it a little above the probe's `periodSeconds * failureThreshold`, and keep
`terminationGracePeriodSeconds` above the grace plus the drain. `force()` cuts the grace short.

`handleSignals({ signals, onSignal, onExit, shouldHandle })` routes `SIGTERM` and `SIGINT` (by
default) through `close()` and returns an unsubscribe function. A signal that arrives while a drain
is already under way joins it; the next signal calls `force()`. `onExit` receives 0 after a clean
drain and 1 when it failed. The lifecycle subscribes ahead of listeners already present, so
`shouldHandle` is checked when a signal arrives and before they run, a `process.once` handler
included; when it returns `false`, that signal is left to other listeners and the drain does not
start. The CLI uses it:
`ctrl+c` in the terminal forces the drain on the second press, and a restart requested while the
process is exiting is skipped. With the Express server the CLI checks, when a signal arrives,
whether the application subscribed its own handler for it and leaves that signal alone if so.
Embedded and serverless hosts own their lifecycle and leave it uncalled.

A listener the application adds later with `prependListener` or `prependOnceListener` is moved
behind the lifecycle on the next microtask. A signal raised with `process.emit` in that same
synchronous turn reaches the application's listener first; a signal from the operating system
always arrives on a later turn.

Timeouts stay at Node's defaults unless set. Behind a load balancer whose idle timeout is 60
seconds, keep the server's keep-alive longer than the balancer's so the balancer closes first:

```ts
createProductionServer({
  keepAliveTimeoutMs: 65_000,
  headersTimeoutMs: 66_000,
  requestTimeoutMs: 300_000,
});
```

## `loadHtmlShell`

```ts
interface ILoadHtmlShellOptions {
  indexFile: string;
  outlet?: string; // Default: '<!--ssr-outlet-->'
}

function loadHtmlShell(options: ILoadHtmlShellOptions): Promise<() => IHtmlShell>;

interface IHtmlShell {
  header: string;
  footer: string;
}
```

Reads the UTF-8 file once and splits it at the outlet. The file must contain exactly one outlet;
an empty outlet, missing outlet or repeated outlet throws an error naming the file. Filesystem
read errors propagate to the caller.

The returned function creates a new `{ header, footer }` object each time, so request hooks can
change the shell without affecting other requests. It can be passed directly as `getHtml`.
Load a new shell when deploying a new build.

## `createRouteAssetPreparer`

```ts
type IRouteAssetPreparerOptions = (
  | { buildDir: string; manifest?: never }
  | { manifest: TRouteAssetsManifest; buildDir?: never }
) & { modulePreload?: boolean }; // Default: false

function createRouteAssetPreparer<TAppProps>(
  options: IRouteAssetPreparerOptions,
): NonNullable<ICreateHandlerOptions<TAppProps>['prepare']>;
```

`ICreateHandlerOptions` is the type exported by `core/handler`.

Pass the build directory containing `client/` and `server/`. The preparer resolves this path when
created, then reads `server/assets-manifest.json` when a request first has matched routes. Each
preparer caches its own manifest and shares the managed server's asset injection logic. It does
not discover builds from the working directory or use the managed server's manifest singleton.
Relative paths resolve against the working directory at creation; use an absolute path to start
the application from any directory.

Alternatively, import the parsed **`build/client/assets-manifest.json`** and pass `{ manifest }`:

```ts
import manifest from './build/client/assets-manifest.json';
const prepare = createRouteAssetPreparer({ manifest });
```

The CLI emits this alongside the identical `build/server/assets-manifest.json` after the normal
server build. It is not Vite's `.vite/manifest.json`. The exported `TRouteAssetsManifest` type accepts
a JSON import directly. `RouteAssets` from `services/route-assets` also accepts the object as its
first constructor argument, with `modulePreload` as the second. Manifest objects are not mutated.
For Workers use the edge-safe [Cloudflare entry](/guide/cloudflare), which uses the same injection
logic without importing the Node helpers.

The hook runs after React Router matches the request. It inserts matching route styles and scripts
before `</head>` in `context.html.header`; the shell must contain that closing tag. Lazy route IDs
must match the routes used for the build. `modulePreload: true` also inserts module preload links.
Asset URLs come from the manifest, including any base path configured during the build.

When the assets produce `Link` headers, the hook awaits `executionContext.onEarlyHints` if provided.
It works without that callback. The Node and Fastify adapters send these headers as HTTP 103 Early
Hints when the transport supports them. They are separate from the final response headers.

A missing manifest or a route without assets adds nothing, matching the managed server. Invalid
manifest JSON and read errors propagate. Create a new preparer when deploying a new build.

See the [Fastify launcher](/guide/runtime-adapters#adapters) for the complete server setup,
including static files and compression.
