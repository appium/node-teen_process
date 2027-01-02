import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {formatEnoent} from '../lib/helpers.js';

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'teen-process-helpers-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
}

async function withPathEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const saved = process.env.PATH;
  if (value === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = value;
  }
  try {
    await fn();
  } finally {
    if (saved === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = saved;
    }
  }
}

describe('formatEnoent', () => {
  it('should report when cwd points to a file instead of a directory', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'not-a-dir');
      await fs.writeFile(filePath, 'content');
      const error: NodeJS.ErrnoException = new Error('spawn ENOENT');
      error.code = 'ENOENT';

      const formatted = await formatEnoent(error, 'my-cmd', filePath);

      assert.equal(formatted, error);
      assert.match(formatted.message, /not a valid folder path/);
      assert.match(formatted.message, /my-cmd/);
    });
  });

  it('should report when cwd does not exist', async () => {
    await withTempDir(async (dir) => {
      const missingDir = path.join(dir, 'does-not-exist');
      const error: NodeJS.ErrnoException = new Error('spawn ENOENT');
      error.code = 'ENOENT';

      const formatted = await formatEnoent(error, 'my-cmd', missingDir);

      assert.equal(formatted, error);
      assert.match(formatted.message, /does not exist/);
      assert.match(formatted.message, /my-cmd/);
    });
  });

  it('should include cmd, resolved cwd, and PATH when cwd is a valid directory', async () => {
    await withTempDir(async (dir) => {
      await withPathEnv('/custom/bin', async () => {
        const error: NodeJS.ErrnoException = new Error('spawn ENOENT');
        error.code = 'ENOENT';

        const formatted = await formatEnoent(error, 'missing-bin', dir);

        assert.equal(formatted, error);
        assert.match(formatted.message, /missing-bin/);
        assert.ok(formatted.message.includes(path.resolve(dir)));
        assert.ok(formatted.message.includes('/custom/bin'));
      });
    });
  });

  it('should fall back to process.cwd() and report undefined PATH', async () => {
    await withPathEnv(undefined, async () => {
      const error: NodeJS.ErrnoException = new Error('spawn ENOENT');
      error.code = 'ENOENT';

      const formatted = await formatEnoent(error, 'missing-bin');

      assert.equal(formatted, error);
      assert.ok(formatted.message.includes(path.resolve(process.cwd())));
      assert.match(formatted.message, /not defined for the process/);
    });
  });
});
