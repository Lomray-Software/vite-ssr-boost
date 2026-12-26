import fs from 'node:fs';
import sinon from 'sinon';
import { afterEach, describe, expect, it } from 'vitest';
import PathNormalize from '@services/path-normalize';

describe('PathNormalize', () => {
  const sandbox = sinon.createSandbox();
  const config = {
    getParams: () => ({ root: '/project-root' }),
    getVite: () => undefined,
  };

  afterEach(() => {
    sandbox.restore();
  });

  it('should return only string aliases', () => {
    const service = new PathNormalize(config as never, [
      { find: '@pages', replacement: '/project-root/src/pages' },
      { find: /regexp/, replacement: '/ignored' },
    ]);

    expect(service.getAliases()).toEqual({
      '@pages': '/project-root/src/pages',
    });
  });

  it('should return import postfixes', () => {
    const service = new PathNormalize(config as never, []);

    expect(service.getImportPostfix()).toEqual([
      '',
      '.js',
      '.ts',
      '.tsx',
      '.jsx',
      '.mjs',
      '.mts',
      '/index',
      '/index.js',
      '/index.ts',
      '/index.tsx',
      '/index.jsx',
      '/index.mjs',
      '/index.mts',
    ]);
  });

  it('should resolve relative and alias app paths', () => {
    const service = new PathNormalize(config as never, [
      { find: '@pages', replacement: '/project-root/src/pages' },
    ]);

    expect(service.getAppPath('./src/app.tsx', true)).toBe('/project-root/src/app.tsx');
    expect(service.getAppPath('@pages/home')).toBe('src/pages/home');
  });

  it('should normalize root path and return undefined for empty input', () => {
    const service = new PathNormalize(config as never, []);

    expect(service.getAppPath('/project-root/src/app.tsx')).toBe('src/app.tsx');
    expect(service.getAppPath(undefined)).toBeUndefined();
  });

  it('should keep an existing file outside the root relative to it', () => {
    sandbox.stub(fs, 'existsSync').callsFake((filepath) => filepath === '/shared/ui.tsx');
    sandbox.stub(fs, 'statSync').returns({ isFile: () => true } as never);

    const service = new PathNormalize(config as never, [{ find: '@shared', replacement: '/shared' }]);

    expect(service.getAppPath('/shared/ui')).toBe('../shared/ui');
    expect(service.getAppPath('../shared/ui.tsx')).toBe('../shared/ui.tsx');
    expect(service.getAppPath('@shared/ui')).toBe('../shared/ui');
    expect(service.getAppPath('/shared/ui', true)).toBe('/shared/ui');
  });

  it('should keep a path relative to the Vite root when it names no file on disk', () => {
    sandbox.stub(fs, 'existsSync').returns(false);

    const service = new PathNormalize(config as never, [{ find: '@pages', replacement: '/src/pages' }]);

    expect(service.getAppPath('@pages/home')).toBe('src/pages/home');
  });

  it('should prefer a file under the root for a path relative to the Vite root', () => {
    const files = ['/project-root/src/page.tsx', '/src/page.tsx'];
    sandbox.stub(fs, 'existsSync').callsFake((filepath) => files.includes(String(filepath)));
    sandbox.stub(fs, 'statSync').returns({ isFile: () => true } as never);

    expect(new PathNormalize(config as never, []).getAppPath('/src/page')).toBe('src/page');
  });

  it('should accept an index file of the directory above the root', () => {
    sandbox.stub(fs, 'existsSync').callsFake((filepath) => filepath === '/repo/index.tsx');
    sandbox.stub(fs, 'statSync').returns({ isFile: () => true } as never);

    const service = new PathNormalize(
      { ...config, getParams: () => ({ root: '/repo/app' }) } as never,
      [],
    );

    expect(service.getAppPath('../')).toBe('..');
  });

  it('should strip the root only as a whole directory prefix', () => {
    sandbox.stub(fs, 'existsSync').returns(false);

    const service = new PathNormalize(config as never, []);

    expect(service.getAppPath('/project-root-shared/page')).toBe('project-root-shared/page');
    expect(service.getAppPath('src/project-root/page')).toBe('src/project-root/page');
    expect(service.getAppPath('/project-root/src/page')).toBe('src/page');
  });

  it('should find first existing app file', () => {
    sandbox.stub(fs, 'existsSync').callsFake((filepath) => filepath === '/base/path.ts');
    sandbox.stub(fs, 'statSync').returns({
      isFile: () => true,
    } as never);

    const service = new PathNormalize(config as never, []);

    expect(service.findAppFile('/base/path')).toBe('/base/path.ts');
  });

  it('should return null when app file is not found', () => {
    sandbox.stub(fs, 'existsSync').returns(false);

    const service = new PathNormalize(config as never, []);

    expect(service.findAppFile('/base/path')).toBeNull();
  });
});
