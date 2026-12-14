// The one error class the adoption scripts throw. The code names the refusal (see
// design/20-contract.md, Error semantics); the message starts with it, so a refusal is one
// line that says what happened and what to do.

export type AdoptionCode =
  | 'NoToken' | 'TokenMismatch' | 'ProviderEnvironment' | 'CanaryFailed' | 'NoAdmin'
  | 'WrongHost' | 'NotPrimaryCheckout' | 'ConflictedCopy' | 'StateRolledBack' | 'RunLocked'
  | 'Excluded' | 'NotFound' | 'PlanForbidden' | 'RateLimited' | 'ApiFailed'
  | 'Managed' | 'DefaultBranchNotMain' | 'ChecksConflict' | 'ReductionNotApproved'
  | 'DefinitionDiffers' | 'TooManyPending' | 'AdoptionPending' | 'NotOnMain' | 'IdentityMismatch'
  | 'BaselineChanged' | 'InitFailed' | 'PlanRefused' | 'PlanStale' | 'ApplyFailed'
  | 'VerifyFailed' | 'ConfirmationRequired' | 'StateLocked' | 'InvalidOption'
  | 'NotListed' | 'NotApproved' | 'TargetNameTaken' | 'VacancyUnproven' | 'TransferRisk'
  | 'TransferRefused' | 'TransferTimeout' | 'TransferLoss' | 'AdoptionDrift' | 'NotCreated';

export class AdoptionError extends Error {
  readonly code: AdoptionCode;

  constructor(code: AdoptionCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'AdoptionError';
    this.code = code;
  }
}

export function fail(code: AdoptionCode, message: string): never {
  throw new AdoptionError(code, message);
}
