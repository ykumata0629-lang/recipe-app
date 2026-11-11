import { useLocalSearchParams, useRouter } from 'expo-router';
import { Alert, StyleSheet, Text, View } from 'react-native';

import { VideoDraftReview } from '@/src/components/VideoDraftReview';
import { GEMINI_MODEL_ID } from '@/src/shared/gemini/constants';
import { putConfirmedVideoDraft } from '@/src/lib/videoDraft/confirmedDraftStore';
import { buildConfirmedSession } from '@/src/lib/videoDraft/toEditHandoff';
import {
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
      onCancel={() => router.back()}
      onConfirm={(_input, _provenance, state) => {
        const now = new Date();
        const built = buildConfirmedSession(state, now.getTime(), {
          sourceUrl: session.sourceUrl,
          videoId: session.videoId,
          modelId: GEMINI_MODEL_ID,
          label: 'production',
          createdAtIso: now.toISOString(),
        });
        if (!built.ok) {
          Alert.alert('編集へ進めません', built.reasons.join('\n'));
          return;
        }
        const id = putConfirmedVideoDraft(built.session);
        router.replace({ pathname: '/recipe/edit', params: { videoDraftId: id } });
      }}
    />
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  body: { fontSize: 15, color: '#333' },
});
