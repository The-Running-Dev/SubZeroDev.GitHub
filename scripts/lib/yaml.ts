// Writes repositories/<owner>/<name>.yaml by hand: every string is single-quoted, so no YAML
// library is needed and no value can turn into another YAML type. readDefinitionProtection
// reads back the two blocks the check compares, in the shape these writers produce.

export interface RepositoryDefinition {
  description: string;
  visibility: 'public' | 'private';
  topics: string[];
  // "context" or "context@integration_id".
  requiredChecks: string[];
  // The repository is pushed from a local folder, so GitHub must not create a first commit.
  pushedFromPath: boolean;
  // Create the release environment a publishing workflow deploys from.
  publish?: boolean;
}

export function yamlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function repositoryYaml(definition: RepositoryDefinition): string {
  const lines = [`description: ${yamlString(definition.description)}`, `visibility: ${definition.visibility}`];
  if (definition.topics.length) {
    lines.push('topics:', ...definition.topics.map((topic) => `  - ${yamlString(topic.toLowerCase())}`));
  }
  if (definition.requiredChecks.length) {
    lines.push('required_checks:');
    for (const check of definition.requiredChecks) {
      const at = check.indexOf('@');
      const context = at < 0 ? check : check.slice(0, at);
      const integrationId = at < 0 ? '' : check.slice(at + 1);
      lines.push(`  - context: ${yamlString(context)}`);
      if (integrationId) {
        if (!/^\s*[+-]?\d+\s*$/.test(integrationId)) throw new Error(`--required-check '${check}' has an integration id that is not a number.`);
        lines.push(`    integration_id: ${Number.parseInt(integrationId, 10)}`);
      }
    }
  }
  if (definition.pushedFromPath) lines.push('auto_init: false');
  if (definition.publish) lines.push('publish: true');
  return `${lines.join('\n')}\n`;
}

export interface AdoptionDefinition {
  description: string;
  homepage_url: string | null;
  visibility: 'public' | 'private';
  topics: string[];
  required_checks: Array<{ context: string; integration_id?: number }>;
  protection: { strict_required_checks?: boolean; required_approving_review_count?: number; allowed_merge_methods?: string[] };
}

// The definition adopt:prepare writes: GitHub's current values, so the import plans no
// change to them; auto_init false, because the repository already exists.
export function adoptionYaml(definition: AdoptionDefinition): string {
  const lines = [`description: ${yamlString(definition.description)}`];
  if (definition.homepage_url) lines.push(`homepage_url: ${yamlString(definition.homepage_url)}`);
  lines.push(`visibility: ${definition.visibility}`);
  if (definition.topics.length) lines.push('topics:', ...definition.topics.map((topic) => `  - ${yamlString(topic)}`));
  lines.push('auto_init: false');
  if (definition.required_checks.length) {
    lines.push('required_checks:');
    for (const check of definition.required_checks) {
      lines.push(`  - context: ${yamlString(check.context)}`);
      if (check.integration_id !== undefined) lines.push(`    integration_id: ${check.integration_id}`);
    }
  }
  const { strict_required_checks: strict, required_approving_review_count: reviews, allowed_merge_methods: methods } = definition.protection;
  if (strict !== undefined || reviews !== undefined || methods) {
    lines.push('protection:');
    if (strict !== undefined) lines.push(`  strict_required_checks: ${strict}`);
    if (reviews !== undefined) lines.push(`  required_approving_review_count: ${reviews}`);
    if (methods) lines.push('  allowed_merge_methods:', ...methods.map((method) => `    - ${yamlString(method)}`));
  }
  return `${lines.join('\n')}\n`;
}

function scalar(text: string): string {
  const value = text.trim();
  if (value.startsWith("'") && value.endsWith("'") && value.length > 1) return value.slice(1, -1).replace(/''/g, "'");
  if (value.startsWith('"') && value.endsWith('"') && value.length > 1) return JSON.parse(value) as string;
  return value;
}

export type DefinitionProtection = Pick<AdoptionDefinition, 'required_checks' | 'protection'>;

// The required_checks and protection blocks of a definition; a top-level key ends a block.
export function readDefinitionProtection(text: string): DefinitionProtection {
  const result: DefinitionProtection = { required_checks: [], protection: {} };
  let block = '';
  let list = '';
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const top = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (top) {
      block = top[1];
      list = '';
      continue;
    }
    if (block === 'required_checks') {
      const item = /^\s*(-\s+)?(context|integration_id):\s*(.*)$/.exec(line);
      if (!item) continue;
      if (item[2] === 'context') result.required_checks.push({ context: scalar(item[3]) });
      else result.required_checks.at(-1)!.integration_id = Number(scalar(item[3]));
    }
    if (block === 'protection') {
      const entry = /^ {2}([a-z_]+):\s*(.*)$/.exec(line);
      const item = /^\s+-\s+(.*)$/.exec(line);
      if (entry) {
        list = entry[1];
        const value = scalar(entry[2]);
        if (list === 'strict_required_checks') result.protection.strict_required_checks = value === 'true';
        if (list === 'required_approving_review_count') result.protection.required_approving_review_count = Number(value);
        if (list === 'allowed_merge_methods') result.protection.allowed_merge_methods = [];
      } else if (item && list === 'allowed_merge_methods') {
        result.protection.allowed_merge_methods!.push(scalar(item[1]));
      }
    }
  }
  return result;
}
