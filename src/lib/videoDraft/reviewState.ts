import type { ParsedIngredient } from '@/src/shared/parse/ingredientLine';
import type {
  AmountCandidate,
  CoverageSummary,
  DraftMaterialStatus,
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

/** Full ISO-8601 date-time with a timezone. Date-only and junk strings fail. */
export function parseStrictIso(value: string): number | null {
  if (typeof value !== 'string' || !ISO_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function copyMeta(meta: SourceMeta | undefined): SourceMeta | undefined {
  if (!meta) return undefined;
  return { retrievedAt: meta.retrievedAt, expiresAt: meta.expiresAt };
}

function oneSource(meta: SourceMeta | undefined, nowMs: number): { freshness: Freshness; expiresMs: number | null; expiresAt: string | null } {
  if (!meta) return { freshness: 'unknown', expiresMs: null, expiresAt: null };
  const retrieved = parseStrictIso(meta.retrievedAt);
  const expires = meta.expiresAt == null ? null : parseStrictIso(meta.expiresAt);
  if (retrieved == null || expires == null || expires < retrieved) {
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
  provenance: { video?: SourceMeta; description?: SourceMeta };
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
  | { type: 'acknowledgeRow'; rowId: string };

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

function materialFromDraft(material: ReconcileDraft['materials'][number], index: number): MaterialReviewRow {
  const selected = material.selectedAmountText;
  return {
    id: `m${index}`,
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

function stepFromDraft(step: ReconcileDraft['steps'][number], index: number): StepReviewRow {
  return {
    id: `s${index}`,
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
  return {
    materials: draft.materials.map(materialFromDraft),
    steps: draft.steps.map(stepFromDraft),
    coverage: {
      processed: draft.coverage.processed.map((range) => [range[0], range[1]]),
      failed: draft.coverage.failed.map((range) => [range[0], range[1]]),
      unprocessed: draft.coverage.unprocessed.map((range) => [range[0], range[1]]),
      complete: draft.coverage.complete,
    },
    warnings: [...draft.warnings],
    acknowledgedIncomplete: false,
    provenance: {
      ...(draft.provenance.video ? { video: copyMeta(draft.provenance.video) } : {}),
      ...(draft.provenance.description ? { description: copyMeta(draft.provenance.description) } : {}),
    },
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

export function reviewReducer(state: ReviewState, action: ReviewAction): ReviewState {
  switch (action.type) {
    case 'chooseCandidate':
      return patchMaterial(state, action.rowId, (row) => {
        const candidate = row.candidates[action.candidateIndex];
        if (!candidate) return row;
        return {
          ...row,
          amountText: candidate.amountText,
          chosenSource: candidate.source,
          amountTouched: true,
        };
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
    default:
      return state;
  }
}

/** Re-init from `draft` but keep user edits on rows that still share the same index id. */
export function mergeKeepingEdits(prev: ReviewState, draft: ReconcileDraft): ReviewState {
  const next = initReviewState(draft);
  next.materials = next.materials.map((row) => {
    const old = prev.materials.find((item) => item.id === row.id);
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
  return next;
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

function unresolvedReason(row: MaterialReviewRow): string | null {
  if (row.removed) return null;
  if (isCardOnly(row) && !row.amountTouched) return 'from_summary_card';
  if (row.status === 'alias_candidate' && !row.acknowledged) return 'alias_candidate';
  if (row.status === 'quantity_conflict' && !row.amountTouched && !row.acknowledged) return 'quantity_conflict';
  if (row.status === 'quantity_missing' && !row.amountTouched && !row.acknowledged) return 'quantity_missing';
  if (row.flags.includes('from_summary_card') && !row.amountTouched && !row.acknowledged) {
    return 'from_summary_card';
  }
  return null;
}

export function canConfirm(state: ReviewState, nowMs: number): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!state.coverage.complete && !state.acknowledgedIncomplete) reasons.push('coverage_incomplete');
  for (const row of state.materials) {
    const reason = unresolvedReason(row);
    if (reason) reasons.push(`${reason}:${row.id}`);
  }
  const fresh = sourceFreshness(state.provenance, nowMs);
  const activeMaterials = state.materials.filter((row) => !row.removed);
  const activeSteps = state.steps.filter((row) => !row.removed);
  const videoContent =
    activeSteps.length > 0 || activeMaterials.some(materialUsesVideo);
  const descriptionContent = activeMaterials.some(materialUsesDescription);
  if (videoContent && fresh.video !== 'fresh') reasons.push('video_source_expired_or_unknown');
  if (descriptionContent && fresh.description !== 'fresh') reasons.push('description_source_expired_or_unknown');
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

function visibleAmount(row: MaterialReviewRow): string {
  const parts: string[] = [];
  if (row.group) parts.push(`【${row.group}】`);
  if (row.amountText) parts.push(row.amountText);
  const line = parts.join('');
  return line || row.name;
}

export function toRecipeDraftInput(state: ReviewState, nowMs: number): RecipeDraftInput {
  const gate = canConfirm(state, nowMs);
  if (!gate.ok) {
    throw new Error(`confirm_blocked:${gate.reasons.join(',')}`);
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
