import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { md3 } from '@/constants/theme';
import { ImageDraftReview } from '@/src/components/ImageDraftReview';
import { putConfirmedImageDraft } from '@/src/lib/imageDraft/confirmedDraftStore';
import { buildConfirmedImageSession } from '@/src/lib/imageDraft/toEditHandoff';
import type { ImageReviewState } from '@/src/lib/imageDraft/reviewState';
import {
  readCurrentImageReviewSession,
  readImageReviewSession,
  selectImageReviewRecipe,
} from '@/src/lib/imageReviewStore';

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default function ImageReviewScreen() {
  const params = useLocalSearchParams<{ reviewId?: string }>();
  const reviewId = firstParam(params.reviewId);
  const router = useRouter();
  const confirmedRef = useRef(false);
  const session = reviewId ? readImageReviewSession(reviewId) : readCurrentImageReviewSession();
  const [index, setIndex] = useState(session?.selectedIndex ?? 0);

  if (!session || session.recipes.length === 0) {
    return (
      <View style={styles.center}>
        <Text style={styles.body}>確認する下書きがありません</Text>
      </View>
    );
  }

  const selected = session.recipes[index] ?? session.recipes[0]!;

  function choose(next: number) {
    if (!session) return;
    selectImageReviewRecipe(session.id, next);
    setIndex(next);
    confirmedRef.current = false;
  }

  function onConfirm(state: ImageReviewState) {
    if (!session || confirmedRef.current) return;
    confirmedRef.current = true;
    const now = new Date();
    const built = buildConfirmedImageSession(state, {
      modelId: session.modelId || null,
      createdAtIso: now.toISOString(),
    });
    const id = putConfirmedImageDraft(built);
    router.replace({ pathname: '/recipe/edit', params: { imageDraftId: id } });
  }

  return (
    <View style={styles.screen}>
      {session.recipes.length >= 2 ? (
        <View style={styles.picker}>
          <Text style={styles.pickerTitle}>レシピを選択</Text>
          {session.recipes.map((recipe, recipeIndex) => {
            const active = recipeIndex === index;
            return (
              <Pressable
                key={`${recipe.title}-${recipeIndex}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={[styles.choice, active ? styles.choiceActive : null]}
                onPress={() => choose(recipeIndex)}
              >
                <Text style={styles.choiceTitle}>{recipe.title || '無題'}</Text>
                <Text style={styles.choiceHint}>
                  材料 {recipe.ingredients.length} · 手順 {recipe.steps.length}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      <ImageDraftReview key={index} recipe={selected} onConfirm={onConfirm} onCancel={() => router.back()} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: md3.surface },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, backgroundColor: md3.surface },
  body: { fontSize: 15, color: md3.onSurface },
  picker: {
    paddingHorizontal: 16,
    paddingTop: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: md3.outlineVariant,
  },
  pickerTitle: { fontSize: 13, fontWeight: '700', color: '#555', marginBottom: 8 },
  choice: {
    borderWidth: 1,
    borderColor: md3.outlineVariant,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 8,
    backgroundColor: md3.surfaceContainerLowest,
  },
  choiceActive: { borderColor: md3.primary, backgroundColor: '#fff6e8' },
  choiceTitle: { fontSize: 15, fontWeight: '700', color: md3.onSurface },
  choiceHint: { marginTop: 2, fontSize: 12, color: md3.onSurfaceVariant },
});
