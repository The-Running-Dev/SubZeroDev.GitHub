// Lints this repository's workflows and the ones the starters write into new projects with
// actionlint (https://github.com/rhysd/actionlint), which also runs shellcheck on run: steps
// where shellcheck is installed. A call to a reusable workflow in another repository, such
// as the C# starter's dotnet.yml, is checked for its shape only: actionlint does not fetch
// the called workflow, so its inputs are not checked against it.
//
// Requires actionlint on PATH. Writes the starter workflows to a temporary folder and
// deletes it afterwards.
//
//   node tests/workflow-lint.ts

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultContext } from '../scripts/lib/context.ts';
import { run } from '../scripts/lib/process.ts';
import { main } from '../scripts/lib/runtime.ts';
import { dotnetWorkflow } from '../scripts/starters/csharp.ts';

// Every workflow a starter can write, under the name it is linted as.
const starterWorkflows: Record<string, string> = {
  'csharp-dotnet.yml': dotnetWorkflow(false),
  'csharp-dotnet-publish.yml': dotnetWorkflow(true),
};

function lint(): void {
  const root = defaultContext().root;
  const own = join(root, '.github', 'workflows');
  const files = readdirSync(own).filter((file) => /\.ya?ml$/.test(file)).map((file) => join(own, file));

  const workspace = mkdtempSync(join(tmpdir(), 'subzerodev-workflows-'));
  try {
    const generated = join(workspace, '.github', 'workflows');
    mkdirSync(generated, { recursive: true });
    for (const [file, content] of Object.entries(starterWorkflows)) {
      writeFileSync(join(generated, file), `${content}\n`);
      files.push(join(generated, file));
    }

    const result = run('actionlint', files, { cwd: root });
    if (!result.found) throw new Error('actionlint is not on PATH. See https://github.com/rhysd/actionlint/blob/main/docs/install.md');
    if (result.code !== 0) throw new Error(`actionlint found problems:\n${`${result.stdout}${result.stderr}`.trim()}`);
    console.log(`actionlint passed ${files.length} workflow(s): ${files.length - Object.keys(starterWorkflows).length} of this repository's and ${Object.keys(starterWorkflows).length} from the starters.`);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

await main(lint);
