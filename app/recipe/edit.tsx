import { useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { useEffect, useLayoutEffect, useState } from 'react';
import {
  Alert,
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
  type IngredientInput,
  type StepInput,
} from '@/src/db';

type IngRow = IngredientInput & { key: string };
type StepRow = StepInput & { key: string };

let keySeq = 0;
function nextKey(prefix: string): string {
  keySeq += 1;
  return `${prefix}-${keySeq}`;
}

export default function RecipeEditScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const isEdit = Boolean(id);
  const router = useRouter();
  const navigation = useNavigation();

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [servings, setServings] = useState('2');
  const [totalMinutes, setTotalMinutes] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [notes, setNotes] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [ingredients, setIngredients] = useState<IngRow[]>([
    { key: nextKey('ing'), name: '', quantity: null, unit: '', note: '' },
  ]);
  const [steps, setSteps] = useState<StepRow[]>([
    { key: nextKey('step'), text: '' },
  ]);
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(!isEdit);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: isEdit ? 'レシピ編集' : 'レシピ追加',
    });
  }, [navigation, isEdit]);

  useEffect(() => {
    if (!id) return;
    (async () => {
      const r = await getRecipe(id);
      if (!r) {
        Alert.alert('エラー', 'レシピが見つかりません');
        router.back();
        return;
      }
      setTitle(r.title);
      setDescription(r.description ?? '');
      setServings(String(r.servings));
      setTotalMinutes(
        r.total_minutes != null && r.total_minutes > 0
          ? String(r.total_minutes)
          : '',
      );
      setSourceUrl(r.source_url ?? '');
      setNotes(r.notes ?? '');
      setTagsText(r.tags.map((t) => t.name).join(', '));
      setIngredients(
        r.ingredients.length
          ? r.ingredients.map((i) => ({
              key: nextKey('ing'),
              name: i.name,
              quantity: i.quantity,
              unit: i.unit ?? '',
              note: i.note ?? '',
            }))
          : [{ key: nextKey('ing'), name: '', quantity: null, unit: '', note: '' }],
      );
      setSteps(
        r.steps.length
          ? r.steps.map((s) => ({ key: nextKey('step'), text: s.text }))
          : [{ key: nextKey('step'), text: '' }],
      );
      setLoaded(true);
    })();
  }, [id, router]);

  const updateIng = (key: string, patch: Partial<IngRow>) => {
    setIngredients((rows) =>
      rows.map((r) => (r.key === key ? { ...r, ...patch } : r)),
    );
  };

  const parseQty = (raw: string): number | null => {
    const t = raw.trim();
    if (!t) return null;
    const n = Number(t.replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  };

  const onSave = async () => {
    if (!title.trim()) {
      Alert.alert('入力エラー', 'タイトルを入力してください');
      return;
    }
    const servingsNum = Number(servings);
    if (!Number.isFinite(servingsNum) || servingsNum <= 0) {
      Alert.alert('入力エラー', '人数は正の数で入力してください');
      return;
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

    const payload = {
      title,
      description: description || null,
      servings: servingsNum,
      total_minutes: totalMinutesNum,
      source_url: sourceUrl || null,
      notes: notes || null,
      image_uri: null as string | null,
      ingredients: ingredients
        .filter((i) => i.name.trim())
        .map((i) => ({
          name: i.name,
          quantity: i.quantity ?? null,
          unit: i.unit || null,
          note: i.note || null,
        })),
      steps: steps.filter((s) => s.text.trim()).map((s) => ({ text: s.text })),
      tags: tagsText
        .split(/[,、]/)
        .map((t) => t.trim())
        .filter(Boolean),
    };

    setSaving(true);
    try {
      if (isEdit && id) {
        await updateRecipe(id, payload);
        router.back();
      } else {
        const newId = await createRecipe(payload);
        router.replace(`/recipe/${newId}`);
      }
    } catch (e) {
      Alert.alert('保存エラー', e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  if (!loaded) {
    return (
      <View style={styles.centered}>
        <Text>読み込み中…</Text>
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={styles.label}>タイトル *</Text>
      <TextInput
        style={styles.input}
        value={title}
        onChangeText={setTitle}
        placeholder="例: カレーライス"
      />

      <Text style={styles.label}>人数（基準） *</Text>
      <TextInput
        style={styles.input}
        value={servings}
        onChangeText={setServings}
        keyboardType="decimal-pad"
        placeholder="2"
      />

      <Text style={styles.label}>調理時間（分）</Text>
      <TextInput
        style={styles.input}
        value={totalMinutes}
        onChangeText={setTotalMinutes}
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
      {ingredients.map((ing) => (
        <View key={ing.key} style={styles.ingBlock}>
          <View style={styles.ingRow}>
            <TextInput
              style={[styles.input, styles.qty]}
              value={ing.quantity == null ? '' : String(ing.quantity)}
              onChangeText={(t) => updateIng(ing.key, { quantity: parseQty(t) })}
              placeholder="量"
              keyboardType="decimal-pad"
            />
            <TextInput
              style={[styles.input, styles.unit]}
              value={ing.unit ?? ''}
              onChangeText={(t) => updateIng(ing.key, { unit: t })}
              placeholder="単位"
            />
            <TextInput
              style={[styles.input, styles.name]}
              value={ing.name}
              onChangeText={(t) => updateIng(ing.key, { name: t })}
              placeholder="材料名"
            />
          </View>
          <Pressable
            onPress={() =>
              setIngredients((rows) =>
                rows.length <= 1
                  ? rows
                  : rows.filter((r) => r.key !== ing.key),
              )
            }
          >
            <Text style={styles.removeLink}>行を削除</Text>
          </Pressable>
        </View>
      ))}
      <Pressable
        style={styles.addRow}
        onPress={() =>
          setIngredients((rows) => [
            ...rows,
            { key: nextKey('ing'), name: '', quantity: null, unit: '', note: '' },
          ])
        }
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
            onChangeText={(t) =>
              setSteps((rows) =>
                rows.map((r) => (r.key === step.key ? { ...r, text: t } : r)),
              )
            }
            multiline
            placeholder="手順を入力"
          />
          <Pressable
            onPress={() =>
              setSteps((rows) =>
                rows.length <= 1
                  ? rows
                  : rows.filter((r) => r.key !== step.key),
              )
            }
          >
            <Text style={styles.removeLink}>削除</Text>
          </Pressable>
        </View>
      ))}
      <Pressable
        style={styles.addRow}
        onPress={() =>
          setSteps((rows) => [...rows, { key: nextKey('step'), text: '' }])
        }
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

      <Text style={styles.label}>出典 URL</Text>
      <TextInput
        style={styles.input}
        value={sourceUrl}
        onChangeText={setSourceUrl}
        placeholder="https://..."
        autoCapitalize="none"
        keyboardType="url"
      />

      <Text style={styles.label}>メモ</Text>
      <TextInput
        style={[styles.input, styles.multiline]}
        value={notes}
        onChangeText={setNotes}
        multiline
        placeholder="自由メモ"
      />

      <Pressable
        style={[styles.saveBtn, saving && { opacity: 0.6 }]}
        onPress={onSave}
        disabled={saving}
      >
        <Text style={styles.saveBtnText}>{saving ? '保存中…' : '保存'}</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  content: { padding: 16, paddingBottom: 48 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  label: {
    fontSize: 13,
    fontWeight: '700',
    color: '#555',
    marginTop: 14,
    marginBottom: 6,
  },
  input: {
    borderWidth: 1,
    borderColor: '#ddd',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    backgroundColor: '#fafafa',
  },
  multiline: { minHeight: 72, textAlignVertical: 'top' },
  ingBlock: { marginBottom: 8 },
  ingRow: { flexDirection: 'row', gap: 6 },
  qty: { width: 64 },
  unit: { width: 64 },
  name: { flex: 1 },
  removeLink: { color: '#b00020', fontSize: 12, marginTop: 4 },
  addRow: { paddingVertical: 8 },
  addRowText: { color: '#2f6fed', fontWeight: '600' },
  stepBlock: { marginBottom: 8 },
  stepLabel: { fontWeight: '700', marginBottom: 4, color: '#333' },
  stepInput: { marginBottom: 2 },
  saveBtn: {
    marginTop: 24,
    backgroundColor: '#2f6fed',
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  saveBtnText: { color: '#fff', fontSize: 16, fontWeight: '700' },
});
