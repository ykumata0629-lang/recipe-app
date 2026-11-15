import { Link } from 'expo-router';
import { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { RecipeThumb } from '@/components/RecipeThumb';
import { md3 } from '@/constants/theme';
import type { RecipeListItem } from '@/src/db';

function formatMeta(item: RecipeListItem): string {
  const parts: string[] = [item.servings_unknown ? '人数不明' : `${item.servings}人分`];
  if (item.total_minutes != null && item.total_minutes > 0) {
    parts.push(`${item.total_minutes}分`);
  }
  return parts.join(' · ');
}

export const RecipeCardItem = memo(function RecipeCardItem({ item }: { item: RecipeListItem }) {
  return (
    <Link href={`/recipe/${item.id}`} asChild>
      <Pressable style={styles.card} accessibilityRole="link" accessibilityLabel={`${item.title}、${formatMeta(item)}`}>
        <RecipeThumb
          id={item.id}
          title={item.title}
          imageUri={item.image_uri}
          size="card"
        />
        <View style={styles.cardBody}>
          <Text style={styles.cardTitle} numberOfLines={2}>
            {item.title}
          </Text>
          {item.tags.length > 0 ? (
            <View style={styles.tagRow}>
              {item.tags.slice(0, 3).map((t) => (
                <View key={t.id} style={styles.miniChip}>
                  <Text style={styles.miniChipText}>{t.name}</Text>
                </View>
              ))}
            </View>
          ) : null}
          <Text style={styles.cardMeta}>{formatMeta(item)}</Text>
        </View>
      </Pressable>
    </Link>
  );
});

export const RecipeRowItem = memo(function RecipeRowItem({
  item,
  showDivider,
}: {
  item: RecipeListItem;
  showDivider: boolean;
}) {
  return (
    <Link href={`/recipe/${item.id}`} asChild>
      <Pressable
        style={[styles.row, showDivider && styles.rowDivider]}
        accessibilityRole="link"
        accessibilityLabel={`${item.title}、${formatMeta(item)}`}
      >
        <RecipeThumb
          id={item.id}
          title={item.title}
          imageUri={item.image_uri}
          size="row"
        />
        <View style={styles.rowBody}>
          <Text style={styles.rowTitle} numberOfLines={2}>
            {item.title}
          </Text>
          {item.tags.length > 0 ? (
            <View style={styles.tagRow}>
              {item.tags.slice(0, 4).map((t) => (
                <View key={t.id} style={styles.miniChip}>
                  <Text style={styles.miniChipText}>{t.name}</Text>
                </View>
              ))}
            </View>
          ) : null}
          <Text style={styles.rowMeta}>{formatMeta(item)}</Text>
        </View>
      </Pressable>
    </Link>
  );
});

const styles = StyleSheet.create({
  card: {
    flex: 1,
    backgroundColor: md3.surfaceContainerLowest,
    borderRadius: 16,
    overflow: 'hidden',
    // RN elevation/shadow (Android + iOS)
    elevation: 2,
    shadowColor: md3.onSurface,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.08,
    shadowRadius: 3,
  },
  cardBody: {
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 12,
  },
  cardTitle: {
    fontSize: 15,
    fontWeight: '600',
    lineHeight: 20,
    color: md3.onSurface,
    marginBottom: 6,
  },
  cardMeta: {
    fontSize: 12,
    color: md3.onSurfaceVariant,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    paddingHorizontal: 16,
    paddingVertical: 12,
    minHeight: 88,
    backgroundColor: md3.surface,
  },
  rowDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: md3.outlineVariant,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
  },
  rowTitle: {
    fontSize: 16,
    fontWeight: '600',
    lineHeight: 22,
    color: md3.onSurface,
    marginBottom: 4,
  },
  rowMeta: {
    fontSize: 13,
    color: md3.onSurfaceVariant,
  },
  tagRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    marginBottom: 4,
  },
  miniChip: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    backgroundColor: md3.primaryContainer,
  },
  miniChipText: {
    fontSize: 11,
    fontWeight: '500',
    color: md3.onPrimaryContainer,
  },
});
