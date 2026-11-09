import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { VideoDraftReview } from '@/src/components/VideoDraftReview';
import { md3 } from '@/constants/theme';
import type { RecipeDraftInput } from '@/src/lib/videoDraft/reviewState';
import type { ReconcileDraft } from '@/src/shared/reconcile/types';

export default function VideoDraftDevRoute() {
  if (!__DEV__) {
    return (
      <View style={styles.center}>
        <Text style={styles.body}>この画面は開発用です</Text>
      </View>
    );
  }
  const demo = require('@/src/dev/fixtures/videoDraftDemo') as typeof import('@/src/dev/fixtures/videoDraftDemo');
  return <VideoDraftDevBody draft={demo.videoDraftDemo()} />;
}

const SIMULATED_NOW = Date.parse('2026-06-01T00:00:00.000Z');

function VideoDraftDevBody({ draft }: { draft: ReconcileDraft }) {
  const router = useRouter();
  const [preview, setPreview] = useState<RecipeDraftInput | null>(null);
  const [realClock, setRealClock] = useState(false);

  if (preview) {
    return (
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        <Text style={styles.title}>架空データで確認する試作（動画取り込みはまだ動きません）</Text>
        <Text style={styles.note}>保存連携は未実装</Text>
        <Text style={styles.json}>{JSON.stringify(preview, null, 2)}</Text>
        <Pressable style={styles.cancel} onPress={() => router.back()}>
          <Text style={styles.cancelText}>戻る</Text>
        </Pressable>
      </ScrollView>
    );
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>架空データで確認する試作（動画取り込みはまだ動きません）</Text>
      <Text style={styles.clockLabel}>
        {realClock ? '時計: 実時間' : '時計: 固定（シミュレーション 2026-06-01）'}
      </Text>
      <Pressable style={styles.clockToggle} onPress={() => setRealClock((current) => !current)}>
        <Text style={styles.clockToggleText}>
          {realClock ? '時計: 固定（シミュレーション 2026-06-01）' : '時計: 実時間'}
        </Text>
      </Pressable>
      <VideoDraftReview
        draft={draft}
        nowMs={realClock ? () => Date.now() : () => SIMULATED_NOW}
        onConfirm={(input) => setPreview(input)}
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
  clockToggleText: { fontSize: 13, color: '#2f6fed', fontWeight: '700' },
  body: { fontSize: 16, color: md3.onSurface },
  note: { marginTop: 12, color: md3.onSurfaceVariant, fontSize: 14 },
  json: {
    marginTop: 12,
    fontSize: 12,
    lineHeight: 18,
    color: md3.onSurface,
    fontFamily: 'monospace',
  },
  cancel: { marginTop: 16, alignItems: 'center', paddingVertical: 12 },
  cancelText: { color: md3.onSurfaceVariant, fontSize: 15 },
});
