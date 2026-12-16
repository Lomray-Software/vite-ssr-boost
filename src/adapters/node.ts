import type { TCompress } from '@adapters/compression';
import type { TSsrHandler } from '@core/types';
import { createNodeCompression } from '@node/compress-response';
import type { TNodeCompression } from '@node/compress-response';
import createRequest from '@node/create-request';
import type { TIncomingMessage, TServerResponse } from '@node/http';
import createRequestSignal from '@node/request-signal';
import writeEarlyHints from '@node/write-early-hints';
import writeFetchResponse, { destroyResponse } from '@node/write-fetch-response';

type TNext = (error?: unknown) => void;
type TNodeHandler = (req: TIncomingMessage, res: TServerResponse, next?: TNext) => Promise<void>;

export interface INodeAdapterOptions {
  compression?: TNodeCompression;
}

/**
 * Render and write a Fetch response using the Node transport.
 * Accepts adapter options (compression is resolved per call) or a compressor
 * prebuilt with createNodeCompression, which adapters use to validate once.
 */
const handleRequest = async (
  handler: TSsrHandler,
  request: Request,
  res: TServerResponse,
  options: INodeAdapterOptions | TCompress = {},
): Promise<void> => {
  const compress =
    typeof options === 'function' ? options : createNodeCompression(options.compression);
  const response = compress(
    request,
    await handler(request, {
      onEarlyHints: (headers) => writeEarlyHints(res, headers),
    }),
  );

  await writeFetchResponse(res, response);
};

/**
 * Connect Node requests to the Fetch handler and dispose disconnect listeners.
 */
const adapterNode = (
  handler: TSsrHandler,
  { compression }: INodeAdapterOptions = {},
): TNodeHandler => {
  const compress = createNodeCompression(compression);

  /**
   * Scope disconnect handling to the lifetime of this Node request.
   */
  return async (req, res, next) => {
    const requestSignal = createRequestSignal(req, res);

    try {
      await handleRequest(
        handler,
        createRequest(req, { signal: requestSignal.signal }),
        res,
        compress,
      );
    } catch (error) {
      if (requestSignal.signal.aborted) {
        return;
      }

      if (next) {
        next(error);
      } else if (res.headersSent) {
        destroyResponse(res, error as Error);
      } else {
        res.statusCode = 500;
        res.end('Internal Server Error');
      }
    } finally {
      requestSignal.dispose();
    }
  };
};

export type { TNodeHandler };

export { handleRequest };

export default adapterNode;
