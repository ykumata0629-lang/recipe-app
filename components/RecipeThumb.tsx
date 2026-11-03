import {
  Image,
  StyleSheet,
  Text,
  View,
  type ImageStyle,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { md3 } from '@/constants/theme';
import {
  placeholderColorForId,
  placeholderEmojiForId,
} from '@/src/lib/placeholder';

type Props = {
  id: string;
  title: string;
  imageUri: string | null;
  size: 'card' | 'row';
  style?: StyleProp<ViewStyle>;
};

export function RecipeThumb({ id, title, imageUri, size, style }: Props) {
  const isCard = size === 'card';
  const color = placeholderColorForId(id);
  const emoji = placeholderEmojiForId(id);
  const base = isCard ? styles.cardImg : styles.rowThumb;

  if (imageUri) {
    return (
      <Image
        source={{ uri: imageUri }}
        style={[base as ImageStyle, style as StyleProp<ImageStyle>]}
        resizeMode="cover"
      />
    );
  }

  return (
    <View
      style={[base, { backgroundColor: color }, style]}
      accessibilityLabel={`${title} のプレースホルダー`}
    >
      <Text style={isCard ? styles.cardEmoji : styles.rowEmoji}>{emoji}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  cardImg: {
    height: 112,
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: md3.surfaceContainerHigh,
  },
  rowThumb: {
    width: 64,
    height: 64,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  cardEmoji: { fontSize: 48 },
  rowEmoji: { fontSize: 28 },
});
