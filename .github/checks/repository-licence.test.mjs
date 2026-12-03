// The repository's own licence, and the README's lines that name it and the vendored proxy's.
//
//   node --test '.github/checks/*.test.mjs'
//
// `.github/` is the template repository's own: WebDIY leaves it out of every project made from the template.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

describe('the repository licence', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const sha256 = (text) => createHash('sha256').update(text).digest('hex');
  // The MIT text, its spaces and line breaks collapsed (SPDX's text, its placeholders filled).
  const MIT_SHA256 = '3b602d57ed31a26d66f191b89f4ea287b342c3b4338333902ab19131e9400dc8';

  test('the repository is MIT, copyright Lumeio, Inc., and the README names both licences', () => {
    const mit = read('LICENSE');
    assert.match(mit, /^MIT License\n\nCopyright \(c\) 2026 Lumeio, Inc\.\n/);
    assert.equal(sha256(mit.replace(/\s+/g, ' ').trim()), MIT_SHA256, 'LICENSE is the MIT text');
    const readme = read('README.md');
    assert.ok(readme.includes('[LICENSE](LICENSE)'), 'the README names LICENSE');
    assert.ok(
      readme.includes('(src/server/neon-auth/vendor/LICENSE)'),
      "the README names the vendored proxy's licence",
    );
    assert.ok(
      readme.includes(
        'The UI components in src/components/ui/ are adapted from shadcn/ui (MIT, Copyright (c) 2023 shadcn).',
      ),
      'the README credits shadcn/ui for the UI components',
    );
  });
});
