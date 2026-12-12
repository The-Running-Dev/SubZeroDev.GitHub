// transfer-repository.ts against the in-memory world of adoption-fakes.ts: prepare, the
// approval and identity refusals, the vacancy proof, the snapshot and its risks, the operator's
// confirmation, and the resumes of a stopped transfer. No transfer request leaves this file:
// every POST below is answered by the fake.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { AdoptionError } from '../scripts/lib/errors.ts';
import type { AdoptionCode } from '../scripts/lib/errors.ts';
import { awaitArrival, proveVacant, readTransferSnapshot, requestTransfer } from '../scripts/lib/github.ts';
import {
  compareTransfer, parseTransfers, prepareTransfers, readApprovedTransfers, readTransferProgress, run, transferListed,
  transferProgressPath,
} from '../scripts/transfer-repository.ts';
import type { TransferEntry, TransferOptions } from '../scripts/transfer-repository.ts';
import { adoptionEnv, createWorld, noFacts, organization, owner, readJsonFile, writeJson } from './adoption-fakes.ts';
import type { FakeRepository, RepositoryFacts, World } from './adoption-fakes.ts';

const fileManager = 'SubZeroDev.FileManager';
const privateNames = [fileManager, 'SubZeroDev.Settings', 'SubZeroDev.Notes', 'SubZeroDev.Presentation'];
const fileManagerId = 2001;
const categories = [
  'collaborators', 'invitations', 'open_issues', 'open_pull_requests', 'environments', 'secret_names', 'variable_names',
  'deploy_keys', 'webhooks', 'pages', 'packages', 'oidc_workflows',
];

function throwsCode(action: () => unknown, code: AdoptionCode, message?: RegExp): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof AdoptionError, `expected an AdoptionError, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    if (message) assert.match(error.message, message);
    return true;
  });
}

function richFacts(overrides: Partial<RepositoryFacts> = {}): RepositoryFacts {
  return noFacts({
    collaborators: [{ login: 'member-dev', role_name: 'write' }],
    invitations: [{ login: 'invited-member', permissions: 'read' }],
    issues: [{ number: 1, assignees: ['member-dev'] }, { number: 2, pull: true, assignees: [] }],
    environments: [{ name: 'Production', protection_rules: [{ id: 7, node_id: 'x', type: 'branch_policy' }], secrets: ['DEPLOY_TOKEN'], variables: ['REGION'] }],
    secrets: ['NUGET_KEY'],
    variables: ['CONFIGURATION'],
    keys: [{ title: 'deploy', read_only: true }],
    hooks: [{ url: 'https://hooks.example/x', events: ['push', 'pull_request'], active: true }],
    pages: { cname: null, build_type: 'workflow', source: null, https_enforced: true },
    workflows: { '.github/workflows/ci.yml': 'permissions:\n  contents: read\n' },
    ...overrides,
  });
}

function privateRepository(name: string, id: number, facts: RepositoryFacts = noFacts()): FakeRepository {
  return {
    id, name, private: true, description: null, homepage: null, topics: [], default_branch: 'main', admin: true, main: true,
    branches: ['main'], classic: null, facts,
  };
}

function transferWorld(t: TestContext, facts: RepositoryFacts = richFacts()): World {
  const world = createWorld(t, [
    [privateRepository(fileManager, fileManagerId, facts), []],
    [privateRepository('SubZeroDev.Settings', 2002), []],
    [privateRepository('SubZeroDev.Notes', 2003), []],
    [privateRepository('SubZeroDev.Presentation', 1482139086), []],
  ]);
  world.github.members = new Set(['The-Running-Dev', 'member-dev', 'invited-member']);
  world.github.organizationOthers = [{ id: 3001, name: 'SubZeroDev.Infra', private: true }, { id: 3002, name: 'SubZeroDev.Site', private: false }];
  return world;
}

function entry(overrides: Partial<TransferEntry> = {}): TransferEntry {
  return { name: fileManager, source_id: fileManagerId, from: owner, to: organization, accept: [], ...overrides };
}

const listText = (entries: TransferEntry[]) => `${JSON.stringify({ transfers: entries }, null, 2)}\n`;

// The entry as merged: on origin/main, and in the working copy as after a pull.
function approve(world: World, ...entries: TransferEntry[]): void {
  world.git.files.set('origin/main:config/transfers.json', listText(entries));
  writeFileSync(join(world.root, 'config', 'transfers.json'), listText(entries));
}

const quick: TransferOptions = { waitSeconds: 0, wait: () => {} };
const typed = (text: string) => () => text;
const operator = typed(String(fileManagerId));

function transfer(world: World, confirm: (prompt: string) => string = operator, names = [fileManager], options = quick) {
  return transferListed(names, world.ctx, confirm, world.machine, options);
}

const requests = (world: World) => world.github.calls.filter((call) => call.startsWith('POST ') && call.endsWith('/transfer'));
const phase = (world: World, name = fileManager) => readTransferProgress(world.root, name)?.phase;
const repository = (world: World, name = fileManager) => world.github.repositories.get(name)!;

describe('transfer:prepare', () => {
  test('writes exactly the four private repositories with their ids, owners and empty accept lists (S3.11)', (t) => {
    const world = transferWorld(t);
    run(['prepare', '--from', owner, '--to', organization, '--name', privateNames.join(',')], world.ctx, world.machine);
    assert.deepEqual(readJsonFile(join(world.root, 'config', 'transfers.json')), {
      transfers: [
        { name: fileManager, source_id: 2001, from: owner, to: organization, accept: [] },
        { name: 'SubZeroDev.Settings', source_id: 2002, from: owner, to: organization, accept: [] },
        { name: 'SubZeroDev.Notes', source_id: 2003, from: owner, to: organization, accept: [] },
        { name: 'SubZeroDev.Presentation', source_id: 1482139086, from: owner, to: organization, accept: [] },
      ],
    });
    assert.deepEqual(world.github.calls.filter((call) => !call.startsWith('GET ')), []);
    assert.match(world.ctx.log.text(), /merge it through a pull request/);
    assert.equal(existsSync(join(world.root, '.adoption', 'run.lock')), false);
  });

  test('keeps what an earlier entry accepts and updates a changed id with a warning', (t) => {
    const world = transferWorld(t);
    writeJson(join(world.root, 'config', 'transfers.json'), {
      transfers: [entry({ source_id: 1999, accept: ['packages'], accepted_losses: ['pages: changed'] })],
    });
    const [prepared] = prepareTransfers([fileManager], owner, organization, world.ctx, world.machine);
    assert.deepEqual(prepared, entry({ accept: ['packages'], accepted_losses: ['pages: changed'] }));
    assert.match(world.ctx.log.text(), /now id 2001, not 1999: another repository took the name/);
    prepareTransfers([fileManager], owner, organization, world.ctx, world.machine);
    assert.equal(readJsonFile(join(world.root, 'config', 'transfers.json')).transfers.length, 1);
  });

  test('refuses an entry that would change direction, the same owner twice and an excluded repository', (t) => {
    const world = transferWorld(t);
    writeJson(join(world.root, 'config', 'transfers.json'), { transfers: [entry({ from: organization, to: owner })] });
    throwsCode(() => prepareTransfers([fileManager], owner, organization, world.ctx, world.machine), 'InvalidOption', /never removed or redirected/);
    throwsCode(() => prepareTransfers([fileManager], owner, owner, world.ctx, world.machine), 'InvalidOption', /both The-Running-Dev/);
    throwsCode(() => prepareTransfers(['Excluded.Repo'], owner, organization, world.ctx, world.machine), 'Excluded');
    repository(world).id = 555;
    writeJson(join(world.root, 'config', 'transfers.json'), { transfers: [] });
    throwsCode(() => prepareTransfers([fileManager], owner, organization, world.ctx, world.machine), 'Excluded', /is Excluded\.Repo \(id 555\)/);
    throwsCode(() => prepareTransfers([], owner, organization, world.ctx, world.machine), 'InvalidOption', /at least one repository/);
  });

  test('refuses a name GitHub redirects or does not have', (t) => {
    const world = transferWorld(t);
    repository(world).owner = organization;
    repository(world).movedFrom = owner;
    throwsCode(() => prepareTransfers([fileManager], owner, organization, world.ctx, world.machine), 'IdentityMismatch');
    throwsCode(() => prepareTransfers(['SubZeroDev.Missing'], owner, organization, world.ctx, world.machine), 'NotFound');
  });
});

describe('transfer approval (S3.2, S3.12, S3.17)', () => {
  test('a name on no list exits NotListed; one only in the working copy exits NotApproved', (t) => {
    const world = transferWorld(t);
    throwsCode(() => run(['transfer', '--name', 'SubZeroDev.Workspace'], world.ctx, world.machine, operator), 'NotListed');
    writeJson(join(world.root, 'config', 'transfers.json'), { transfers: [entry()] });
    throwsCode(() => transfer(world), 'NotApproved', /working copy/);
    assert.deepEqual(requests(world), []);
    assert.equal(phase(world), undefined);
  });

  test('a repository tofu manages exits Managed before any GitHub read (S3.2)', (t) => {
    const world = transferWorld(t);
    approve(world, entry({ name: 'SubZeroDev.GameEngine', source_id: 1234 }), entry({ name: 'SubZeroDev.GitHub', source_id: 1235 }), entry());
    world.tofu.state.add('module.repository["SubZeroDev.GameEngine"].github_repository.this');
    const calls = world.github.calls.length;
    throwsCode(() => transfer(world, operator, ['SubZeroDev.GameEngine']), 'Managed');
    throwsCode(() => transfer(world, operator, ['SubZeroDev.GitHub']), 'Managed');
    writeJson(join(world.root, 'repositories', organization, `${fileManager}.yaml`), {});
    throwsCode(() => transfer(world), 'Managed');
    assert.equal(world.github.calls.length, calls);
  });

  test('without a terminal every approved entry exits ConfirmationRequired, at phase snapshot (S3.17)', (t) => {
    // A merge with or without an approving review puts the same file on origin/main; neither
    // stands in for the operator.
    const world = transferWorld(t);
    approve(world, entry());
    world.machine = { ...world.machine, isTTY: false };
    throwsCode(() => transfer(world), 'ConfirmationRequired', /interactive terminal/);
    assert.equal(phase(world), 'snapshot');
    assert.deepEqual(requests(world), []);
  });

  test('a wrong id typed exits ConfirmationRequired; the source id typed proceeds (S3.17)', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    throwsCode(() => transfer(world, typed('2002')), 'ConfirmationRequired', /typed '2002', not 2001/);
    assert.deepEqual(requests(world), []);
    const prompts: string[] = [];
    const [report] = transfer(world, (prompt) => { prompts.push(prompt); return ' 2001\n'; });
    assert.match(prompts[0], /Transfer The-Running-Dev\/SubZeroDev\.FileManager \(id 2001\) to AbsoluteZeroDev/);
    assert.deepEqual(report, { name: fileManager, phase: 'verified', result: 'Transferred', losses: [] });
    assert.deepEqual(requests(world), [`POST repos/${owner}/${fileManager}/transfer`]);
    assert.deepEqual(world.github.inputs[world.github.calls.indexOf(requests(world)[0])], { new_owner: organization });
    assert.equal(repository(world).owner, organization);
  });

  test('a replaced source repository exits IdentityMismatch with no request (S3.12)', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    repository(world).id = 2999;
    throwsCode(() => transfer(world), 'IdentityMismatch', /is id 2999, not the approved 2001/);
    assert.deepEqual(requests(world), []);
  });

  test('a source id the exclusions list exits Excluded', (t) => {
    const world = transferWorld(t);
    approve(world, entry({ source_id: 555 }));
    repository(world).id = 555;
    throwsCode(() => transfer(world, typed('555')), 'Excluded');
  });

  test('a phase file for another id or direction exits IdentityMismatch', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    writeJson(transferProgressPath(world.root, fileManager), { phase: 'snapshot', phases: {}, source_id: 7, from: owner, to: organization, snapshot: {} });
    throwsCode(() => transfer(world), 'IdentityMismatch', /is for id 7/);
  });

  test('refuses to run without the state passphrase or a name', (t) => {
    const world = transferWorld(t);
    world.ctx.env = adoptionEnv({ TF_VAR_state_passphrase: 'short' });
    throwsCode(() => transfer(world), 'InvalidOption', /TF_VAR_state_passphrase/);
    throwsCode(() => transfer(world, operator, []), 'InvalidOption');
  });
});

describe('the target name (S3.12)', () => {
  const refusesWithoutRequest = (world: World, code: AdoptionCode, message: RegExp) => {
    approve(world, entry());
    throwsCode(() => transfer(world), code, message);
    assert.deepEqual(requests(world), []);
    assert.equal(phase(world), undefined);
  };

  test('another repository of that name under the destination exits TargetNameTaken', (t) => {
    const world = transferWorld(t);
    world.github.organizationOthers.push({ id: 4040, name: fileManager, private: true });
    refusesWithoutRequest(world, 'TargetNameTaken', /already repository 4040/);
  });

  test('a name only the listing shows exits TargetNameTaken', (t) => {
    const world = transferWorld(t);
    world.github.reply('GET', `repos/${organization}/${fileManager}`, { status: 404, body: { message: 'Not Found' } });
    world.github.organizationOthers.push({ id: 4041, name: fileManager.toLowerCase(), private: true });
    refusesWithoutRequest(world, 'TargetNameTaken', /already repository 4041/);
  });

  test('a token that is not an active admin exits VacancyUnproven', (t) => {
    const world = transferWorld(t);
    world.github.membership = { role: 'member', state: 'active' };
    refusesWithoutRequest(world, 'VacancyUnproven', /not an active admin/);
  });

  test('a refused listing page exits VacancyUnproven', (t) => {
    const world = transferWorld(t);
    world.github.reply('GET', `orgs/${organization}/repos?type=all&per_page=100&page=1`, { status: 403, body: { message: 'Forbidden' } });
    refusesWithoutRequest(world, 'VacancyUnproven', /listing of AbsoluteZeroDev answered 403/);
  });

  test('counts that disagree with the listing exit VacancyUnproven (hidden repositories)', (t) => {
    const world = transferWorld(t);
    world.github.counts = { owned_private_repos: 2 };
    refusesWithoutRequest(world, 'VacancyUnproven', /has 2 repositories but its counts say 2 private \+ 1 public/);
  });

  test('counts the token cannot see exit VacancyUnproven', (t) => {
    const world = transferWorld(t);
    world.github.counts = { owned_private_repos: undefined };
    refusesWithoutRequest(world, 'VacancyUnproven', /does not show its repository counts/);
  });

  test('a 404, a full listing over several pages without the name and equal counts prove it vacant', (t) => {
    const world = transferWorld(t);
    world.github.organizationOthers = Array.from({ length: 150 }, (_, index) => ({ id: 5000 + index, name: `Other.${index}`, private: index % 3 !== 0 }));
    assert.deepEqual(proveVacant(world.ctx, organization, fileManager), { kind: 'Vacant', listed: 150, owned_private: 100, public: 50 });
    assert.equal(world.github.called('GET', `orgs/${organization}/repos?type=all&per_page=100&page=2`), 1);
    // A redirect from the destination name is a repository under another name.
    world.github.reply('GET', `repos/${organization}/${fileManager}`, { status: 200, body: { id: 6, full_name: `${organization}/Renamed` } });
    assert.equal(proveVacant(world.ctx, organization, fileManager).kind, 'Vacant');
  });
});

describe('the snapshot and its risks (S3.13)', () => {
  test('holds the source id and every category, at phase snapshot, before the request', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    let atRequest: any;
    world.github.before = (method, path) => {
      if (method === 'POST' && path.endsWith('/transfer')) atRequest = readJsonFile(transferProgressPath(world.root, fileManager));
    };
    transfer(world);
    assert.equal(atRequest.source_id, fileManagerId);
    assert.equal(atRequest.phase, 'requested');
    assert.deepEqual(Object.keys(atRequest.phases), ['snapshot', 'requested']);
    assert.deepEqual(Object.keys(atRequest.snapshot), categories);
    assert.deepEqual(atRequest.snapshot, {
      collaborators: [{ login: 'member-dev', org_member: true, permission: 'write' }],
      invitations: [{ login: 'invited-member', permission: 'read' }],
      open_issues: [{ number: 1, assignees: [{ login: 'member-dev', org_member: true }] }],
      open_pull_requests: [{ number: 2, assignees: [] }],
      environments: [{ name: 'Production', protection_rules: [{ type: 'branch_policy' }], secret_names: ['DEPLOY_TOKEN'], variable_names: ['REGION'] }],
      secret_names: ['NUGET_KEY'],
      variable_names: ['CONFIGURATION'],
      deploy_keys: [{ title: 'deploy', read_only: true }],
      webhooks: [{ url: 'https://hooks.example/x', events: ['pull_request', 'push'], active: true }],
      pages: { cname: null, build_type: 'workflow', source: null, https_enforced: true },
      packages: [],
      oidc_workflows: [],
    });
    assert.deepEqual(readTransferProgress(world.root, fileManager)!.phases, {
      snapshot: '2026-12-12T10:00:00.000Z', requested: '2026-12-12T10:00:00.000Z', arrived: '2026-12-12T10:00:00.000Z', verified: '2026-12-12T10:00:00.000Z',
    });
  });

  test('an outside collaborator exits TransferRisk at phase snapshot; once removed, a fresh snapshot proceeds', (t) => {
    const world = transferWorld(t, richFacts({ collaborators: [{ login: 'member-dev', role_name: 'write' }, { login: 'outsider', role_name: 'read' }] }));
    approve(world, entry());
    throwsCode(() => transfer(world), 'TransferRisk', /outside_collaborators \(outsider\)/);
    assert.equal(phase(world), 'snapshot');
    assert.deepEqual(requests(world), []);
    repository(world).facts!.collaborators = [{ login: 'member-dev', role_name: 'write' }];
    const [report] = transfer(world);
    assert.equal(report.result, 'Transferred');
    const progress = readTransferProgress(world.root, fileManager)!;
    assert.deepEqual(progress.snapshot.collaborators.map((entry) => entry.login), ['member-dev']);
  });

  test('each risk category refuses until the entry accepts it', (t) => {
    const facts = richFacts({
      collaborators: [{ login: 'outsider', role_name: 'read' }],
      issues: [{ number: 3, assignees: ['outsider', 'member-dev'] }],
      packages: [{ name: 'filemanager', package_type: 'nuget' }],
      workflows: { '.github/workflows/release.yaml': 'permissions:\n  id-token: write\n', '.github/workflows/ci.yml': 'on: push\n', '.github/workflows/README.md': '' },
    });
    const world = transferWorld(t, facts);
    approve(world, entry());
    throwsCode(() => transfer(world), 'TransferRisk',
      /outside_collaborators \(outsider\), non_member_assignees \(outsider\), packages \(nuget\/filemanager\), oidc_workflows \(\.github\/workflows\/release\.yaml\)/);
    approve(world, entry({ accept: ['outside_collaborators', 'non_member_assignees', 'packages', 'oidc_workflows'] }));
    // GitHub drops what it cannot carry over; the accepted categories cover those losses.
    world.github.onArrival = (moved) => {
      moved.facts = { ...moved.facts!, collaborators: [], issues: [{ number: 3, assignees: ['member-dev'] }], packages: [], workflows: {} };
    };
    const [report] = transfer(world);
    assert.equal(report.phase, 'verified');
    assert.deepEqual(report.losses, [
      'collaborators: missing outsider', 'open_issues: #3 lost assignee outsider', 'packages: missing nuget/filemanager',
      'oidc_workflows: missing .github/workflows/release.yaml',
    ]);
  });

  test('a token without read:packages stops the snapshot with how to add the scope', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    world.github.reply('GET', 'user/packages?package_type=npm', { status: 403, body: { message: 'need read:packages' } });
    throwsCode(() => transfer(world), 'ApiFailed', /gh auth refresh -s read:packages/);
    assert.equal(phase(world), undefined);
    world.github.reply('GET', 'user/packages?package_type=npm', { status: 400, body: { message: 'unsupported' } });
    assert.equal(transfer(world)[0].result, 'Transferred');
  });

  test('a list the snapshot cannot read stops it', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    world.github.reply('GET', `repos/${owner}/${fileManager}/hooks?per_page=100&page=1`, { status: 404, body: { message: 'Not Found' } });
    throwsCode(() => transfer(world), 'ApiFailed', /hooks: 404; the transfer snapshot would be incomplete/);
  });
});

describe('a stopped transfer, run again (S3.16)', () => {
  test('after requested: polls by id, sends nothing new while one is pending, then compares', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    world.github.arrivalPolls = 5;
    throwsCode(() => transfer(world), 'TransferTimeout', /run transfer again to resume/);
    assert.equal(phase(world), 'requested');
    assert.equal(requests(world).length, 1);
    // Still pending after this run's wait: the second request is refused as pending.
    throwsCode(() => transfer(world), 'TransferTimeout');
    assert.equal(phase(world), 'requested');
    assert.match(world.ctx.log.text(), /SubZeroDev\.FileManager: AlreadyRequested\./);
    assert.equal(world.github.pending.size, 1);
    const [report] = transfer(world, typed('wrong'), [fileManager], { waitSeconds: 10, wait: () => {} });
    assert.deepEqual(report, { name: fileManager, phase: 'verified', result: 'Resumed', losses: [] });
    assert.equal(requests(world).length, 2);
  });

  test('after requested, with the request gone, asks the operator again and sends it once more', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    world.github.arrivalPolls = 5;
    throwsCode(() => transfer(world), 'TransferTimeout');
    world.github.pending.clear();
    world.github.arrivalPolls = 0;
    world.machine = { ...world.machine, isTTY: false };
    throwsCode(() => transfer(world), 'ConfirmationRequired');
    world.machine = { ...world.machine, isTTY: true };
    assert.equal(transfer(world)[0].result, 'Resumed');
    assert.equal(requests(world).length, 2);
  });

  test('after requested, a repository under a third name stops with IdentityMismatch', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    world.github.arrivalPolls = 5;
    throwsCode(() => transfer(world), 'TransferTimeout');
    world.github.pending.clear();
    repository(world).full_name = `${owner}/Renamed`;
    repository(world).owner = 'Someone' as never;
    throwsCode(() => transfer(world), 'IdentityMismatch', /under neither/);
  });

  test('after arrived: compares', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    world.github.reply('GET', `repos/${organization}/${fileManager}/collaborators?affiliation=direct&per_page=100&page=1`, { status: 502, body: { message: 'Bad Gateway' } });
    throwsCode(() => transfer(world), 'ApiFailed');
    assert.equal(phase(world), 'arrived');
    const [report] = transfer(world);
    assert.equal(report.result, 'Resumed');
    assert.equal(requests(world).length, 1);
  });

  test('after loss: every run compares and exits TransferLoss until accepted_losses covers it, or it is restored', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    world.github.onArrival = (moved) => { moved.facts = { ...moved.facts!, secrets: [], keys: [{ title: 'deploy', read_only: false }] }; };
    const loss = /lost what the snapshot had: secret_names: missing NUGET_KEY; deploy_keys: deploy read_only true -> false/;
    throwsCode(() => transfer(world), 'TransferLoss', loss);
    assert.equal(phase(world), 'loss');
    throwsCode(() => transfer(world), 'TransferLoss', loss);
    assert.deepEqual(readTransferProgress(world.root, fileManager)!.losses, ['secret_names: missing NUGET_KEY', 'deploy_keys: deploy read_only true -> false']);
    // Accepting only part of it is not enough; the restored key and the accepted secret are.
    approve(world, entry({ accepted_losses: ['secret_names: missing NUGET_KEY'] }));
    throwsCode(() => transfer(world), 'TransferLoss', /deploy_keys/);
    repository(world).facts!.keys = [{ title: 'deploy', read_only: true }];
    const [report] = transfer(world);
    assert.deepEqual(report, { name: fileManager, phase: 'verified', result: 'Resumed', losses: ['secret_names: missing NUGET_KEY'] });
    assert.equal(requests(world).length, 1);
  });

  test('only verified reports AlreadyAtTarget, without reading GitHub', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    transfer(world);
    world.tofu.state.add(`module.organization_repository["${fileManager}"].github_repository.this`);
    const calls = world.github.calls.length;
    assert.deepEqual(transfer(world, typed('')), [{ name: fileManager, phase: 'verified', result: 'AlreadyAtTarget', losses: [] }]);
    assert.equal(world.github.calls.length, calls);
  });

  test('a source moved to the destination outside the run is compared only against its snapshot', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    world.machine = { ...world.machine, isTTY: false };
    throwsCode(() => transfer(world), 'ConfirmationRequired');
    repository(world).movedFrom = owner;
    repository(world).owner = organization;
    assert.equal(transfer(world)[0].result, 'Resumed');
    assert.equal(phase(world), 'verified');
    const other = transferWorld(t);
    approve(other, entry());
    repository(other).movedFrom = owner;
    repository(other).owner = organization;
    throwsCode(() => transfer(other), 'IdentityMismatch', /now AbsoluteZeroDev\/SubZeroDev\.FileManager and has no snapshot/);
    repository(other).full_name = `${organization}/Elsewhere`;
    throwsCode(() => transfer(other), 'IdentityMismatch', /now AbsoluteZeroDev\/Elsewhere\.$/);
  });

  test('a compare finds the repository under another name and stops', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    world.github.onArrival = (moved) => { moved.full_name = `${organization}/Renamed`; };
    throwsCode(() => transfer(world), 'IdentityMismatch', /is AbsoluteZeroDev\/Renamed/);
    assert.equal(phase(world), 'arrived');
  });
});

describe('the compare', () => {
  const before = () => ({
    collaborators: [{ login: 'member-dev', org_member: true, permission: 'write' }, { login: 'outsider', org_member: false, permission: 'read' }],
    invitations: [{ login: 'invited', permission: 'read' }],
    open_issues: [{ number: 1, assignees: [{ login: 'member-dev', org_member: true }] }, { number: 4, assignees: [] }],
    open_pull_requests: [{ number: 2, assignees: [] }],
    environments: [
      { name: 'Production', protection_rules: [{ type: 'wait_timer', wait_timer: 5 }], secret_names: ['A'], variable_names: ['B'] },
      { name: 'Staging', protection_rules: [], secret_names: [], variable_names: [] },
    ],
    secret_names: ['S'], variable_names: ['V'], deploy_keys: [{ title: 'k', read_only: true }],
    webhooks: [{ url: 'u', events: ['push'], active: true }, { url: 'w', events: ['push'], active: true }],
    pages: { cname: 'x.example' }, packages: [{ name: 'p', package_type: 'npm' }], oidc_workflows: ['.github/workflows/a.yml'],
  });

  test('reports each missing or changed item once, with its category where one applies, and never an addition', () => {
    const after = {
      ...before(),
      collaborators: [{ login: 'member-dev', org_member: true, permission: 'read' }, { login: 'new', org_member: false, permission: 'admin' }],
      invitations: [],
      open_issues: [{ number: 1, assignees: [] }],
      open_pull_requests: [],
      environments: [{ name: 'Production', protection_rules: [], secret_names: [], variable_names: [] }],
      secret_names: [], variable_names: [], deploy_keys: [],
      webhooks: [{ url: 'u', events: ['push'], active: false }],
      pages: null, packages: [], oidc_workflows: [],
    };
    assert.deepEqual(compareTransfer(before(), after), [
      { text: 'collaborators: member-dev permission write -> read' },
      { text: 'collaborators: missing outsider', category: 'outside_collaborators' },
      { text: 'invitations: missing invited' },
      { text: 'open_issues: #1 lost assignee member-dev' },
      { text: 'open_issues: missing #4' },
      { text: 'open_pull_requests: missing #2' },
      { text: 'environments: Production protection rules changed' },
      { text: 'environments: Production secret: missing A' },
      { text: 'environments: Production variable: missing B' },
      { text: 'environments: missing Staging' },
      { text: 'secret_names: missing S' },
      { text: 'variable_names: missing V' },
      { text: 'deploy_keys: missing k' },
      { text: 'webhooks: u changed' },
      { text: 'webhooks: missing w' },
      { text: 'pages: missing' },
      { text: 'packages: missing npm/p', category: 'packages' },
      { text: 'oidc_workflows: missing .github/workflows/a.yml', category: 'oidc_workflows' },
    ]);
    assert.deepEqual(compareTransfer(before(), { ...before(), pages: { cname: 'y.example' } }), [{ text: 'pages: changed' }]);
    assert.deepEqual(compareTransfer({ ...before(), pages: null }, { ...before(), pages: { cname: 'new' } }), []);
    assert.deepEqual(compareTransfer(before(), before()), []);
  });
});

describe('config/transfers.json', () => {
  test('refuses an entry it cannot trust', () => {
    const parse = (value: unknown) => () => parseTransfers(typeof value === 'string' ? value : JSON.stringify(value), 'list');
    throwsCode(parse('{'), 'InvalidOption', /list is not JSON/);
    throwsCode(parse({}), 'InvalidOption', /needs a "transfers" list/);
    throwsCode(parse({ transfers: [{}] }), 'InvalidOption', /needs a name/);
    throwsCode(parse({ transfers: [entry(), entry()] }), 'InvalidOption', /listed twice/);
    throwsCode(parse({ transfers: [entry({ source_id: 0 })] }), 'InvalidOption', /needs the source_id/);
    throwsCode(parse({ transfers: [entry({ to: owner })] }), 'InvalidOption', /two different owners/);
    throwsCode(parse({ transfers: [entry({ from: 'Someone' as never })] }), 'InvalidOption', /two different owners/);
    throwsCode(parse({ transfers: [entry({ accept: ['everything' as never] })] }), 'InvalidOption', /accept may list only/);
    throwsCode(parse({ transfers: [{ ...entry(), accept: 'packages' }] }), 'InvalidOption', /accept may list only/);
    throwsCode(parse({ transfers: [entry({ accepted_losses: [1 as never] })] }), 'InvalidOption', /accepted_losses must be a list/);
    throwsCode(parse({ transfers: [{ ...entry(), accepted_losses: 'x' }] }), 'InvalidOption', /accepted_losses must be a list/);
    assert.deepEqual(parseTransfers(JSON.stringify({ transfers: [{ ...entry(), accept: undefined }] }), 'list'), [entry()]);
  });

  test('reads approval only from origin/main after a fetch', (t) => {
    const world = transferWorld(t);
    assert.deepEqual(readApprovedTransfers(world.ctx), []);
    approve(world, entry());
    assert.deepEqual(readApprovedTransfers(world.ctx), [entry()]);
    assert.deepEqual(world.git.calls.slice(0, 2), [['fetch', '--quiet', 'origin', 'main'], ['show', 'origin/main:config/transfers.json']]);
    world.git.fetchCode = 1;
    throwsCode(() => readApprovedTransfers(world.ctx), 'NotApproved', /git fetch origin main failed/);
    world.git.fetchCode = 0;
    world.ctx = { ...world.ctx, run: (command, args, options) => command === 'git' && args.includes('show')
      ? { code: 128, stdout: '', stderr: 'fatal: bad object', found: true } : createWorld(t).ctx.run(command, args, options) };
    throwsCode(() => readApprovedTransfers(world.ctx), 'NotApproved', /fatal: bad object/);
  });
});

describe('the GitHub transfer calls', () => {
  test('requestTransfer: already there, under a third owner, pending, or refused', (t) => {
    const world = transferWorld(t);
    repository(world).owner = organization;
    assert.equal(requestTransfer(world.ctx, fileManagerId, owner, organization), 'AlreadyRequested');
    repository(world).owner = 'Someone' as never;
    throwsCode(() => requestTransfer(world.ctx, fileManagerId, owner, organization), 'IdentityMismatch');
    repository(world).owner = owner;
    const path = `repos/${owner}/${fileManager}/transfer`;
    world.github.reply('POST', path, { status: 422, body: { message: 'Repository is already being transferred' } });
    assert.equal(requestTransfer(world.ctx, fileManagerId, owner, organization), 'AlreadyRequested');
    world.github.reply('POST', path, { status: 422, body: { message: 'Validation Failed', errors: [{ message: 'name already exists on this account' }, 'x'] } });
    assert.equal(requestTransfer(world.ctx, fileManagerId, owner, organization), 'AlreadyRequested');
    world.github.reply('POST', path, { status: 422, body: { message: 'Validation Failed', errors: [{ code: 'custom' }] } });
    throwsCode(() => requestTransfer(world.ctx, fileManagerId, owner, organization), 'TransferRefused', /Validation Failed; \{"code":"custom"\}/);
    assert.equal(requestTransfer(world.ctx, fileManagerId, owner, organization), 'Requested');
  });

  test('awaitArrival waits in steps of at most five seconds, then times out', (t) => {
    const world = transferWorld(t);
    const waits: number[] = [];
    world.github.reply('GET', `repositories/${fileManagerId}`, { status: 404, body: { message: 'Not Found' } });
    throwsCode(() => awaitArrival(world.ctx, fileManagerId, organization, 12, (ms) => waits.push(ms)), 'TransferTimeout', /after 12s/);
    assert.deepEqual(waits, [5000, 5000, 2000]);
    repository(world).owner = organization;
    assert.equal(awaitArrival(world.ctx, fileManagerId, organization, 0, () => assert.fail('no wait')), 'Arrived');
  });

  test('readTransferSnapshot lists the organization owner\'s packages', (t) => {
    const world = transferWorld(t, richFacts({ packages: [{ name: 'fm', package_type: 'container' }] }));
    repository(world).owner = organization;
    const snapshot = readTransferSnapshot(world.ctx, organization, fileManager, organization, fileManagerId);
    assert.deepEqual(snapshot.packages, [{ name: 'fm', package_type: 'container' }]);
    assert.equal(world.github.called('GET', `orgs/${organization}/packages?package_type=container`), 1);
  });
});

describe('the command line', () => {
  test('refuses an unknown command and an unknown owner', (t) => {
    const world = transferWorld(t);
    throwsCode(() => run(['move'], world.ctx, world.machine), 'InvalidOption', /prepare or transfer; got 'move'/);
    throwsCode(() => run([], world.ctx, world.machine), 'InvalidOption', /got ''/);
    throwsCode(() => run(['prepare', '--from', 'Someone', '--to', organization, '--name', fileManager], world.ctx, world.machine), 'InvalidOption', /--from must be one of/);
  });

  test('transfer prints the report', (t) => {
    const world = transferWorld(t);
    approve(world, entry());
    run(['transfer', '--name', fileManager], world.ctx, world.machine, operator);
    assert.match(world.ctx.log.text(), /"result": "Transferred"/);
    assert.equal(readFileSync(transferProgressPath(world.root, fileManager), 'utf8').includes('"phase": "verified"'), true);
  });
});
