import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect, useNavigation, useRouter } from 'expo-router';
import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import {
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { RecipeCardItem, RecipeRowItem } from '@/components/RecipeListViews';
import { md3 } from '@/constants/theme';
import {
  getListViewMode,
  listRecipes,
  listTags,
  purgeExpiredYoutubeData,
  setListViewMode,
  type ListViewMode,
  type RecipeListItem,
  type Tag,
} from '@/src/db';

export default function RecipeListScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [recipes, setRecipes] = useState<RecipeListItem[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [search, setSearch] = useState('');
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<ListViewMode>('card');

  useLayoutEffect(() => {
    navigation.setOptions({
      title: 'レシピ',
      headerStyle: { backgroundColor: md3.surface },
      headerTintColor: md3.onSurface,
      headerShadowVisible: false,
      headerRight: () => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            viewMode === 'card' ? 'リスト表示に切り替え' : 'カード表示に切り替え'
          }
          onPress={() => {
            const next: ListViewMode = viewMode === 'card' ? 'list' : 'card';
            setViewMode(next);
            void setListViewMode(next);
          }}
          hitSlop={8}
          style={styles.headerIconBtn}
        >
          <MaterialIcons
            name={viewMode === 'card' ? 'view-list' : 'grid-view'}
            size={24}
            color={md3.onSurface}
          />
        </Pressable>
      ),
    });
  }, [navigation, viewMode]);

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      (async () => {
        const mode = await getListViewMode();
        if (!cancelled) {
          setViewMode(mode);
        }
      })();
      return () => {
        cancelled = true;
      };
    }, []),
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      await purgeExpiredYoutubeData(new Date());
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

  const clearTags = () => setSelectedTagIds([]);

  const emptyLabel = useMemo(() => {
    if (loading) return '読み込み中…';
    if (search || selectedTagIds.length) return '条件に合うレシピがありません';
    return 'まだレシピがありません。右下の ＋ から登録しましょう。';
  }, [loading, search, selectedTagIds.length]);

  const allSelected = selectedTagIds.length === 0;

  return (
    <View style={styles.container}>
      <View style={styles.searchWrap}>
        <View style={styles.searchField}>
          <MaterialIcons
            name="search"
            size={24}
            color={md3.onSurfaceVariant}
          />
          <TextInput
            style={styles.searchInput}
            placeholder="レシピ・材料で検索"
            placeholderTextColor={md3.onSurfaceVariant}
            value={search}
            onChangeText={setSearch}
            clearButtonMode="while-editing"
            returnKeyType="search"
          />
        </View>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.chipRow}
        contentContainerStyle={styles.chipRowContent}
      >
        <Pressable
          onPress={clearTags}
          style={[styles.chip, allSelected && styles.chipSelected]}
        >
          <Text
            style={[
              styles.chipText,
              allSelected && styles.chipTextSelected,
            ]}
          >
            {allSelected ? '✓ すべて' : 'すべて'}
          </Text>
        </Pressable>
        {tags.map((tag) => {
          const active = selectedTagIds.includes(tag.id);
          return (
            <Pressable
              key={tag.id}
              onPress={() => toggleTag(tag.id)}
              style={[styles.chip, active && styles.chipSelected]}
            >
              <Text
                style={[styles.chipText, active && styles.chipTextSelected]}
              >
                {active ? `✓ ${tag.name}` : tag.name}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {viewMode === 'card' ? (
        <FlatList
          key="card"
          data={recipes}
          keyExtractor={(item) => item.id}
          numColumns={2}
          columnWrapperStyle={styles.cardRow}
          contentContainerStyle={
            recipes.length === 0
              ? styles.emptyList
              : [styles.cardList, { paddingBottom: 88 + insets.bottom }]
          }
          ListEmptyComponent={
            <Text style={styles.emptyText}>{emptyLabel}</Text>
          }
          renderItem={({ item }) => (
            <View style={styles.cardCell}>
              <RecipeCardItem item={item} />
            </View>
          )}
        />
      ) : (
        <FlatList
          key="list"
          data={recipes}
          keyExtractor={(item) => item.id}
          contentContainerStyle={
            recipes.length === 0
              ? styles.emptyList
              : { paddingBottom: 88 + insets.bottom }
          }
          ListEmptyComponent={
            <Text style={styles.emptyText}>{emptyLabel}</Text>
          }
          renderItem={({ item, index }) => (
            <RecipeRowItem item={item} showDivider={index > 0} />
          )}
        />
      )}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="URLから取り込む"
        style={[styles.importBtn, { bottom: 28 + Math.max(insets.bottom - 8, 0) }]}
        onPress={() => router.push('/recipe/import')}
      >
        <Text style={styles.importBtnText}>URLから取り込む</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="レシピを追加"
        style={[styles.fab, { bottom: 28 + Math.max(insets.bottom - 8, 0) }]}
        onPress={() => router.push('/recipe/edit')}
      >
        <MaterialIcons name="add" size={28} color={md3.onPrimaryContainer} />
      </Pressable>

    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: md3.surface },
  headerIconBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 4,
  },
  searchWrap: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    paddingTop: 4,
  },
  searchField: {
    height: 56,
    backgroundColor: md3.surfaceContainerHigh,
    borderRadius: 28,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    gap: 12,
  },
  searchInput: {
    flex: 1,
    fontSize: 16,
    color: md3.onSurface,
    paddingVertical: 0,
  },
  chipRow: { maxHeight: 44, marginBottom: 4 },
  chipRowContent: {
    paddingHorizontal: 16,
    paddingBottom: 8,
    gap: 6,
    alignItems: 'center',
  },
  chip: {
    height: 32,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: md3.outline,
    backgroundColor: 'transparent',
    justifyContent: 'center',
    marginRight: 6,
  },
  chipSelected: {
    backgroundColor: md3.secondaryContainer,
    borderColor: 'transparent',
  },
  chipText: {
    fontSize: 13,
    fontWeight: '500',
    color: md3.onSurfaceVariant,
  },
  chipTextSelected: {
    color: md3.onPrimaryContainer,
  },
  cardList: {
    paddingHorizontal: 12,
    paddingTop: 4,
  },
  cardRow: {
    gap: 12,
    marginBottom: 12,
  },
  cardCell: {
    flex: 1,
    maxWidth: '50%',
  },
  emptyList: { flexGrow: 1, justifyContent: 'center', padding: 32 },
  emptyText: {
    textAlign: 'center',
    color: md3.onSurfaceVariant,
    fontSize: 15,
    lineHeight: 22,
  },
  importBtn: {
    position: 'absolute',
    left: 20,
    height: 56,
    paddingHorizontal: 16,
    borderRadius: 16,
    backgroundColor: md3.surfaceContainerLowest,
    borderWidth: 1,
    borderColor: md3.outlineVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  importBtnText: {
    color: md3.primary,
    fontWeight: '700',
    fontSize: 14,
  },
  fab: {
    position: 'absolute',
    right: 20,
    width: 56,
    height: 56,
    borderRadius: 16,
    backgroundColor: md3.primaryContainer,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 6,
    shadowColor: md3.primary,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
  },
});
