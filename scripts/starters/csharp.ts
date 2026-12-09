// Writes the C# starter files: a .NET 10 console app and an xUnit v3 test project in one solution.

import { writeProjectFile } from '../lib/files.ts';
import type { Log } from '../lib/log.ts';
import { nugetUser, publishWorkflowFile } from '../lib/publishing.ts';
import type { StarterOptions } from './index.ts';
import { dotnetNamespace } from './names.ts';
import { nugetVersion } from './versions.ts';

export function csharpStarter(log: Log, projectPath: string, projectName: string, options: StarterOptions = {}): void {
  const write = (relativePath: string, content: string) => writeProjectFile(projectPath, relativePath, content, { force: true });
  log.step('Setting up C# starter files');

  const namespace = dotnetNamespace(projectName);
  write(`${projectName}.slnx`, `<Solution>
  <Folder Name="/src/">
    <Project Path="src/${projectName}.csproj" />
  </Folder>
  <Folder Name="/tests/">
    <Project Path="tests/${projectName}.Tests.csproj" />
  </Folder>
</Solution>`);

  write('Directory.Build.props', `<Project>
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>enable</ImplicitUsings>
    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>
    <AnalysisLevel>latest-recommended</AnalysisLevel>
    <EnforceCodeStyleInBuild>true</EnforceCodeStyleInBuild>
  </PropertyGroup>
</Project>`);

  // dotnet test runs the tests on Microsoft.Testing.Platform, which xUnit v3 uses.
  write('global.json', JSON.stringify({ test: { runner: 'Microsoft.Testing.Platform' } }, null, 2));

  write('.editorconfig', `root = true

[*]
charset = utf-8
end_of_line = lf
insert_final_newline = true
trim_trailing_whitespace = true

[*.cs]
indent_style = space
indent_size = 4

[*.{csproj,props,slnx,xml,json}]
indent_style = space
indent_size = 2`);

  write(`src/${projectName}.csproj`, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <RootNamespace>${namespace}</RootNamespace>
  </PropertyGroup>
</Project>`);

  write('src/Greeting.cs', `namespace ${namespace};

public static class Greeting
{
    public static string For(string name) => $"Welcome to {name}";
}`);

  write('src/Program.cs', `using ${namespace};

Console.WriteLine(Greeting.For("${projectName}"));`);

  write(`tests/${projectName}.Tests.csproj`, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <RootNamespace>${namespace}.Tests</RootNamespace>
    <IsPackable>false</IsPackable>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="xunit.v3" Version="${nugetVersion()('xunit.v3')}" />
    <Using Include="Xunit" />
  </ItemGroup>
  <ItemGroup>
    <ProjectReference Include="../src/${projectName}.csproj" />
  </ItemGroup>
</Project>`);

  write('tests/GreetingTests.cs', `namespace ${namespace}.Tests;

public class GreetingTests
{
    [Fact]
    public void WelcomesTheNamedProject()
    {
        Assert.Equal("Welcome to Example.Project", Greeting.For("Example.Project"));
    }
}`);

  write(`.github/workflows/${publishWorkflowFile}`, dotnetWorkflow(options.publish ?? false));

  log.success('C# starter files written');
}

// The caller of the shared .NET workflow: build, test and coverage on every push and pull
// request, and a v* tag packs and publishes. With publish the packages go to nuget.org
// through trusted publishing, from the release environment new-repository.ts --publish
// creates; otherwise to GitHub Packages. A nuget.org policy names this file, dotnet.yml.
export function dotnetWorkflow(publish: boolean): string {
  const nuget = publish
    ? `# Packages go to nuget.org through trusted publishing (no API key). The publish job runs in
# the release environment, which deploys from main and v* tags only. nuget.org needs one
# policy for this repository: workflow file dotnet.yml (this file; the policy names the
# caller, not the shared workflow), environment release.`
    : `# Packages go to GitHub Packages. For nuget.org through trusted publishing (no API key),
# uncomment the three nuget.org lines below, create the release environment (deployable from
# main and v* tags) and add a nuget.org policy for this repository: workflow file dotnet.yml
# (this file; the policy names the caller, not the shared workflow), environment release.`;
  const comment = publish ? '' : '# ';
  return `# .NET from the shared library: build, test and coverage on every push and pull request;
# a v* tag packs and publishes. Inputs: https://github.com/The-Running-Dev/GitHub-ActionTemplates/blob/main/docs/dotnet.md
#
${nuget}
name: .NET

on:
  push:
    branches: [main]
    tags: ['v*']
  pull_request:

permissions: {}

jobs:
  dotnet:
    permissions:
      contents: write
      packages: write
      id-token: write
    uses: The-Running-Dev/GitHub-ActionTemplates/.github/workflows/dotnet.yml@v2
    with:
      coverage: true
      pack: true
      ${comment}nuget-source: nuget.org
      ${comment}nuget-user: ${nugetUser}
      ${comment}environment: release`;
}
