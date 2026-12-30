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
import { Alert, KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type StyleProp, type ViewStyle } from 'react-native';

import { md3 } from '@/constants/theme';
import type { RecipeInput } from '@/src/db/types';
import {
  composeVideoRecipeSave,
  MINUTES_INVALID,
  QUANTITY_INVALID,
  SERVINGS_INVALID,
  VIDEO_TITLE_REQUIRED,
  type EditorIngredient,
} from '@/src/lib/videoDraft/composeSave';
import {
  applyableSummaryCardCount,
  canConfirm,
  descriptionAmountPending,
  draftFingerprint,
  draftWarningNeedsAck,
  formatConfirmReason,
  initReviewState,
  isDraftWarningsAcknowledged,
  projectedIngredientNote,
  quantityMissingBatchCount,
  reviewReducer,
  sourceFreshness,
  type ConfirmReason,
  type Freshness,
  type MaterialReviewRow,
  type ReviewAction,
  type ReviewState,
  type RowConfirmReasonCode,
  type StepReviewRow,
} from '@/src/lib/videoDraft/reviewState';
import { useKeyboardOffset } from '@/src/lib/useKeyboardOffset';
import type { VideoReviewClipFailure } from '@/src/lib/videoReviewStore';
import type { AmountCandidate, DraftMaterialStatus, ReconcileDraft, TimeRange } from '@/src/shared/reconcile/types';

type AnchorHandle = ComponentRef<typeof View>;
type AnchorMap = Map<string, AnchorHandle>;

type IngOverlay = {
  quantityText: string;
  unit: string;
  note: string;
  noteTouched: boolean;
};

type AddedIng = { key: string; name: string; quantityText: string; unit: string; note: string };
type AddedStep = { key: string; text: string };

export type VideoDraftReviewProps = {
  draft: ReconcileDraft;
  nowMs: () => number;
  onSave: (recipe: RecipeInput, state: ReviewState) => void | Promise<void>;
  onCancel: () => void;
  /** YouTube title, when the analysis stored one. The person can rewrite it. */
  initialTitle?: string | null;
  sourceUrl?: string | null;
  videoId?: string | null;
  modelId?: string | null;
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
  quantityText,
  unit,
  note,
  onQuantity,
  onUnit,
  onNote,
  onRemove,
}: {
  row: MaterialReviewRow;
  dispatch: Dispatch<ReviewAction>;
  unresolved: ConfirmReason | null;
  anchors: RefObject<AnchorMap>;
  quantityText: string;
  unit: string;
  note: string;
  onQuantity: (value: string) => void;
  onUnit: (value: string) => void;
  onNote: (value: string) => void;
  onRemove: () => void;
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
      <View style={styles.ingRow}>
        <TextInput
          style={[styles.input, styles.qty]}
          value={quantityText}
          onChangeText={onQuantity}
          placeholder="量"
          keyboardType="decimal-pad"
        />
        <TextInput
          style={[styles.input, styles.unit]}
          value={unit}
          onChangeText={onUnit}
          placeholder="単位"
        />
      </View>
      <TextInput
        style={styles.input}
        value={note}
        onChangeText={onNote}
        placeholder="メモ（分量不明のときは元の行）"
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
      <Pressable onPress={onRemove} accessibilityRole="button" hitSlop={12} style={styles.removeBtn}>
        <Text style={styles.removeLink}>行を削除</Text>
      </Pressable>
    </MeasuredView>
  );
}

function StepRowView({
  row,
  dispatch,
  onRemove,
}: {
  row: StepReviewRow;
  dispatch: Dispatch<ReviewAction>;
  onRemove: () => void;
}) {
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
        placeholder="手順を入力"
      />
      <Pressable onPress={onRemove} accessibilityRole="button" hitSlop={12} style={styles.removeBtn}>
        <Text style={styles.removeLink}>削除</Text>
      </Pressable>
    </View>
  );
}

export function VideoDraftReview({
  draft,
  nowMs,
  onSave,
  onCancel,
  notice,
  failedClips,
  initialTitle = '',
  sourceUrl: initialSourceUrl = '',
  videoId = null,
  modelId = null,
}: VideoDraftReviewProps) {
  const fingerprint = useMemo(() => draftFingerprint(draft), [draft]);
  const [state, dispatch] = useReducer(reviewReducer, draft, initReviewState);
  const [title, setTitle] = useState(initialTitle ?? '');
  const [description, setDescription] = useState('');
  const [servings, setServings] = useState('');
  const [totalMinutes, setTotalMinutes] = useState('');
  const [notes, setNotes] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [sourceUrl, setSourceUrl] = useState(initialSourceUrl ?? '');
  const [overlays, setOverlays] = useState<Record<string, IngOverlay>>({});
  const [addedIngs, setAddedIngs] = useState<AddedIng[]>([]);
  const [addedSteps, setAddedSteps] = useState<AddedStep[]>([]);
  const [saving, setSaving] = useState(false);
  const saveLock = useRef(false);
  const keyRef = useRef(0);
  const keyboardOffset = useKeyboardOffset();
  const nextKey = () => {
    keyRef.current += 1;
    return `extra-${keyRef.current}`;
  };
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
  const summaryCardCount = applyableSummaryCardCount(state);
  const missingCount = quantityMissingBatchCount(state);
  const visibleMaterials = state.materials.filter((row) => !row.removed).length + addedIngs.length;
  const visibleSteps = state.steps.filter((row) => !row.removed).length + addedSteps.length;

  function patchOverlay(rowId: string, patch: Partial<IngOverlay>, noteTouched = false): void {
    setOverlays((current) => {
      const prev = current[rowId] ?? { quantityText: '', unit: '', note: '', noteTouched: false };
      return {
        ...current,
        [rowId]: { ...prev, ...patch, noteTouched: noteTouched || prev.noteTouched },
      };
    });
  }

  function editorIngredients(): EditorIngredient[] {
    const rows: EditorIngredient[] = [];
    for (const row of state.materials) {
      if (row.removed || row.name.trim() === '') continue;
      const overlay = overlays[row.id];
      rows.push({
        name: row.name,
        quantityText: overlay?.quantityText ?? '',
        unit: overlay?.unit ?? '',
        note: overlay?.noteTouched ? overlay.note : projectedIngredientNote(row),
      });
    }
    for (const extra of addedIngs) {
      rows.push({
        name: extra.name,
        quantityText: extra.quantityText,
        unit: extra.unit,
        note: extra.note,
      });
    }
    return rows;
  }

  async function onPressSave(): Promise<void> {
    if (saveLock.current || saving) return;
    if (state.draftFingerprint !== draftFingerprint(draft)) return;
    const confirmedAt = nowMs();
    if (!canConfirm(state, confirmedAt).ok) return;
    const composed = composeVideoRecipeSave({
      state,
      nowMs: confirmedAt,
      title,
      description,
      notes,
      servingsText: servings,
      minutesText: totalMinutes,
      tagsText,
      sourceUrl: sourceUrl || null,
      videoId,
      modelId,
      ingredients: editorIngredients(),
      steps: [
        ...state.steps.filter((row) => !row.removed).map((row) => ({ text: row.text })),
        ...addedSteps.map((row) => ({ text: row.text })),
      ],
      createdAtIso: new Date(confirmedAt).toISOString(),
    });
    if (!composed.ok) {
      if (composed.reason === 'confirm_blocked') return;
      if (composed.reason === 'title_required') {
        Alert.alert('入力エラー', VIDEO_TITLE_REQUIRED);
        return;
      }
      if (composed.reason === 'servings_invalid') {
        Alert.alert('入力エラー', SERVINGS_INVALID);
        return;
      }
      if (composed.reason === 'quantity_invalid') {
        Alert.alert('入力エラー', QUANTITY_INVALID);
        return;
      }
      if (composed.reason === 'minutes_invalid') {
        Alert.alert('入力エラー', MINUTES_INVALID);
        return;
      }
      Alert.alert('保存できません', composed.message);
      return;
    }
    saveLock.current = true;
    setSaving(true);
    try {
      await onSave(composed.recipe, state);
    } catch (error) {
      saveLock.current = false;
      setSaving(false);
      Alert.alert('保存エラー', error instanceof Error ? error.message : String(error));
    }
  }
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
    <KeyboardAvoidingView style={styles.screen} behavior="padding" keyboardVerticalOffset={keyboardOffset}>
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

          <Text style={styles.fieldLabel}>出典 URL</Text>
          <TextInput
            style={styles.input}
            value={sourceUrl}
            onChangeText={setSourceUrl}
            placeholder="https://..."
            autoCapitalize="none"
            keyboardType="url"
          />
          <Text style={styles.fieldLabel}>タイトル *</Text>
          <TextInput
            style={styles.input}
            value={title}
            onChangeText={setTitle}
            placeholder="例: カレーライス"
          />
          <Text style={styles.fieldLabel}>人数（空欄は不明）</Text>
          <TextInput
            style={styles.input}
            value={servings}
            onChangeText={setServings}
            keyboardType="decimal-pad"
            placeholder="不明なときは空欄"
          />
          {servings.trim() === '' ? <Text style={styles.hint}>人数不明のまま保存します。</Text> : null}
          <Text style={styles.fieldLabel}>調理時間（分）</Text>
          <TextInput
            style={styles.input}
            value={totalMinutes}
            onChangeText={setTotalMinutes}
            keyboardType="number-pad"
            placeholder="例: 30"
          />
          <Text style={styles.fieldLabel}>説明</Text>
          <TextInput
            style={[styles.input, styles.stepInput]}
            value={description}
            onChangeText={setDescription}
            multiline
            placeholder="一言メモなど"
          />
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
          {missingCount >= 2 ? (
            <Pressable
              accessibilityRole="button"
              style={styles.bulk}
              onPress={() => dispatch({ type: 'acknowledgeQuantityMissing' })}
            >
              <Text style={styles.bulkText}>{`分量不明の材料をまとめて確認（${missingCount}件）`}</Text>
            </Pressable>
          ) : null}
          {state.materials.map((row) => {
            const overlay = overlays[row.id];
            return (
              <MaterialRowView
                key={row.id}
                row={row}
                dispatch={dispatch}
                unresolved={materialReason(gate.reasons, row.id)}
                anchors={anchors}
                quantityText={overlay?.quantityText ?? ''}
                unit={overlay?.unit ?? ''}
                note={overlay?.noteTouched ? overlay.note : projectedIngredientNote(row)}
                onQuantity={(value) => patchOverlay(row.id, { quantityText: value })}
                onUnit={(value) => patchOverlay(row.id, { unit: value })}
                onNote={(value) => patchOverlay(row.id, { note: value }, true)}
                onRemove={() => {
                  if (visibleMaterials <= 1) return;
                  dispatch({ type: 'removeRow', rowId: row.id });
                }}
              />
            );
          })}
          {addedIngs.map((extra, index) => (
            <View key={extra.key} style={styles.card}>
              <Text style={styles.fieldLabel}>材料名</Text>
              <TextInput
                style={styles.input}
                value={extra.name}
                placeholder="材料名"
                onChangeText={(name) =>
                  setAddedIngs((rows) => rows.map((item) => (item.key === extra.key ? { ...item, name } : item)))
                }
              />
              <View style={styles.ingRow}>
                <TextInput
                  style={[styles.input, styles.qty]}
                  value={extra.quantityText}
                  placeholder="量"
                  keyboardType="decimal-pad"
                  onChangeText={(quantityText) =>
                    setAddedIngs((rows) =>
                      rows.map((item) => (item.key === extra.key ? { ...item, quantityText } : item)),
                    )
                  }
                />
                <TextInput
                  style={[styles.input, styles.unit]}
                  value={extra.unit}
                  placeholder="単位"
                  onChangeText={(unit) =>
                    setAddedIngs((rows) => rows.map((item) => (item.key === extra.key ? { ...item, unit } : item)))
                  }
                />
              </View>
              <TextInput
                style={styles.input}
                value={extra.note}
                placeholder="メモ（分量不明のときは元の行）"
                onChangeText={(note) =>
                  setAddedIngs((rows) => rows.map((item) => (item.key === extra.key ? { ...item, note } : item)))
                }
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`追加した材料${index + 1}の行を削除`}
                onPress={() => {
                  if (visibleMaterials <= 1) return;
                  setAddedIngs((rows) => rows.filter((item) => item.key !== extra.key));
                }}
                style={styles.removeBtn}
              >
                <Text style={styles.removeLink}>行を削除</Text>
              </Pressable>
            </View>
          ))}
          <Pressable
            style={styles.addRow}
            accessibilityRole="button"
            onPress={() =>
              setAddedIngs((rows) => [
                ...rows,
                { key: nextKey(), name: '', quantityText: '', unit: '', note: '' },
              ])
            }
          >
            <Text style={styles.addRowText}>＋ 材料を追加</Text>
          </Pressable>

          <Text style={styles.section}>手順</Text>
          {state.steps.map((row) => (
            <StepRowView
              key={row.id}
              row={row}
              dispatch={dispatch}
              onRemove={() => {
                if (visibleSteps <= 1) return;
                dispatch({ type: 'removeRow', rowId: row.id });
              }}
            />
          ))}
          {addedSteps.map((extra, index) => (
            <View key={extra.key} style={styles.card}>
              <Text style={styles.hint}>{state.steps.filter((row) => !row.removed).length + index + 1}.</Text>
              <TextInput
                style={[styles.input, styles.stepInput]}
                value={extra.text}
                multiline
                placeholder="手順を入力"
                onChangeText={(text) =>
                  setAddedSteps((rows) => rows.map((item) => (item.key === extra.key ? { ...item, text } : item)))
                }
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`追加した手順${index + 1}を削除`}
                onPress={() => {
                  if (visibleSteps <= 1) return;
                  setAddedSteps((rows) => rows.filter((item) => item.key !== extra.key));
                }}
                style={styles.removeBtn}
              >
                <Text style={styles.removeLink}>削除</Text>
              </Pressable>
            </View>
          ))}
          <Pressable
            style={styles.addRow}
            accessibilityRole="button"
            onPress={() => setAddedSteps((rows) => [...rows, { key: nextKey(), text: '' }])}
          >
            <Text style={styles.addRowText}>＋ 手順を追加</Text>
          </Pressable>

          <Text style={styles.fieldLabel}>タグ（カンマ区切り）</Text>
          <TextInput
            style={styles.input}
            value={tagsText}
            onChangeText={setTagsText}
            placeholder="例: 和食, 簡単, 豚肉"
          />
          <Text style={styles.fieldLabel}>メモ</Text>
          <Text style={styles.hint}>メモはあなたが書いた内容として残り、YouTubeデータの期限切れでは消えません。</Text>
          <TextInput
            style={[styles.input, styles.stepInput]}
            value={notes}
            onChangeText={setNotes}
            multiline
            placeholder="自由メモ"
          />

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
            style={[styles.primary, (!gate.ok || stale || saving) && styles.disabled]}
            disabled={!gate.ok || stale || saving}
            onPress={() => {
              void onPressSave();
            }}
          >
            <Text style={styles.primaryText}>{saving ? '保存中…' : 'この内容で保存'}</Text>
          </Pressable>
          <Pressable style={styles.cancel} onPress={onCancel}>
            <Text style={styles.cancelText}>キャンセル</Text>
          </Pressable>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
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
  ingRow: { flexDirection: 'row', gap: 8, marginTop: 8 },
  qty: { width: 88 },
  unit: { width: 88 },
  removeBtn: { marginTop: 8, alignSelf: 'flex-start', paddingVertical: 4 },
  removeLink: { color: '#a33', fontSize: 13, fontWeight: '700' },
  addRow: { marginTop: 4, marginBottom: 8, alignSelf: 'flex-start' },
  addRowText: { color: md3.primary, fontWeight: '700', fontSize: 14 },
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
