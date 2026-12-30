import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { VideoDraftReview } from '@/src/components/VideoDraftReview';
import { md3 } from '@/constants/theme';
import { putConfirmedVideoDraft } from '@/src/lib/videoDraft/confirmedDraftStore';
import { toRecipeDraftInput, type RecipeDraftInput, type ReviewState } from '@/src/lib/videoDraft/reviewState';
import { buildConfirmedSession } from '@/src/lib/videoDraft/toEditHandoff';
import type { ReconcileDraft } from '@/src/shared/reconcile/types';

export default function VideoDraftDevRoute() {
  if (!__DEV__) {
    return (
      <View style={styles.center}>
        <Text style={styles.body}>この画面は開発用です</Text>
      </View>
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded only in dev
  const demo = require('@/src/dev/fixtures/videoDraftDemo') as typeof import('@/src/dev/fixtures/videoDraftDemo');
  return <VideoDraftDevBody draft={demo.videoDraftDemo()} />;
}

const SIMULATED_NOW = Date.parse('2026-06-01T00:00:00.000Z');

type HeldPreview = { input: RecipeDraftInput; state: ReviewState };

function VideoDraftDevBody({ draft }: { draft: ReconcileDraft }) {
  const router = useRouter();
  const [preview, setPreview] = useState<HeldPreview | null>(null);
  const [realClock, setRealClock] = useState(false);
  const [simulatedNow, setSimulatedNow] = useState(SIMULATED_NOW);
  const realClockRef = useRef(realClock);
  const simulatedNowRef = useRef(simulatedNow);
  useEffect(() => {
    realClockRef.current = realClock;
    simulatedNowRef.current = simulatedNow;
  }, [realClock, simulatedNow]);

  const readNowMs = () => (realClockRef.current ? Date.now() : simulatedNowRef.current);

  const openConfirmedInEditor = () => {
    if (!preview) return;
    const nowMs = readNowMs();
    const built = buildConfirmedSession(preview.state, nowMs, {
      sourceUrl: null,
      label: 'synthetic',
      createdAtIso: new Date(nowMs).toISOString(),
    });
    if (!built.ok) {
      Alert.alert('編集へ進めません', built.reasons.join('\n'));
      return;
    }
    const id = putConfirmedVideoDraft(built.session);
    router.push(`/recipe/edit?videoDraftId=${id}`);
  };

  const clockControls = (
    <>
      <Text style={styles.clockLabel}>
        {realClock ? '時計: 実時間' : '時計: 固定（シミュレーション 2026-06-01）'}
      </Text>
      <Pressable style={styles.clockToggle} onPress={() => setRealClock((current) => !current)}>
        <Text style={styles.clockToggleText}>
          {realClock ? '時計: 固定（シミュレーション 2026-06-01）' : '時計: 実時間'}
        </Text>
      </Pressable>
      {realClock ? null : (
        <Pressable
          style={styles.clockToggle}
          onPress={() => setSimulatedNow((current) => current + 60_000)}
        >
          <Text style={styles.clockToggleText}>シミュレーションを1分進める</Text>
        </Pressable>
      )}
    </>
  );

  if (preview) {
    return (
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        <Text style={styles.title}>架空データで確認する試作（動画取り込みはまだ動きません）</Text>
        {clockControls}
        <Text style={styles.note}>保存連携は未実装</Text>
        <Text style={styles.note}>
          本番の動画APIも、Gemini由来の出典をデータベースへ残す処理も、まだつながっていません。
        </Text>
        <Text style={styles.json}>{JSON.stringify(preview.input, null, 2)}</Text>
        <Pressable style={styles.editLink} onPress={openConfirmedInEditor}>
          <Text style={styles.editLinkText}>確認済み下書きを編集へ</Text>
        </Pressable>
        <Pressable style={styles.cancel} onPress={() => router.back()}>
          <Text style={styles.cancelText}>戻る</Text>
        </Pressable>
      </ScrollView>
    );
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>架空データで確認する試作（動画取り込みはまだ動きません）</Text>
      {clockControls}
      <VideoDraftReview
        draft={draft}
        nowMs={readNowMs}
        onSave={(_recipe, state) => setPreview({ input: toRecipeDraftInput(state, readNowMs()), state })}
        onCancel={() => router.back()}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: md3.surface },
  content: { padding: 16, paddingBottom: 40 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, backgroundColor: md3.surface },
  title: {
    fontSize: 16,
    fontWeight: '700',
    color: md3.onSurface,
    paddingHorizontal: 16,
    paddingTop: 12,
    lineHeight: 22,
  },
  clockLabel: {
    marginTop: 8,
    paddingHorizontal: 16,
    fontSize: 13,
    fontWeight: '700',
    color: md3.onSurface,
  },
  clockToggle: { marginTop: 6, marginHorizontal: 16, alignSelf: 'flex-start', paddingVertical: 6 },
  clockToggleText: { fontSize: 13, color: md3.primary, fontWeight: '700' },
  body: { fontSize: 16, color: md3.onSurface },
  note: { marginTop: 12, color: md3.onSurfaceVariant, fontSize: 14 },
  json: {
    marginTop: 12,
    fontSize: 12,
    lineHeight: 18,
    color: md3.onSurface,
    fontFamily: 'monospace',
  },
  editLink: {
    marginTop: 16,
    backgroundColor: md3.primary,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  editLinkText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  cancel: { marginTop: 16, alignItems: 'center', paddingVertical: 12 },
  cancelText: { color: md3.onSurfaceVariant, fontSize: 15 },
});
