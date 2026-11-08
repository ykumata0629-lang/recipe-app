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
  provenance: 'in_process' | 'summary_card';
};

export type TimeRange = [startSec: number, endSec: number];

/** Processed ranges and failed/cancelled ranges. Duration is null when unknown. */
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

/** Copied through as given. Expiry is never recomputed here. */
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
  /** Set only when exactly one distinct non-null amount exists and nothing conflicts. */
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
};

export type CoverageSummary = {
  processed: TimeRange[];
  failed: TimeRange[];
  unprocessed: TimeRange[];
  complete: boolean;
};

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
  /** Replace the default pair list. Compared after NFKC. */
  aliasPairs?: readonly (readonly [string, string])[];
  dedupSec?: number;
};

export type ReconcileInput = {
  video?: { observations: VideoObservation[]; coverage: Coverage; meta: SourceMeta };
  description?: { lines: DescriptionLine[]; meta: SourceMeta };
  limits?: ReconcileLimits;
};
