// What a repository created with --publish needs outside GitHub: the nuget.org trusted
// publishing policy, which nuget.org offers no API for.

// The account that owns every managed repository (var.owner in variables.tf; TF_VAR_owner
// overrides it), and the nuget.org profile its packages are published under.
export const defaultOwner = 'The-Running-Dev';
export const nugetUser = 'therunningdev';
// The caller workflow the C# starter writes; a nuget.org policy names this file.
export const publishWorkflowFile = 'dotnet.yml';

// nuget.org trusted publishing policies have no API, so the one to add is printed.
export function nugetPolicyLines(name: string, owner = defaultOwner): string[] {
  return [
    `Add a nuget.org trusted publishing policy (https://www.nuget.org/account/trustedpublishing), as ${nugetUser}:`,
    `  Repository owner: ${owner}`,
    `  Repository:       ${name}`,
    `  Workflow file:    ${publishWorkflowFile}`,
    `  Environment:      release`,
  ];
}
