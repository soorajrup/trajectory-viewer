/**
 * @review/analysis: UI-free analysis of Harbor agent trials.
 *
 *   readTrajectory  ATIF v1.x JSON or ATIF v2.0 NDJSON → one TrialModel
 *   indexFailures   where the trial failed
 *   buildStrip      the summary strip, from fixed templates
 *   fileChanges     what files changed, and how sure that is
 *   fileAtStep      a file's content after a step, when it is known
 *   alignTrials     where two trials of the same task diverge
 *   searchTrial     where a string occurs
 */

export { flattenActions } from './model';
export type { ActionKind, ActionModel, FileOp, FileOpKind, StepModel, SubagentModel, TrialModel } from './model';

export { ReadError } from './errors';
export { readTrajectory } from './read';
export type { ReadHints } from './read-v1';

export { BENIGN_COMMANDS, TOOLS_NOT_RECOGNISED_NOTE, UNAVAILABLE_NOTE, indexFailures, isBenignNonZero } from './failures';
export type { FailureIndex, IndexFailuresOptions, Mark, MarkKind, TrialResultLike } from './failures';

export { buildStrip, verdictOf, verifierExcerpt } from './strip';
export type { Strip, StripCase, Verdict } from './strip';

export { fileAtStep, fileChanges } from './files';
export type { ChangeOutcome, Confidence, FileAtStep, FileChange, FileChangeSet, FileSummary } from './files';

export { actionKey, alignTrials } from './align';
export type { ActionRef, Alignment } from './align';

export { searchTrial } from './search';
export type { SearchHit, SearchOptions } from './search';

export { listStatusRules, statusRuleLabel } from './agents/index';
export type { StatusRule } from './agents/index';

export { firstCommandWord, inferShellFileOps } from './shell';

export { artifactPathFor, parseArtifactManifest } from './artifacts';
export type { ArtifactManifestEntry } from './artifacts';
