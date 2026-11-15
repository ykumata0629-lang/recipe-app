import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { GeminiConsentModal } from '@/components/GeminiConsentModal';
import { md3 } from '@/constants/theme';
import { getExtractorToken, getRecipe } from '@/src/db';
import { goBackOrHome } from '@/src/lib/navigation';
import { diffChatRecipe, fitsChatLimits, toChatRecipe, type RecipeChange } from '@/src/lib/recipeChat/convert';
import { putChatDraft } from '@/src/lib/recipeChat/draftStore';
import { requestRecipeChat } from '@/src/lib/recipeChatClient';
import { useKeyboardOffset } from '@/src/lib/useKeyboardOffset';
import { CHAT_LIMITS, type ChatMessage, type ChatRecipe } from '@/src/shared/chat/recipeChat';

type Entry = {
  key: string;
  role: 'user' | 'assistant';
  text: string;
  /** Proposal attached to an assistant reply. */
  proposal?: ChatRecipe | null;
  changes?: RecipeChange[];
  /** A failed turn. Shown, never sent back as history. */
  error?: boolean;
};

const CONSENT_BODY =
  'このレシピのタイトル・説明・人数・調理時間・材料・手順と、ここで入力した文を、取り込みサーバー経由で Google の Gemini に送ります。メモ・タグ・画像・出典URLは送りません。' +
  '会話はこの画面を閉じると消え、端末にもサーバーにも残しません。';

const SUGGESTIONS = ['4人分にして', '塩分を控えめにして', '手順をもっと簡単にして'];

let keySeq = 0;
function nextKey(): string {
  keySeq += 1;
  return `m${keySeq}`;
}

const KIND_LABEL: Record<RecipeChange['kind'], string> = { added: '追加', removed: '削除', changed: '変更' };

function ChangeList({ changes }: { changes: RecipeChange[] }) {
  if (changes.length === 0) {
    return <Text style={styles.changeEmpty}>今のレシピと同じ内容です。</Text>;
  }
  return (
    <View style={styles.changes}>
      {changes.map((change, index) => (
        <View key={`${change.section}-${index}`} style={styles.changeRow}>
          <Text style={styles.changeHead}>
            {change.section}・{KIND_LABEL[change.kind]}
          </Text>
          {change.before ? <Text style={styles.changeBefore}>− {change.before}</Text> : null}
          {change.after ? <Text style={styles.changeAfter}>＋ {change.after}</Text> : null}
        </View>
      ))}
    </View>
  );
}

export default function RecipeChatScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const router = useRouter();
  const keyboardOffset = useKeyboardOffset();
  const [base, setBase] = useState<ChatRecipe | null>(null);
  const [tooLarge, setTooLarge] = useState(false);
  // Kept from load: the editor still asks before saving even if the YouTube data expires meanwhile.
  const [fromYoutube, setFromYoutube] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [consented, setConsented] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  const pendingText = useRef<string | null>(null);
  const sendLock = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<FlatList<Entry>>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    return () => ctrl.abort();
  }, []);

  useEffect(() => {
    if (typeof id !== 'string' || !id) {
      goBackOrHome(router);
      return;
    }
    let cancelled = false;
    getRecipe(id)
      .then((recipe) => {
        if (cancelled) return;
        if (!recipe) {
          Alert.alert('エラー', 'レシピが見つかりません');
          goBackOrHome(router);
          return;
        }
        const chat = toChatRecipe(recipe);
        setBase(chat);
        setFromYoutube(recipe.api_source === 'youtube');
        setTooLarge(!fitsChatLimits(chat));
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        Alert.alert('読み込みエラー', error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [id, router]);

  /** Latest proposal, or the saved recipe. Follow-up requests build on it. */
  const working = useCallback((list: Entry[]): ChatRecipe | null => {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const proposal = list[i]?.proposal;
      if (proposal) return proposal;
    }
    return base;
  }, [base]);

  /** `consentGiven` lets the consent dialog send before the state update lands. */
  const send = async (text: string, consentGiven = consented) => {
    if (!base || sendLock.current) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!consentGiven) {
      pendingText.current = trimmed;
      setConsentOpen(true);
      return;
    }
    // Lock before the first await so a double tap cannot send twice.
    sendLock.current = true;
    let token: string | null = null;
    try {
      token = await getExtractorToken();
    } catch {
      token = null;
    }
    if (!token) {
      sendLock.current = false;
      Alert.alert(
        'トークンが未入力です',
        'AIとの相談には取り込みトークンが必要です。一覧の「URLから取り込む」で入力してください。',
      );
      return;
    }
    setSending(true);
    const userEntry: Entry = { key: nextKey(), role: 'user', text: trimmed };
    const next = [...entries, userEntry];
    setEntries(next);
    setInput('');
    const history: ChatMessage[] = next
      .filter((entry) => !entry.error)
      .map((entry) => ({ role: entry.role, text: entry.text }));
    const current = working(entries) ?? base;
    const result = await requestRecipeChat({
      recipe: current,
      messages: history,
      geminiConsent: true,
      token,
      signal: abortRef.current?.signal,
    });
    if (abortRef.current?.signal.aborted) return;
    sendLock.current = false;
    setSending(false);
    if (!result.ok) {
      setEntries((list) => [
        ...list.map((entry) => (entry.key === userEntry.key ? { ...entry, error: true } : entry)),
        { key: nextKey(), role: 'assistant', text: result.message, error: true },
      ]);
      setInput(trimmed);
      return;
    }
    setEntries((list) => [
      ...list,
      {
        key: nextKey(),
        role: 'assistant',
        text: result.reply,
        proposal: result.proposal,
        changes: result.proposal ? diffChatRecipe(base, result.proposal) : undefined,
      },
    ]);
  };

  const apply = (proposal: ChatRecipe) => {
    if (typeof id !== 'string') return;
    const chatDraftId = putChatDraft({ recipeId: id, proposal, fromYoutube });
    router.replace({ pathname: '/recipe/edit', params: { chatDraftId } });
  };

  const latestProposalKey = (() => {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]?.proposal) return entries[i]?.key;
    }
    return null;
  })();

  if (!base) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator color={md3.primary} />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView style={styles.flex} behavior="padding" keyboardVerticalOffset={keyboardOffset}>
      <FlatList
        ref={listRef}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        data={entries}
        keyExtractor={(entry) => entry.key}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: true })}
        ListHeaderComponent={
          <View style={styles.header}>
            <Text style={styles.headerTitle}>{base.title}</Text>
            <Text style={styles.hint}>
              直したい内容を書いてください。AIの案は変更点を確かめてから「この案を反映」で編集画面に入れ、保存します。
            </Text>
            {tooLarge ? (
              <Text style={styles.warning}>このレシピは大きすぎるため、AIに送れません。</Text>
            ) : entries.length === 0 ? (
              <View style={styles.suggestions}>
                {SUGGESTIONS.map((suggestion) => (
                  <Pressable
                    key={suggestion}
                    style={styles.chip}
                    accessibilityRole="button"
                    onPress={() => void send(suggestion)}
                    disabled={sending}
                  >
                    <Text style={styles.chipText}>{suggestion}</Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
        }
        renderItem={({ item }) => (
          <View style={[styles.bubble, item.role === 'user' ? styles.userBubble : styles.aiBubble, item.error && styles.errorBubble]}>
            <Text style={item.role === 'user' ? styles.userText : styles.aiText}>{item.text}</Text>
            {item.proposal && item.changes ? (
              <>
                <ChangeList changes={item.changes} />
                {item.key === latestProposalKey && item.changes.length > 0 ? (
                  <Pressable
                    style={styles.applyBtn}
                    accessibilityRole="button"
                    onPress={() => apply(item.proposal as ChatRecipe)}
                  >
                    <Text style={styles.applyText}>この案を反映</Text>
                  </Pressable>
                ) : null}
              </>
            ) : null}
          </View>
        )}
        ListFooterComponent={
          sending ? (
            <View style={styles.thinking}>
              <ActivityIndicator color={md3.primary} />
              <Text style={styles.hint}>AIが考えています…</Text>
            </View>
          ) : undefined
        }
      />
      <View style={styles.composer}>
        <TextInput
          style={styles.input}
          value={input}
          onChangeText={setInput}
          placeholder="例: 砂糖を減らして甘さ控えめに"
          multiline
          maxLength={CHAT_LIMITS.messageChars}
          editable={!tooLarge}
          accessibilityLabel="AIへのメッセージ"
        />
        <Pressable
          style={[styles.sendBtn, (sending || tooLarge || !input.trim()) && styles.sendBtnDisabled]}
          accessibilityRole="button"
          accessibilityLabel="送信"
          disabled={sending || tooLarge || !input.trim()}
          onPress={() => void send(input)}
        >
          <Text style={styles.sendText}>送信</Text>
        </Pressable>
      </View>
      <GeminiConsentModal
        visible={consentOpen}
        title="AIとの相談について"
        body={CONSENT_BODY}
        grantLabel="同意して送信"
        onGrant={() => {
          setConsentOpen(false);
          setConsented(true);
          const text = pendingText.current;
          pendingText.current = null;
          if (text) void send(text, true);
        }}
        onDecline={() => {
          pendingText.current = null;
          setConsentOpen(false);
        }}
        onDismiss={() => setConsentOpen(false)}
      />
    </KeyboardAvoidingView>
  );

}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: md3.surface },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: md3.surface },
  list: { flex: 1 },
  listContent: { padding: 16, paddingBottom: 24, gap: 10 },
  header: { marginBottom: 6 },
  headerTitle: { fontSize: 18, fontWeight: '800', color: md3.onSurface },
  hint: { marginTop: 6, fontSize: 13, lineHeight: 19, color: md3.onSurfaceVariant },
  warning: { marginTop: 10, fontSize: 14, color: md3.error },
  suggestions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  chip: {
    paddingHorizontal: 12,
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: 22,
    borderWidth: 1,
    borderColor: md3.outlineVariant,
    backgroundColor: md3.surfaceContainerLowest,
  },
  chipText: { color: md3.onSurface, fontSize: 14 },
  bubble: { borderRadius: 14, padding: 12, maxWidth: '92%' },
  userBubble: { alignSelf: 'flex-end', backgroundColor: md3.primary },
  aiBubble: { alignSelf: 'flex-start', backgroundColor: md3.surfaceContainerHigh },
  errorBubble: { opacity: 0.6 },
  userText: { color: md3.onPrimary, fontSize: 15, lineHeight: 22 },
  aiText: { color: md3.onSurface, fontSize: 15, lineHeight: 22 },
  changes: { marginTop: 10, gap: 8 },
  changeEmpty: { marginTop: 8, fontSize: 13, color: md3.onSurfaceVariant },
  changeRow: { backgroundColor: md3.surfaceContainerLowest, borderRadius: 8, padding: 8 },
  changeHead: { fontSize: 12, fontWeight: '700', color: md3.onSurfaceVariant },
  changeBefore: { marginTop: 2, fontSize: 14, color: md3.error, textDecorationLine: 'line-through' },
  changeAfter: { marginTop: 2, fontSize: 14, color: '#1B6B3A' },
  applyBtn: {
    marginTop: 10,
    minHeight: 44,
    borderRadius: 10,
    backgroundColor: md3.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  applyText: { color: md3.onPrimary, fontWeight: '700' },
  thinking: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    padding: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: md3.outlineVariant,
    backgroundColor: md3.surfaceContainerLowest,
  },
  input: {
    flex: 1,
    minHeight: 44,
    maxHeight: 120,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: md3.outlineVariant,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    color: md3.onSurface,
    backgroundColor: md3.surface,
  },
  sendBtn: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 10,
    backgroundColor: md3.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendBtnDisabled: { opacity: 0.4 },
  sendText: { color: md3.onPrimary, fontWeight: '700' },
});
