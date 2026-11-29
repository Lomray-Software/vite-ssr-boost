import { describe, expect, it, vi } from 'vitest';
import adapterEdge from '@adapters/edge';

describe('Edge adapter', () => {
  it('isolates platform arguments from the Fetch core handler', async () => {
    const handler = vi.fn(async () => new Response('edge'));
    const adapted = adapterEdge(handler);
    const request = new Request('https://edge.example/');
    const platformEnv = { SECRET: 'platform-only' };
    const platformContext = { waitUntil: vi.fn() };

    await expect(adapted(request, platformEnv, platformContext)).resolves.toBeInstanceOf(Response);
    expect(handler).toHaveBeenCalledWith(request);
  });

  it.each([
    [{ format: 'br' }, /Unsupported compression format: br/],
    [{ threshold: -1 }, /Invalid compression threshold: -1/],
  ])('rejects compression %j when created', (compression, message) => {
    expect(() => adapterEdge(vi.fn(), { compression: compression as never })).toThrow(message);
  });

  it('compresses negotiated responses', async () => {
    const adapted = adapterEdge(async () => new Response('x'.repeat(2048)), { compression: true });
    const response = await adapted(
      new Request('https://edge.example/', { headers: { 'Accept-Encoding': 'gzip' } }),
    );

    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
  });
});
