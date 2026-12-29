import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect, useNavigation, useRouter } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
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
import { restoreBackup } from '@/src/db/backup';
import { BackupFormatError, type RestoreResult } from '@/src/lib/backup';
import {
  BACKUP_REMINDER_MESSAGE,
  LAST_BACKUP_EXPORTED_AT_KEY,
  formatLastBackupLabel,
  shouldRemindBackup,
} from '@/src/lib/backupReminder';
import { BackupTransferError, pickBackupText, shareBackup } from '@/src/lib/backupTransfer';
import {
  getListViewMode,
  getSetting,
  listRecipes,
  listTags,
  setListViewMode,
  setSetting,
  type ListViewMode,
  type RecipeListItem,
  type Tag,
} from '@/src/db';

function restoreSummary(result: RestoreResult): string {
  return [
    `追加 ${result.added}件（削除済みだった同じIDを戻した件数を含みます）`,
    `スキップ ${result.skipped}件（残っている同じIDのレシピは上書きしません）`,
    `無効 ${result.invalid}件`,
    'YouTube由来の本文は含まれません。出典URLとメモから、再取得できる手動レシピとして戻します。',
    '画像はバックアップに含まれないため、復元では既存の画像を消しません。新しく追加したレシピに画像はありません。',
  ].join('\n');
}

export default function RecipeListScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [recipes, setRecipes] = useState<RecipeListItem[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const loadSeq = useRef(0);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<ListViewMode>('card');
  const [backupBusy, setBackupBusy] = useState(false);
  const backupBusyRef = useRef(false);
  const [recipeTotal, setRecipeTotal] = useState(0);
  const [lastBackupAt, setLastBackupAt] = useState<string | null>(null);
  const [backupReady, setBackupReady] = useState(false);

  useLayoutEffect(() => {
    navigation.setOptions({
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

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const load = useCallback(async () => {
    // Only the newest request may write state; an older, slower query is dropped.
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [r, t, all, backupAt] = await Promise.all([
        listRecipes({
          search: debouncedSearch || undefined,
          tagIds: selectedTagIds.length ? selectedTagIds : undefined,
        }),
        listTags(),
        listRecipes({}),
        getSetting(LAST_BACKUP_EXPORTED_AT_KEY),
      ]);
      if (seq !== loadSeq.current) return;
      setRecipes(r);
      setTags(t);
      setRecipeTotal(all.length);
      setLastBackupAt(backupAt);
      setBackupReady(true);
    } catch (error) {
      if (seq !== loadSeq.current) return;
      Alert.alert('読み込みエラー', error instanceof Error ? error.message : String(error));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [debouncedSearch, selectedTagIds]);

  useFocusEffect(
    useCallback(() => {
      void load();
      return () => {
        // Leaving the screen invalidates any in-flight load.
        loadSeq.current += 1;
      };
    }, [load]),
  );

  const setBackupBusySafe = (value: boolean) => {
    backupBusyRef.current = value;
    setBackupBusy(value);
  };

  const onExportBackup = () => {
    if (backupBusyRef.current) return;
    setBackupBusySafe(true);
    void (async () => {
      try {
        const exportedAt = await shareBackup();
        const iso = exportedAt.toISOString();
        await setSetting(LAST_BACKUP_EXPORTED_AT_KEY, iso);
        setLastBackupAt(iso);
        setBackupReady(true);
      } catch (error) {
        const message =
          error instanceof BackupTransferError || error instanceof BackupFormatError
            ? error.message
            : 'バックアップを書き出せませんでした。';
        Alert.alert('バックアップ', message);
      } finally {
        setBackupBusySafe(false);
      }
    })();
  };

  const onRestoreBackup = () => {
    if (backupBusyRef.current) return;
    Alert.alert(
      'バックアップから復元',
      '選んだファイルのレシピをこの端末に追加します。残っている同じIDのレシピは上書きしません。削除済みの同じIDは、バックアップの内容で戻します。バックアップに無いレシピは消しません。20MBを超えるファイルやサイズが分からないファイルは読みません。画像は含まれません。YouTube由来の本文は戻さず、出典URLとメモだけを手動レシピにします。',
      [
        { text: 'キャンセル', style: 'cancel' },
        {
          text: '復元する',
          onPress: () => {
            if (backupBusyRef.current) return;
            setBackupBusySafe(true);
            void (async () => {
              try {
                const text = await pickBackupText();
                if (text == null) return;
                const result = await restoreBackup(text);
                await load();
                Alert.alert('復元しました', restoreSummary(result));
              } catch (error) {
                const message =
                  error instanceof BackupFormatError || error instanceof BackupTransferError
                    ? error.message
                    : '復元を完了できませんでした。';
                Alert.alert('復元できません', message);
              } finally {
                setBackupBusySafe(false);
              }
            })();
          },
        },
      ],
    );
  };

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

  const renderCard = useCallback(
    ({ item }: { item: RecipeListItem }) => (
      <View style={styles.cardCell}>
        <RecipeCardItem item={item} />
      </View>
    ),
    [],
  );
  const renderRow = useCallback(
    ({ item, index }: { item: RecipeListItem; index: number }) => (
      <RecipeRowItem item={item} showDivider={index > 0} />
    ),
    [],
  );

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
          accessibilityRole="button"
          accessibilityLabel="すべてのタグ"
          accessibilityState={{ selected: allSelected }}
          hitSlop={{ top: 6, bottom: 6 }}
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
              accessibilityRole="button"
              accessibilityLabel={`タグ ${tag.name}`}
              accessibilityState={{ selected: active }}
              hitSlop={{ top: 6, bottom: 6 }}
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

      <View style={styles.backupRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="バックアップを書き出す"
          accessibilityState={{ disabled: backupBusy }}
          disabled={backupBusy}
          hitSlop={8}
          onPress={onExportBackup}
        >
          <Text style={[styles.backupText, backupBusy && styles.backupTextBusy]}>
            バックアップを書き出す
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="バックアップから復元"
          accessibilityState={{ disabled: backupBusy }}
          disabled={backupBusy}
          hitSlop={8}
          onPress={onRestoreBackup}
        >
          <Text style={[styles.backupText, backupBusy && styles.backupTextBusy]}>
            バックアップから復元
          </Text>
        </Pressable>
      </View>
      {backupReady ? (
        <>
          <Text style={styles.backupMeta}>{formatLastBackupLabel(lastBackupAt)}</Text>
          {shouldRemindBackup({
            recipeCount: recipeTotal,
            lastExportedAt: lastBackupAt,
            now: new Date(),
          }) ? (
            <Text style={styles.backupRemind}>{BACKUP_REMINDER_MESSAGE}</Text>
          ) : null}
        </>
      ) : null}

      {__DEV__ ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="開発: 動画下書き試作"
          onPress={() => router.push('/dev/video-draft')}
          style={styles.devLinkWrap}
        >
          <Text style={styles.devLink}>開発: 動画下書き試作</Text>
        </Pressable>
      ) : null}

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
          renderItem={renderCard}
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
          renderItem={renderRow}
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
  backupRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 16,
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  backupText: {
    color: md3.primary,
    fontSize: 13,
    fontWeight: '600',
    textDecorationLine: 'underline',
  },
  backupTextBusy: {
    opacity: 0.4,
  },
  backupMeta: {
    paddingHorizontal: 16,
    paddingBottom: 4,
    color: '#666',
    fontSize: 12,
  },
  backupRemind: {
    paddingHorizontal: 16,
    paddingBottom: 8,
    color: '#6b4f00',
    fontSize: 13,
    lineHeight: 18,
  },
  devLinkWrap: {
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  devLink: {
    color: md3.onSurfaceVariant,
    fontSize: 12,
    fontWeight: '600',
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
