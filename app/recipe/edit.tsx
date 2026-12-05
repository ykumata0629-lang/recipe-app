import { useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import {
  createRecipe,
  getRecipe,
  updateRecipe,
} from '@/src/db/recipes';
import { md3 } from '@/constants/theme';
import { goBackOrHome } from '@/src/lib/navigation';
import { useKeyboardOffset } from '@/src/lib/useKeyboardOffset';
import type { IngredientInput, StepInput, YoutubeApiColumns } from '@/src/db/types';
import { originAfterEdit } from '@/src/lib/fieldOrigin';
import { clearImportSession, readImportSession } from '@/src/lib/importDraftStore';
import { clearChatDraft, readChatDraft } from '@/src/lib/recipeChat/draftStore';
import {
  clearConfirmedImageDraft,
  readConfirmedImageDraft,
} from '@/src/lib/imageDraft/confirmedDraftStore';
import { assertImageDraftSaveAllowed, type ImageDraftSaveSession } from '@/src/lib/imageDraft/saveGuard';
import { imageEditorNotes } from '@/src/lib/imageDraft/toEditHandoff';
import { toImageRecipeInput } from '@/src/lib/imageDraft/toRecipeInput';
import {
  clearConfirmedVideoDraft,
  readConfirmedVideoDraft,
  type ConfirmedVideoDraftLabel,
} from '@/src/lib/videoDraft/confirmedDraftStore';
import { parseEditRouteParams } from '@/src/lib/videoDraft/routeParams';
import { assertVideoDraftSaveAllowed, type VideoDraftSaveSession } from '@/src/lib/videoDraft/saveGuard';
import { toRecipeInput } from '@/src/lib/videoDraft/toRecipeInput';
import type { RecipeDraftInput } from '@/src/lib/videoDraft/reviewState';
import type { ParsedIngredient } from '@/src/shared/parse/ingredientLine';
import { commitDecimalQuantity, parseDecimalQuantity } from '@/src/shared/parse/quantity';
import type { FieldOrigin } from '@/src/shared/youtube/derivedFields';
import { provenanceToApiColumns } from '@/src/shared/youtube/provenance';
import { mergeRefreshedDraft, type RefreshMerged } from '@/src/shared/youtube/refresh';

type IngRow = IngredientInput & { key: string; quantityText: string };
type StepRow = StepInput & { key: string };

let keySeq = 0;
function nextKey(prefix: string): string {
  keySeq += 1;
  return `${prefix}-${keySeq}`;
}

function blankIngredient(): IngRow {
  return { key: nextKey('ing'), name: '', quantity: null, quantityText: '', unit: '', note: '' };
}

function blankStep(): StepRow {
  return { key: nextKey('step'), text: '' };
}

function toIngRows(items: ParsedIngredient[]): IngRow[] {
  if (items.length === 0) return [blankIngredient()];
  return items.map((item) => ({
    key: nextKey('ing'),
    name: item.name,
    quantity: item.quantity,
    quantityText: item.quantity == null ? '' : String(item.quantity),
    unit: item.unit ?? '',
    note: item.quantity == null ? item.raw : (item.note ?? ''),
  }));
}

function draftForGeminiSave(
  items: IngredientInput[],
  stepItems: { text: string }[],
): RecipeDraftInput {
  return {
    ingredients: items.map((item) => ({
      name: item.name,
      quantity: item.quantity ?? null,
      unit: item.unit ?? null,
      note: item.note ?? null,
      raw: item.note ?? '',
    })),
    steps: stepItems,
  };
}

function toStepRows(items: { text: string }[]): StepRow[] {
  if (items.length === 0) return [blankStep()];
  return items.map((item) => ({ key: nextKey('step'), text: item.text }));
}

const IMPORT_MISS = '取り込み用の下書きが見つかりません。もう一度URLから取り込んでください。';
const VIDEO_SAVE_MISSING = '動画下書きの確認情報がないため保存できません。';
const VIDEO_SAVE_STALE = '出典の期限が切れているか不明なため保存できません。';
const IMAGE_MISS = '写真の下書きが見つかりません。もう一度写真を選んでください。';
const IMAGE_SAVE_MISSING = '写真の下書きが見つからないため保存できません。';
const ROUTE_AMBIGUOUS = 'レシピの指定が複数あるため開けません。';
const ROUTE_MALFORMED = 'レシピの指定が不正なため開けません。';
const CHAT_MISS = 'AIの提案が見つかりません。もう一度AIとの相談から反映してください。';
const CHAT_NOTICE = 'AIの提案を反映しました。内容を確かめてから保存してください。';
const CHAT_YOUTUBE_NOTICE =
  '保存すると、このレシピは YouTube 由来の扱いから外れ、自分のレシピとして残ります（30日で自動削除されません）。';
const CHAT_YOUTUBE_CONFIRM =
  'このレシピは YouTube から取り込んだ内容をもとにしています。保存すると YouTube 由来の印を外し、30日での自動削除の対象から外します。' +
  'YouTube API の利用規約上の扱いは、ご自身の判断になります。保存しますか？';

type VideoEditGuard = VideoDraftSaveSession & {
  label: ConfirmedVideoDraftLabel;
  draftFingerprint: string;
  videoId: string | null;
  modelId: string | null;
  fetchedAt: string | null;
};

export default function RecipeEditScreen() {
  const params = useLocalSearchParams<{
    id?: string;
    draftId?: string;
    videoDraftId?: string;
    imageDraftId?: string;
    chatDraftId?: string;
  }>();
  const parsedRoute = parseEditRouteParams(params);
  const routeError = parsedRoute.ok ? null : parsedRoute.reason;
  const chatDraftId = parsedRoute.ok && parsedRoute.kind === 'chat_draft' ? parsedRoute.chatDraftId : undefined;
  // Read once: the draft is cleared when this screen goes away, not on re-render.
  const [chatDraft] = useState(() => (chatDraftId ? readChatDraft(chatDraftId) : null));
  const id =
    parsedRoute.ok && parsedRoute.kind === 'manual'
      ? parsedRoute.id
      : parsedRoute.ok && parsedRoute.kind === 'chat_draft'
        ? chatDraft?.recipeId
        : undefined;
  const draftId = parsedRoute.ok && parsedRoute.kind === 'youtube_import' ? parsedRoute.draftId : undefined;
  const videoDraftId = parsedRoute.ok && parsedRoute.kind === 'video_draft' ? parsedRoute.videoDraftId : undefined;
  const imageDraftId = parsedRoute.ok && parsedRoute.kind === 'image_draft' ? parsedRoute.imageDraftId : undefined;
  const isEdit = Boolean(id);
  const router = useRouter();
  const navigation = useNavigation();

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [servings, setServings] = useState('');
  const [servingsUnknown, setServingsUnknown] = useState(true);
  const [servingsOrigin, setServingsOrigin] = useState<FieldOrigin>(null);
  const [totalMinutes, setTotalMinutes] = useState('');
  const [minutesOrigin, setMinutesOrigin] = useState<FieldOrigin>(null);
  const [imageOrigin, setImageOrigin] = useState<FieldOrigin>(null);
  const [sourceUrl, setSourceUrl] = useState('');
  const [notes, setNotes] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [imageUri, setImageUri] = useState<string | null>(null);
  const [ingredients, setIngredients] = useState<IngRow[]>([blankIngredient()]);
  const [steps, setSteps] = useState<StepRow[]>([blankStep()]);
  const [api, setApi] = useState<YoutubeApiColumns | null | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [videoGuard, setVideoGuard] = useState<VideoEditGuard | null>(null);
  const [imageGuard, setImageGuard] = useState<ImageDraftSaveSession | null>(null);
  const saveLock = useRef(false);
  const keyboardOffset = useKeyboardOffset();

  useEffect(() => {
    navigation.setOptions({
      title: isEdit ? 'レシピ編集' : 'レシピ追加',
    });
  }, [navigation, isEdit]);

  useEffect(() => {
    if (routeError == null) return;
    Alert.alert('エラー', routeError === 'ambiguous_params' ? ROUTE_AMBIGUOUS : ROUTE_MALFORMED);
    goBackOrHome(router);
  }, [routeError, router]);

  useEffect(() => {
    if (!draftId) return;
    const nav = navigation as unknown as {
      addListener: (type: 'beforeRemove', callback: () => void) => () => void;
    };
    return nav.addListener('beforeRemove', () => {
      clearImportSession(draftId);
    });
  }, [navigation, draftId]);

  useEffect(() => {
    if (!chatDraftId) return;
    const nav = navigation as unknown as {
      addListener: (type: 'beforeRemove', callback: () => void) => () => void;
    };
    return nav.addListener('beforeRemove', () => {
      clearChatDraft(chatDraftId);
    });
  }, [navigation, chatDraftId]);

  useEffect(() => {
    if (!chatDraftId || chatDraft) return;
    Alert.alert('エラー', CHAT_MISS);
    goBackOrHome(router);
  }, [chatDraftId, chatDraft, router]);

  useEffect(() => {
    if (!videoDraftId) return;
    const nav = navigation as unknown as {
      addListener: (type: 'beforeRemove', callback: () => void) => () => void;
    };
    return nav.addListener('beforeRemove', () => {
      clearConfirmedVideoDraft(videoDraftId);
    });
  }, [navigation, videoDraftId]);

  useEffect(() => {
    if (!imageDraftId) return;
    const nav = navigation as unknown as {
      addListener: (type: 'beforeRemove', callback: () => void) => () => void;
    };
    return nav.addListener('beforeRemove', () => {
      clearConfirmedImageDraft(imageDraftId);
    });
  }, [navigation, imageDraftId]);

  const applyMerged = useCallback((merged: RefreshMerged) => {
    setTitle(merged.title);
    setDescription(merged.description ?? '');
    setServingsUnknown(merged.servingsUnknown);
    setServings(merged.servingsUnknown || merged.servings == null ? '' : String(merged.servings));
    setServingsOrigin(merged.servingsOrigin);
    setTotalMinutes(
      merged.totalMinutes != null && merged.totalMinutes > 0 ? String(merged.totalMinutes) : '',
    );
    setMinutesOrigin(merged.minutesOrigin);
    setImageUri(merged.imageUri);
    setImageOrigin(merged.imageOrigin);
    setNotes(merged.notes ?? '');
    setSourceUrl(merged.sourceUrl);
    setIngredients(toIngRows(merged.ingredients));
    setSteps(toStepRows(merged.steps));
    setApi(merged.provenance ? provenanceToApiColumns(merged.provenance) : null);
  }, []);

  useEffect(() => {
    if (routeError != null) return;
    if (chatDraftId && !chatDraft) return;
    let cancelled = false;
    (async () => {
      let recipe: Awaited<ReturnType<typeof getRecipe>> = null;
      if (id) {
        recipe = await getRecipe(id);
        if (cancelled) return;
        if (!recipe) {
          Alert.alert('エラー', 'レシピが見つかりません');
          goBackOrHome(router);
          return;
        }
      }

      if (imageDraftId) {
        const image = readConfirmedImageDraft(imageDraftId);
        if (image) {
          setImageGuard({ batchId: image.batchId, modelId: image.modelId });
          setTitle(image.title);
          setDescription('');
          setServingsUnknown(image.servings == null);
          setServings(image.servings == null ? '' : String(image.servings));
          setServingsOrigin(null);
          setSourceUrl('');
          setNotes(imageEditorNotes(image));
          setImageUri(null);
          setImageOrigin(null);
          setIngredients(toIngRows(image.ingredients));
          setSteps(toStepRows(image.steps));
          setApi(null);
          setImportNotice(null);
        } else {
          setImageGuard(null);
          setApi(null);
          setImportNotice(IMAGE_MISS);
        }
        if (!cancelled) setLoaded(true);
        return;
      }

      if (videoDraftId) {
        const video = readConfirmedVideoDraft(videoDraftId);
        if (video) {
          setVideoGuard({
            label: video.label,
            draftFingerprint: video.draftFingerprint,
            provenance: video.provenance,
            videoId: video.videoId,
            modelId: video.modelId,
            fetchedAt: video.fetchedAt,
          });
          setTitle('');
          setDescription('');
          setSourceUrl(video.sourceUrl ?? '');
          setIngredients(toIngRows(video.recipeDraft.ingredients));
          setSteps(toStepRows(video.recipeDraft.steps));
          setApi(null);
          setImportNotice(null);
        } else {
          setVideoGuard(null);
          setApi(null);
          setImportNotice(IMPORT_MISS);
        }
        if (video) {
          if (!cancelled) setLoaded(true);
          return;
        }
      }

      const session = draftId ? readImportSession(draftId) : null;
      const incoming = session && session.kind !== 'url-only' ? session.drafts[0] : null;
      if (incoming) {
        applyMerged(
          mergeRefreshedDraft(
            recipe
              ? {
                  servings: recipe.servings,
                  servingsUnknown: recipe.servings_unknown,
                  servingsOrigin: recipe.servings_origin,
                  totalMinutes: recipe.total_minutes,
                  minutesOrigin: recipe.minutes_origin,
                  imageUri: recipe.image_uri,
                  imageOrigin: recipe.image_origin,
                  notes: recipe.notes,
                  apiSourced: recipe.api_source != null && recipe.api_source !== '',
                }
              : null,
            incoming,
          ),
        );
        if (recipe) setTagsText(recipe.tags.map((tag) => tag.name).join(', '));
        setImportNotice(session?.notice ?? null);
      } else if (recipe) {
        setTitle(recipe.title);
        setDescription(recipe.description ?? '');
        setServingsUnknown(recipe.servings_unknown);
        setServings(recipe.servings_unknown ? '' : String(recipe.servings));
        setServingsOrigin(recipe.servings_origin);
        setTotalMinutes(
          recipe.total_minutes != null && recipe.total_minutes > 0
            ? String(recipe.total_minutes)
            : '',
        );
        setMinutesOrigin(recipe.minutes_origin);
        setSourceUrl(recipe.source_url ?? '');
        setNotes(recipe.notes ?? '');
        setImageUri(recipe.image_uri);
        setImageOrigin(recipe.image_origin);
        setTagsText(recipe.tags.map((tag) => tag.name).join(', '));
        setIngredients(
          recipe.ingredients.length
            ? recipe.ingredients.map((item) => ({
                key: nextKey('ing'),
                name: item.name,
                quantity: item.quantity,
                quantityText: item.quantity == null ? '' : String(item.quantity),
                unit: item.unit ?? '',
                note: item.note ?? '',
              }))
            : [blankIngredient()],
        );
        setSteps(
          recipe.steps.length
            ? recipe.steps.map((step) => ({ key: nextKey('step'), text: step.text }))
            : [blankStep()],
        );
        setApi(
          recipe.api_source === 'youtube' &&
            recipe.api_video_id &&
            recipe.api_fetched_at &&
            recipe.api_expires_at
            ? {
                api_source: 'youtube',
                api_video_id: recipe.api_video_id,
                api_channel_title: recipe.api_channel_title ?? '',
                api_fetched_at: recipe.api_fetched_at,
                api_expires_at: recipe.api_expires_at,
              }
            : null,
        );
        if (chatDraft) {
          const next = chatDraft.proposal;
          setTitle(next.title);
          setDescription(next.description ?? '');
          setServingsUnknown(next.servings == null);
          setServings(next.servings == null ? '' : String(next.servings));
          setTotalMinutes(next.totalMinutes == null ? '' : String(next.totalMinutes));
          setIngredients(
            toIngRows(
              next.ingredients.map((item) => ({
                name: item.name,
                quantity: item.quantity,
                unit: item.unit,
                note: item.note,
                raw: item.note ?? '',
              })),
            ),
          );
          setSteps(toStepRows(next.steps.map((step) => ({ text: step }))));
          setImportNotice(
            recipe.api_source === 'youtube' || chatDraft.fromYoutube
              ? `${CHAT_NOTICE}\n${CHAT_YOUTUBE_NOTICE}`
              : CHAT_NOTICE,
          );
        }
      }

      if (session && !incoming) {
        if (session.kind === 'url-only') {
          setSourceUrl(session.sourceUrl);
          setImportNotice(session.notice);
        } else {
          setImportNotice(IMPORT_MISS);
        }
      } else if (draftId && !session) {
        setImportNotice(IMPORT_MISS);
      }
      if (!cancelled) setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [routeError, id, draftId, videoDraftId, imageDraftId, chatDraftId, chatDraft, router, applyMerged]);

  const updateIng = (key: string, patch: Partial<IngRow>) => {
    setIngredients((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const onSave = async (ownershipConfirmed = false) => {
    if (saving || saveLock.current) return;
    if (!parsedRoute.ok) {
      Alert.alert('エラー', routeError === 'ambiguous_params' ? ROUTE_AMBIGUOUS : ROUTE_MALFORMED);
      return;
    }
    let geminiPersist = false;
    let imagePersist = false;
    if (parsedRoute.kind === 'image_draft') {
      const decision = assertImageDraftSaveAllowed({ requested: true, session: imageGuard });
      if (!decision.ok) {
        Alert.alert('保存できません', IMAGE_SAVE_MISSING);
        return;
      }
      imagePersist = decision.persist === 'gemini_image';
    } else if (parsedRoute.kind === 'video_draft') {
      const decision = assertVideoDraftSaveAllowed({ requested: true, session: videoGuard }, Date.now());
      if (!decision.ok) {
        const message =
          decision.reason === 'missing_session' ? VIDEO_SAVE_MISSING : VIDEO_SAVE_STALE;
        Alert.alert('保存できません', message);
        return;
      }
      geminiPersist = decision.persist === 'gemini_video';
      if (geminiPersist && (videoGuard?.videoId == null || videoGuard.fetchedAt == null)) {
        Alert.alert('保存できません', VIDEO_SAVE_MISSING);
        return;
      }
    }
    if (!title.trim()) {
      Alert.alert('入力エラー', 'タイトルを入力してください');
      return;
    }
    const servingsText = servings.trim();
    const unknown = servingsText === '';
    let servingsNum = 1;
    if (!unknown) {
      const parsedServings = parseDecimalQuantity(servingsText);
      if (parsedServings == null) {
        Alert.alert(
          '入力エラー',
          '人数は 1 や 1.5 のような正の数で入力してください。不明なときは空欄にします。',
        );
        return;
      }
      servingsNum = parsedServings;
    }
    const servingsOriginToSave = originAfterEdit(servingsOrigin, !unknown, api != null);
    const parsedIngredients: IngredientInput[] = [];
    for (const item of ingredients) {
      if (!item.name.trim()) continue;
      const qty = commitDecimalQuantity(item.quantityText);
      if (!qty.ok) {
        Alert.alert(
          '入力エラー',
          '分量は 0.5 や 1.5 のような正の数で入力してください。空欄は不明です。',
        );
        return;
      }
      parsedIngredients.push({
        name: item.name,
        quantity: qty.value,
        unit: item.unit || null,
        note: item.note?.trim() ? item.note : null,
      });
    }
    const minutesRaw = totalMinutes.trim();
    let totalMinutesNum: number | null = null;
    if (minutesRaw) {
      const n = Number(minutesRaw);
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
        Alert.alert('入力エラー', '調理時間は正の整数（分）で入力してください');
        return;
      }
      totalMinutesNum = n;
    }

    const stepsToSave = steps.filter((step) => step.text.trim()).map((step) => ({ text: step.text }));
    const tagsToSave = tagsText
      .split(/[,、]/)
      .map((tag) => tag.trim())
      .filter(Boolean);
    // A chat-edited YouTube recipe becomes the user's own (their choice):
    // provenance is cleared and every field is user-supplied, so no purge.
    const chatTakesOwnership =
      parsedRoute.kind === 'chat_draft' && (api != null || chatDraft?.fromYoutube === true);
    if (chatTakesOwnership && !ownershipConfirmed) return;
    const ownedOrigin = (hasValue: boolean): FieldOrigin => (hasValue ? 'user' : null);
    const basePayload = {
      title,
      description: description || null,
      servings: servingsNum,
      servings_unknown: unknown,
      servings_origin: chatTakesOwnership ? ownedOrigin(!unknown) : servingsOriginToSave,
      total_minutes: totalMinutesNum,
      minutes_origin: chatTakesOwnership
        ? ownedOrigin(totalMinutesNum != null)
        : originAfterEdit(minutesOrigin, totalMinutesNum != null, api != null),
      source_url: sourceUrl || null,
      notes: notes || null,
      image_uri: imageUri,
      image_origin: chatTakesOwnership
        ? ownedOrigin(Boolean(imageUri?.trim()))
        : originAfterEdit(imageOrigin, Boolean(imageUri?.trim()), api != null),
      api: chatTakesOwnership ? null : api,
      ingredients: parsedIngredients,
      steps: stepsToSave,
      tags: tagsToSave,
    };
    const payload = imagePersist
      ? toImageRecipeInput({
          batchId: imageGuard?.batchId ?? '',
          modelId: imageGuard?.modelId ?? null,
          fetchedAt: new Date().toISOString(),
          title: basePayload.title,
          description: basePayload.description,
          notes: basePayload.notes,
          servings: basePayload.servings,
          servings_unknown: basePayload.servings_unknown,
          servings_origin: basePayload.servings_origin,
          total_minutes: basePayload.total_minutes,
          minutes_origin: basePayload.minutes_origin,
          tags: basePayload.tags,
          ingredients: parsedIngredients,
          steps: stepsToSave,
        })
      : geminiPersist && videoGuard?.videoId && videoGuard.fetchedAt
        ? toRecipeInput(draftForGeminiSave(parsedIngredients, stepsToSave), {
            videoId: videoGuard.videoId,
            modelId: videoGuard.modelId,
            fetchedAt: videoGuard.fetchedAt,
            sourceUrl: basePayload.source_url,
            title: basePayload.title,
            description: basePayload.description,
            notes: basePayload.notes,
            servings: basePayload.servings,
            servings_unknown: basePayload.servings_unknown,
            servings_origin: basePayload.servings_origin,
            total_minutes: basePayload.total_minutes,
            minutes_origin: basePayload.minutes_origin,
            image_uri: basePayload.image_uri,
            image_origin: basePayload.image_origin,
            tags: basePayload.tags,
          })
        : basePayload;

    saveLock.current = true;
    setSaving(true);
    try {
      if (draftId) clearImportSession(draftId);
      if (chatDraftId) clearChatDraft(chatDraftId);
      if (isEdit && id) {
        await updateRecipe(id, payload);
        goBackOrHome(router);
      } else {
        const created = await createRecipe(payload);
        router.replace(`/recipe/${created}`);
      }
    } catch (error) {
      // The lock stays held after a successful save: the screen is closing and a
      // second tap during the transition must not create a duplicate.
      saveLock.current = false;
      setSaving(false);
      Alert.alert('保存エラー', error instanceof Error ? error.message : String(error));
    }
  };

  if (!loaded && routeError == null) {
    return (
      <View style={styles.centered}>
        <Text style={{ color: md3.onSurface }}>読み込み中…</Text>
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior="padding"
      keyboardVerticalOffset={keyboardOffset}
    >
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
    >
      {importNotice ? <Text style={styles.notice}>{importNotice}</Text> : null}
      {imageUri ? <Text style={styles.hint}>登録済みの画像を保持します。</Text> : null}

      <Text style={styles.label}>出典 URL</Text>
      <Text style={styles.hint}>取得は一覧の「URLから取り込む」だけが行います。</Text>
      <TextInput
        style={styles.input}
        value={sourceUrl}
        onChangeText={setSourceUrl}
        placeholder="https://..."
        autoCapitalize="none"
        keyboardType="url"
      />

      <Text style={styles.label}>タイトル *</Text>
      <TextInput
        style={styles.input}
        value={title}
        onChangeText={setTitle}
        placeholder="例: カレーライス"
      />

      <Text style={styles.label}>人数（空欄は不明）</Text>
      <TextInput
        style={styles.input}
        value={servings}
        onChangeText={(value) => {
          setServings(value);
          const hasValue = value.trim() !== '';
          setServingsUnknown(!hasValue);
          setServingsOrigin((current) => originAfterEdit(current, hasValue, api != null));
        }}
        keyboardType="decimal-pad"
        placeholder="不明なときは空欄"
      />
      {servingsUnknown ? <Text style={styles.hint}>人数不明のまま保存します。</Text> : null}

      <Text style={styles.label}>調理時間（分）</Text>
      <TextInput
        style={styles.input}
        value={totalMinutes}
        onChangeText={(value) => {
          setTotalMinutes(value);
          setMinutesOrigin((current) => originAfterEdit(current, value.trim() !== '', api != null));
        }}
        keyboardType="number-pad"
        placeholder="例: 30"
      />

      <Text style={styles.label}>説明</Text>
      <TextInput
        style={[styles.input, styles.multiline]}
        value={description}
        onChangeText={setDescription}
        multiline
        placeholder="一言メモなど"
      />

      <Text style={styles.label}>材料</Text>
      {ingredients.map((ing, ingIndex) => (
        <View key={ing.key} style={styles.ingBlock}>
          <View style={styles.ingRow}>
            <TextInput
              style={[styles.input, styles.qty]}
              value={ing.quantityText}
              onChangeText={(value) => updateIng(ing.key, { quantityText: value })}
              placeholder="量"
              keyboardType="decimal-pad"
            />
            <TextInput
              style={[styles.input, styles.unit]}
              value={ing.unit ?? ''}
              onChangeText={(value) => updateIng(ing.key, { unit: value })}
              placeholder="単位"
            />
            <TextInput
              style={[styles.input, styles.name]}
              value={ing.name}
              onChangeText={(value) => updateIng(ing.key, { name: value })}
              placeholder="材料名"
            />
          </View>
          <TextInput
            style={styles.input}
            value={ing.note ?? ''}
            onChangeText={(value) => updateIng(ing.key, { note: value })}
            placeholder="メモ（分量不明のときは元の行）"
          />
          <Pressable
            onPress={() =>
              setIngredients((rows) =>
                rows.length <= 1 ? rows : rows.filter((row) => row.key !== ing.key),
              )
            }
            accessibilityRole="button"
            accessibilityLabel={`材料${ingIndex + 1}の行を削除`}
            hitSlop={12}
            style={styles.removeBtn}
          >
            <Text style={styles.removeLink}>行を削除</Text>
          </Pressable>
        </View>
      ))}
      <Pressable
        style={styles.addRow}
        onPress={() => setIngredients((rows) => [...rows, blankIngredient()])}
        accessibilityRole="button"
      >
        <Text style={styles.addRowText}>＋ 材料を追加</Text>
      </Pressable>

      <Text style={styles.label}>手順</Text>
      {steps.map((step, idx) => (
        <View key={step.key} style={styles.stepBlock}>
          <Text style={styles.stepLabel}>{idx + 1}.</Text>
          <TextInput
            style={[styles.input, styles.stepInput, styles.multiline]}
            value={step.text}
            onChangeText={(value) =>
              setSteps((rows) =>
                rows.map((row) => (row.key === step.key ? { ...row, text: value } : row)),
              )
            }
            multiline
            placeholder="手順を入力"
          />
          <Pressable
            onPress={() =>
              setSteps((rows) =>
                rows.length <= 1 ? rows : rows.filter((row) => row.key !== step.key),
              )
            }
            accessibilityRole="button"
            accessibilityLabel={`手順${idx + 1}を削除`}
            hitSlop={12}
            style={styles.removeBtn}
          >
            <Text style={styles.removeLink}>削除</Text>
          </Pressable>
        </View>
      ))}
      <Pressable
        style={styles.addRow}
        onPress={() => setSteps((rows) => [...rows, blankStep()])}
        accessibilityRole="button"
      >
        <Text style={styles.addRowText}>＋ 手順を追加</Text>
      </Pressable>

      <Text style={styles.label}>タグ（カンマ区切り）</Text>
      <TextInput
        style={styles.input}
        value={tagsText}
        onChangeText={setTagsText}
        placeholder="例: 和食, 簡単, 豚肉"
      />

      <Text style={styles.label}>メモ</Text>
      <Text style={styles.hint}>
        メモはあなたが書いた内容として残り、YouTubeデータの期限切れでは消えません。
      </Text>
      <TextInput
        style={[styles.input, styles.multiline]}
        value={notes}
        onChangeText={setNotes}
        multiline
        placeholder="自由メモ"
      />

      <Pressable
        style={[styles.saveBtn, saving && { opacity: 0.6 }]}
        onPress={() => {
          if (
            parsedRoute.ok &&
            parsedRoute.kind === 'chat_draft' &&
            (api != null || chatDraft?.fromYoutube === true)
          ) {
            Alert.alert('自分のレシピとして保存', CHAT_YOUTUBE_CONFIRM, [
              { text: 'キャンセル', style: 'cancel' },
              { text: '保存する', onPress: () => void onSave(true) },
            ]);
            return;
          }
          void onSave();
        }}
        disabled={saving}
        accessibilityRole="button"
        accessibilityState={{ disabled: saving, busy: saving }}
      >
        <Text style={styles.saveBtnText}>{saving ? '保存中…' : '保存'}</Text>
      </Pressable>
      <Pressable
        style={styles.cancelBtn}
        onPress={() => {
          if (draftId) clearImportSession(draftId);
          if (videoDraftId) clearConfirmedVideoDraft(videoDraftId);
          if (chatDraftId) clearChatDraft(chatDraftId);
          goBackOrHome(router);
        }}
        accessibilityRole="button"
      >
        <Text style={styles.cancelText}>キャンセル</Text>
      </Pressable>
    </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { flex: 1, backgroundColor: md3.surface },
  content: { padding: 16, paddingBottom: 48 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: md3.surface },
  label: {
    fontSize: 13,
    fontWeight: '700',
    color: md3.onSurfaceVariant,
    marginTop: 14,
    marginBottom: 6,
  },
  hint: { fontSize: 12, color: md3.onSurfaceVariant, marginBottom: 6 },
  input: {
    borderWidth: 1,
    borderColor: md3.outlineVariant,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    color: md3.onSurface,
    backgroundColor: md3.surfaceContainerLowest,
  },
  multiline: { minHeight: 72, textAlignVertical: 'top' },
  notice: {
    marginTop: 8,
    backgroundColor: '#fff6e8',
    color: '#6a4b00',
    padding: 10,
    borderRadius: 8,
    lineHeight: 20,
  },
  ingBlock: { marginBottom: 8, gap: 6 },
  ingRow: { flexDirection: 'row', gap: 6 },
  qty: { width: 64 },
  unit: { width: 64 },
  name: { flex: 1 },
  removeLink: { color: md3.error, fontSize: 13 },
  removeBtn: { alignSelf: 'flex-start', minHeight: 32, justifyContent: 'center' },
  addRow: { minHeight: 44, justifyContent: 'center' },
  addRowText: { color: md3.primary, fontWeight: '600' },
  stepBlock: { marginBottom: 8 },
  stepLabel: { fontWeight: '700', marginBottom: 4, color: md3.onSurface },
  stepInput: { marginBottom: 2 },
  saveBtn: {
    marginTop: 24,
    backgroundColor: md3.primary,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  saveBtnText: { color: md3.onPrimary, fontSize: 16, fontWeight: '700' },
  cancelBtn: { marginTop: 12, alignItems: 'center', justifyContent: 'center', minHeight: 44 },
  cancelText: { color: md3.onSurfaceVariant, fontWeight: '600' },
});
