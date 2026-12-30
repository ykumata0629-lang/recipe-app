import type { ParsedIngredient } from '@/src/shared/parse/ingredientLine';
import type {
  AmountCandidate,
  CoverageSummary,
  DraftMaterial,
  DraftMaterialStatus,
  DraftStep,
  ReconcileDraft,
  SourceMeta,
  StepSource,
} from '@/src/shared/reconcile/types';

/**
 * Ingredient shape the edit screen already consumes (`ParsedIngredient` via
 * `ExtractedDraft` → `toIngRows`). There is no group column on
 * `ParsedIngredient` or `IngredientInput`. A group is prefixed into `note` and
 * `raw` as `【group】`. When quantity is null, `app/recipe/edit.tsx` copies
 * `raw` into the visible note, so the prefix stays visible. Amounts stay raw
 * text; quantity is always null here (never coerced to 0).
 */
export type RecipeDraftInput = {
  ingredients: ParsedIngredient[];
  steps: { text: string }[];
};

export type Freshness = 'fresh' | 'expired' | 'unknown';

export type SourceFreshnessReport = {
  video: Freshness;
  description: Freshness;
  earliestExpiresAt: string | null;
};

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Full ISO-8601 date-time with a timezone. Date-only and junk strings fail.
 * The calendar fields are checked by a UTC round-trip so impossible days
 * (2026-02-29, 2026-02-30) and out-of-range clock fields are rejected.
 */
export function parseStrictIso(value: string): number | null {
  if (typeof value !== 'string') return null;
  const match = ISO_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] == null ? 0 : Number(match[6]);
  const fraction = match[7] == null ? 0 : Number(match[7].padEnd(3, '0'));
  const zone = match[8]!;
  if (month < 1 || month > 12) return null;
  if (hour >= 24 || minute >= 60 || second >= 60) return null;
  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const sign = zone.startsWith('-') ? -1 : 1;
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute >= 60) return null;
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }
  const civil = Date.UTC(year, month - 1, day, hour, minute, second, fraction);
  const check = new Date(civil);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second ||
    check.getUTCMilliseconds() !== fraction
  ) {
    return null;
  }
  const ms = civil - offsetMinutes * 60_000;
  return Number.isFinite(ms) ? ms : null;
}

function copyMeta(meta: SourceMeta | undefined): SourceMeta | undefined {
  if (!meta) return undefined;
  return { retrievedAt: meta.retrievedAt, expiresAt: meta.expiresAt };
}

function oneSource(meta: SourceMeta | undefined, nowMs: number): { freshness: Freshness; expiresMs: number | null; expiresAt: string | null } {
  if (!meta) return { freshness: 'unknown', expiresMs: null, expiresAt: null };
  const retrieved = parseStrictIso(meta.retrievedAt);
  if (retrieved == null) return { freshness: 'unknown', expiresMs: null, expiresAt: null };
  // Policy B: a saved Gemini video has no retention clock. null means it does not expire.
  if (meta.expiresAt == null) {
    return { freshness: 'fresh', expiresMs: null, expiresAt: null };
  }
  const expires = parseStrictIso(meta.expiresAt);
  if (expires == null || expires < retrieved) {
    return { freshness: 'unknown', expiresMs: null, expiresAt: null };
  }
  return {
    freshness: nowMs < expires ? 'fresh' : 'expired',
    expiresMs: expires,
    expiresAt: meta.expiresAt,
  };
}

export function sourceFreshness(
  provenance: ReconcileDraft['provenance'],
  nowMs: number,
): SourceFreshnessReport {
  const video = oneSource(provenance.video, nowMs);
  const description = oneSource(provenance.description, nowMs);
  let earliestExpiresAt: string | null = null;
  let earliestMs: number | null = null;
  for (const side of [video, description]) {
    if (side.expiresMs == null || side.expiresAt == null) continue;
    if (earliestMs == null || side.expiresMs < earliestMs) {
      earliestMs = side.expiresMs;
      earliestExpiresAt = side.expiresAt;
    }
  }
  return { video: video.freshness, description: description.freshness, earliestExpiresAt };
}

export type MaterialReviewRow = {
  id: string;
  removed: boolean;
  name: string;
  group: string | null;
  amountText: string | null;
  /** Set when the user picks a candidate or when reconcile already selected an in-process amount. */
  chosenSource: 'video' | 'description' | 'user' | null;
  /** True after chooseCandidate or editAmount. Preselected reconcile amounts do not count. */
  amountTouched: boolean;
  acknowledged: boolean;
  candidates: AmountCandidate[];
  status: DraftMaterialStatus;
  aliasOf?: string[];
  flags: string[];
  warnings: string[];
};

export type StepReviewRow = {
  id: string;
  removed: boolean;
  text: string;
  absSec: number | null;
  /** On-screen / spoken time is always approximate. */
  label: '目安';
  clipId: string;
  provenance: 'in_process' | 'summary_card';
  sources: StepSource[];
  flags: string[];
  warnings: string[];
};

export type ReviewState = {
  materials: MaterialReviewRow[];
  steps: StepReviewRow[];
  coverage: CoverageSummary;
  warnings: string[];
  acknowledgedIncomplete: boolean;
  /**
   * Exact warning list the user acknowledged. Null until
   * `acknowledgeDraftWarnings`. A later change to `warnings` makes this stale.
   */
  acknowledgedDraftWarnings: string[] | null;
  provenance: { video?: SourceMeta; description?: SourceMeta };
  /** Fingerprint of the draft this state was built from. */
  draftFingerprint: string;
};

export type ReviewAction =
  | { type: 'chooseCandidate'; rowId: string; candidateIndex: number }
  | { type: 'editName'; rowId: string; name: string }
  | { type: 'editGroup'; rowId: string; group: string }
  | { type: 'editAmount'; rowId: string; amountText: string }
  | { type: 'editStep'; rowId: string; text: string }
  | { type: 'removeRow'; rowId: string }
  | { type: 'restore'; rowId: string }
  | { type: 'acknowledgeIncomplete' }
  | { type: 'acknowledgeRow'; rowId: string }
  | { type: 'acknowledgeQuantityMissing' }
  | { type: 'acknowledgeDraftWarnings' }
  | { type: 'applySummaryCardAmounts' }
  | { type: 'syncDraft'; draft: ReconcileDraft };

/** Draft warnings that are informational and do not block confirm. */
const OPTIONAL_DRAFT_WARNINGS = new Set([
  'video_absent',
  'description_absent',
  'video_incomplete',
  'invalid_option',
  'quantity_conflicts',
  'aliases_present',
]);

/** Known draft warnings that always require an explicit acknowledgement. */
const ACK_DRAFT_WARNINGS = new Set([
  'input_truncated',
  'invalid_observation',
  'invalid_coverage',
  'invalid_meta',
  'expiry_before_retrieved',
]);

/** True for the integrity warnings above and for any code this build does not know. */
export function draftWarningNeedsAck(code: string): boolean {
  if (ACK_DRAFT_WARNINGS.has(code)) return true;
  if (OPTIONAL_DRAFT_WARNINGS.has(code)) return false;
  return true;
}

export function isDraftWarningsAcknowledged(state: ReviewState): boolean {
  const acked = state.acknowledgedDraftWarnings;
  if (!acked || acked.length !== state.warnings.length) return false;
  return acked.every((code, index) => code === state.warnings[index]);
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

/** Identity of one material or step, covering every source field. */
export function rowFingerprint(row: DraftMaterial | DraftStep): string {
  if ('candidates' in row) {
    return stableStringify({
      kind: 'material',
      name: row.name,
      group: row.group,
      selectedAmountText: row.selectedAmountText,
      status: row.status,
      aliasOf: row.aliasOf ?? null,
      flags: row.flags,
      candidates: row.candidates.map((candidate) => ({
        amountText: candidate.amountText,
        source: candidate.source,
        absSec: candidate.absSec ?? null,
        evidence: candidate.evidence ?? null,
        provenance: candidate.provenance ?? null,
      })),
    });
  }
  return stableStringify({
    kind: 'step',
    text: row.text,
    absSec: row.absSec,
    timeLabel: row.timeLabel,
    clipId: row.clipId,
    provenance: row.provenance,
    sources: row.sources.map((source) => ({
      clipId: source.clipId,
      absSec: source.absSec,
      provenance: source.provenance,
    })),
    flags: row.flags,
  });
}

/** Deterministic fingerprint of the whole reconcile draft. */
export function draftFingerprint(draft: ReconcileDraft): string {
  return stableStringify({
    materials: draft.materials,
    steps: draft.steps,
    coverage: draft.coverage,
    warnings: draft.warnings,
    provenance: draft.provenance,
  });
}

function identityIds(fingerprints: string[]): string[] {
  const seen = new Map<string, number>();
  return fingerprints.map((fingerprint) => {
    const occurrence = seen.get(fingerprint) ?? 0;
    seen.set(fingerprint, occurrence + 1);
    return `${occurrence}\u001f${fingerprint}`;
  });
}

function emptyToNull(value: string): string | null {
  return value.trim() === '' ? null : value;
}

function rowWarnings(status: DraftMaterialStatus, flags: string[]): string[] {
  const warnings: string[] = [];
  if (
    status === 'quantity_conflict' ||
    status === 'alias_candidate' ||
    status === 'quantity_missing'
  ) {
    warnings.push(status);
  }
  for (const flag of flags) warnings.push(flag);
  return warnings;
}

function isCardOnly(row: MaterialReviewRow): boolean {
  if (row.candidates.length === 0) return false;
  return row.candidates.every((candidate) => candidate.provenance === 'summary_card');
}

function materialFromDraft(material: ReconcileDraft['materials'][number], id: string): MaterialReviewRow {
  const selected = material.selectedAmountText;
  return {
    id,
    removed: false,
    name: material.name,
    group: material.group,
    amountText: selected,
    chosenSource: selected != null ? 'video' : null,
    amountTouched: false,
    acknowledged: false,
    candidates: material.candidates.map((candidate) => ({ ...candidate })),
    status: material.status,
    ...(material.aliasOf ? { aliasOf: [...material.aliasOf] } : {}),
    flags: [...material.flags],
    warnings: rowWarnings(material.status, material.flags),
  };
}

function stepFromDraft(step: ReconcileDraft['steps'][number], id: string): StepReviewRow {
  return {
    id,
    removed: false,
    text: step.text,
    absSec: step.absSec,
    label: '目安',
    clipId: step.clipId,
    provenance: step.provenance,
    sources: step.sources.map((source) => ({ ...source })),
    flags: [...step.flags],
    warnings: [...step.flags],
  };
}

export function initReviewState(draft: ReconcileDraft): ReviewState {
  const materialIds = identityIds(draft.materials.map((material) => rowFingerprint(material)));
  const stepIds = identityIds(draft.steps.map((step) => rowFingerprint(step)));
  return {
    materials: draft.materials.map((material, index) => materialFromDraft(material, materialIds[index]!)),
    steps: draft.steps.map((step, index) => stepFromDraft(step, stepIds[index]!)),
    coverage: {
      processed: draft.coverage.processed.map((range) => [range[0], range[1]]),
      failed: draft.coverage.failed.map((range) => [range[0], range[1]]),
      unprocessed: draft.coverage.unprocessed.map((range) => [range[0], range[1]]),
      complete: draft.coverage.complete,
    },
    warnings: [...draft.warnings],
    acknowledgedIncomplete: false,
    acknowledgedDraftWarnings: null,
    provenance: {
      ...(draft.provenance.video ? { video: copyMeta(draft.provenance.video) } : {}),
      ...(draft.provenance.description ? { description: copyMeta(draft.provenance.description) } : {}),
    },
    draftFingerprint: draftFingerprint(draft),
  };
}

function patchMaterial(
  state: ReviewState,
  rowId: string,
  patch: (row: MaterialReviewRow) => MaterialReviewRow,
): ReviewState {
  let changed = false;
  const materials = state.materials.map((row) => {
    if (row.id !== rowId) return row;
    changed = true;
    return patch(row);
  });
  return changed ? { ...state, materials } : state;
}

/** Same field update as choosing that candidate. Copies the candidate amount only. */
function withChosenCandidate(row: MaterialReviewRow, candidate: AmountCandidate): MaterialReviewRow {
  return {
    ...row,
    amountText: candidate.amountText,
    chosenSource: candidate.source,
    amountTouched: true,
  };
}

export function reviewReducer(state: ReviewState, action: ReviewAction): ReviewState {
  switch (action.type) {
    case 'chooseCandidate':
      return patchMaterial(state, action.rowId, (row) => {
        const candidate = row.candidates[action.candidateIndex];
        if (!candidate) return row;
        return withChosenCandidate(row, candidate);
      });
    case 'editName':
      return patchMaterial(state, action.rowId, (row) => ({ ...row, name: action.name }));
    case 'editGroup':
      return patchMaterial(state, action.rowId, (row) => ({
        ...row,
        group: emptyToNull(action.group),
      }));
    case 'editAmount':
      return patchMaterial(state, action.rowId, (row) => ({
        ...row,
        amountText: emptyToNull(action.amountText),
        chosenSource: 'user',
        amountTouched: true,
      }));
    case 'editStep':
      return {
        ...state,
        steps: state.steps.map((row) => (row.id === action.rowId ? { ...row, text: action.text } : row)),
      };
    case 'removeRow': {
      const materials = state.materials.map((row) =>
        row.id === action.rowId ? { ...row, removed: true } : row,
      );
      const steps = state.steps.map((row) => (row.id === action.rowId ? { ...row, removed: true } : row));
      return { ...state, materials, steps };
    }
    case 'restore': {
      const materials = state.materials.map((row) =>
        row.id === action.rowId ? { ...row, removed: false } : row,
      );
      const steps = state.steps.map((row) => (row.id === action.rowId ? { ...row, removed: false } : row));
      return { ...state, materials, steps };
    }
    case 'acknowledgeIncomplete':
      return { ...state, acknowledgedIncomplete: true };
    case 'acknowledgeRow':
      return patchMaterial(state, action.rowId, (row) => ({ ...row, acknowledged: true }));
    case 'acknowledgeQuantityMissing':
      return acknowledgeQuantityMissing(state);
    case 'acknowledgeDraftWarnings':
      return { ...state, acknowledgedDraftWarnings: [...state.warnings] };
    case 'applySummaryCardAmounts':
      return applySummaryCardAmounts(state);
    case 'syncDraft':
      if (state.draftFingerprint === draftFingerprint(action.draft)) return state;
      return mergeKeepingEdits(state, action.draft);
    default:
      return state;
  }
}

/**
 * Re-init from `draft`. User edits and acks carry over only when the row
 * fingerprint (plus occurrence among exact duplicates) is unchanged.
 * Changed or new rows start fresh: no ack and no chosen amount.
 */
export function mergeKeepingEdits(prev: ReviewState, draft: ReconcileDraft): ReviewState {
  const next = initReviewState(draft);
  const prevById = new Map(prev.materials.map((row) => [row.id, row]));
  next.materials = next.materials.map((row) => {
    const old = prevById.get(row.id);
    if (!old) return row;
    return {
      ...row,
      name: old.name,
      group: old.group,
      amountText: old.amountText,
      chosenSource: old.chosenSource,
      amountTouched: old.amountTouched,
      acknowledged: old.acknowledged,
      removed: old.removed,
    };
  });
  next.steps = next.steps.map((row) => {
    const old = prev.steps.find((item) => item.id === row.id);
    if (!old) return row;
    return { ...row, text: old.text, removed: old.removed };
  });
  next.acknowledgedIncomplete = prev.acknowledgedIncomplete && !next.coverage.complete;
  const sameWarnings =
    prev.warnings.length === next.warnings.length &&
    prev.warnings.every((code, index) => code === next.warnings[index]);
  next.acknowledgedDraftWarnings =
    sameWarnings && prev.acknowledgedDraftWarnings
      ? [...prev.acknowledgedDraftWarnings]
      : null;
  return next;
}

/** description_only row whose only non-empty description amount must not be dropped. */
function singleDescriptionAmount(row: MaterialReviewRow): boolean {
  if (row.status !== 'description_only') return false;
  const amounts = new Set<string>();
  for (const candidate of row.candidates) {
    if (candidate.source !== 'description') continue;
    if (candidate.amountText == null || candidate.amountText.trim() === '') continue;
    amounts.add(candidate.amountText);
  }
  return amounts.size === 1;
}

/** User still has to pick 概要欄 or acknowledge an unknown amount. */
export function descriptionAmountPending(row: MaterialReviewRow): boolean {
  return !row.removed && singleDescriptionAmount(row) && !row.amountTouched && !row.acknowledged;
}

function materialUsesVideo(row: MaterialReviewRow): boolean {
  if (row.chosenSource === 'video') return true;
  if (row.status === 'video_only' || row.status === 'matched' || row.status === 'quantity_conflict') return true;
  return row.candidates.some((candidate) => candidate.source === 'video');
}

function materialUsesDescription(row: MaterialReviewRow): boolean {
  if (row.chosenSource === 'description') return true;
  if (row.status === 'description_only') return true;
  return row.candidates.some((candidate) => candidate.source === 'description');
}

export type RowConfirmReasonCode =
  | 'from_summary_card'
  | 'alias_candidate'
  | 'quantity_conflict'
  | 'quantity_missing'
  | 'description_only';

export type ConfirmReasonCode =
  | RowConfirmReasonCode
  | 'coverage_incomplete'
  | 'draft_warnings'
  | 'video_source_expired_or_unknown'
  | 'description_source_expired_or_unknown';

/** Blocking confirm reason. Row ids may contain colons (stable JSON fingerprints). */
export type ConfirmReason =
  | { code: Exclude<ConfirmReasonCode, RowConfirmReasonCode> }
  | { code: RowConfirmReasonCode; rowId: string };

export function formatConfirmReason(reason: ConfirmReason): string {
  return 'rowId' in reason ? `${reason.code}:${reason.rowId}` : reason.code;
}

function unresolvedReason(row: MaterialReviewRow): RowConfirmReasonCode | null {
  if (row.removed) return null;
  if (isCardOnly(row) && !row.amountTouched) return 'from_summary_card';
  if (row.status === 'alias_candidate' && !row.acknowledged) return 'alias_candidate';
  if (row.status === 'quantity_conflict' && !row.amountTouched && !row.acknowledged) return 'quantity_conflict';
  if (row.status === 'quantity_missing' && !row.amountTouched && !row.acknowledged) return 'quantity_missing';
  if (descriptionAmountPending(row)) return 'description_only';
  if (row.flags.includes('from_summary_card') && !row.amountTouched && !row.acknowledged) {
    return 'from_summary_card';
  }
  return null;
}

/**
 * The summary_card candidate that bulk-apply may copy, or null to skip.
 * Skips any reason other than from_summary_card, zero or several card
 * candidates, and a null card amount that would erase a visible amount.
 */
export function summaryCardAmountToApply(row: MaterialReviewRow): AmountCandidate | null {
  if (unresolvedReason(row) !== 'from_summary_card') return null;
  const cards = row.candidates.filter((candidate) => candidate.provenance === 'summary_card');
  if (cards.length !== 1) return null;
  const only = cards[0]!;
  if (only.amountText == null && row.amountText != null) return null;
  return only;
}

export function applyableSummaryCardCount(state: ReviewState): number {
  return state.materials.reduce((count, row) => count + (summaryCardAmountToApply(row) ? 1 : 0), 0);
}

/** Rows whose only blocker is a missing quantity. Conflicts and other reasons are excluded. */
export function quantityMissingBatchCount(state: ReviewState): number {
  return state.materials.reduce((count, row) => count + (unresolvedReason(row) === 'quantity_missing' ? 1 : 0), 0);
}

/**
 * Acknowledge every unresolved quantity_missing row. Amount text stays as it is.
 * A conflict, alias, summary card, or description-only row is left untouched.
 */
function acknowledgeQuantityMissing(state: ReviewState): ReviewState {
  let changed = false;
  const materials = state.materials.map((row) => {
    if (unresolvedReason(row) !== 'quantity_missing') return row;
    changed = true;
    return { ...row, acknowledged: true };
  });
  return changed ? { ...state, materials } : state;
}

/**
 * Copy the single summary_card candidate onto each unresolved from_summary_card row.
 * Rows with zero or several summary_card candidates are skipped, and so is every other reason.
 * Acknowledging a card-only row still does not resolve it. No eligible row returns the same state.
 */
function applySummaryCardAmounts(state: ReviewState): ReviewState {
  let changed = false;
  const materials = state.materials.map((row) => {
    const only = summaryCardAmountToApply(row);
    if (!only) return row;
    changed = true;
    return withChosenCandidate(row, only);
  });
  return changed ? { ...state, materials } : state;
}

export function canConfirm(state: ReviewState, nowMs: number): { ok: boolean; reasons: ConfirmReason[] } {
  const reasons: ConfirmReason[] = [];
  if (!state.coverage.complete && !state.acknowledgedIncomplete) reasons.push({ code: 'coverage_incomplete' });
  if (state.warnings.some(draftWarningNeedsAck) && !isDraftWarningsAcknowledged(state)) {
    reasons.push({ code: 'draft_warnings' });
  }
  for (const row of state.materials) {
    const code = unresolvedReason(row);
    if (code) reasons.push({ code, rowId: row.id });
  }
  const fresh = sourceFreshness(state.provenance, nowMs);
  const activeMaterials = state.materials.filter((row) => !row.removed);
  const activeSteps = state.steps.filter((row) => !row.removed);
  const videoContent =
    activeSteps.length > 0 || activeMaterials.some(materialUsesVideo);
  const descriptionContent = activeMaterials.some(materialUsesDescription);
  if (videoContent && fresh.video !== 'fresh') reasons.push({ code: 'video_source_expired_or_unknown' });
  if (descriptionContent && fresh.description !== 'fresh') {
    reasons.push({ code: 'description_source_expired_or_unknown' });
  }
  return { ok: reasons.length === 0, reasons };
}

export function provenanceForSave(state: ReviewState): {
  video?: SourceMeta;
  description?: SourceMeta;
  earliestExpiresAt: string | null;
} {
  const report = sourceFreshness(state.provenance, 0);
  return {
    ...(state.provenance.video ? { video: copyMeta(state.provenance.video) } : {}),
    ...(state.provenance.description ? { description: copyMeta(state.provenance.description) } : {}),
    earliestExpiresAt: report.earliestExpiresAt,
  };
}

/**
 * The note the editor shows for this row. A group is prefixed once.
 * Quantity stays out of this string: the editor keeps the number field empty
 * unless the person types one.
 */
export function projectedIngredientNote(row: MaterialReviewRow): string {
  const parts: string[] = [];
  if (row.group) parts.push(`【${row.group}】`);
  if (row.amountText) parts.push(row.amountText);
  const line = parts.join('');
  return line || row.name;
}

function visibleAmount(row: MaterialReviewRow): string {
  return projectedIngredientNote(row);
}

export function toRecipeDraftInput(state: ReviewState, nowMs: number): RecipeDraftInput {
  const gate = canConfirm(state, nowMs);
  if (!gate.ok) {
    throw new Error(`confirm_blocked:${gate.reasons.map(formatConfirmReason).join(',')}`);
  }
  const ingredients: ParsedIngredient[] = [];
  for (const row of state.materials) {
    if (row.removed || row.name.trim() === '') continue;
    const shown = visibleAmount(row);
    ingredients.push({
      name: row.name,
      quantity: null,
      unit: null,
      note: shown,
      raw: shown,
    });
  }
  return {
    ingredients,
    steps: state.steps.filter((row) => !row.removed && row.text.trim() !== '').map((row) => ({ text: row.text })),
  };
}
