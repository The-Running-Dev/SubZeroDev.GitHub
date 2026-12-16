import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { owners } from './owners.ts';

export const policyVariable = 'SUBZERODEV_ARTIFACT_POLICY';
export const variableLimit = 48 * 1024;
const modes = {
  OptionalBuild: 'OptIn',
  IntermediateHandoff: 'Required',
  Diagnostics: 'Failure',
  TestResults: 'WhenRequested',
  AcceptanceEvidence: 'Preserve',
  ReleaseAcceptanceEvidence: 'Preserve',
  SignedReleaseStaging: 'Required',
  DeploymentEvidence: 'Preserve',
  DockerBuildRecord: 'OptIn',
} as const;

type ArtifactClass = keyof typeof modes;
interface Window { RetentionDays: number; MinimumDays: number; MaximumDays: number }
type Classes = Record<ArtifactClass, Window & { Mode: string }>;
type ClassOverrides = Partial<Record<ArtifactClass, Partial<Window>>>;
export interface Binding { RepositoryId: number; ClassOverrides: ClassOverrides }
export interface Policy { SchemaVersion: 1; Classes: Classes }
type JsonObject = Record<string, unknown>;

function invalid(path: string, reason: string): never {
  throw new Error(`InvalidArtifactPolicy: ${path} ${reason}.`);
}

export function parsePolicyJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  // JSON.parse accepts duplicate keys. The syntax has already been checked, so only
  // tokens that mark object boundaries or keys matter here.
  const scopes: Array<Set<string>> = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/gs)) {
    const raw = token[0];
    if (raw === '{') scopes.push(new Set());
    else if (raw === '}') scopes.pop();
    else if (raw.endsWith(':')) {
      const key = JSON.parse(raw.slice(0, -1)) as string;
      const scope = scopes.at(-1)!;
      if (scope.has(key)) invalid(key, 'occurs more than once in an object');
      scope.add(key);
    }
  }
  return value;
}

function object(value: unknown, path: string, allowed?: readonly string[]): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(path, 'must be an object');
  const result = value as JsonObject;
  for (const key of Object.keys(result)) if (allowed && !allowed.includes(key)) invalid(`${path}.${key}`, 'is unknown');
  return result;
}

function version(value: unknown, path: string): void {
  if (value !== 1) invalid(path, 'must be the number 1');
}

function days(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 90) invalid(path, 'must be an integer from 1 to 90');
  return value;
}

const windowKeys = ['RetentionDays', 'MinimumDays', 'MaximumDays'] as const;

function retentionWindow(raw: JsonObject, path: string, defaults?: Window): Window {
  const [RetentionDays, MinimumDays, MaximumDays] = windowKeys.map((key) =>
    Object.hasOwn(raw, key) ? days(raw[key], `${path}.${key}`) : days(defaults?.[key], `${path}.${key}`));
  if (MinimumDays > RetentionDays || RetentionDays > MaximumDays) invalid(path, 'must satisfy MinimumDays <= RetentionDays <= MaximumDays');
  return { RetentionDays, MinimumDays, MaximumDays };
}

export function parseDefaults(text: string): Policy {
  const root = object(parsePolicyJson(text), 'defaults', ['SchemaVersion', 'Classes']);
  version(root.SchemaVersion, 'defaults.SchemaVersion');
  const classes = object(root.Classes, 'defaults.Classes', Object.keys(modes));
  const result = Object.entries(modes).map(([name, Mode]) => {
    const path = `defaults.Classes.${name}`;
    const settings = object(classes[name], path, ['Mode', ...windowKeys]);
    if (settings.Mode !== Mode) invalid(`${path}.Mode`, `must be ${Mode}`);
    return [name, { Mode, ...retentionWindow(settings, path) }];
  });
  return { SchemaVersion: 1, Classes: Object.fromEntries(result) as Classes };
}

export function parseBindings(text: string, policy: Policy): Map<string, Binding> {
  const root = object(parsePolicyJson(text), 'bindings', ['SchemaVersion', 'Repositories']);
  version(root.SchemaVersion, 'bindings.SchemaVersion');
  const bindings = new Map<string, Binding>();
  const ids = new Set<number>();
  for (const [fullName, value] of Object.entries(object(root.Repositories, 'bindings.Repositories'))) {
    const [owner, name, extra] = fullName.split('/');
    if (!owners.some((item) => item === owner) || !/^[\w.-]+$/.test(name ?? '') || name === '.' || name === '..' || extra !== undefined) {
      invalid(fullName, 'must name a repository under a managed owner');
    }
    const raw = object(value, fullName, ['RepositoryId', 'ClassOverrides']);
    if (typeof raw.RepositoryId !== 'number' || !Number.isSafeInteger(raw.RepositoryId) || raw.RepositoryId < 1 || ids.has(raw.RepositoryId)) {
      invalid(fullName, 'must have a unique positive RepositoryId');
    }
    ids.add(raw.RepositoryId);
    const ClassOverrides: ClassOverrides = {};
    for (const [key, override] of Object.entries(object(raw.ClassOverrides, `${fullName}.ClassOverrides`, Object.keys(modes)))) {
      const path = `${fullName}.ClassOverrides.${key}`;
      const name = key as ArtifactClass;
      const fields = object(override, path, windowKeys);
      retentionWindow(fields, path, policy.Classes[name]);
      ClassOverrides[name] = Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, days(value, `${path}.${field}`)]));
    }
    const binding = { RepositoryId: raw.RepositoryId, ClassOverrides };
    policyPayload(policy, fullName, binding);
    bindings.set(fullName, binding);
  }
  return bindings;
}

export function policyPayload(policy: Policy, FullName: string, binding: Binding): string {
  const Classes = Object.fromEntries(Object.entries(policy.Classes).map(([name, settings]) =>
    [name, { ...settings, ...binding.ClassOverrides[name as ArtifactClass] }]));
  const payload = JSON.stringify({ SchemaVersion: policy.SchemaVersion, Classes, Repository: { FullName, Id: binding.RepositoryId } });
  if (Buffer.byteLength(payload) > variableLimit) invalid(FullName, 'exceeds the GitHub variable size limit');
  return payload;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item);
}

export function policyDigest(payload: string): string {
  return createHash('sha256').update(canonicalJson(parsePolicyJson(payload))).digest('hex');
}

export function resolveLocalRetention(payload: string, override?: string): Record<string, number> {
  const root = object(parsePolicyJson(payload), 'managed policy', ['SchemaVersion', 'Classes', 'Repository']);
  const repository = object(root.Repository, 'managed policy.Repository', ['FullName', 'Id']);
  if (typeof repository.FullName !== 'string' || typeof repository.Id !== 'number'
      || !Number.isSafeInteger(repository.Id) || repository.Id < 1) invalid('managed policy.Repository', 'must carry a repository name and ID');
  const { Classes } = parseDefaults(JSON.stringify({ SchemaVersion: root.SchemaVersion, Classes: root.Classes }));
  const local = override === undefined ? { SchemaVersion: 1, Classes: {} } :
    object(parsePolicyJson(override), 'local override', ['SchemaVersion', 'Classes']);
  version(local.SchemaVersion, 'local override.SchemaVersion');
  const byClass = object(local.Classes, 'local override.Classes', Object.keys(modes));
  return Object.fromEntries(Object.entries(Classes).map(([name, settings]) => {
    const path = `local override.Classes.${name}`;
    const fields = Object.hasOwn(byClass, name) ? object(byClass[name], path, ['RetentionDays']) : {};
    const retention = Object.hasOwn(fields, 'RetentionDays') ? days(fields.RetentionDays, `${path}.RetentionDays`) : settings.RetentionDays;
    if (retention < settings.MinimumDays || retention > settings.MaximumDays) invalid(path, 'exceeds the centrally approved retention window');
    return [name, retention];
  }));
}

export function readPolicy(root: string) {
  const defaults = parseDefaults(readFileSync(join(root, 'config', 'artifact-policy.defaults.json'), 'utf8'));
  const bindings = parseBindings(readFileSync(join(root, 'config', 'artifact-policy.repositories.json'), 'utf8'), defaults);
  return { defaults, bindings };
}
