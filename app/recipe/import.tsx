import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { YoutubeConsentModal } from '@/components/YoutubeConsentModal';
import {
  clearYoutubeConsent,
  consentChoiceAfter,
  getExtractorToken,
  getRecipe,
  getYoutubeConsent,
  setExtractorToken,
  setYoutubeConsent,
  type YoutubeConsent,
} from '@/src/db';
import { requestExtraction } from '@/src/lib/extractorClient';
import { putImportSession } from '@/src/lib/importDraftStore';
import {
  ExtractorTokenSaveError,
  persistExtractorToken,
} from '@/src/lib/importToken';
import {
  decideImportAttempt,
  outcomeOfConsentAction,
  type ImportOutcome,
} from '@/src/lib/importFlow';
import type { ExtractedDraft } from '@/src/shared/extract/types';

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default function ImportScreen() {
  const params = useLocalSearchParams<{ recipeId?: string }>();
  const recipeId = firstParam(params.recipeId);
  const router = useRouter();
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [choices, setChoices] = useState<ExtractedDraft[] | null>(null);
  const [consentOpen, setConsentOpen] = useState(false);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const [storedConsent, setStoredConsent] = useState<YoutubeConsent | null>(null);

  useEffect(() => {
    void getExtractorToken().then((value) => setToken(value ?? ''));
    void getYoutubeConsent().then((value) => setStoredConsent(value));
  }, []);

  useEffect(() => {
    if (!recipeId) return;
    void getRecipe(recipeId).then((recipe) => {
      if (recipe?.source_url) setUrl(recipe.source_url);
    });
  }, [recipeId]);

  const openEditor = (
    kind: 'draft' | 'url-only',
    drafts: ExtractedDraft[],
    sourceUrl: string,
    message: string | null,
  ) => {
    const draftId = putImportSession({
      sourceUrl,
      drafts,
      notice: message,
      recipeId: recipeId ?? null,
      kind,
    });
    router.replace({
      pathname: '/recipe/edit',
      params: recipeId ? { id: recipeId, draftId } : { draftId },
    });
  };

  const applyOutcome = (outcome: ImportOutcome) => {
    if (outcome.type === 'alert') {
      Alert.alert(outcome.title, outcome.message);
      return;
    }
    if (outcome.type === 'needs-consent') {
      setPendingUrl(outcome.url);
      setConsentOpen(true);
      return;
    }
    if (outcome.type === 'url-only') {
      openEditor('url-only', [], outcome.url, outcome.notice);
      return;
    }
    if (outcome.type === 'choose') {
      setChoices(outcome.drafts);
      setNotice(outcome.notice);
      return;
    }
    openEditor('draft', outcome.drafts, outcome.sourceUrl, outcome.notice);
  };

  const run = async (rawUrl: string, decision?: YoutubeConsent) => {
    setChoices(null);
    let fetching = false;
    try {
      const outcome = await decideImportAttempt({
        rawUrl,
        decision,
        storedConsent: await getYoutubeConsent(),
        token: token.trim() || null,
        extract: async (pageUrl, options) => {
          if (!fetching) {
            fetching = true;
            const saved = await persistExtractorToken(token.trim() || null, setExtractorToken);
            if (!saved.ok) {
              setNotice(saved.notice);
              throw new ExtractorTokenSaveError();
            }
            setBusy(true);
          }
          return requestExtraction(pageUrl, options);
        },
      });
      applyOutcome(outcome);
    } catch (error) {
      if (error instanceof ExtractorTokenSaveError) {
        setNotice(error.message);
        Alert.alert('トークンを保存できません', error.message);
        return;
      }
      throw error;
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.label}>レシピの URL</Text>
        <Text style={styles.hint}>
          http または https の URL を1つ入力します。非公開や端末内の URL はサーバーへ送りません。すべてのページや YouTube から自動でレシピが取れるわけではありません。
        </Text>
        <TextInput
          style={styles.input}
          value={url}
          onChangeText={setUrl}
          placeholder="https://..."
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />

        <Text style={styles.label}>取り込みトークン（この端末のみ）</Text>
        <Text style={styles.hint}>
          アプリにはトークンを同梱しません。空のときはサーバーへ接続せず、URLだけのフォームを開きます。トークンはこの端末の安全な領域に保存し、バックアップには含めません。別のインストールでは入れ直してください。サーバー側で EXTRACTOR_ENABLED=1 とトークンの SHA-256 が設定されるまで、取り込みは使えません。
        </Text>
        <TextInput
          style={styles.input}
          value={token}
          onChangeText={setToken}
          placeholder="端末にだけ保存"
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          onEndEditing={() => {
            void persistExtractorToken(token.trim() || null, setExtractorToken).then((saved) => {
              if (saved.ok) return;
              setNotice(saved.notice);
              Alert.alert('トークンを保存できません', saved.notice);
            });
          }}
        />

        {storedConsent === 'granted' ? (
          <Pressable
            onPress={() => {
              void clearYoutubeConsent().then(() => setStoredConsent(null));
            }}
          >
            <Text style={styles.hint}>YouTubeへの同意を取り消す（次回、もう一度確認します）</Text>
          </Pressable>
        ) : (
          <Text style={styles.hint}>
            同意しなかった場合も、次にYouTubeのURLを取り込むときはもう一度確認します。戻るボタンは同意の記録を変えません。
          </Text>
        )}

        <Pressable
          style={[styles.primary, busy && styles.disabled]}
          disabled={busy}
          onPress={() => void run(url)}
        >
          <Text style={styles.primaryText}>{busy ? '取得中…' : 'このURLを取り込む'}</Text>
        </Pressable>
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}

        {choices && choices.length > 1 ? (
          <View style={styles.picker}>
            <Text style={styles.label}>レシピを選択</Text>
            {choices.map((draft, index) => (
              <Pressable
                key={`${draft.title}-${index}`}
                style={styles.choice}
                onPress={() =>
                  openEditor(
                    'draft',
                    [draft],
                    draft.sourceUrl || url.trim(),
                    '選んだレシピだけを下書きにしました。内容を確認して保存してください。',
                  )
                }
              >
                <Text style={styles.choiceTitle}>{draft.title}</Text>
                <Text style={styles.hint}>
                  材料 {draft.ingredients.length} · 手順 {draft.steps.length}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </ScrollView>
      <YoutubeConsentModal
        visible={consentOpen}
        onGrant={() => {
          void (async () => {
            const nextChoice = consentChoiceAfter(storedConsent, 'grant');
            if (nextChoice) await setYoutubeConsent(nextChoice);
            setStoredConsent(nextChoice);
            setConsentOpen(false);
            const next = pendingUrl;
            setPendingUrl(null);
            const modal = outcomeOfConsentAction('grant', next);
            if (modal.type === 'retry') await run(modal.url, modal.decision);
          })();
        }}
        onDecline={() => {
          void (async () => {
            const nextChoice = consentChoiceAfter(storedConsent, 'decline');
            if (nextChoice) await setYoutubeConsent(nextChoice);
            setStoredConsent(nextChoice);
            setConsentOpen(false);
            const next = pendingUrl;
            setPendingUrl(null);
            const modal = outcomeOfConsentAction('decline', next);
            if (modal.type === 'url-only') openEditor('url-only', [], modal.url, modal.notice);
          })();
        }}
        onDismiss={() => {
          const modal = outcomeOfConsentAction('dismiss', pendingUrl);
          setStoredConsent(consentChoiceAfter(storedConsent, 'dismiss'));
          setConsentOpen(false);
          setPendingUrl(null);
          if (modal.type === 'url-only') openEditor('url-only', [], modal.url, modal.notice);
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  content: { padding: 16, paddingBottom: 48 },
  label: {
    fontSize: 13,
    fontWeight: '700',
    color: '#555',
    marginTop: 14,
    marginBottom: 6,
  },
  hint: { fontSize: 12, color: '#777', marginBottom: 6, lineHeight: 18 },
  input: {
    borderWidth: 1,
    borderColor: '#ddd',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    backgroundColor: '#fafafa',
  },
  primary: {
    marginTop: 20,
    backgroundColor: '#2f6fed',
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  primaryText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  disabled: { opacity: 0.6 },
  notice: {
    marginTop: 12,
    backgroundColor: '#fff6e8',
    color: '#6a4b00',
    padding: 10,
    borderRadius: 8,
    lineHeight: 20,
  },
  picker: { marginTop: 8 },
  choice: {
    borderWidth: 1,
    borderColor: '#ddd',
    borderRadius: 10,
    padding: 12,
    marginBottom: 8,
  },
  choiceTitle: { fontSize: 16, fontWeight: '700', color: '#222' },
});
