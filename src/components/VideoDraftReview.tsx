import {
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentRef,
  type Dispatch,
  type ReactNode,
  type RefObject,
} from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type StyleProp, type ViewStyle } from 'react-native';

import { md3 } from '@/constants/theme';
import {
  canConfirm,
  descriptionAmountPending,
  draftFingerprint,
  draftWarningNeedsAck,
  formatConfirmReason,
  initReviewState,
  isDraftWarningsAcknowledged,
  provenanceForSave,
  reviewReducer,
  sourceFreshness,
  toRecipeDraftInput,
  type ConfirmReason,
  type Freshness,
  type MaterialReviewRow,
  type RecipeDraftInput,
  type ReviewAction,
  type ReviewState,
  type RowConfirmReasonCode,
  type StepReviewRow,
} from '@/src/lib/videoDraft/reviewState';
import type { VideoReviewClipFailure } from '@/src/lib/videoReviewStore';
import type { AmountCandidate, DraftMaterialStatus, ReconcileDraft, TimeRange } from '@/src/shared/reconcile/types';

type ProvenanceForSave = ReturnType<typeof provenanceForSave>;
type AnchorHandle = ComponentRef<typeof View>;
type AnchorMap = Map<string, AnchorHandle>;

export type VideoDraftReviewProps = {
  draft: ReconcileDraft;
  nowMs: () => number;
  onConfirm: (input: RecipeDraftInput, provenance: ProvenanceForSave, state: ReviewState) => void;
  onCancel: () => void;
  /** Partial start failure. Shown above the coverage banner. */
  notice?: string;
  /**
   * One line per planned window that failed. Shown beside the merged coverage
   * span, because reconcile joins windows that overlap by 10 seconds.
   */
  failedClips?: VideoReviewClipFailure[];
};

const STATUS_JA: Record<DraftMaterialStatus, string> = {
  matched: '一致',
  video_only: '動画のみ',
  description_only: '概要欄のみ',
  quantity_conflict: '分量の食い違い',
  quantity_missing: '分量なし',
  alias_candidate: '別名候補',
};

const FRESHNESS_JA: Record<Freshness, string> = {
  fresh: '有効',
  expired: '期限切れ',
  unknown: '不明',
};

const NO_ANCHORS: readonly string[] = [];
const COVERAGE_ANCHOR = ['coverage_incomplete'] as const;
const DRAFT_WARNING_ANCHOR = ['draft_warnings'] as const;
const FRESHNESS_ANCHORS = ['video_source_expired_or_unknown', 'description_source_expired_or_unknown'] as const;

/**
 * Keep the summary-tap cursor inside the current reason list.
 * An index that still fits stays where it is. An index past the end wraps.
 */
export function clampConfirmCycleIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  if (!Number.isFinite(index) || index < 0) return 0;
  const whole = Math.floor(index);
  if (whole < length) return whole;
  return whole % length;
}

/** Reason shown on the next summary tap, and the cursor stored after that tap. */
export function advanceConfirmCycle(index: number, length: number): { current: number; next: number } {
  if (length <= 0) return { current: 0, next: 0 };
  const current = clampConfirmCycleIndex(index, length);
  return { current, next: (current + 1) % length };
}

function formatClock(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function formatRange(range: TimeRange): string {
  return `${formatClock(range[0])}–${formatClock(range[1])}`;
}

function formatRanges(ranges: TimeRange[]): string {
  if (ranges.length === 0) return 'なし';
  return ranges.map(formatRange).join('、');
}

function candidateSourceLabel(candidate: AmountCandidate): string {
  if (candidate.provenance === 'summary_card') return '材料表';
  if (candidate.source === 'description') return '概要欄';
  return '動画';
}

function rowDisplayName(reason: ConfirmReason, state: ReviewState): string {
  if (!('rowId' in reason)) return 'この材料';
  const row = state.materials.find((item) => item.id === reason.rowId);
  const name = row?.name?.trim();
  return name ? name : 'この材料';
}

function rowReasonDetail(code: RowConfirmReasonCode): string {
  switch (code) {
    case 'quantity_conflict':
      return '分量の食い違いを選ぶか確認してください';
    case 'alias_candidate':
      return '別名候補を確認してください';
    case 'quantity_missing':
      return '分量なしを選ぶか確認してください';
    case 'description_only':
      return '概要欄の分量を選ぶか、分量不明を確認してください';
    case 'from_summary_card':
      return '材料表由来の分量を選んでください';
  }
}

/** Visible confirm-blocker text. Exported so tests can cover JSON-like row ids. */
export function reasonLabel(reason: ConfirmReason, state: ReviewState): string {
  if (reason.code === 'coverage_incomplete') return '未完了の範囲があります';
  if (reason.code === 'video_source_expired_or_unknown') return '動画の出典が期限切れか不明です';
  if (reason.code === 'description_source_expired_or_unknown') return '概要欄の出典が期限切れか不明です';
  if (reason.code === 'draft_warnings') return '下書きの警告を確認してください';
  return `${rowDisplayName(reason, state)}: ${rowReasonDetail(reason.code)}`;
}

/** Short in-row copy. The name is already on the card. */
function shortReasonLabel(reason: ConfirmReason): string | null {
  if (!('rowId' in reason)) return null;
  if (reason.code === 'from_summary_card') return '材料表の分量を選んでください';
  return rowReasonDetail(reason.code);
}

const DRAFT_WARNING_JA: Record<string, string> = {
  input_truncated: '入力が途中で切れています',
  invalid_observation: '観察データが無効です',
  invalid_coverage: '範囲の指定が無効です',
  invalid_meta: '出典情報が無効です',
  expiry_before_retrieved: '期限が取得日時より前です',
};

function draftWarningLabel(code: string): string {
  return DRAFT_WARNING_JA[code] ?? `不明な警告: ${code}`;
}

function rowNeedsAttention(row: MaterialReviewRow): boolean {
  return !row.removed && row.warnings.length > 0 && !row.acknowledged;
}

function materialReason(reasons: readonly ConfirmReason[], rowId: string): ConfirmReason | null {
  for (const reason of reasons) {
    if ('rowId' in reason && reason.rowId === rowId) return reason;
  }
  return null;
}

function freshnessBlocks(reasons: readonly ConfirmReason[]): boolean {
  return reasons.some(
    (reason) =>
      reason.code === 'video_source_expired_or_unknown' ||
      reason.code === 'description_source_expired_or_unknown',
  );
}

/**
 * y from measureLayout is the target's offset inside the content wrapper.
 * That wrapper is the scroll content's origin, so the y is the scroll offset.
 */
function scrollAnchorIntoContent(
  scroll: ComponentRef<typeof ScrollView> | null,
  content: AnchorHandle | null,
  target: AnchorHandle | null,
): void {
  if (!scroll || !content || !target || typeof target.measureLayout !== 'function') return;
  try {
    target.measureLayout(
      content,
      (_x, y) => {
        if (!Number.isFinite(y)) return;
        scroll.scrollTo({ y: Math.max(0, y), animated: true });
      },
      () => {},
    );
  } catch {
    // The host view cannot be measured yet. The next tap tries again.
  }
}

function MeasuredView({
  anchorKeys,
  anchors,
  style,
  children,
}: {
  anchorKeys: readonly string[];
  anchors: RefObject<AnchorMap>;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const keySignature = anchorKeys.join('\u0001');
  const nodeRef = useRef<AnchorHandle | null>(null);
  useEffect(() => {
    const node = nodeRef.current;
    const map = anchors.current;
    const keys = keySignature === '' ? [] : keySignature.split('\u0001');
    if (node) {
      for (const key of keys) map.set(key, node);
    }
    return () => {
      for (const key of keys) {
        if (node && map.get(key) === node) map.delete(key);
      }
    };
  }, [anchors, keySignature]);
  return (
    <View ref={nodeRef} collapsable={false} style={style}>
      {children}
    </View>
  );
}

function FailedClipLines({ clips }: { clips: VideoReviewClipFailure[] | undefined }) {
  if (!clips || clips.length === 0) return null;
  return (
    <>
      {clips.map((clip, index) => (
        <Text key={`${clip.start}-${clip.end}-${index}`} style={styles.bannerLine}>
          {formatRange([clip.start, clip.end])}（{clip.reasonJa}）
        </Text>
      ))}
    </>
  );
}

function CoverageBanner({
  state,
  dispatch,
  failedClips,
  showFailedClips,
  anchorKeys,
  anchors,
}: {
  state: ReviewState;
  dispatch: Dispatch<ReviewAction>;
  failedClips?: VideoReviewClipFailure[];
  showFailedClips: boolean;
  anchorKeys: readonly string[];
  anchors: RefObject<AnchorMap>;
}) {
  return (
    <MeasuredView anchorKeys={anchorKeys} anchors={anchors} style={styles.banner}>
      <Text style={styles.bannerTitle}>範囲</Text>
      <Text style={styles.bannerLine}>処理済み {formatRanges(state.coverage.processed)}</Text>
      <Text style={styles.bannerLine}>失敗 {formatRanges(state.coverage.failed)}</Text>
      {showFailedClips ? <FailedClipLines clips={failedClips} /> : null}
      <Text style={styles.bannerLine}>未処理 {formatRanges(state.coverage.unprocessed)}</Text>
      {!state.coverage.complete ? <Text style={styles.warn}>未完了</Text> : null}
      {!state.coverage.complete && !state.acknowledgedIncomplete ? (
        <Pressable style={styles.secondary} onPress={() => dispatch({ type: 'acknowledgeIncomplete' })}>
          <Text style={styles.secondaryText}>未完了を確認した</Text>
        </Pressable>
      ) : null}
    </MeasuredView>
  );
}

function FreshnessBlock({
  freshness,
  anchorKeys,
  anchors,
}: {
  freshness: { video: Freshness; description: Freshness };
  anchorKeys: readonly string[];
  anchors: RefObject<AnchorMap>;
}) {
  return (
    <MeasuredView anchorKeys={anchorKeys} anchors={anchors}>
      <Text style={styles.section}>出典の新しさ</Text>
      <Text style={styles.bannerLine}>動画 {FRESHNESS_JA[freshness.video]}</Text>
      <Text style={styles.bannerLine}>概要欄 {FRESHNESS_JA[freshness.description]}</Text>
    </MeasuredView>
  );
}

function MaterialRowView({
  row,
  dispatch,
  unresolved,
  anchors,
}: {
  row: MaterialReviewRow;
  dispatch: Dispatch<ReviewAction>;
  unresolved: ConfirmReason | null;
  anchors: RefObject<AnchorMap>;
}) {
  if (row.removed) return null;
  const short = unresolved ? shortReasonLabel(unresolved) : null;
  return (
    <MeasuredView
      anchorKeys={unresolved ? [formatConfirmReason(unresolved)] : NO_ANCHORS}
      anchors={anchors}
      style={[styles.card, unresolved ? styles.cardUnresolved : null]}
    >
      {short ? <Text style={styles.rowReason}>{short}</Text> : null}
      <View style={styles.badgeRow}>
        <Text style={styles.badge}>{STATUS_JA[row.status]}</Text>
        {row.flags.includes('from_summary_card') ? <Text style={styles.badgeWarn}>材料表由来</Text> : null}
        {row.aliasOf && row.aliasOf.length > 0 ? (
          <Text style={styles.hint}>別名: {row.aliasOf.join('、')}</Text>
        ) : null}
      </View>
      <Text style={styles.fieldLabel}>材料名</Text>
      <TextInput
        style={styles.input}
        value={row.name}
        onChangeText={(name) => dispatch({ type: 'editName', rowId: row.id, name })}
      />
      <Text style={styles.fieldLabel}>グループ</Text>
      <TextInput
        style={styles.input}
        value={row.group ?? ''}
        onChangeText={(group) => dispatch({ type: 'editGroup', rowId: row.id, group })}
      />
      <Text style={styles.fieldLabel}>分量</Text>
      <TextInput
        style={styles.input}
        value={row.amountText ?? ''}
        onChangeText={(amountText) => dispatch({ type: 'editAmount', rowId: row.id, amountText })}
      />
      <View style={styles.chipWrap}>
        {row.candidates.map((candidate, index) => {
          const clock = candidate.absSec == null ? null : formatClock(candidate.absSec);
          const label = [
            candidate.amountText ?? '（分量なし）',
            candidateSourceLabel(candidate),
            clock ? `${clock} 目安` : null,
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <Pressable
              key={`${row.id}-c${index}`}
              style={styles.chip}
              onPress={() => dispatch({ type: 'chooseCandidate', rowId: row.id, candidateIndex: index })}
            >
              <Text style={styles.chipText}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
      {descriptionAmountPending(row) ? (
        <Pressable style={styles.secondary} onPress={() => dispatch({ type: 'acknowledgeRow', rowId: row.id })}>
          <Text style={styles.secondaryText}>分量不明を確認した</Text>
        </Pressable>
      ) : null}
      {rowNeedsAttention(row) ? (
        <Pressable style={styles.secondary} onPress={() => dispatch({ type: 'acknowledgeRow', rowId: row.id })}>
          <Text style={styles.secondaryText}>この行を確認した</Text>
        </Pressable>
      ) : null}
    </MeasuredView>
  );
}

function StepRowView({ row, dispatch }: { row: StepReviewRow; dispatch: Dispatch<ReviewAction> }) {
  if (row.removed) return null;
  const clock = row.absSec == null ? null : formatClock(row.absSec);
  return (
    <View style={styles.card}>
      {clock ? (
        <Text style={styles.hint}>
          {clock} {row.label}
        </Text>
      ) : (
        <Text style={styles.hint}>{row.label}</Text>
      )}
      <TextInput
        style={[styles.input, styles.stepInput]}
        value={row.text}
        multiline
        onChangeText={(text) => dispatch({ type: 'editStep', rowId: row.id, text })}
      />
    </View>
  );
}

export function VideoDraftReview({ draft, nowMs, onConfirm, onCancel, notice, failedClips }: VideoDraftReviewProps) {
  const fingerprint = useMemo(() => draftFingerprint(draft), [draft]);
  const [state, dispatch] = useReducer(reviewReducer, draft, initReviewState);
  useEffect(() => {
    if (state.draftFingerprint !== fingerprint) {
      dispatch({ type: 'syncDraft', draft });
    }
  }, [draft, fingerprint, state.draftFingerprint]);
  const now = nowMs();
  const stale = state.draftFingerprint !== fingerprint;
  const freshness = sourceFreshness(state.provenance, now);
  const gate = canConfirm(state, now);
  const pendingDraftWarnings = state.warnings.filter(draftWarningNeedsAck);
  const draftWarningsAcked = isDraftWarningsAcknowledged(state);
  const summaryCardCount = gate.reasons.filter((reason) => reason.code === 'from_summary_card').length;
  const showCoverageOutside = !state.coverage.complete;
  const showFreshnessOutside = freshnessBlocks(gate.reasons);
  const coverageInDetails = !showCoverageOutside;
  const freshnessInDetails = !showFreshnessOutside;
  const hasDetails = coverageInDetails || freshnessInDetails;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const anchors = useRef(new Map<string, AnchorHandle>());
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const contentRef = useRef<AnchorHandle | null>(null);
  const cycleIndex = useRef(0);
  const remaining = gate.reasons.length;
  useEffect(() => {
    cycleIndex.current = clampConfirmCycleIndex(cycleIndex.current, remaining);
  }, [remaining]);

  function onSummaryPress() {
    const { current, next } = advanceConfirmCycle(cycleIndex.current, gate.reasons.length);
    cycleIndex.current = next;
    const reason = gate.reasons[current];
    if (!reason) return;
    scrollAnchorIntoContent(scrollRef.current, contentRef.current, anchors.current.get(formatConfirmReason(reason)) ?? null);
  }

  function onApplySummaryCards() {
    Alert.alert(
      '材料表の分量をまとめて使う',
      `材料表に載っていた分量を ${summaryCardCount} 件分、まとめて使いますか？`,
      [
        { text: 'キャンセル', style: 'cancel' },
        { text: '使う', onPress: () => dispatch({ type: 'applySummaryCardAmounts' }) },
      ],
    );
  }

  return (
    <View style={styles.screen}>
      {remaining === 0 ? (
        <View style={[styles.summary, styles.summaryReady]}>
          <Text style={[styles.summaryText, styles.summaryReadyText]}>確認できました</Text>
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityHint="未解消の確認へ移動します"
          onPress={onSummaryPress}
          style={styles.summary}
        >
          <Text style={styles.summaryText}>{`あと${remaining}件確認`}</Text>
        </Pressable>
      )}
      <ScrollView
        ref={scrollRef}
        style={styles.container}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        removeClippedSubviews={false}
      >
        <View ref={contentRef} collapsable={false} style={styles.contentInner}>
          {notice ? (
            <View style={styles.reasons}>
              <Text style={styles.reasonLine}>{notice}</Text>
            </View>
          ) : null}
          {showCoverageOutside ? (
            <CoverageBanner
              state={state}
              dispatch={dispatch}
              failedClips={failedClips}
              showFailedClips
              anchorKeys={COVERAGE_ANCHOR}
              anchors={anchors}
            />
          ) : failedClips && failedClips.length > 0 ? (
            <View style={styles.banner}>
              <FailedClipLines clips={failedClips} />
            </View>
          ) : null}

          <Text style={styles.section}>材料</Text>
          {summaryCardCount >= 2 ? (
            <Pressable accessibilityRole="button" style={styles.bulk} onPress={onApplySummaryCards}>
              <Text style={styles.bulkText}>材料表の分量をまとめて使う</Text>
            </Pressable>
          ) : null}
          {state.materials.map((row) => (
            <MaterialRowView
              key={row.id}
              row={row}
              dispatch={dispatch}
              unresolved={materialReason(gate.reasons, row.id)}
              anchors={anchors}
            />
          ))}

          <Text style={styles.section}>手順</Text>
          {state.steps.map((row) => (
            <StepRowView key={row.id} row={row} dispatch={dispatch} />
          ))}

          {pendingDraftWarnings.length > 0 ? (
            <MeasuredView anchorKeys={DRAFT_WARNING_ANCHOR} anchors={anchors} style={styles.banner}>
              <Text style={styles.bannerTitle}>下書きの警告</Text>
              {pendingDraftWarnings.map((code, index) => (
                <Text key={`${code}-${index}`} style={styles.warn}>
                  {draftWarningLabel(code)}
                </Text>
              ))}
              {!draftWarningsAcked ? (
                <Pressable style={styles.secondary} onPress={() => dispatch({ type: 'acknowledgeDraftWarnings' })}>
                  <Text style={styles.secondaryText}>警告を確認した</Text>
                </Pressable>
              ) : null}
            </MeasuredView>
          ) : null}

          {showFreshnessOutside ? (
            <FreshnessBlock freshness={freshness} anchorKeys={FRESHNESS_ANCHORS} anchors={anchors} />
          ) : null}

          {hasDetails ? (
            <View>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: detailsOpen }}
                onPress={() => setDetailsOpen((open) => !open)}
                style={styles.detailsToggle}
              >
                <Text style={styles.section}>詳しい情報</Text>
              </Pressable>
              {detailsOpen ? (
                <View>
                  {coverageInDetails ? (
                    <CoverageBanner
                      state={state}
                      dispatch={dispatch}
                      failedClips={failedClips}
                      showFailedClips={false}
                      anchorKeys={NO_ANCHORS}
                      anchors={anchors}
                    />
                  ) : null}
                  {freshnessInDetails ? (
                    <FreshnessBlock freshness={freshness} anchorKeys={FRESHNESS_ANCHORS} anchors={anchors} />
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}

          {gate.reasons.length > 0 ? (
            <View style={styles.reasons}>
              {gate.reasons.map((reason) => (
                <Text key={formatConfirmReason(reason)} style={styles.reasonLine}>
                  {reasonLabel(reason, state)}
                </Text>
              ))}
            </View>
          ) : null}

          <Pressable
            style={[styles.primary, (!gate.ok || stale) && styles.disabled]}
            disabled={!gate.ok || stale}
            onPress={() => {
              if (state.draftFingerprint !== draftFingerprint(draft)) return;
              const confirmedAt = nowMs();
              if (!canConfirm(state, confirmedAt).ok) return;
              onConfirm(toRecipeDraftInput(state, confirmedAt), provenanceForSave(state), state);
            }}
          >
            <Text style={styles.primaryText}>この内容で確認する</Text>
          </Pressable>
          <Pressable style={styles.cancel} onPress={onCancel}>
            <Text style={styles.cancelText}>キャンセル</Text>
          </Pressable>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: md3.surface },
  summary: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: '#fff6e8',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#e6c48a',
  },
  summaryReady: { backgroundColor: md3.primaryContainer, borderBottomColor: md3.outlineVariant },
  summaryText: { fontSize: 16, fontWeight: '700', color: '#6a4b00' },
  summaryReadyText: { color: md3.onPrimaryContainer },
  container: { flex: 1 },
  content: { flexGrow: 1 },
  contentInner: { padding: 16, paddingBottom: 48 },
  banner: {
    backgroundColor: md3.surfaceContainerHigh,
    borderRadius: 12,
    padding: 12,
    marginBottom: 8,
  },
  bannerTitle: { fontSize: 13, fontWeight: '700', color: md3.onSurface, marginBottom: 4 },
  bannerLine: { fontSize: 13, color: md3.onSurface, lineHeight: 20 },
  warn: { marginTop: 8, color: '#8a4b00', fontWeight: '700', fontSize: 14 },
  section: { marginTop: 16, marginBottom: 8, fontSize: 15, fontWeight: '700', color: md3.onSurface },
  card: {
    borderWidth: 1,
    borderColor: md3.outlineVariant,
    borderRadius: 12,
    padding: 12,
    marginBottom: 10,
    backgroundColor: md3.surfaceContainerLowest,
  },
  cardUnresolved: {
    borderWidth: 2,
    borderColor: md3.primary,
    backgroundColor: '#fff6e8',
  },
  rowReason: { color: '#6a4b00', fontWeight: '700', fontSize: 13, lineHeight: 18, marginBottom: 8 },
  badgeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginBottom: 8 },
  badge: {
    fontSize: 12,
    fontWeight: '700',
    color: md3.onPrimaryContainer,
    backgroundColor: md3.primaryContainer,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
    overflow: 'hidden',
  },
  badgeWarn: {
    fontSize: 12,
    fontWeight: '700',
    color: '#6a4b00',
    backgroundColor: '#fff6e8',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
    overflow: 'hidden',
  },
  fieldLabel: { fontSize: 12, fontWeight: '700', color: '#555', marginTop: 8, marginBottom: 4 },
  hint: { fontSize: 12, color: md3.onSurfaceVariant, lineHeight: 18 },
  input: {
    borderWidth: 1,
    borderColor: '#ddd',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    color: md3.onSurface,
    backgroundColor: md3.surfaceContainerLowest,
  },
  stepInput: { minHeight: 72, textAlignVertical: 'top' },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  chip: {
    borderWidth: 1,
    borderColor: md3.outline,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  chipText: { fontSize: 12, color: md3.onSurface },
  secondary: {
    marginTop: 10,
    alignSelf: 'flex-start',
    backgroundColor: md3.surfaceContainerHigh,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  secondaryText: { color: md3.onSurface, fontWeight: '700', fontSize: 13 },
  bulk: {
    marginBottom: 10,
    alignSelf: 'flex-start',
    backgroundColor: md3.primaryContainer,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  bulkText: { color: md3.onPrimaryContainer, fontWeight: '700', fontSize: 13 },
  detailsToggle: { alignSelf: 'flex-start' },
  reasons: { marginTop: 12, backgroundColor: '#fff6e8', borderRadius: 8, padding: 10 },
  reasonLine: { color: '#6a4b00', fontSize: 13, lineHeight: 20 },
  primary: {
    marginTop: 16,
    backgroundColor: md3.primary,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  primaryText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  disabled: { opacity: 0.45 },
  cancel: { marginTop: 8, alignItems: 'center', paddingVertical: 12 },
  cancelText: { color: md3.onSurfaceVariant, fontSize: 15 },
});
