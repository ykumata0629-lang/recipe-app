import { Link, useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import {
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { listRecipes, listTags, type RecipeListItem, type Tag } from '@/src/db';

export default function RecipeListScreen() {
  const router = useRouter();
  const [recipes, setRecipes] = useState<RecipeListItem[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [search, setSearch] = useState('');
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [r, t] = await Promise.all([
        listRecipes({
          search: search.trim() || undefined,
          tagIds: selectedTagIds.length ? selectedTagIds : undefined,
        }),
        listTags(),
      ]);
      setRecipes(r);
      setTags(t);
    } finally {
      setLoading(false);
    }
  }, [search, selectedTagIds]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const toggleTag = (id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const emptyLabel = useMemo(() => {
    if (loading) return '読み込み中…';
    if (search || selectedTagIds.length) return '条件に合うレシピがありません';
    return 'まだレシピがありません。右上の「追加」から登録しましょう。';
  }, [loading, search, selectedTagIds.length]);

  return (
    <View style={styles.container}>
      <View style={styles.toolbar}>
        <TextInput
          style={styles.search}
          placeholder="タイトル・材料で検索"
          value={search}
          onChangeText={setSearch}
          clearButtonMode="while-editing"
          returnKeyType="search"
        />
        <Pressable
          style={styles.addBtn}
          onPress={() => router.push('/recipe/edit')}
        >
          <Text style={styles.addBtnText}>追加</Text>
        </Pressable>
      </View>

      {tags.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.chipRow}
          contentContainerStyle={styles.chipRowContent}
        >
          {tags.map((tag) => {
            const active = selectedTagIds.includes(tag.id);
            return (
              <Pressable
                key={tag.id}
                onPress={() => toggleTag(tag.id)}
                style={[styles.chip, active && styles.chipActive]}
              >
                <Text style={[styles.chipText, active && styles.chipTextActive]}>
                  {tag.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      <FlatList
        data={recipes}
        keyExtractor={(item) => item.id}
        contentContainerStyle={
          recipes.length === 0 ? styles.emptyList : styles.list
        }
        ListEmptyComponent={
          <Text style={styles.emptyText}>{emptyLabel}</Text>
        }
        renderItem={({ item }) => (
          <Link href={`/recipe/${item.id}`} asChild>
            <Pressable style={styles.card}>
              <Text style={styles.cardTitle}>{item.title}</Text>
              <Text style={styles.cardMeta}>
                {item.servings} 人分
                {item.tags.length > 0
                  ? ` · ${item.tags.map((t) => t.name).join(', ')}`
                  : ''}
              </Text>
              {item.description ? (
                <Text style={styles.cardDesc} numberOfLines={2}>
                  {item.description}
                </Text>
              ) : null}
            </Pressable>
          </Link>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f7f7f8' },
  toolbar: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
    alignItems: 'center',
  },
  search: {
    flex: 1,
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#ddd',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
  },
  addBtn: {
    backgroundColor: '#2f6fed',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
  },
  addBtnText: { color: '#fff', fontWeight: '600', fontSize: 15 },
  chipRow: { maxHeight: 48, marginBottom: 4 },
  chipRowContent: {
    paddingHorizontal: 16,
    gap: 8,
    alignItems: 'center',
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    backgroundColor: '#e8e8ec',
    marginRight: 8,
  },
  chipActive: { backgroundColor: '#2f6fed' },
  chipText: { color: '#333', fontSize: 13 },
  chipTextActive: { color: '#fff', fontWeight: '600' },
  list: { padding: 16, paddingTop: 8, gap: 10 },
  emptyList: { flexGrow: 1, justifyContent: 'center', padding: 32 },
  emptyText: { textAlign: 'center', color: '#666', fontSize: 15, lineHeight: 22 },
  card: {
    backgroundColor: '#fff',
    borderRadius: 12,
    padding: 14,
    marginBottom: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#e0e0e4',
  },
  cardTitle: { fontSize: 17, fontWeight: '700', color: '#111' },
  cardMeta: { marginTop: 4, fontSize: 13, color: '#666' },
  cardDesc: { marginTop: 6, fontSize: 14, color: '#444', lineHeight: 20 },
});
