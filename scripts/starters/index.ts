import type { Owner } from '../lib/owners.ts';
import type { Log } from '../lib/log.ts';
import type { Language } from '../lib/project.ts';
import type { Visibility } from '../lib/repository-files.ts';
import { csharpStarter } from './csharp.ts';
import { goStarter } from './go.ts';
import { javaStarter } from './java.ts';
import { nodeStarter } from './node.ts';
import { rustStarter } from './rust.ts';

export interface StarterOptions {
  // The project publishes from its release environment (new-project.ts --publish).
  publish?: boolean;
  // Decides the licence a manifest names; public when left out.
  visibility?: Visibility;
  // The owner the repository is created under, which a published package names.
  owner?: Owner;
}

export type Starter = (log: Log, projectPath: string, projectName: string, options?: StarterOptions) => void;

// Every language has a starter; a language without one is not accepted.
export const starters: Record<Language, Starter> = {
  node: nodeStarter,
  csharp: csharpStarter,
  rust: rustStarter,
  java: javaStarter,
  go: goStarter,
};
