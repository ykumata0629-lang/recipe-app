import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import {
  clearYoutubeDerivedData,
  getRecipe,
  softDeleteRecipe,
  type RecipeDetail,
} from '@/src/db';
import { md3 } from '@/constants/theme';
import { formatIngredientLine } from '@/src/lib/ingredientLineDisplay';
import { goHome, isOpenableUrl, openExternalUrl } from '@/src/lib/navigation';
import { formatRecipeShareText } from '@/src/lib/recipeShareText';
import { formatQuantity, scaleQuantity } from '@/src/lib/scale';
import { youtubeRetentionLabel } from '@/src/lib/youtubeRetentionLabel';
import {
  DELETE_YOUTUBE_DATA_LABEL,
  REFRESH_YOUTUBE_LABEL,
  YOUTUBE_ATTRIBUTION_TEXT,
} from '@/src/shared/youtube/constants';
import { classifyYoutubeUrl } from '@/src/shared/youtube/videoId';

export default function RecipeDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const [recipe, setRecipe] = useState<RecipeDetail | null>(null);
  const [servings, setServings] = useState(1);
  const [loading, setLoading] = useState(true);
  // Servings are reset only when a different recipe (or a changed base) loads,
  // so returning from edit or another screen keeps the user's scaling.
  const servingsBase = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const r = await getRecipe(id);
      setRecipe(r);
      const baseKey = r && !r.servings_unknown ? `${r.id}:${r.servings}` : null;
      if (r && baseKey !== servingsBase.current) {
        servingsBase.current = baseKey;
        if (!r.servings_unknown) setServings(r.servings);
      }
    } catch (error) {
      Alert.alert('読み込みエラー', error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const servingsUnknown = recipe?.servings_unknown === true;
  const baseServings = recipe?.servings ?? 1;

  const scaledIngredients = useMemo(() => {
    if (!recipe) return [];
    return recipe.ingredients.map((ing) => {
      const q = servingsUnknown
        ? ing.quantity
        : scaleQuantity(ing.quantity, baseServings, servings);
      return {
        ...ing,
        displayQty: formatQuantity(q),
      };
    });
  }, [recipe, baseServings, servings, servingsUnknown]);

  const youtubeVideo =
    recipe?.source_url != null && classifyYoutubeUrl(recipe.source_url).kind === 'video';
  const apiDerived = recipe?.api_source === 'youtube';

  const onRefetch = () => {
    if (!recipe) return;
    router.push({ pathname: '/recipe/import', params: { recipeId: recipe.id } });
  };

  const onClearYoutube = () => {
    if (!recipe) return;
    Alert.alert(
      DELETE_YOUTUBE_DATA_LABEL,
      'YouTubeから取得したタイトル・説明・材料・手順と、API由来の人数・時間・画像を端末から消します。自分で入れた人数・時間・画像と、メモ・出典URLは残します。',
      [
        { text: 'キャンセル', style: 'cancel' },
        {
          text: '削除',
          style: 'destructive',
          onPress: async () => {
            try {
              await clearYoutubeDerivedData(recipe.id);
              await load();
            } catch (error) {
              Alert.alert('削除できません', error instanceof Error ? error.message : String(error));
            }
          },
        },
      ],
    );
  };

  const retentionLabel = recipe
    ? youtubeRetentionLabel({
        apiSource: recipe.api_source,
        expiresAt: recipe.api_expires_at,
        now: new Date(),
      })
    : null;

  const onShareText = async () => {
    if (!recipe) return;
    const message = formatRecipeShareText({
      title: recipe.title,
      servingsLabel: servingsUnknown ? '人数不明' : `${servings}人分`,
      ingredients: scaledIngredients.map((ing) => ({
        name: ing.name,
        quantityLabel: ing.displayQty,
        unit: ing.unit,
        note: ing.note,
      })),
      steps: recipe.steps.map((step) => step.text),
      sourceUrl: recipe.source_url,
      attribution: recipe.api_source === 'youtube' ? YOUTUBE_ATTRIBUTION_TEXT : null,
    });
    try {
      const result = await Share.share({ message });
      if (result.action === Share.dismissedAction) return;
    } catch {
      Alert.alert('共有できません', 'テキストの共有を完了できませんでした。');
    }
  };

  const onDelete = () => {
    if (!recipe) return;
    Alert.alert('削除の確認', `「${recipe.title}」を削除しますか？`, [
      { text: 'キャンセル', style: 'cancel' },
      {
        text: '削除',
        style: 'destructive',
        onPress: async () => {
          try {
            await softDeleteRecipe(recipe.id);
            goHome();
          } catch (error) {
            Alert.alert('削除できません', error instanceof Error ? error.message : String(error));
          }
        },
      },
    ]);
  };

  if (loading && !recipe) {
    return (
      <View style={styles.centered}>
        <Text>読み込み中…</Text>
      </View>
    );
  }

  if (!recipe) {
    return (
      <View style={styles.centered}>
        <Text>レシピが見つかりません</Text>
        <Pressable onPress={goHome} accessibilityRole="button" style={styles.linkBtn}>
          <Text style={styles.linkBtnText}>一覧へ戻る</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={styles.title}>{recipe.title}</Text>
      <Text style={styles.metaLine}>
        {servingsUnknown ? '人数不明' : `${recipe.servings} 人分`}
        {recipe.total_minutes != null && recipe.total_minutes > 0
          ? ` · ${recipe.total_minutes} 分`
          : ''}
      </Text>
      {retentionLabel ? <Text style={styles.retention}>{retentionLabel}</Text> : null}
      {recipe.description ? (
        <Text style={styles.description}>{recipe.description}</Text>
      ) : null}

      <View style={styles.actions}>
        <Pressable
          style={styles.secondaryBtn}
          accessibilityRole="button"
          onPress={() =>
            router.push({ pathname: '/recipe/edit', params: { id: recipe.id } })
          }
        >
          <Text style={styles.secondaryBtnText}>編集</Text>
        </Pressable>
        <Pressable
          style={styles.secondaryBtn}
          accessibilityRole="button"
          onPress={() => router.push({ pathname: '/recipe/chat', params: { id: recipe.id } })}
        >
          <Text style={styles.secondaryBtnText}>AIと相談して直す</Text>
        </Pressable>
        <Pressable
          style={styles.secondaryBtn}
          accessibilityRole="button"
          accessibilityLabel="テキストで共有"
          onPress={() => {
            void onShareText();
          }}
        >
          <Text style={styles.secondaryBtnText}>テキストで共有</Text>
        </Pressable>
        <Pressable style={styles.dangerBtn} onPress={onDelete} accessibilityRole="button" accessibilityLabel="レシピを削除">
          <Text style={styles.dangerBtnText}>削除</Text>
        </Pressable>
      </View>

      {youtubeVideo || apiDerived ? (
        <View style={styles.actions}>
          <Pressable style={styles.secondaryBtn} onPress={onRefetch} accessibilityRole="button">
            <Text style={styles.secondaryBtnText}>{REFRESH_YOUTUBE_LABEL}</Text>
          </Pressable>
          {apiDerived ? (
            <Pressable style={styles.dangerBtn} onPress={onClearYoutube} accessibilityRole="button">
              <Text style={styles.dangerBtnText}>{DELETE_YOUTUBE_DATA_LABEL}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <View style={styles.servingsRow}>
        <Text style={styles.sectionTitle}>人数</Text>
        {servingsUnknown ? (
          <Text style={styles.baseHint}>人数が未設定のため、分量はスケールしません。</Text>
        ) : (
          <>
            <View style={styles.stepper}>
              <Pressable
                style={styles.stepBtn}
                accessibilityRole="button"
                accessibilityLabel="人数を減らす"
                hitSlop={4}
                onPress={() => setServings((s) => Math.max(1, Math.round((s - 1) * 10) / 10))}
              >
                <Text style={styles.stepBtnText}>−</Text>
              </Pressable>
              <Text style={styles.servingsValue} accessibilityLabel={`${servings}人分`}>{servings}</Text>
              <Pressable
                style={styles.stepBtn}
                accessibilityRole="button"
                accessibilityLabel="人数を増やす"
                hitSlop={4}
                onPress={() => setServings((s) => Math.round((s + 1) * 10) / 10)}
              >
                <Text style={styles.stepBtnText}>＋</Text>
              </Pressable>
            </View>
            <Text style={styles.baseHint}>基準: {baseServings} 人分</Text>
          </>
        )}
      </View>

      <Text style={styles.sectionTitle}>材料</Text>
      {scaledIngredients.length === 0 ? (
        <Text style={styles.muted}>材料なし</Text>
      ) : (
        scaledIngredients.map((ing) => {
          const line = formatIngredientLine({
            quantityLabel: ing.displayQty,
            unit: ing.unit,
            note: ing.note,
          });
          return (
            <View key={ing.id} style={styles.ingRow}>
              <View style={styles.ingMain}>
                <Text style={styles.ingName}>{ing.name}</Text>
                {line.note ? <Text style={styles.ingNote}>{line.note}</Text> : null}
              </View>
              <Text style={styles.ingQty}>{line.amount ?? line.missing ?? ''}</Text>
            </View>
          );
        })
      )}

      <Text style={[styles.sectionTitle, { marginTop: 20 }]}>手順</Text>
      {recipe.steps.length === 0 ? (
        <Text style={styles.muted}>手順なし</Text>
      ) : (
        recipe.steps.map((step, idx) => (
          <View key={step.id} style={styles.stepRow}>
            <Text style={styles.stepNum}>{idx + 1}</Text>
            <Text style={styles.stepText}>{step.text}</Text>
          </View>
        ))
      )}

      {recipe.tags.length > 0 && (
        <>
          <Text style={[styles.sectionTitle, { marginTop: 20 }]}>タグ</Text>
          <View style={styles.tagWrap}>
            {recipe.tags.map((t) => (
              <View key={t.id} style={styles.tag}>
                <Text style={styles.tagText}>{t.name}</Text>
              </View>
            ))}
          </View>
        </>
      )}

      {recipe.notes ? (
        <>
          <Text style={[styles.sectionTitle, { marginTop: 20 }]}>メモ</Text>
          <Text style={styles.notes}>{recipe.notes}</Text>
        </>
      ) : null}

      {apiDerived ? (
        <>
          <Text style={[styles.sectionTitle, { marginTop: 20 }]}>{YOUTUBE_ATTRIBUTION_TEXT}</Text>
          {recipe.api_channel_title ? (
            <Text style={styles.notes}>{recipe.api_channel_title}</Text>
          ) : null}
          {recipe.source_url ? (
            <Pressable
              onPress={() => void openExternalUrl(recipe.source_url)}
              disabled={!isOpenableUrl(recipe.source_url)}
              accessibilityRole="link"
            >
              <Text style={styles.url}>{recipe.source_url}</Text>
            </Pressable>
          ) : null}
        </>
      ) : recipe.source_url ? (
        <>
          <Text style={[styles.sectionTitle, { marginTop: 20 }]}>出典</Text>
          <Pressable
              onPress={() => void openExternalUrl(recipe.source_url)}
              disabled={!isOpenableUrl(recipe.source_url)}
              accessibilityRole="link"
            >
            <Text style={styles.url}>{recipe.source_url}</Text>
          </Pressable>
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: md3.surface },
  content: { padding: 16, paddingBottom: 40 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
  title: { fontSize: 24, fontWeight: '800', color: md3.onSurface },
  metaLine: { marginTop: 6, fontSize: 14, color: '#666' },
  description: { marginTop: 8, fontSize: 15, color: '#444', lineHeight: 22 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 14 },
  secondaryBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: 8,
    backgroundColor: md3.primaryContainer,
  },
  secondaryBtnText: { color: md3.onPrimaryContainer, fontWeight: '600' },
  dangerBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: 8,
    backgroundColor: '#fdecea',
  },
  dangerBtnText: { color: md3.error, fontWeight: '600' },
  servingsRow: { marginTop: 20, marginBottom: 8 },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#222',
    marginBottom: 8,
  },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  stepBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: md3.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBtnText: { color: '#fff', fontSize: 22, fontWeight: '700', lineHeight: 24 },
  servingsValue: { fontSize: 22, fontWeight: '700', color: md3.onSurface, minWidth: 40, textAlign: 'center' },
  baseHint: { marginTop: 6, color: '#888', fontSize: 12 },
  ingRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#eee',
    gap: 12,
  },
  ingMain: { flex: 1 },
  ingName: { fontSize: 15, color: '#222' },
  ingNote: { marginTop: 2, fontSize: 13, color: '#666' },
  ingQty: { fontSize: 15, color: '#444', fontWeight: '600' },
  retention: { marginTop: 8, fontSize: 14, lineHeight: 20, color: '#555' },
  muted: { color: '#888', fontSize: 14 },
  stepRow: { flexDirection: 'row', gap: 10, marginBottom: 12 },
  stepNum: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: md3.primary,
    color: '#fff',
    textAlign: 'center',
    lineHeight: 26,
    fontWeight: '700',
    overflow: 'hidden',
  },
  stepText: { flex: 1, fontSize: 15, lineHeight: 22, color: '#222' },
  tagWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tag: {
    backgroundColor: '#e8e8ec',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
  },
  tagText: { fontSize: 13, color: '#333' },
  notes: { fontSize: 15, lineHeight: 22, color: '#333' },
  url: { color: md3.primary, fontSize: 14 },
  linkBtn: {
    marginTop: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    backgroundColor: md3.primary,
    borderRadius: 8,
  },
  linkBtnText: { color: '#fff', fontWeight: '600' },
});
