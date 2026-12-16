import type { Readable } from 'node:stream';
import { getHeaderEntries, getSetCookieHeaders } from '@core/headers';
import type { TServerResponse } from '@node/http';
import { takeNodeBody } from '@node/node-body';

const SET_COOKIE = 'Set-Cookie';

/**
 * Error for an encoded body that stopped before its end.
 */
const closedEarly = (): Error => new Error('Response body closed before it ended.');

/**
 * Listener that keeps a settled stream's late error from crashing the process.
 */
const ignore = (): void => undefined;

/**
 * Fail a response without letting the transport throw out of a listener or a settled write: a
 * response that throws even while it is destroyed has nothing left to send.
 */
const destroyResponse = (res: TServerResponse, error?: Error): void => {
  if (res.destroyed) {
    return;
  }

  try {
    res.destroy(error);
  } catch {
    // Nothing more can reach the client; the caller still settles.
  }
};

/**
 * Write Fetch status and headers while preserving existing transport cookies.
 */
const writeFetchHeaders = (res: TServerResponse, response: Response): void => {
  res.statusCode = response.status;
  getHeaderEntries(response.headers).forEach(([name, value]) => res.setHeader(name, value));
  const cookies = getSetCookieHeaders(response.headers);

  if (typeof res.appendHeader === 'function') {
    cookies.forEach((cookie) => res.appendHeader(SET_COOKIE, cookie));
  } else if (cookies.length) {
    /**
     * The HTTP/2 compatibility response has setHeader(), but no appendHeader().
     */
    const existing = res.getHeader(SET_COOKIE);
    const previousCookies = Array.isArray(existing) ? existing : [String(existing)];

    res.setHeader(SET_COOKIE, existing ? [...previousCookies, ...cookies] : cookies);
  }
};

/**
 * Wait for response capacity and release listeners on drain, close or failure.
 */
const waitForDrain = (res: TServerResponse): Promise<void> =>
  new Promise((resolve, reject) => {
    /**
     * Remove every listener registered for this drain wait.
     */
    const cleanup = (): void => {
      res.off('close', onClose);
      res.off('drain', onDrain);
      res.off('error', onError);
    };

    /**
     * Stop waiting for drain when the client closes the response.
     */
    const onClose = (): void => {
      cleanup();
      reject(new Error('Response closed before drain.'));
    };

    /**
     * Resume body consumption when the transport has capacity.
     */
    const onDrain = (): void => {
      cleanup();
      resolve();
    };

    /**
     * Release drain listeners before rejecting a transport failure.
     */
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };

    res.once('close', onClose);
    res.once('drain', onDrain);
    res.once('error', onError);
  });

/**
 * Pipe a body the kit encoded with a Node stream straight into the response, with backpressure.
 * A response closed before the end destroys the encoder, which cancels the rendering source; an
 * encoder that fails, even before the pipe started, fails the response.
 */
const writeNodeBody = (res: TServerResponse, source: Readable): Promise<void> =>
  new Promise((resolve) => {
    let isDone = false;
    let isClosed = false;

    /**
     * Settle once: release every listener, then end, fail or abandon the response.
     */
    const finish = (outcome: 'end' | 'gone' | Error): void => {
      if (isDone) {
        return;
      }

      isDone = true;
      source.off('data', onData);
      source.off('end', onEnd);
      source.off('close', onSourceClose);
      source.off('error', onError);
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
      // A late failure of the encoder must not become an uncaught exception, nor one of the
      // response while it is still ending, failing or closing.
      source.on('error', ignore);

      if (!isClosed) {
        res.on('error', ignore);
        res.once('close', releaseResponse);
      }

      try {
        if (outcome === 'end') {
          if (!res.destroyed && !res.writableEnded) {
            res.end();
          }
        } else {
          // The encoder carries the cause to the renderer it cancels.
          source.destroy(outcome === 'gone' ? undefined : outcome);

          if (outcome !== 'gone' && !res.destroyed) {
            res.destroy(outcome);
          }
        }
      } catch (error) {
        destroyResponse(res, error as Error);
      } finally {
        resolve();
      }
    };

    /**
     * Write one encoded chunk and pause the encoder while the transport is full.
     */
    const onData = (chunk: Buffer): void => {
      if (res.destroyed || res.writableEnded) {
        finish('gone');

        return;
      }

      try {
        if (!res.write(chunk)) {
          source.pause();
        }
      } catch (error) {
        finish(error as Error);
      }
    };

    /**
     * Resume the encoder once the transport has capacity.
     */
    const onDrain = (): void => {
      source.resume();
    };

    const onEnd = (): void => finish('end');

    /**
     * An encoder that closes without ending failed: the response must not look complete.
     */
    const onSourceClose = (): void => {
      if (!source.readableEnded) {
        finish(source.errored ?? closedEarly());
      }
    };

    const onError = (error: Error): void => finish(error);

    /**
     * The client went away: drop the encoder, so the renderer is cancelled.
     */
    const onClose = (): void => {
      isClosed = true;
      finish('gone');
    };

    /**
     * A closed response emits no more errors: drop the guard finish() left on it.
     */
    const releaseResponse = (): void => {
      res.off('error', ignore);
    };

    if (source.destroyed) {
      finish(source.errored ?? closedEarly());

      return;
    }

    if (res.destroyed || res.writableEnded) {
      finish('gone');

      return;
    }

    source.on('data', onData);
    source.once('end', onEnd);
    source.once('close', onSourceClose);
    source.once('error', onError);
    res.on('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onError);
  });

/**
 * Write the Fetch body with backpressure and cancel unread data on disconnect.
 */
const writeFetchResponse = async (res: TServerResponse, response: Response): Promise<void> => {
  if (res.destroyed || res.writableEnded) {
    await response.body?.cancel();

    return;
  }

  if (!res.headersSent) {
    writeFetchHeaders(res, response);
  }

  if (!response.body || res.req?.method === 'HEAD' || [204, 205, 304].includes(res.statusCode)) {
    await response.body?.cancel();
    res.end();

    return;
  }

  const source = takeNodeBody(response.body);

  if (source) {
    await writeNodeBody(res, source);

    return;
  }

  const reader = response.body.getReader();

  /**
   * Cancel unread Fetch bytes when the response is interrupted.
   */
  const onClose = (): void => {
    if (!res.writableEnded) {
      void reader.cancel().catch(() => undefined);
    }
  };

  res.once('close', onClose);

  try {
    while (true) {
      const chunk = await reader.read();

      if (chunk.done) {
        break;
      }

      if (res.destroyed || res.writableEnded) {
        await reader.cancel();

        return;
      }

      const hasCapacity = res.write(chunk.value);

      /**
       * Express compression buffers otherwise: a gzip header alone is not a usable SSR shell.
       */
      (res as TServerResponse & { flush?: () => void }).flush?.();

      if (!hasCapacity) {
        await waitForDrain(res);
      }
    }

    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    destroyResponse(res, error as Error);
  } finally {
    res.off('close', onClose);
    reader.releaseLock();
  }
};

export { destroyResponse, writeFetchHeaders };

export default writeFetchResponse;
