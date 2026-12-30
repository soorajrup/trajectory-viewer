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
 *   notes           reviewer notes on steps and a verdict per trial: the file format, validation, merging
 *   playbackDelayMs how long to show a step when a trial is played back
 *   failureSignature / groupFailures   triage of a whole job by cause
 */

export { flattenActions } from './model';
export type { ActionKind, ActionModel, FileOp, FileOpKind, StepModel, SubagentModel, TrialModel } from './model';

export { ReadError } from './errors';
export { readTrajectory } from './read';
export type { ReadHints } from './read-v1';

export { BENIGN_COMMANDS, PROBE_COMMANDS, TOOLS_NOT_RECOGNISED_NOTE, UNAVAILABLE_NOTE, indexFailures, isBenignNonZero } from './failures';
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

export { firstCommandWord, inferShellFileOps, mainCommandWord, statusCommandWord } from './shell';

export { artifactPathFor, parseArtifactManifest } from './artifacts';
export type { ArtifactManifestEntry } from './artifacts';

export {
  NOTES_FILE_NAME,
  NOTES_FORMAT,
  NOTES_LIMIT,
  NOTE_LABELS,
  NOTE_TEXT_LIMIT,
  VERDICT_TEXT_LIMIT,
  VERDICT_VALUES,
  buildNotesFile,
  mergeNotes,
  mergeNotesFiles,
  mergeVerdicts,
  notesByStep,
  notesTarget,
  parseNotesFile,
  sameNote,
  sameVerdict,
  validateNotesFile,
} from './notes';
export type { NoteLabel, NotesFile, NotesFileMerge, NotesFileResult, NotesMerge, ReviewNote, ReviewVerdict, VerdictMerge, VerdictValue } from './notes';

export { PLAYBACK_COMPRESSION, PLAYBACK_MAX_MS, PLAYBACK_MIN_MS, PLAYBACK_SPEEDS, PLAYBACK_UNKNOWN_MS, playbackDelayMs } from './playback';
export type { PlaybackSpeed } from './playback';

export { SIGNATURE_BASIS_LABEL, agentModelLabel, failedTestsFromCtrf, failureSignature, groupFailures, triageTotals, trialOutcome } from './triage';
export type { CtrfReading, FailureSignature, OutcomeCall, SignatureBasis, SignatureInput, Tally, TriageGroup, TriageOutcome, TriageState, TriageTotals, TriageTrial } from './triage';

export {
  DEFAULT_LOOP_THRESHOLD,
  DEFAULT_REPEAT_THRESHOLD,
  FLAG_DESCRIPTIONS,
  FLAG_KINDS,
  flagStatus,
  integrityFlags,
  isRewardPath,
  isSolutionPath,
  isTestPath,
} from './integrity';
export type { FlagKind, FlagSeverity, IntegrityFlag, IntegrityOptions, IntegrityReport } from './integrity';

export { QUERY_FIELDS, QUERY_HELP, matchRow, parseQuery, runQuery } from './query';
export type {
  HasWhat,
  MatchResult,
  NumberField,
  NumberOp,
  ParsedQuery,
  QueryError,
  QuerySort,
  QueryTerm,
  SortField,
  TextField,
  Totals,
  TrialRow,
} from './query';

export { DEFAULT_COHORT_LIMIT, DEFAULT_COHORT_SHARE, compareAgainst } from './cohort';
export type { CohortComparison, CohortMember, CohortOptions } from './cohort';

export { resultFromHarbor, verifierDigest } from './inputs';
export type { HarborResultParts } from './inputs';
