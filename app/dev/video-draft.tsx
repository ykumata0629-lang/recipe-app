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

function VideoDraftDevBody({ draft }: { draft: ReconcileDraft }) {
  const router = useRouter();
  const [preview, setPreview] = useState<RecipeDraftInput | null>(null);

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
      <VideoDraftReview
        draft={draft}
        nowMs={() => Date.parse('2026-06-01T00:00:00.000Z')}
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
