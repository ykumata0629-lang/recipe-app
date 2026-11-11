import { useEffect, useMemo, useReducer, type Dispatch } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { md3 } from '@/constants/theme';
import {
  canConfirm,
  descriptionAmountPending,
  draftFingerprint,
  draftWarningNeedsAck,
  initReviewState,
  isDraftWarningsAcknowledged,
  provenanceForSave,
  reviewReducer,
  sourceFreshness,
  toRecipeDraftInput,
  type Freshness,
  type MaterialReviewRow,
  type RecipeDraftInput,
  type ReviewAction,
  type ReviewState,
  type StepReviewRow,
} from '@/src/lib/videoDraft/reviewState';
import type { VideoReviewClipFailure } from '@/src/lib/videoReviewStore';
import type { AmountCandidate, DraftMaterialStatus, ReconcileDraft, TimeRange } from '@/src/shared/reconcile/types';

type ProvenanceForSave = ReturnType<typeof provenanceForSave>;

export type VideoDraftReviewProps = {
  draft: ReconcileDraft;
  nowMs: () => number;
  onConfirm: (input: RecipeDraftInput, provenance: ProvenanceForSave, state: ReviewState) => void;
  onCancel: () => void;
  /** Partial start failure. Shown above the coverage banner. */
  notice?: string;
  /** Japanese reasons for coverage 失敗 ranges. Memory only. */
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

function formatFailedRanges(ranges: TimeRange[], reasons: VideoReviewClipFailure[] | undefined): string {
  if (ranges.length === 0) return 'なし';
  return ranges
    .map((range) => {
      const label = formatRange(range);
      const reason = reasons?.find((item) => item.start === range[0] && item.end === range[1]);
      return reason ? `${label}（${reason.reasonJa}）` : label;
    })
    .join('、');
}

function candidateSourceLabel(candidate: AmountCandidate): string {
  if (candidate.provenance === 'summary_card') return '材料カード';
  if (candidate.source === 'description') return '概要欄';
  return '動画';
}

function reasonLabel(reason: string, state: ReviewState): string {
  if (reason === 'coverage_incomplete') return '未完了の範囲があります';
  if (reason === 'video_source_expired_or_unknown') return '動画の出典が期限切れか不明です';
  if (reason === 'description_source_expired_or_unknown') return '概要欄の出典が期限切れか不明です';
  const [code, rowId] = reason.split(':');
  const row = state.materials.find((item) => item.id === rowId);
  const name = row?.name ?? rowId ?? '';
  if (code === 'quantity_conflict') return `${name}: 分量の食い違いを選ぶか確認してください`;
  if (code === 'alias_candidate') return `${name}: 別名候補を確認してください`;
  if (code === 'quantity_missing') return `${name}: 分量なしを選ぶか確認してください`;
  if (code === 'description_only') return `${name}: 概要欄の分量を選ぶか、分量不明を確認してください`;
  if (code === 'from_summary_card') return `${name}: 材料カード由来の分量を選んでください`;
  if (code === 'draft_warnings') return '下書きの警告を確認してください';
  return reason;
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

function MaterialRowView({
  row,
  dispatch,
}: {
  row: MaterialReviewRow;
  dispatch: Dispatch<ReviewAction>;
}) {
  if (row.removed) return null;
  return (
    <View style={styles.card}>
      <View style={styles.badgeRow}>
        <Text style={styles.badge}>{STATUS_JA[row.status]}</Text>
        {row.flags.includes('from_summary_card') ? <Text style={styles.badgeWarn}>材料カード由来</Text> : null}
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
    </View>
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
  const reasons = useMemo(() => gate.reasons.map((reason) => reasonLabel(reason, state)), [gate.reasons, state]);
  const pendingDraftWarnings = state.warnings.filter(draftWarningNeedsAck);
  const draftWarningsAcked = isDraftWarningsAcknowledged(state);

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      {notice ? (
        <View style={styles.reasons}>
          <Text style={styles.reasonLine}>{notice}</Text>
        </View>
      ) : null}
      <View style={styles.banner}>
        <Text style={styles.bannerTitle}>範囲</Text>
        <Text style={styles.bannerLine}>処理済み {formatRanges(state.coverage.processed)}</Text>
        <Text style={styles.bannerLine}>失敗 {formatFailedRanges(state.coverage.failed, failedClips)}</Text>
        <Text style={styles.bannerLine}>未処理 {formatRanges(state.coverage.unprocessed)}</Text>
        {!state.coverage.complete ? <Text style={styles.warn}>未完了</Text> : null}
        {!state.coverage.complete && !state.acknowledgedIncomplete ? (
          <Pressable style={styles.secondary} onPress={() => dispatch({ type: 'acknowledgeIncomplete' })}>
            <Text style={styles.secondaryText}>未完了を確認した</Text>
          </Pressable>
        ) : null}
      </View>

      <Text style={styles.section}>材料</Text>
      {state.materials.map((row) => (
        <MaterialRowView key={row.id} row={row} dispatch={dispatch} />
      ))}

      <Text style={styles.section}>手順</Text>
      {state.steps.map((row) => (
        <StepRowView key={row.id} row={row} dispatch={dispatch} />
      ))}

      {pendingDraftWarnings.length > 0 ? (
        <View style={styles.banner}>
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
        </View>
      ) : null}

      <Text style={styles.section}>出典の新しさ</Text>
      <Text style={styles.bannerLine}>動画 {FRESHNESS_JA[freshness.video]}</Text>
      <Text style={styles.bannerLine}>概要欄 {FRESHNESS_JA[freshness.description]}</Text>

      {reasons.length > 0 ? (
        <View style={styles.reasons}>
          {reasons.map((line) => (
            <Text key={line} style={styles.reasonLine}>
              {line}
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
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: md3.surface },
  content: { padding: 16, paddingBottom: 48 },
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
    backgroundColor: '#fafafa',
    color: md3.onSurface,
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
  reasons: { marginTop: 12, backgroundColor: '#fff6e8', borderRadius: 8, padding: 10 },
  reasonLine: { color: '#6a4b00', fontSize: 13, lineHeight: 20 },
  primary: {
    marginTop: 16,
    backgroundColor: '#2f6fed',
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  primaryText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  disabled: { opacity: 0.45 },
  cancel: { marginTop: 8, alignItems: 'center', paddingVertical: 12 },
  cancelText: { color: md3.onSurfaceVariant, fontSize: 15 },
});
