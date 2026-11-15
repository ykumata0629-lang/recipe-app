import { Linking, Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import { GEMINI_FREE_TIER_CONSENT_JA, GEMINI_TERMS_URL } from '@/src/shared/gemini/constants';
import { md3 } from '@/constants/theme';

type Props = {
  visible: boolean;
  onGrant: () => void;
  onDecline: () => void;
  /** Back button and scrim. Does not grant or decline. */
  onDismiss: () => void;
};

export function GeminiConsentModal({ visible, onGrant, onDecline, onDismiss }: Props) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onDismiss}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <Text style={styles.title}>動画の解析について</Text>
          <Text style={styles.body}>
            公開の YouTube URL を Google の Gemini で区間解析します。結果は確認画面を経て保存するまで、端末内の一時データです。字幕を別途取得することはありません。
          </Text>
          <Text style={styles.body}>{GEMINI_FREE_TIER_CONSENT_JA}</Text>
          <Pressable accessibilityRole="link" onPress={() => Linking.openURL(GEMINI_TERMS_URL)}>
            <Text style={styles.link}>{GEMINI_TERMS_URL}</Text>
          </Pressable>
          <Pressable style={styles.primary} onPress={onGrant} accessibilityRole="button">
            <Text style={styles.primaryText}>同意して解析</Text>
          </Pressable>
          <Pressable style={styles.secondary} onPress={onDecline} accessibilityRole="button">
            <Text style={styles.secondaryText}>同意しない</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    backgroundColor: '#fff',
    borderRadius: 16,
    padding: 20,
  },
  title: { fontSize: 18, fontWeight: '800', color: '#111' },
  body: { marginTop: 10, fontSize: 14, lineHeight: 21, color: '#333' },
  link: { marginTop: 10, color: md3.primary, fontSize: 14, fontWeight: '600' },
  primary: {
    marginTop: 18,
    backgroundColor: md3.primary,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  primaryText: { color: '#fff', fontWeight: '700' },
  secondary: { marginTop: 8, paddingVertical: 10, alignItems: 'center' },
  secondaryText: { color: '#555', fontWeight: '600' },
});
