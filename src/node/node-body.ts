import type { Readable } from 'node:stream';

/**
 * Claim of the Node stream behind a Web body. Returns undefined once the Web body was read or
 * cancelled; otherwise it locks the Web body, so no reader, clone or cancel can compete with
 * the claimer for the stream.
 *
 * @internal
 */
export type TNodeBodyClaim = () => Readable | undefined;

/**
 * Web bodies whose bytes come from a Node stream the kit created, so a Node transport can pipe
 * that stream straight into the response instead of reading the Web body chunk by chunk.
 */
const claims = new WeakMap<ReadableStream<Uint8Array>, TNodeBodyClaim>();

/**
 * Remember how to claim the Node stream behind a Web body built over it.
 *
 * @internal
 */
const bindNodeBody = (body: ReadableStream<Uint8Array>, claim: TNodeBodyClaim): void => {
  claims.set(body, claim);
};

/**
 * Take the Node stream behind an untouched Web body. On success the Web body stays locked and
 * every byte goes to the caller. Returns undefined for any other body, which is then read as a
 * Web stream.
 *
 * @internal
 */
const takeNodeBody = (body: ReadableStream<Uint8Array>): Readable | undefined => {
  const claim = claims.get(body);

  if (!claim || body.locked) {
    return undefined;
  }

  claims.delete(body);

  return claim();
};

export { bindNodeBody, takeNodeBody };
