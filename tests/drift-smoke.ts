// Runs the drift check stack for real: builds its image, starts its database, moves a
// throwaway state into it with setup-drift.ts, and checks it, telling a local stand-in for
// the push monitor.
//
// Requires Docker with Compose, OpenTofu, Git and Node.js 22.18+, and pulls images on the
// first run. Nothing touches GitHub or the real state: the configuration is a sandbox with
// no providers. Removes its containers, volume, image and folders afterwards.
//
//   node tests/drift-smoke.ts

import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { run } from '../scripts/lib/process.ts';
import { main } from '../scripts/lib/runtime.ts';
import { createGitRepository, git } from './helpers.ts';

const repository = fileURLToPath(new URL('..', import.meta.url));
const project = `drift-smoke-${randomBytes(4).toString('hex')}`;
const receiver = `${project}-receiver`;
const passphrase = `smoke-passphrase-${randomBytes(8).toString('hex')}`;
const password = randomBytes(16).toString('hex');
const firstValue = 'smoke-first-value';
const secondValue = 'smoke-second-value';

function expect(condition: boolean, what: string, output = ''): asserts condition {
  if (!condition) throw new Error(`${what}\n${output}`.trim());
  process.stdout.write(`ok: ${what}\n`);
}

function command(file: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): { code: number; output: string } {
  const result = run(file, args, { env, cwd, timeout: 10 * 60 * 1000 });
  return { code: result.code, output: `${result.stdout}${result.stderr}` };
}

function succeed(file: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): string {
  const result = command(file, args, env, cwd);
  if (result.code !== 0) throw new Error(`Command failed (${result.code}): ${file} ${args.join(' ')}\n${result.output}`);
  return result.output;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function eventually(what: string, read: () => string, expected: string): Promise<void> {
  const deadline = Date.now() + 2 * 60 * 1000;
  let output = read();
  while (!output.includes(expected) && Date.now() < deadline) {
    await delay(1000);
    output = read();
  }
  expect(output.includes(expected), what, output);
}

async function smoke(): Promise<void> {
  const workspace = mkdtempSync(join(tmpdir(), 'drift-smoke-'));
  const local = join(workspace, 'local');
  const published = join(workspace, 'published');
  const override = join(workspace, 'override.yaml');
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DRIFT_DB_PASSWORD: password,
    DRIFT_DB_PORT: String(port),
    TF_STATE_PASSPHRASE: passphrase,
    DRIFT_GITHUB_TOKEN: 'unused',
    DRIFT_PUSH_URL: '',
    TF_VAR_state_passphrase: passphrase,
    GITHUB_TOKEN: 'unused',
  };
  delete env.PG_CONN_STR;
  delete env.TF_VAR_bootstrap_repositories;

  const composeArgs = ['compose', '-p', project, '-f', join(repository, 'deploy', 'drift', 'compose.yaml'), '-f', override];
  const compose = (...args: string[]): string => succeed('docker', [...composeArgs, ...args], env);
  const check = (...options: string[]): { code: number; output: string } =>
    command('docker', [...composeArgs, 'run', '--rm', '--no-deps', ...options, 'drift', 'node', 'scripts/drift-check.ts', '--once'], env);
  const pushes = (): string => succeed('docker', ['logs', receiver], env);
  const lastPush = (): string => pushes().trim().split('\n').at(-1)!;

  // The sandbox has this repository's variables and encryption, and one built-in resource.
  const versions = (backend: string): string => `terraform {
${backend}
  encryption {
    key_provider "pbkdf2" "state" {
      passphrase = var.state_passphrase
    }
    method "aes_gcm" "state" {
      keys = key_provider.pbkdf2.state
    }
    state {
      method   = method.aes_gcm.state
      enforced = true
    }
    plan {
      method   = method.aes_gcm.state
      enforced = true
    }
  }
}
`;
  const resource = (value: string): string => `resource "terraform_data" "example" {\n  input = "${value}"\n}\n`;

  try {
    // A local state, as this repository had before the database.
    mkdirSync(local);
    cpSync(join(repository, 'scripts'), join(local, 'scripts'), { recursive: true });
    cpSync(join(repository, 'variables.tf'), join(local, 'variables.tf'));
    writeFileSync(join(local, 'versions.tf'), versions(''));
    writeFileSync(join(local, 'main.tf'), resource(firstValue));
    succeed('tofu', ['init', '-input=false', '-no-color'], env, local);
    succeed('tofu', ['apply', '-input=false', '-no-color', '-auto-approve'], env, local);
    writeFileSync(join(local, 'versions.tf'), versions('  backend "pg" {}\n'));

    // What the drift check clones in place of GitHub.
    createGitRepository(published);
    for (const file of ['variables.tf', 'versions.tf', 'main.tf']) cpSync(join(local, file), join(published, file));
    const publish = (message: string): void => {
      git(published, 'add', 'variables.tf', 'versions.tf', 'main.tf');
      git(published, 'commit', '--quiet', '-m', message);
    };
    publish('First');
    // The container's user is not this one.
    for (const folder of [workspace, published]) chmodSync(folder, 0o755);

    // JSON is YAML, and spares the Windows path any quoting.
    writeFileSync(override, JSON.stringify({
      services: {
        drift: {
          volumes: [{ type: 'bind', source: published, target: '/sandbox', read_only: true }],
          environment: {
            DRIFT_REPOSITORY: '/sandbox',
            DRIFT_PUSH_URL: `http://${receiver}:8080/api/push/smoke-token`,
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'safe.directory',
            GIT_CONFIG_VALUE_0: '*',
          },
        },
      },
    }));

    compose('up', '-d', '--wait', 'db');
    compose('build', 'drift');
    const published5432 = compose('port', 'db', '5432').trim();
    expect(published5432 === `127.0.0.1:${port}`, 'the database listens on the loopback address only', published5432);
    const listen = "require('node:http').createServer((q, r) => { console.log(q.url); r.end(); }).listen(8080, () => console.log('listening'))";
    compose('run', '-d', '--no-deps', '--name', receiver, '--entrypoint', 'node', 'drift', '-e', listen);
    await eventually('the push stand-in listens', pushes, 'listening');

    const empty = check();
    expect(empty.code === 1 && empty.output.includes('create terraform_data.example'), 'an empty database counts as drift', empty.output);
    expect(lastPush().includes('status=down'), 'the monitor is told it is down', pushes());

    const connection = `postgres://tofu:${password}@127.0.0.1:${port}/tofu?sslmode=disable`;
    const setUp = command(process.execPath, [join(local, 'scripts', 'setup-drift.ts')], { ...env, PG_CONN_STR: connection });
    expect(setUp.code === 0 && setUp.output.includes('Moved 1 resources'), 'setup-drift.ts moves the local state into the database', setUp.output);
    expect(readFileSync(join(local, 'terraform.tfstate.pre-pg'), 'utf8').includes('encrypted_data'), 'a copy of the local state is kept');
    const stored = compose('exec', '-T', 'db', 'psql', '-U', 'tofu', '-d', 'tofu', '-Atc', 'select data from terraform_remote_state.states');
    expect(stored.includes('encrypted_data') && !stored.includes(firstValue), 'the database holds the state encrypted');

    const clean = check();
    expect(clean.code === 0 && clean.output.includes('No drift'), 'the migrated state has no drift', clean.output);
    expect(lastPush().includes('status=up'), 'the monitor is told it is up', pushes());

    writeFileSync(join(published, 'main.tf'), resource(secondValue));
    publish('Second');
    const drifted = check();
    expect(drifted.code === 1 && drifted.output.includes('update terraform_data.example'), 'a change on main is drift', drifted.output);
    expect(!drifted.output.includes(secondValue) && !pushes().includes(secondValue), 'no value is shown', drifted.output);

    const wrong = 'wrong-passphrase-0123456789';
    const locked = check('-e', `TF_VAR_state_passphrase=${wrong}`);
    expect(locked.code === 1 && locked.output.includes('The drift check failed'), 'a wrong passphrase fails the check', locked.output);
    expect(![wrong, passphrase, password].some((secret) => locked.output.includes(secret)), 'no secret is shown', locked.output);

    compose('up', '-d', 'drift');
    await eventually('the running service checks, then waits for Monday', () => compose('logs', 'drift'), 'Next check:');
  } finally {
    command('docker', ['rm', '-f', receiver], env);
    command('docker', [...composeArgs, 'down', '-v', '--rmi', 'local', '--remove-orphans'], env);
    rmSync(workspace, { recursive: true, force: true });
  }
}

await main(smoke);
