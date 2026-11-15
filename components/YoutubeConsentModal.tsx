import { Linking, Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  GOOGLE_PRIVACY_LABEL,
  GOOGLE_PRIVACY_URL,
  YOUTUBE_TERMS_LABEL,
  YOUTUBE_TERMS_URL,
} from '@/src/shared/youtube/constants';
import { md3 } from '@/constants/theme';

type Props = {
  visible: boolean;
  onGrant: () => void;
  onDecline: () => void;
  /** Back button and scrim. Does not grant or decline. */
  onDismiss: () => void;
};

export function YoutubeConsentModal({ visible, onGrant, onDecline, onDismiss }: Props) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onDismiss}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <Text style={styles.title}>YouTubeデータの取得</Text>
          <Text style={styles.body}>
            この操作は YouTube API Services から動画のタイトル、説明文、チャンネル名を取得します。
            取得したデータは端末内に最大30日間保存され、期限を過ぎると自動で削除されます。
            続きを使うときは「YouTubeから再取得」で更新できます。字幕・音声・文字起こしは取得しません。
          </Text>
          <Pressable
            accessibilityRole="link"
            onPress={() => Linking.openURL(YOUTUBE_TERMS_URL)}
          >
            <Text style={styles.link}>
              {YOUTUBE_TERMS_LABEL}（{YOUTUBE_TERMS_URL}）
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="link"
            onPress={() => Linking.openURL(GOOGLE_PRIVACY_URL)}
          >
            <Text style={styles.link}>
              {GOOGLE_PRIVACY_LABEL}（{GOOGLE_PRIVACY_URL}）
            </Text>
          </Pressable>
          <Pressable style={styles.primary} onPress={onGrant} accessibilityRole="button">
            <Text style={styles.primaryText}>同意して取得</Text>
          </Pressable>
          <Pressable style={styles.secondary} onPress={onDecline} accessibilityRole="button">
            <Text style={styles.secondaryText}>同意しない（URLのみ）</Text>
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
