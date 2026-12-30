/** Caller-supplied observation from one video clip. Times are absolute seconds. */
export type VideoObservation = {
  kind: 'material' | 'step';
  name?: string;
  amountText: string | null;
  group: string | null;
  text?: string;
  absSec: number | null;
  evidence: 'audio' | 'onscreen' | 'both';
  clipId: string;
  /** Source clip window on the absolute timeline. Both ends are required for overlap dedup. */
  clipStartSec?: number;
  clipEndSec?: number;
  provenance: 'in_process' | 'summary_card';
};

export type TimeRange = [startSec: number, endSec: number];

/**
 * Processed ranges and failed/cancelled ranges. Duration is null when unknown.
 * This module has no recency, so a failed range is never treated as superseded by a later success.
 * The caller must drop resolved historical failures before calling.
 */
export type Coverage = {
  processed: TimeRange[];
  failed: TimeRange[];
  durationSec: number | null;
};

export type DescriptionLine = {
  name: string;
  amountText: string | null;
  group: string | null;
};

export type StepSource = {
  clipId: string;
  absSec: number | null;
  provenance: 'in_process' | 'summary_card';
};

/**
 * Provenance timestamps. Checking expiry against the current time and purging
 * stale sources is the caller's responsibility. Reconcile never extends expiry.
 */
export type SourceMeta = {
  retrievedAt: string;
  expiresAt: string | null;
};

export type AmountCandidate = {
  amountText: string | null;
  source: 'video' | 'description';
  absSec?: number | null;
  evidence?: VideoObservation['evidence'];
  provenance?: VideoObservation['provenance'];
  /**
   * Video observations folded into this chip. Absent for a single observation
   * and for description lines, which have no clip.
   */
  sources?: StepSource[];
};

export type DraftMaterialStatus =
  | 'matched'
  | 'video_only'
  | 'description_only'
  | 'quantity_conflict'
  | 'quantity_missing'
  | 'alias_candidate';

export type DraftMaterial = {
  name: string;
  group: string | null;
  candidates: AmountCandidate[];
  /** In-process amount only, when every non-null source agrees. Summary cards are never selected. */
  selectedAmountText: string | null;
  status: DraftMaterialStatus;
  aliasOf?: string[];
  flags: string[];
};

export type DraftStep = {
  text: string;
  absSec: number | null;
  /** On-screen / spoken time is always approximate. */
  timeLabel: '目安';
  clipId: string;
  provenance: 'in_process' | 'summary_card';
  /** Every observation kept for this step, including summary-card rows. */
  sources: StepSource[];
  flags: string[];
};

export type CoverageSummary = {
  processed: TimeRange[];
  failed: TimeRange[];
  unprocessed: TimeRange[];
  complete: boolean;
};

/**
 * One reconcile result. Checking expiry against the current time and purging
 * stale sources is the caller's responsibility. Reconcile never extends expiry.
 */
export type ReconcileDraft = {
  materials: DraftMaterial[];
  steps: DraftStep[];
  coverage: CoverageSummary;
  warnings: string[];
  provenance: { video?: SourceMeta; description?: SourceMeta };
};

export type ReconcileLimits = {
  maxObservations?: number;
  maxLines?: number;
  /** Replace the default pair list. Compared after NFKC. Entries that are not two non-empty strings are skipped. */
  aliasPairs?: readonly (readonly [string, string])[];
  /**
   * How far a step timestamp may sit outside a clip overlap and still be the same moment.
   * Material amounts do not use this. Not the timestamp upper bound.
   */
  dedupSec?: number;
  /** How far past durationSec an absSec may sit. Independent of dedupSec. */
  timeToleranceSec?: number;
};

export type ReconcileInput = {
  video?: { observations: VideoObservation[]; coverage: Coverage; meta: SourceMeta };
  description?: { lines: DescriptionLine[]; meta: SourceMeta };
  limits?: ReconcileLimits;
};
