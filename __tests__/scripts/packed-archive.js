// @vitest-environment node
import { describe, expect, it } from 'vitest';
import packedArchive from '../../scripts/helpers/packed-archive.mjs';

const entry = { id: 'pkg@1.0.0', name: 'pkg', version: '1.0.0', filename: 'pkg-1.0.0.tgz' };

describe('packed archive name', () => {
  /**
   * npm 11 prints an array of packed packages.
   */
  it('reads the npm 11 array output', () => {
    expect(packedArchive(JSON.stringify([entry]))).toBe('pkg-1.0.0.tgz');
  });

  /**
   * npm 12 prints an object keyed by package name.
   */
  it('reads the npm 12 object output', () => {
    expect(packedArchive(JSON.stringify({ pkg: entry }))).toBe('pkg-1.0.0.tgz');
  });

  /**
   * Anything but exactly one archive is a failed pack, not a file name.
   */
  it.each([
    ['an empty array', []],
    ['an empty object', {}],
    ['two archives', [entry, entry]],
    ['an entry without a file name', [{ name: 'pkg' }]],
    ['an empty file name', { pkg: { ...entry, filename: '' } }],
    ['null', null],
  ])('rejects %s', (_, output) => {
    expect(() => packedArchive(JSON.stringify(output))).toThrow('Expected one packed archive');
  });
});
