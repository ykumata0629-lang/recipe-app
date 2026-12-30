import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { md3 } from '@/constants/theme';

import { VideoDraftReview } from '@/src/components/VideoDraftReview';
import { createRecipe } from '@/src/db/recipes';
import {
  clearVideoReviewSession,
  readCurrentVideoReviewSession,
  readVideoReviewSession,
} from '@/src/lib/videoReviewStore';

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default function VideoReviewScreen() {
  const params = useLocalSearchParams<{ reviewId?: string }>();
  const reviewId = firstParam(params.reviewId);
  const router = useRouter();
  const createdIdRef = useRef<string | null>(null);
  const session = reviewId ? readVideoReviewSession(reviewId) : readCurrentVideoReviewSession();

  if (!session) {
    return (
      <View style={styles.center}>
        <Text style={styles.body}>確認する下書きがありません</Text>
      </View>
    );
  }

  return (
    <VideoDraftReview
      draft={session.draft}
      nowMs={() => Date.now()}
      notice={session.notice}
      failedClips={session.failedClips}
      initialTitle={session.title ?? ''}
      sourceUrl={session.sourceUrl}
      videoId={session.videoId}
      modelId={session.modelId}
      onCancel={() => router.back()}
      onSave={async (recipe) => {
        const created = createdIdRef.current ?? (await createRecipe(recipe));
        createdIdRef.current = created;
        clearVideoReviewSession(reviewId);
        router.replace(`/recipe/${created}`);
      }}
    />
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, backgroundColor: md3.surface },
  body: { fontSize: 15, color: md3.onSurface },
});
