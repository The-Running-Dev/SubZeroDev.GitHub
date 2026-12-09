// Lints this repository's workflows and the ones the starters write into new projects with
// actionlint (https://github.com/rhysd/actionlint), which also runs shellcheck on run: steps
// where shellcheck is installed.
//
// actionlint does not fetch a reusable workflow from another repository, so it cannot check
// the inputs a starter passes to one, such as the C# starter's call to the shared .NET
// workflow. This downloads each called workflow at the ref the starter names, saves it next
// to the starter's workflow and points the call at that copy, so actionlint checks the call's
// inputs against the inputs the workflow declares. A probe that passes an undefined input
// must then fail, which shows the check is real.
//
// Requires actionlint on PATH and access to raw.githubusercontent.com. Writes the starter
// workflows to a temporary folder and deletes it afterwards.
//
//   node tests/workflow-lint.ts

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultContext } from '../scripts/lib/context.ts';
import { run } from '../scripts/lib/process.ts';
import type { ProcessResult } from '../scripts/lib/process.ts';
import { main } from '../scripts/lib/runtime.ts';
import { dotnetWorkflow } from '../scripts/starters/csharp.ts';

// Every workflow a starter can write, under the name it is linted as.
const starterWorkflows: Record<string, string> = {
  'csharp-dotnet.yml': dotnetWorkflow(false),
  'csharp-dotnet-publish.yml': dotnetWorkflow(true),
};

// A call with an input the shared .NET workflow does not declare, which actionlint must report.
const probeInput = 'starter-lint-probe';
const probe = { file: 'probe-undefined-input.yml', content: `${dotnetWorkflow(false)}\n      ${probeInput}: true` };

// owner/repo/.github/workflows/file.yml@ref, as a job's uses: names a workflow in another repository.
const remoteCall = /^(\s*uses:\s*)([\w.-]+\/[\w.-]+)\/(\.github\/workflows\/[\w.-]+\.ya?ml)@([\w./-]+)\s*$/gm;

function actionlint(files: string[], cwd: string): ProcessResult {
  const result = run('actionlint', files, { cwd });
  if (!result.found) throw new Error('actionlint is not on PATH. See https://github.com/rhysd/actionlint/blob/main/docs/install.md');
  return result;
}

const output = (result: ProcessResult): string => `${result.stdout}${result.stderr}`.trim();

// Downloads url as text. A network error, a timeout, 429 or a 5xx is tried again, up to three
// attempts 5 and then 15 seconds apart, so a brief outage of the host does not fail the job;
// any other status, such as 404 for a ref that does not exist, fails at once.
async function download(url: string, label: string): Promise<string> {
  const waits = [5_000, 15_000];
  for (let attempt = 1; ; attempt++) {
    let problem: string;
    let retry = true;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (response.ok) return await response.text();
      problem = `HTTP ${response.status}`;
      retry = response.status === 429 || response.status >= 500;
    } catch (error) {
      problem = (error as Error).message;
    }
    if (!retry) throw new Error(`Could not download ${label} from ${url}: ${problem}`);
    const wait = waits[attempt - 1];
    if (wait === undefined) throw new Error(`Could not download ${label} from ${url} after ${attempt} attempts: ${problem}`);
    console.warn(`Downloading ${label} failed (${problem}); trying again in ${wait / 1000} seconds.`);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

// Saves each workflow the content calls in another repository into folder, once per
// repository, path and ref, and returns the content with each call pointing at its copy.
async function localizeCalls(content: string, folder: string, saved: Map<string, string>): Promise<string> {
  for (const [, , repository, path, ref] of content.matchAll(remoteCall)) {
    const key = `${repository}/${path}@${ref}`;
    if (saved.has(key)) continue;
    const url = `https://raw.githubusercontent.com/${repository}/${ref}/${path}`;
    const file = `called-${saved.size + 1}-${path.split('/').pop()}`;
    writeFileSync(join(folder, file), await download(url, key));
    saved.set(key, file);
  }
  return content.replace(remoteCall, (_line, prefix: string, repository: string, path: string, ref: string) =>
    `${prefix}./.github/workflows/${saved.get(`${repository}/${path}@${ref}`)}`);
}

async function lint(): Promise<void> {
  const root = defaultContext().root;
  const own = join(root, '.github', 'workflows');
  const ownFiles = readdirSync(own).filter((file) => /\.ya?ml$/.test(file)).map((file) => join(own, file));

  const ownResult = actionlint(ownFiles, root);
  if (ownResult.code !== 0) throw new Error(`actionlint found problems in this repository's workflows:\n${output(ownResult)}`);

  // actionlint resolves ./.github/workflows/ calls from the project root: the nearest folder
  // with both .github/workflows and .git.
  const workspace = mkdtempSync(join(tmpdir(), 'subzerodev-workflows-'));
  try {
    const generated = join(workspace, '.github', 'workflows');
    mkdirSync(generated, { recursive: true });
    mkdirSync(join(workspace, '.git'));

    const saved = new Map<string, string>();
    const write = async (file: string, content: string): Promise<string> => {
      writeFileSync(join(generated, file), `${await localizeCalls(content, generated, saved)}\n`);
      return join(generated, file);
    };

    const starterFiles: string[] = [];
    for (const [file, content] of Object.entries(starterWorkflows)) starterFiles.push(await write(file, content));
    const starterResult = actionlint(starterFiles, workspace);
    if (starterResult.code !== 0) throw new Error(`actionlint found problems in the starter workflows:\n${output(starterResult)}`);

    const probeResult = actionlint([await write(probe.file, probe.content)], workspace);
    if (probeResult.code === 0 || !output(probeResult).includes(`"${probeInput}" is not defined`)) {
      throw new Error(`actionlint did not report the probe's undefined input "${probeInput}", so the starter calls are not being checked against the called workflows:\n${output(probeResult)}`);
    }

    console.log(`actionlint passed ${ownFiles.length} of this repository's workflow(s) and ${starterFiles.length} from the starters, checked against ${[...saved.keys()].join(', ')}.`);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

await main(lint);
