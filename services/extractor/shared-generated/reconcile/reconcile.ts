import type {
  AmountCandidate,
  CoverageSummary,
  DescriptionLine,
  DraftMaterial,
  DraftStep,
  ReconcileDraft,
  ReconcileInput,
  SourceMeta,
  TimeRange,
  VideoObservation,
} from './types';

const DEFAULT_ALIAS_PAIRS: readonly (readonly [string, string])[] = [
  ['小麦粉', '薄力粉'],
  ['コンソメ', '「味の素KKコンソメ」固形タイプ'],
];
const MAX_OBS = 2000;
const MAX_LINES = 500;
const DEDUP_SEC = 5;
const TIME_TOL_SEC = 3;
/** Inclusive sane ceilings. Values outside these bounds fall back to the defaults. */
const MAX_OBS_BOUND = 10000;
const MAX_LINES_BOUND = 5000;
const MAX_DEDUP_SEC = 120;
const MAX_TIME_TOL_SEC = 30;
const NAME_MAX = 200;
const EVIDENCE = new Set(['audio', 'onscreen', 'both']);
const PROV = new Set(['in_process', 'summary_card']);
const WARN_ORDER = [
  'video_absent',
  'description_absent',
  'video_incomplete',
  'invalid_observation',
  'invalid_option',
  'invalid_meta',
  'expiry_before_retrieved',
  'invalid_coverage',
  'input_truncated',
  'quantity_conflicts',
  'aliases_present',
] as const;

type Warn = (typeof WARN_ORDER)[number];
type Evidence = VideoObservation['evidence'];
type MatObs = VideoObservation & { name: string };

function nfkc(value: string): string {
  return value.normalize('NFKC');
}

function canonicalName(name: string): string {
  return name.trim();
}

function canonicalGroup(group: string | null): string | null {
  if (group == null) return null;
  return group.trim();
}

/**
 * Same ingredient row. NFKC and surrounding whitespace only.
 * Internal spaces stay, so 玉 ねぎ is not 玉ねぎ. 玉ねぎ and 玉葱 stay apart.
 * A null group stays distinct from an empty group.
 */
function keyOf(name: string, group: string | null): string {
  const groupPart = group == null ? '\u0000' : nfkc(group).trim();
  return `${nfkc(name).trim()}\u0000${groupPart}`;
}

/**
 * Amount identity for chips and conflict checks.
 * NFKC and surrounding whitespace only. Internal spaces stay, so 大さじ 1 is not 大さじ1.
 * Blank text is no amount. こ and 個 are not the same: NFKC does not unify them, and
 * treating 1個 and 1こ as one chip would hide a quantity_conflict the person should choose.
 * This never parses or adds a number.
 */
function amountKey(amount: string | null): string | null {
  if (amount == null) return null;
  const key = nfkc(amount).trim();
  return key.length === 0 ? null : key;
}

/** Explicit allowlist only. Substring, brand-stripping, and length heuristics are not aliases. */
function isAlias(a: string, b: string, pairs: readonly (readonly [string, string])[]): boolean {
  const na = nfkc(a);
  const nb = nfkc(b);
  if (na === nb) return false;
  for (const [x, y] of pairs) {
    const nx = nfkc(x);
    const ny = nfkc(y);
    if (!nx || !ny || nx === ny) continue;
    if ((na === nx && nb === ny) || (na === ny && nb === nx)) return true;
  }
  return false;
}

function parseableInstant(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function copyMeta(value: unknown, warnings: Set<Warn>): SourceMeta | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    warnings.add('invalid_meta');
    return undefined;
  }
  const row = value as Record<string, unknown>;
  const retrievedAt = row.retrievedAt;
  const expiresAt = row.expiresAt;
  if (!parseableInstant(retrievedAt) || !(expiresAt === null || parseableInstant(expiresAt))) {
    warnings.add('invalid_meta');
    return undefined;
  }
  if (expiresAt !== null && Date.parse(expiresAt) < Date.parse(retrievedAt)) {
    warnings.add('expiry_before_retrieved');
  }
  return { retrievedAt, expiresAt };
}

function finiteRange(value: unknown): TimeRange | null | 'zero' {
  if (!Array.isArray(value) || value.length < 2) return null;
  const start = value[0];
  const end = value[1];
  if (typeof start !== 'number' || typeof end !== 'number') return null;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return null;
  if (end === start) return 'zero';
  return [start, end];
}

function mergeRanges(raw: unknown, warnings: Set<Warn> | null, ignoreZero = false): TimeRange[] {
  if (!Array.isArray(raw)) {
    if (raw != null && warnings) warnings.add('invalid_coverage');
    return [];
  }
  const ranges: TimeRange[] = [];
  for (const value of raw) {
    const range = finiteRange(value);
    if (range === 'zero') {
      if (!ignoreZero && warnings) warnings.add('invalid_coverage');
      continue;
    }
    if (!range) {
      if (warnings) warnings.add('invalid_coverage');
    } else ranges.push(range);
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: TimeRange[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (!last || range[0] > last[1]) merged.push([range[0], range[1]]);
    else last[1] = Math.max(last[1], range[1]);
  }
  return merged;
}

function readDuration(value: unknown, warnings: Set<Warn> | null): number | null {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  if (!row) return null;
  if (!('durationSec' in row) || row.durationSec == null) return null;
  const duration = row.durationSec;
  if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) return duration;
  if (warnings) warnings.add('invalid_coverage');
  return null;
}

/** Positive-length overlap with [0, duration). A shared endpoint alone does not count. */
function intersectsWindow(range: TimeRange, duration: number): boolean {
  return range[0] < duration && range[1] > 0;
}

/** union(base) minus union(cut). Both inputs are merged and ordered. */
function subtractRanges(base: TimeRange[], cut: TimeRange[]): TimeRange[] {
  let parts = base;
  for (const [cutStart, cutEnd] of cut) {
    const next: TimeRange[] = [];
    for (const [start, end] of parts) {
      if (cutEnd <= start || cutStart >= end) {
        next.push([start, end]);
        continue;
      }
      if (cutStart > start) next.push([start, cutStart]);
      if (cutEnd < end) next.push([cutEnd, end]);
    }
    parts = next;
  }
  return parts;
}

function summarize(coverage: unknown, warnings: Set<Warn>): CoverageSummary {
  const parsed =
    coverage && typeof coverage === 'object' && !Array.isArray(coverage) ? (coverage as Record<string, unknown>) : null;
  if (!parsed) warnings.add('invalid_coverage');
  const duration = readDuration(coverage, warnings);
  const processed = mergeRanges(parsed ? parsed.processed : null, warnings);
  // Zero-length failures carry no interval. There is no recency, so a failure is not cleared by processed.
  const failed = mergeRanges(parsed ? parsed.failed : null, warnings, true);
  if (duration == null) return { processed, failed, unprocessed: [], complete: false };
  const clipped = mergeRanges(
    processed.map(([start, end]) => [Math.max(0, start), Math.min(duration, end)]),
    null,
  );
  const failedInWindow = failed.filter((range) => intersectsWindow(range, duration));
  const effective = subtractRanges(clipped, failedInWindow);
  const unprocessed: TimeRange[] = [];
  let cursor = 0;
  for (const [start, end] of effective) {
    if (end <= 0 || start >= duration) continue;
    if (start > cursor) unprocessed.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (cursor < duration) unprocessed.push([cursor, duration]);
  const complete = unprocessed.length === 0 && failedInWindow.length === 0;
  return { processed, failed, unprocessed, complete };
}

function badTime(absSec: number | null, duration: number | null, timeToleranceSec: number): boolean {
  if (absSec == null) return false;
  if (typeof absSec !== 'number' || !Number.isFinite(absSec) || absSec < 0) return true;
  if (duration != null && absSec > duration + timeToleranceSec) return true;
  return false;
}

function asObservation(value: unknown, duration: number | null, timeToleranceSec: number): VideoObservation | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.kind !== 'material' && row.kind !== 'step') return null;
  if (typeof row.clipId !== 'string' || row.clipId.length === 0) return null;
  if (typeof row.evidence !== 'string' || !EVIDENCE.has(row.evidence)) return null;
  if (typeof row.provenance !== 'string' || !PROV.has(row.provenance)) return null;
  if (row.amountText != null && typeof row.amountText !== 'string') return null;
  if (row.group != null && typeof row.group !== 'string') return null;
  if (row.absSec != null && (typeof row.absSec !== 'number' || badTime(row.absSec, duration, timeToleranceSec))) return null;
  const name = row.name;
  const text = row.text;
  if (row.kind === 'material') {
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > NAME_MAX) return null;
  } else if (typeof text !== 'string' || text.trim().length === 0) return null;
  const clipStartSec = typeof row.clipStartSec === 'number' && Number.isFinite(row.clipStartSec) ? row.clipStartSec : undefined;
  const clipEndSec = typeof row.clipEndSec === 'number' && Number.isFinite(row.clipEndSec) ? row.clipEndSec : undefined;
  return {
    kind: row.kind,
    name: typeof name === 'string' ? name : undefined,
    amountText: row.amountText == null ? null : row.amountText,
    group: row.group == null ? null : row.group,
    text: typeof text === 'string' ? text : undefined,
    absSec: row.absSec == null ? null : row.absSec,
    evidence: row.evidence as Evidence,
    clipId: row.clipId,
    ...(clipStartSec != null && clipEndSec != null && clipEndSec > clipStartSec ? { clipStartSec, clipEndSec } : {}),
    provenance: row.provenance as VideoObservation['provenance'],
  };
}

function asLine(value: unknown): DescriptionLine | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (typeof row.name !== 'string' || row.name.trim().length === 0 || row.name.length > NAME_MAX) return null;
  if (row.amountText != null && typeof row.amountText !== 'string') return null;
  if (row.group != null && typeof row.group !== 'string') return null;
  return {
    name: row.name,
    amountText: row.amountText == null ? null : row.amountText,
    group: row.group == null ? null : row.group,
  };
}

function mergeEvidence(a: Evidence, b: Evidence): Evidence {
  return a === b ? a : 'both';
}

/**
 * Positive-length overlap of two different clips.
 * The same clipId is a repeated step inside one window, not an overlap duplicate.
 * A missing window is not assumed to overlap. A shared endpoint alone does not count.
 */
function windowsOverlap(a: VideoObservation, b: VideoObservation): { start: number; end: number } | null {
  if (a.clipId === b.clipId) return null;
  const a0 = a.clipStartSec;
  const a1 = a.clipEndSec;
  const b0 = b.clipStartSec;
  const b1 = b.clipEndSec;
  if (a0 == null || a1 == null || b0 == null || b1 == null) return null;
  const start = Math.max(a0, b0);
  const end = Math.min(a1, b1);
  if (!(start < end)) return null;
  return { start, end };
}

/**
 * Overlap duplicate of a step.
 * A side that has a timestamp joins only when that time sits in the overlap ± tolerance.
 * Both timestamps null: the overlapping window is enough.
 * The same clip is not an overlap, so a repeat inside one window stays.
 */
function stepsShareEvent(a: VideoObservation, b: VideoObservation, tolerance: number): boolean {
  const overlap = windowsOverlap(a, b);
  if (!overlap) return false;
  const lo = overlap.start - tolerance;
  const hi = overlap.end + tolerance;
  const aIn = a.absSec == null || (a.absSec >= lo && a.absSec <= hi);
  const bIn = b.absSec == null || (b.absSec >= lo && b.absSec <= hi);
  return aIn && bIn;
}

const STEP_PUNCTUATION = /[。、．，.!?！？・…「」『』（）()【】[\]：:；;“”‘’"']/gu;

/**
 * する-verb tails only, longest first.
 * 切る/切ります and 入れる/入れます are left alone: conjugating every verb would risk
 * merging 切る with 炒める. 足して becomes 足する, not 足す, so it stays apart from 足す.
 */
const SURU_ENDINGS: readonly { suffix: string; base: string }[] = [
  { suffix: 'してください', base: 'する' },
  { suffix: 'して下さい', base: 'する' },
  { suffix: 'しましょう', base: 'する' },
  { suffix: 'しなさい', base: 'する' },
  { suffix: 'しました', base: 'する' },
  { suffix: 'します', base: 'する' },
  { suffix: 'して', base: 'する' },
  { suffix: 'した', base: 'する' },
  { suffix: 'する', base: 'する' },
];

function suruEnding(value: string): string {
  for (const { suffix, base } of SURU_ENDINGS) {
    if (value.endsWith(suffix)) return value.slice(0, -suffix.length) + base;
  }
  return value;
}

/** Punctuation, whitespace, width, and a する-verb tail. The displayed sentence is not rewritten. */
function stepKey(text: string): string {
  return suruEnding(nfkc(text).replace(/\s+/gu, '').replace(STEP_PUNCTUATION, ''));
}

function sameStepText(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return false;
  const left = stepKey(a);
  const right = stepKey(b);
  return left.length > 0 && left === right;
}

function earliestAbs(rows: { absSec: number | null }[]): number | null {
  let best: number | null = null;
  for (const row of rows) {
    if (row.absSec == null) continue;
    if (best == null || row.absSec < best) best = row.absSec;
  }
  return best;
}

/**
 * One chip per amount key. A blank amount folds into the first real amount in this
 * list and does not stay as its own （分量なし） chip. Conflicting keys stay separate.
 * Rows keep input order. Nothing is summed.
 */
function foldAmountGroups<T extends { amountText: string | null }>(rows: T[]): T[][] {
  const groups: T[][] = [];
  const indexByKey = new Map<string, number>();
  const blanks: T[] = [];
  for (const row of rows) {
    const key = amountKey(row.amountText);
    if (key == null) {
      blanks.push(row);
      continue;
    }
    const found = indexByKey.get(key);
    if (found == null) {
      indexByKey.set(key, groups.length);
      groups.push([row]);
    } else groups[found].push(row);
  }
  if (groups.length === 0) return blanks.length > 0 ? [blanks] : [];
  if (blanks.length > 0) groups[0].push(...blanks);
  return groups;
}

function videoCandidate(group: MatObs[], provenance: VideoObservation['provenance']): AmountCandidate {
  const withAmount = group.find((row) => amountKey(row.amountText) != null);
  const candidate: AmountCandidate = {
    amountText: withAmount ? withAmount.amountText : null,
    source: 'video',
    absSec: earliestAbs(group),
    evidence: group.reduce((ev, row) => mergeEvidence(ev, row.evidence), group[0].evidence),
    provenance,
  };
  if (group.length > 1) {
    candidate.sources = group.map((row) => ({
      clipId: row.clipId,
      absSec: row.absSec,
      provenance: row.provenance,
    }));
  }
  return candidate;
}

/** In-process and summary-card lists are folded separately so a card amount is never selected as in-process. */
function videoCandidates(obs: MatObs[], provenance: VideoObservation['provenance']): AmountCandidate[] {
  return foldAmountGroups(obs).map((group) => videoCandidate(group, provenance));
}

function descriptionCandidates(lines: DescriptionLine[]): AmountCandidate[] {
  return foldAmountGroups(lines).map((group) => {
    const withAmount = group.find((line) => amountKey(line.amountText) != null);
    return { amountText: withAmount ? withAmount.amountText : null, source: 'description' as const };
  });
}

type Bucket = { name: string; group: string | null; video: MatObs[]; lines: DescriptionLine[] };

/** Unique amount keys. Blank text is skipped. The order is the first chip that carried each key. */
function amountKeys(rows: AmountCandidate[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    const key = amountKey(row.amountText);
    if (key == null || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function rawAmountForKey(rows: AmountCandidate[], key: string): string | null {
  for (const row of rows) {
    if (amountKey(row.amountText) === key) return row.amountText;
  }
  return null;
}

function buildMaterial(bucket: Bucket, aliasNames: string[]): DraftMaterial {
  const candidates = videoCandidates(
    bucket.video.filter((row) => row.provenance === 'in_process'),
    'in_process',
  );
  candidates.push(
    ...videoCandidates(
      bucket.video.filter((row) => row.provenance === 'summary_card'),
      'summary_card',
    ),
  );
  candidates.push(...descriptionCandidates(bucket.lines));
  const inProcessRows = candidates.filter((row) => row.source === 'video' && row.provenance !== 'summary_card');
  const inProcessAmounts = amountKeys(inProcessRows);
  const cardAmounts = amountKeys(candidates.filter((row) => row.provenance === 'summary_card'));
  const descriptionAmounts = amountKeys(candidates.filter((row) => row.source === 'description'));
  const distinctValues = new Set([...inProcessAmounts, ...cardAmounts, ...descriptionAmounts]);
  const hasInProcess = bucket.video.some((row) => row.provenance === 'in_process');
  const hasVideo = candidates.some((row) => row.source === 'video');
  const hasDesc = candidates.some((row) => row.source === 'description');
  const flags: string[] = [];
  if (bucket.video.some((row) => row.provenance === 'summary_card')) flags.push('from_summary_card');
  let status: DraftMaterial['status'];
  let selected: string | null = null;
  // Every non-blank amount (in-process, summary card, description) counts. Cards are never selected.
  if (distinctValues.size > 1) status = 'quantity_conflict';
  else if (hasInProcess && inProcessAmounts.length === 0 && (cardAmounts.length > 0 || descriptionAmounts.length > 0)) {
    status = 'quantity_missing';
    if (descriptionAmounts.length > 0) flags.push('fill_from_description_available');
  } else if (hasVideo && hasDesc) status = 'matched';
  else if (hasVideo) status = 'video_only';
  else status = 'description_only';
  if (inProcessAmounts.length === 1 && status !== 'quantity_missing' && status !== 'quantity_conflict') {
    selected = rawAmountForKey(inProcessRows, inProcessAmounts[0]);
  }
  if (aliasNames.length > 0 && status !== 'quantity_conflict' && status !== 'quantity_missing') {
    status = 'alias_candidate';
  }
  const material: DraftMaterial = {
    name: bucket.name,
    group: bucket.group,
    candidates,
    selectedAmountText: selected,
    status,
    flags,
  };
  if (aliasNames.length > 0) material.aliasOf = [...aliasNames];
  return material;
}

function buildSteps(rows: (VideoObservation & { index: number })[], windowSec: number): DraftStep[] {
  const ordered = [...rows].sort((a, b) => {
    if (a.absSec == null && b.absSec == null) return a.index - b.index;
    if (a.absSec == null) return 1;
    if (b.absSec == null) return -1;
    if (a.absSec !== b.absSec) return a.absSec - b.absSec;
    return a.index - b.index;
  });
  // Walk time order. A row joins a cluster only when it matches every member, so a
  // neighbour overlap cannot pull in a third window that does not overlap the rest.
  const clusters: (typeof ordered)[] = [];
  for (const row of ordered) {
    const cluster = clusters.find((group) =>
      group.every((prev) => sameStepText(prev.text, row.text) && stepsShareEvent(prev, row, windowSec)),
    );
    if (cluster) cluster.push(row);
    else clusters.push([row]);
  }
  return clusters.map((group) => {
    const head = group[0];
    const flags: string[] = [];
    if (group.some((row) => row.provenance === 'summary_card')) flags.push('from_summary_card');
    return {
      text: head.text ?? '',
      absSec: head.absSec,
      timeLabel: '目安' as const,
      clipId: head.clipId,
      provenance: head.provenance,
      sources: group.map((row) => ({ clipId: row.clipId, absSec: row.absSec, provenance: row.provenance })),
      flags,
    };
  });
}

function omitted(value: unknown): boolean {
  return value === undefined;
}

function readCount(value: unknown, fallback: number, max: number, warnings: Set<Warn>): number {
  if (omitted(value)) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    warnings.add('invalid_option');
    return fallback;
  }
  return value;
}

function readSeconds(value: unknown, fallback: number, min: number, max: number, warnings: Set<Warn>): number {
  if (omitted(value)) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    warnings.add('invalid_option');
    return fallback;
  }
  return value;
}

function readAliasPairs(value: unknown, warnings: Set<Warn>): readonly (readonly [string, string])[] {
  if (omitted(value)) return DEFAULT_ALIAS_PAIRS;
  if (!Array.isArray(value)) {
    warnings.add('invalid_option');
    return DEFAULT_ALIAS_PAIRS;
  }
  const pairs: (readonly [string, string])[] = [];
  for (const entry of value) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      typeof entry[1] !== 'string' ||
      entry[0].trim().length === 0 ||
      entry[1].trim().length === 0
    ) {
      warnings.add('invalid_option');
      continue;
    }
    pairs.push([entry[0], entry[1]]);
  }
  return pairs;
}

function comparableAmounts(material: DraftMaterial): string[] {
  return amountKeys(
    material.candidates.filter((row) => !(row.source === 'video' && row.provenance === 'summary_card')),
  );
}

/**
 * Validate before counting, but never walk more than cap*4 raw rows.
 * `input_truncated` fires when raw input exceeds that scan or another accepted row would pass the cap.
 */
function takeAccepted<T>(raw: unknown[], cap: number, parse: (row: unknown) => T | null, warnings: Set<Warn>): T[] {
  const scan = cap * 4;
  if (raw.length > scan) warnings.add('input_truncated');
  const accepted: T[] = [];
  const end = Math.min(raw.length, scan);
  for (let index = 0; index < end; index += 1) {
    const parsed = parse(raw[index]);
    if (!parsed) {
      warnings.add('invalid_observation');
      continue;
    }
    if (accepted.length >= cap) {
      warnings.add('input_truncated');
      break;
    }
    accepted.push(parsed);
  }
  return accepted;
}

/** Pure reconcile. Malformed rows are dropped. Never throws. Never refreshes provenance. */
export function reconcileDraft(input: ReconcileInput | null | undefined): ReconcileDraft {
  const src = input && typeof input === 'object' ? input : {};
  const warnings = new Set<Warn>();
  const limitsRaw = (src as { limits?: unknown }).limits;
  if (limitsRaw != null && (typeof limitsRaw !== 'object' || Array.isArray(limitsRaw))) warnings.add('invalid_option');
  const limits = limitsRaw && typeof limitsRaw === 'object' && !Array.isArray(limitsRaw) ? limitsRaw : {};
  const record = limits as Record<string, unknown>;
  const maxObs = readCount(record.maxObservations, MAX_OBS, MAX_OBS_BOUND, warnings);
  const maxLines = readCount(record.maxLines, MAX_LINES, MAX_LINES_BOUND, warnings);
  const windowSec = readSeconds(record.dedupSec, DEDUP_SEC, Number.MIN_VALUE, MAX_DEDUP_SEC, warnings);
  const timeToleranceSec = readSeconds(record.timeToleranceSec, TIME_TOL_SEC, 0, MAX_TIME_TOL_SEC, warnings);
  const pairs = readAliasPairs(record.aliasPairs, warnings);
  const video = src.video && typeof src.video === 'object' ? src.video : undefined;
  const description = src.description && typeof src.description === 'object' ? src.description : undefined;
  if (!video) warnings.add('video_absent');
  if (!description) warnings.add('description_absent');

  const coverage = video
    ? summarize(video.coverage, warnings)
    : { processed: [], failed: [], unprocessed: [], complete: false };
  if (video && !coverage.complete) warnings.add('video_incomplete');

  const rawObs = video && Array.isArray(video.observations) ? video.observations : [];
  const rawLines = description && Array.isArray(description.lines) ? description.lines : [];
  const duration = video ? readDuration(video.coverage, null) : null;

  const buckets = new Map<string, Bucket>();
  const steps: (VideoObservation & { index: number })[] = [];
  // Validate before counting toward the cap. Scan at most cap*4 raw rows.
  const acceptedObs = takeAccepted(rawObs, maxObs, (row) => asObservation(row, duration, timeToleranceSec), warnings);
  acceptedObs.forEach((obs, index) => {
    if (obs.kind === 'step') {
      steps.push({ ...obs, index });
      return;
    }
    const id = keyOf(obs.name ?? '', obs.group);
    const bucket = buckets.get(id) ?? {
      name: canonicalName(obs.name ?? ''),
      group: canonicalGroup(obs.group),
      video: [],
      lines: [],
    };
    bucket.video.push(obs as MatObs);
    buckets.set(id, bucket);
  });
  const acceptedLines = takeAccepted(rawLines, maxLines, (row) => asLine(row), warnings);
  acceptedLines.forEach((line) => {
    const id = keyOf(line.name, line.group);
    const bucket = buckets.get(id) ?? {
      name: canonicalName(line.name),
      group: canonicalGroup(line.group),
      video: [],
      lines: [],
    };
    bucket.lines.push(line);
    buckets.set(id, bucket);
  });

  const list = [...buckets.values()];
  const aliasOf = list.map(() => new Set<string>());
  let anyAlias = false;
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      if (!isAlias(list[i].name, list[j].name, pairs)) continue;
      anyAlias = true;
      aliasOf[i].add(list[j].name);
      aliasOf[j].add(list[i].name);
    }
  }
  const materials = list.map((bucket, index) => buildMaterial(bucket, [...aliasOf[index]]));
  const amountSets = materials.map((row) => new Set(comparableAmounts(row)));
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      if (!aliasOf[i].has(list[j].name) && !aliasOf[j].has(list[i].name)) continue;
      const union = new Set([...amountSets[i], ...amountSets[j]]);
      if (union.size <= 1) continue;
      materials[i].selectedAmountText = null;
      materials[j].selectedAmountText = null;
      warnings.add('quantity_conflicts');
    }
  }
  if (materials.some((row) => row.status === 'quantity_conflict')) warnings.add('quantity_conflicts');
  if (anyAlias) warnings.add('aliases_present');

  const provenance: ReconcileDraft['provenance'] = {};
  const videoMeta = video ? copyMeta(video.meta, warnings) : undefined;
  const descriptionMeta = description ? copyMeta(description.meta, warnings) : undefined;
  if (videoMeta) provenance.video = videoMeta;
  if (descriptionMeta) provenance.description = descriptionMeta;

  return {
    materials,
    steps: buildSteps(steps, windowSec),
    coverage,
    warnings: WARN_ORDER.filter((code) => warnings.has(code)),
    provenance,
  };
}
