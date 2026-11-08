import type {
  AmountCandidate,
  Coverage,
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

const DEFAULT_ALIAS_PAIRS: readonly (readonly [string, string])[] = [['小麦粉', '薄力粉']];
const MAX_OBS = 2000;
const MAX_LINES = 500;
const DEDUP_SEC = 5;
const NAME_MAX = 200;
const EVIDENCE = new Set(['audio', 'onscreen', 'both']);
const PROV = new Set(['in_process', 'summary_card']);
const WARN_ORDER = [
  'video_absent',
  'description_absent',
  'video_incomplete',
  'invalid_observation',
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

function keyOf(name: string, group: string | null): string {
  return `${nfkc(name)}\u0000${group == null ? '\u0000' : nfkc(group)}`;
}

function stripBrand(name: string): string {
  return nfkc(name)
    .replace(/「[^」]*」|【[^】]*】|（[^）]*）|\([^)]*\)|『[^』]*』/g, '')
    .replace(/味の素KK/g, '')
    .replace(/固形タイプ/g, '')
    .replace(/\s+/g, '');
}

/** Containment alias. Single-character stems (肉 ⊂ 牛頬肉) are not aliases. */
function containsAlias(a: string, b: string): boolean {
  if (!a || !b || a === b) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 2) return false;
  if (short.length * 2 < long.length) return false;
  return long.includes(short);
}

function isAlias(a: string, b: string, pairs: readonly (readonly [string, string])[]): boolean {
  const na = nfkc(a);
  const nb = nfkc(b);
  if (na === nb) return false;
  for (const [x, y] of pairs) {
    const nx = nfkc(x);
    const ny = nfkc(y);
    if ((na === nx && nb === ny) || (na === ny && nb === nx)) return true;
  }
  const sa = stripBrand(na);
  const sb = stripBrand(nb);
  if (sa.length > 0 && sa === sb) return true;
  return containsAlias(na, nb) || containsAlias(sa, sb);
}

function isMeta(value: unknown): value is SourceMeta {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.retrievedAt === 'string' && (row.expiresAt === null || typeof row.expiresAt === 'string');
}

function copyMeta(value: unknown): SourceMeta | undefined {
  if (!isMeta(value)) return undefined;
  return { retrievedAt: value.retrievedAt, expiresAt: value.expiresAt };
}

function finiteRange(value: unknown): TimeRange | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const start = value[0];
  const end = value[1];
  if (typeof start !== 'number' || typeof end !== 'number') return null;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return null;
  return [start, end];
}

function mergeRanges(raw: unknown): TimeRange[] {
  if (!Array.isArray(raw)) return [];
  const ranges = raw.map(finiteRange).filter((range): range is TimeRange => range != null);
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: TimeRange[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (!last || range[0] > last[1]) merged.push([range[0], range[1]]);
    else last[1] = Math.max(last[1], range[1]);
  }
  return merged;
}

function readCoverage(value: unknown): Coverage {
  const row = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const duration = row.durationSec;
  return {
    processed: [],
    failed: [],
    durationSec: typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? duration : null,
  };
}

function summarize(coverage: unknown): CoverageSummary {
  const parsed = coverage && typeof coverage === 'object' ? (coverage as Record<string, unknown>) : {};
  const duration = readCoverage(coverage).durationSec;
  const processed = mergeRanges(parsed.processed);
  const failed = mergeRanges(parsed.failed);
  if (duration == null) return { processed, failed, unprocessed: [], complete: false };
  const clipped = mergeRanges(processed.map(([start, end]) => [Math.max(0, start), Math.min(duration, end)]));
  const unprocessed: TimeRange[] = [];
  let cursor = 0;
  for (const [start, end] of clipped) {
    if (end <= 0 || start >= duration) continue;
    if (start > cursor) unprocessed.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (cursor < duration) unprocessed.push([cursor, duration]);
  return { processed, failed, unprocessed, complete: unprocessed.length === 0 };
}

function badTime(absSec: number | null, duration: number | null): boolean {
  if (absSec == null) return false;
  if (typeof absSec !== 'number' || !Number.isFinite(absSec) || absSec < 0) return true;
  if (duration != null && absSec > duration + DEDUP_SEC) return true;
  return false;
}

function asObservation(value: unknown, duration: number | null): VideoObservation | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.kind !== 'material' && row.kind !== 'step') return null;
  if (typeof row.clipId !== 'string' || row.clipId.length === 0) return null;
  if (typeof row.evidence !== 'string' || !EVIDENCE.has(row.evidence)) return null;
  if (typeof row.provenance !== 'string' || !PROV.has(row.provenance)) return null;
  if (row.amountText != null && typeof row.amountText !== 'string') return null;
  if (row.group != null && typeof row.group !== 'string') return null;
  if (row.absSec != null && (typeof row.absSec !== 'number' || badTime(row.absSec, duration))) return null;
  const name = row.name;
  const text = row.text;
  if (row.kind === 'material') {
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > NAME_MAX) return null;
  } else if (typeof text !== 'string' || text.trim().length === 0) return null;
  return {
    kind: row.kind,
    name: typeof name === 'string' ? name : undefined,
    amountText: row.amountText == null ? null : row.amountText,
    group: row.group == null ? null : row.group,
    text: typeof text === 'string' ? text : undefined,
    absSec: row.absSec == null ? null : row.absSec,
    evidence: row.evidence as Evidence,
    clipId: row.clipId,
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

function clusterInProcess(obs: MatObs[], windowSec: number): AmountCandidate[] {
  const timed = obs.filter((row) => row.absSec != null).sort((a, b) => a.absSec! - b.absSec!);
  const loose = obs.filter((row) => row.absSec == null);
  const clusters: MatObs[][] = [];
  for (const row of timed) {
    const last = clusters[clusters.length - 1];
    const head = last?.[0];
    if (last && head && row.amountText === head.amountText && row.absSec! - head.absSec! <= windowSec) {
      last.push(row);
    } else clusters.push([row]);
  }
  const candidates: AmountCandidate[] = clusters.map((group) => ({
    amountText: group[0].amountText,
    source: 'video',
    absSec: group[0].absSec,
    evidence: group.reduce((ev, row) => mergeEvidence(ev, row.evidence), group[0].evidence),
    provenance: 'in_process',
  }));
  for (const row of loose) {
    candidates.push({
      amountText: row.amountText,
      source: 'video',
      absSec: null,
      evidence: row.evidence,
      provenance: 'in_process',
    });
  }
  return candidates;
}

type Bucket = { name: string; group: string | null; video: MatObs[]; lines: DescriptionLine[] };

function buildMaterial(bucket: Bucket, aliasNames: string[], windowSec: number): DraftMaterial {
  const candidates = clusterInProcess(
    bucket.video.filter((row) => row.provenance === 'in_process'),
    windowSec,
  );
  for (const row of bucket.video.filter((row) => row.provenance === 'summary_card')) {
    candidates.push({
      amountText: row.amountText,
      source: 'video',
      absSec: row.absSec,
      evidence: row.evidence,
      provenance: 'summary_card',
    });
  }
  for (const line of bucket.lines) {
    candidates.push({ amountText: line.amountText, source: 'description' });
  }
  const distinct = [...new Set(candidates.map((row) => row.amountText).filter((v): v is string => v != null))];
  const videoNonNull = candidates.some((row) => row.source === 'video' && row.amountText != null);
  const descNonNull = candidates.some((row) => row.source === 'description' && row.amountText != null);
  const hasVideo = candidates.some((row) => row.source === 'video');
  const hasDesc = candidates.some((row) => row.source === 'description');
  const flags: string[] = [];
  if (bucket.video.some((row) => row.provenance === 'summary_card')) flags.push('from_summary_card');
  let status: DraftMaterial['status'];
  let selected: string | null = null;
  if (distinct.length > 1) status = 'quantity_conflict';
  else if (hasVideo && hasDesc && !videoNonNull && descNonNull) {
    status = 'quantity_missing';
    flags.push('fill_from_description_available');
  } else if (hasVideo && hasDesc) status = 'matched';
  else if (hasVideo) status = 'video_only';
  else status = 'description_only';
  if (distinct.length === 1 && status !== 'quantity_missing' && status !== 'quantity_conflict') {
    selected = distinct[0];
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

function normStep(text: string): string {
  return nfkc(text).replace(/\s+/g, ' ').trim();
}

function buildSteps(rows: (VideoObservation & { index: number })[], windowSec: number): DraftStep[] {
  const sorted = [...rows].sort((a, b) => {
    if (a.absSec == null && b.absSec == null) return a.index - b.index;
    if (a.absSec == null) return 1;
    if (b.absSec == null) return -1;
    if (a.absSec !== b.absSec) return a.absSec - b.absSec;
    return a.index - b.index;
  });
  const kept: (VideoObservation & { index: number })[] = [];
  for (const row of sorted) {
    const text = normStep(row.text ?? '');
    const dup = kept.some((prev) => {
      if (normStep(prev.text ?? '') !== text || prev.clipId === row.clipId) return false;
      if (prev.absSec == null || row.absSec == null) return false;
      return Math.abs(prev.absSec - row.absSec) <= windowSec;
    });
    if (!dup) kept.push(row);
  }
  return kept.map((row) => ({
    text: row.text ?? '',
    absSec: row.absSec,
    timeLabel: '目安' as const,
    clipId: row.clipId,
  }));
}

/** Pure reconcile. Malformed rows are dropped. Never throws. Never refreshes provenance. */
export function reconcileDraft(input: ReconcileInput | null | undefined): ReconcileDraft {
  const src = input && typeof input === 'object' ? input : {};
  const warnings = new Set<Warn>();
  const limits = src.limits && typeof src.limits === 'object' ? src.limits : {};
  const maxObs = limits.maxObservations == null ? MAX_OBS : Math.max(0, limits.maxObservations);
  const maxLines = limits.maxLines == null ? MAX_LINES : Math.max(0, limits.maxLines);
  const windowSec = limits.dedupSec == null ? DEDUP_SEC : Math.max(0, limits.dedupSec);
  const pairs = limits.aliasPairs ?? DEFAULT_ALIAS_PAIRS;
  const video = src.video && typeof src.video === 'object' ? src.video : undefined;
  const description = src.description && typeof src.description === 'object' ? src.description : undefined;
  if (!video) warnings.add('video_absent');
  if (!description) warnings.add('description_absent');

  const coverage = video ? summarize(video.coverage) : { processed: [], failed: [], unprocessed: [], complete: false };
  if (video && !coverage.complete) warnings.add('video_incomplete');

  const rawObs = video && Array.isArray(video.observations) ? video.observations : [];
  const rawLines = description && Array.isArray(description.lines) ? description.lines : [];
  if (rawObs.length > maxObs || rawLines.length > maxLines) warnings.add('input_truncated');
  const duration = video ? readCoverage(video.coverage).durationSec : null;

  const buckets = new Map<string, Bucket>();
  const steps: (VideoObservation & { index: number })[] = [];
  rawObs.slice(0, maxObs).forEach((row, index) => {
    const obs = asObservation(row, duration);
    if (!obs) {
      warnings.add('invalid_observation');
      return;
    }
    if (obs.kind === 'step') {
      steps.push({ ...obs, index });
      return;
    }
    const id = keyOf(obs.name ?? '', obs.group);
    const bucket = buckets.get(id) ?? { name: obs.name ?? '', group: obs.group, video: [], lines: [] };
    bucket.video.push(obs as MatObs);
    buckets.set(id, bucket);
  });
  rawLines.slice(0, maxLines).forEach((row) => {
    const line = asLine(row);
    if (!line) {
      warnings.add('invalid_observation');
      return;
    }
    const id = keyOf(line.name, line.group);
    const bucket = buckets.get(id) ?? { name: line.name, group: line.group, video: [], lines: [] };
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
  const materials = list.map((bucket, index) => buildMaterial(bucket, [...aliasOf[index]], windowSec));
  if (materials.some((row) => row.status === 'quantity_conflict')) warnings.add('quantity_conflicts');
  if (anyAlias) warnings.add('aliases_present');

  const provenance: ReconcileDraft['provenance'] = {};
  const videoMeta = video ? copyMeta(video.meta) : undefined;
  const descriptionMeta = description ? copyMeta(description.meta) : undefined;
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
