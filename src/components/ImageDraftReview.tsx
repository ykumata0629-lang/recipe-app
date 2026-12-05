import { useRef, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { md3 } from '@/constants/theme';
import type { ImageRecipeDraft } from '@/src/lib/imageImport/types';
import {
  acknowledgeAmount,
  acknowledgeUncertain,
  confirmBlockers,
  initImageReviewState,
  pageLabel,
  textAppearsInUncertain,
  UNKNOWN_AMOUNT_LABEL,
  UNCERTAIN_TITLE,
  type ImageReviewState,
} from '@/src/lib/imageDraft/reviewState';

type AnchorHandle = ComponentRef<typeof View>;

export type ImageDraftReviewProps = {
  recipe: ImageRecipeDraft;
  onConfirm: (state: ImageReviewState) => void;
  onCancel: () => void;
};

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
        if (typeof scroll.scrollTo === 'function') scroll.scrollTo({ y: Math.max(0, y - 8), animated: true });
      },
      () => undefined,
    );
  } catch {
    // measureLayout is unavailable in tests.
  }
}

function servingsLine(state: ImageReviewState): string {
  if (state.servings == null) {
    const printed = state.servingsText?.trim() ?? '';
    if (printed) return `人数不明（${printed}）`;
    return '人数不明';
  }
  if (state.servingsText) return state.servingsText;
  return `${state.servings}人分`;
}

/**
 * Photo-draft review. Same confirmation gate as the video review:
 * the summary counts what is still unconfirmed, and confirm stays off
 * until every unknown amount and the uncertain block are acknowledged.
 * A missing amount is never filled in.
 */
export function ImageDraftReview({ recipe, onConfirm, onCancel }: ImageDraftReviewProps) {
  const [state, setState] = useState(() => initImageReviewState(recipe));
  const blockers = confirmBlockers(state);
  const remaining = blockers.length;
  const anchors = useRef(new Map<string, AnchorHandle>());
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const contentRef = useRef<AnchorHandle | null>(null);
  const cycleIndex = useRef(0);

  function onSummaryPress() {
    if (blockers.length === 0) return;
    const index = cycleIndex.current % blockers.length;
    cycleIndex.current = (index + 1) % blockers.length;
    const blocker = blockers[index];
    if (!blocker) return;
    const key = blocker.kind === 'uncertain' ? 'uncertain' : blocker.id;
    scrollAnchorIntoContent(scrollRef.current, contentRef.current, anchors.current.get(key) ?? null);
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
      >
        <View ref={contentRef} collapsable={false} style={styles.contentInner}>
          <Text style={styles.title}>{state.title || '無題'}</Text>
          <Text style={styles.hint}>{servingsLine(state)}</Text>

          {state.uncertain.length > 0 ? (
            <View
              ref={(node) => {
                if (node) anchors.current.set('uncertain', node);
                else anchors.current.delete('uncertain');
              }}
              collapsable={false}
              style={[styles.card, !state.uncertainAcknowledged ? styles.cardUnresolved : null]}
            >
              <Text style={styles.bannerTitle}>{UNCERTAIN_TITLE}</Text>
              {state.uncertain.map((line, index) => (
                <Text key={`${line}-${index}`} style={styles.warn}>
                  {line}
                </Text>
              ))}
              {!state.uncertainAcknowledged ? (
                <Pressable
                  accessibilityRole="button"
                  style={styles.secondary}
                  onPress={() => setState((current) => acknowledgeUncertain(current))}
                >
                  <Text style={styles.secondaryText}>読み取りを確認した</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          <Text style={styles.section}>材料</Text>
          {state.ingredients.map((row) => {
            const unknown = row.amountText == null;
            const unresolved = unknown && !row.acknowledged;
            const mentioned = textAppearsInUncertain(
              [row.name, row.amountText, row.group, row.note],
              state.uncertain,
            );
            const page = pageLabel(row.imageIndex);
            return (
              <View
                key={row.id}
                ref={(node) => {
                  if (node) anchors.current.set(row.id, node);
                  else anchors.current.delete(row.id);
                }}
                collapsable={false}
                style={[styles.card, unresolved ? styles.cardUnresolved : null]}
              >
                <View style={styles.badgeRow}>
                  {page ? <Text style={styles.badge}>{page}</Text> : null}
                  {row.group ? <Text style={styles.badge}>{row.group}</Text> : null}
                  {mentioned ? <Text style={styles.badgeWarn}>読み取りに自信がない</Text> : null}
                </View>
                <Text style={styles.name}>{row.name}</Text>
                <Text style={unknown ? styles.unknown : styles.amount}>
                  {row.amountText ?? UNKNOWN_AMOUNT_LABEL}
                </Text>
                {row.note ? <Text style={styles.hint}>{row.note}</Text> : null}
                {unresolved ? (
                  <Pressable
                    accessibilityRole="button"
                    style={styles.secondary}
                    onPress={() => setState((current) => acknowledgeAmount(current, row.id))}
                  >
                    <Text style={styles.secondaryText}>分量不明を確認した</Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}

          <Text style={styles.section}>手順</Text>
          {state.steps.map((step, index) => {
            const page = pageLabel(step.imageIndex);
            const mentioned = textAppearsInUncertain([step.heading, step.text], state.uncertain);
            return (
              <View key={step.id} style={[styles.card, mentioned ? styles.cardMentioned : null]}>
                <View style={styles.badgeRow}>
                  <Text style={styles.badge}>{`${index + 1}`}</Text>
                  {page ? <Text style={styles.badge}>{page}</Text> : null}
                  {mentioned ? <Text style={styles.badgeWarn}>読み取りに自信がない</Text> : null}
                </View>
                {step.heading ? <Text style={styles.stepHeading}>{step.heading}</Text> : null}
                <Text style={styles.stepBody}>{step.text}</Text>
              </View>
            );
          })}

          <Pressable
            accessibilityRole="button"
            style={[styles.primary, remaining > 0 && styles.disabled]}
            disabled={remaining > 0}
            onPress={() => {
              if (confirmBlockers(state).length > 0) return;
              onConfirm(state);
            }}
          >
            <Text style={styles.primaryText}>この内容で確認する</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.cancel} onPress={onCancel}>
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
  title: { fontSize: 20, fontWeight: '800', color: md3.onSurface },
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
  cardMentioned: { backgroundColor: '#fff6e8' },
  bannerTitle: { fontSize: 13, fontWeight: '700', color: md3.onSurface, marginBottom: 4 },
  warn: { marginTop: 6, color: '#8a4b00', fontWeight: '700', fontSize: 14, lineHeight: 20 },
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
  name: { fontSize: 16, fontWeight: '700', color: md3.onSurface },
  amount: { marginTop: 4, fontSize: 15, color: md3.onSurface },
  unknown: { marginTop: 4, fontSize: 15, fontWeight: '700', color: '#8a4b00' },
  hint: { marginTop: 4, fontSize: 12, color: md3.onSurfaceVariant, lineHeight: 18 },
  stepHeading: { fontSize: 16, fontWeight: '700', color: md3.onSurface, marginBottom: 4 },
  stepBody: { fontSize: 15, color: md3.onSurface, lineHeight: 22 },
  secondary: {
    marginTop: 10,
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: 'center',
    backgroundColor: md3.surfaceContainerHigh,
  },
  secondaryText: { color: md3.onSurface, fontWeight: '700' },
  primary: {
    marginTop: 20,
    backgroundColor: md3.primary,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  primaryText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  disabled: { opacity: 0.4 },
  cancel: { marginTop: 8, paddingVertical: 12, alignItems: 'center' },
  cancelText: { color: '#555', fontWeight: '600' },
});
