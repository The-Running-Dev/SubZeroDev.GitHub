import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Context } from './context.ts';
import { fail } from './errors.ts';

export function assertTrackedTofuFiles(ctx: Context): void {
  const result = ctx.run('git', ['-C', ctx.root, 'ls-files', '-z', '--', '*.tf', '*.tf.json', '*.tofu', '*.tofu.json'], { env: ctx.env });
  if (result.code !== 0) fail('NotOnMain', 'could not verify tracked OpenTofu configuration.');
  const tracked = new Set(result.stdout.split('\0'));
  for (const dir of ['', 'modules/repository']) {
    const config = join(realpathSync(ctx.root), dir);
    if (!lstatSync(config).isDirectory() || realpathSync(config) !== config) fail('NotOnMain', `${config} must be a real directory.`);
    for (const entry of readdirSync(config, { withFileTypes: true })) {
      if (!/\.(tf|tofu)(\.json)?$/i.test(entry.name)) continue;
      const path = posix.join(dir, entry.name);
      if (!entry.isFile() || !tracked.has(path)) fail('NotOnMain', `untracked or redirected OpenTofu configuration: ${path}.`);
    }
  }
}
