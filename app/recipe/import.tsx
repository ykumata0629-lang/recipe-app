import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { GeminiConsentModal } from '@/components/GeminiConsentModal';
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
import { requestVideoPlan, requestVideoStart, requestVideoStatus } from '@/src/lib/videoAnalyzeClient';
import {
  buildReconcileInput,
  coverageFromClipResults,
  descriptionLinesFromDraft,
  runClipsSequentially,
  shouldOfferVideoAnalysis,
  VideoAnalyzeAbortedError,
} from '@/src/lib/videoAnalyzeFlow';
import { useKeyboardOffset } from '@/src/lib/useKeyboardOffset';
import {
  clearVideoAnalyzeSession,
  isSessionResumable,
  putVideoAnalyzeSession,
  readVideoAnalyzeSession,
  type VideoAnalyzeSession,
  type VideoClipSessionStatus,
} from '@/src/lib/videoAnalyzeSession';
import { putVideoReviewSession } from '@/src/lib/videoReviewStore';
import type { ExtractedDraft } from '@/src/shared/extract/types';
import { GEMINI_MODEL_ID } from '@/src/shared/gemini/constants';
import { reconcileDraft } from '@/src/shared/reconcile/reconcile';
import { md3 } from '@/constants/theme';

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const STATUS_JA: Record<VideoClipSessionStatus, string> = {
  unpolled: '未開始',
  in_progress: '解析中',
  completed: '完了',
  failed: '失敗',
  cancelled: '中止',
};

let analysisLock = false;

function formatProgress(session: VideoAnalyzeSession): string {
  const n = Math.max(session.clips.length, 1);
  const active = session.clips.findIndex((clip) => clip.status === 'in_progress' || clip.status === 'unpolled');
  const index = active >= 0 ? active : Math.max(session.clips.length - 1, 0);
  const clip = session.clips[index];
  const state = clip ? STATUS_JA[clip.status] : '';
  const lines = [`区間 ${index + 1}/${n}・${state}`];
  if (session.warning === 'duration_unknown') {
    lines.push('長さが不明なため先頭3分だけを解析します');
  }
  return lines.join('\n');
}

/** User-facing text only. A thrown Error may contain a URL or token, so only a string is shown. */
function analyzeFailureMessage(error: unknown): string {
  if (typeof error === 'string' && error.trim()) return error;
  return '動画解析に失敗しました';
}

function descriptionForSession(draft: ExtractedDraft | null): VideoAnalyzeSession['description'] {
  if (!draft?.provenance) return undefined;
  return {
    lines: descriptionLinesFromDraft(draft),
    meta: {
      retrievedAt: draft.provenance.fetchedAt,
      expiresAt: draft.provenance.expiresAt,
    },
  };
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
  const [geminiOpen, setGeminiOpen] = useState(false);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const [consentPurpose, setConsentPurpose] = useState<'extract' | 'analyze'>('extract');
  const [storedConsent, setStoredConsent] = useState<YoutubeConsent | null>(null);
  const [heldDraft, setHeldDraft] = useState<ExtractedDraft | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [canResume, setCanResume] = useState(false);
  const heldRef = useRef<ExtractedDraft | null>(null);
  // One import or analysis at a time; set synchronously so a double tap cannot start two.
  const busyRef = useRef(false);
  // Aborted when the screen goes away so polling and late navigation stop with it.
  const abortRef = useRef<AbortController | null>(null);
  const keyboardOffset = useKeyboardOffset();

  useEffect(() => {
    heldRef.current = heldDraft;
  }, [heldDraft]);

  useEffect(() => {
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    return () => ctrl.abort();
  }, []);

  const isGone = () => abortRef.current?.signal.aborted === true;

  const setBusyState = (value: boolean) => {
    busyRef.current = value;
    if (!isGone()) setBusy(value);
  };

  useEffect(() => {
    let cancelled = false;
    // Loaded values never overwrite what the user already typed.
    void getExtractorToken().then((value) => {
      if (!cancelled && value) setToken((current) => current || value);
    });
    void getYoutubeConsent().then((value) => {
      if (!cancelled) setStoredConsent(value);
    });
    const existing = readVideoAnalyzeSession();
    const resumable = existing != null && isSessionResumable(existing, Date.now());
    if (resumable) void Promise.resolve().then(() => !cancelled && setCanResume(true));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!recipeId) return;
    let cancelled = false;
    void getRecipe(recipeId).then((recipe) => {
      const source = recipe?.source_url;
      if (!cancelled && source) setUrl((current) => current || source);
    });
    return () => {
      cancelled = true;
    };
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
      setConsentPurpose('extract');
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
    if (shouldOfferVideoAnalysis(outcome.sourceUrl)) {
      setHeldDraft(outcome.drafts[0] ?? null);
      setChoices(null);
      setNotice(outcome.notice);
      return;
    }
    openEditor('draft', outcome.drafts, outcome.sourceUrl, outcome.notice);
  };

  const run = async (rawUrl: string, decision?: YoutubeConsent) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setChoices(null);
    setHeldDraft(null);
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
            setBusyState(true);
          }
          return requestExtraction(pageUrl, { ...options, signal: abortRef.current?.signal });
        },
      });
      if (isGone()) return;
      applyOutcome(outcome);
    } catch (error) {
      if (isGone()) return;
      if (error instanceof ExtractorTokenSaveError) {
        setNotice(error.message);
        Alert.alert('トークンを保存できません', error.message);
        return;
      }
      // Never surface a raw Error: it may carry a URL or token.
      Alert.alert('取り込めませんでした', '取り込み中に問題が起きました。もう一度お試しください。');
    } finally {
      setBusyState(false);
    }
  };

  const executeClips = async (session: VideoAnalyzeSession, authToken: string) => {
    if (analysisLock) return;
    analysisLock = true;
    setBusyState(true);
    setProgress(formatProgress(session));
    try {
      putVideoAnalyzeSession(session);
      const outcome = await runClipsSequentially({
        session,
        token: authToken,
        youtubeConsent: true,
        geminiConsent: true,
        client: { requestVideoStart, requestVideoStatus },
        nowMs: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        onSession: (next) => {
          putVideoAnalyzeSession(next);
          if (!isGone()) setProgress(formatProgress(next));
        },
        signal: abortRef.current?.signal,
      });
      if (isGone()) return;
      const observations = outcome.clips.flatMap((clip) => clip.observations);
      const everyClipFailed =
        outcome.clips.length > 0 &&
        outcome.clips.every(
          (clip) =>
            clip.status === 'failed' ||
            clip.status === 'cancelled' ||
            clip.status === 'start_failed' ||
            clip.status === 'timeout',
        );
      if (everyClipFailed && observations.length === 0) {
        const keepSession = outcome.session.clips.some((clip) => Boolean(clip.handle));
        if (keepSession) {
          setCanResume(isSessionResumable(outcome.session, Date.now()));
        } else {
          clearVideoAnalyzeSession();
          setCanResume(false);
        }
        setNotice('動画解析に失敗しました');
        Alert.alert('動画解析に失敗しました', '動画解析に失敗しました');
        return;
      }
      const coverage = coverageFromClipResults(outcome.clips, outcome.session.durationSec ?? null);
      const reconcileInput = buildReconcileInput({
        observations,
        coverage,
        videoMeta: { retrievedAt: new Date().toISOString(), expiresAt: null },
        ...(outcome.session.description ? { description: outcome.session.description } : {}),
      });
      const draft = reconcileDraft(reconcileInput);
      const reviewId = putVideoReviewSession({
        sourceUrl: outcome.session.sourceUrl,
        videoId: outcome.session.videoId,
        modelId: GEMINI_MODEL_ID,
        draft,
        title: heldRef.current?.title ?? null,
      });
      clearVideoAnalyzeSession();
      setCanResume(false);
      router.push({ pathname: '/recipe/video-review', params: { reviewId } });
    } catch (error) {
      // Leaving the screen aborts; the session keeps its handles for a later resume.
      if (error instanceof VideoAnalyzeAbortedError || isGone()) return;
      const message = analyzeFailureMessage(error);
      setNotice(message);
      Alert.alert('動画解析に失敗しました', message);
    } finally {
      analysisLock = false;
      setBusyState(false);
      if (!isGone()) setProgress(null);
    }
  };

  const planAndRun = async (rawUrl: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    let handedOff = false;
    try {
      const saved = await persistExtractorToken(token.trim() || null, setExtractorToken);
      if (!saved.ok) {
        setNotice(saved.notice);
        Alert.alert('トークンを保存できません', saved.notice);
        return;
      }
      setBusyState(true);
      const planned = await requestVideoPlan({
        url: rawUrl,
        youtubeConsent: true,
        geminiConsent: true,
        token: token.trim(),
        signal: abortRef.current?.signal,
      });
      if (isGone()) return;
      if (!planned.ok) {
        setNotice(planned.message);
        Alert.alert('動画を解析できません', planned.message);
        return;
      }
      const description = descriptionForSession(heldRef.current);
      const session: VideoAnalyzeSession = {
        videoId: planned.videoId,
        sourceUrl: rawUrl,
        createdAtIso: new Date().toISOString(),
        durationSec: planned.durationSec,
        clips: planned.clips.map((clip) => ({
          start: clip.start,
          end: clip.end,
          handle: null,
          status: 'unpolled',
        })),
        ...(planned.warning ? { warning: planned.warning } : {}),
        ...(description ? { description } : {}),
      };
      handedOff = true;
      busyRef.current = false;
      await executeClips(session, token.trim());
    } catch {
      if (!isGone()) Alert.alert('動画を解析できません', '動画解析を開始できませんでした');
    } finally {
      if (!handedOff) setBusyState(false);
    }
  };

  const beginAnalyze = async () => {
    const raw = url.trim();
    if (!shouldOfferVideoAnalysis(raw)) return;
    if (!token.trim()) {
      Alert.alert('入力エラー', 'この端末の取り込みトークンが未入力です');
      return;
    }
    const stored = await getYoutubeConsent();
    setStoredConsent(stored);
    setPendingUrl(raw);
    if (stored !== 'granted') {
      setConsentPurpose('analyze');
      setConsentOpen(true);
      return;
    }
    setGeminiOpen(true);
  };

  const resumeAnalysis = async () => {
    const existing = readVideoAnalyzeSession();
    if (!existing || !isSessionResumable(existing, Date.now())) {
      setCanResume(false);
      return;
    }
    if (!token.trim()) {
      Alert.alert('入力エラー', 'この端末の取り込みトークンが未入力です');
      return;
    }
    if (busyRef.current) return;
    await executeClips(existing, token.trim());
  };

  const offerAnalysis = shouldOfferVideoAnalysis(url);

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" keyboardVerticalOffset={keyboardOffset}>
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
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

        {offerAnalysis ? (
          <>
            <Text style={styles.hint}>
              Gemini の動画解析を使います。始める前に無料枠の確認を表示します。
            </Text>
            <Pressable
              style={[styles.secondary, busy && styles.disabled]}
              disabled={busy}
              onPress={() => void beginAnalyze()}
            >
              <Text style={styles.secondaryText}>動画を解析する</Text>
            </Pressable>
          </>
        ) : null}

        {canResume ? (
          <Pressable
            style={[styles.secondary, busy && styles.disabled]}
            disabled={busy}
            onPress={() => void resumeAnalysis()}
          >
            <Text style={styles.secondaryText}>中断した解析を続ける</Text>
          </Pressable>
        ) : null}

        {progress ? <Text style={styles.notice}>{progress}</Text> : null}
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}

        {heldDraft ? (
          <Pressable
            style={[styles.secondary, busy && styles.disabled]}
            disabled={busy}
            onPress={() =>
              openEditor(
                'draft',
                [heldDraft],
                heldDraft.sourceUrl || url.trim(),
                notice,
              )
            }
          >
            <Text style={styles.secondaryText}>概要欄だけで編集する</Text>
          </Pressable>
        ) : null}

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
            if (consentPurpose === 'analyze') {
              if (next) setGeminiOpen(true);
              return;
            }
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
            if (consentPurpose === 'analyze') {
              setNotice('YouTubeデータの取得に同意していないため、動画の解析は始めません。');
              return;
            }
            const modal = outcomeOfConsentAction('decline', next);
            if (modal.type === 'url-only') openEditor('url-only', [], modal.url, modal.notice);
          })();
        }}
        onDismiss={() => {
          const modal = outcomeOfConsentAction('dismiss', pendingUrl);
          setStoredConsent(consentChoiceAfter(storedConsent, 'dismiss'));
          setConsentOpen(false);
          setPendingUrl(null);
          if (consentPurpose === 'analyze') return;
          if (modal.type === 'url-only') openEditor('url-only', [], modal.url, modal.notice);
        }}
      />
      <GeminiConsentModal
        visible={geminiOpen}
        onGrant={() => {
          const next = pendingUrl;
          setGeminiOpen(false);
          if (!next) return;
          void planAndRun(next);
        }}
        onDecline={() => {
          setGeminiOpen(false);
        }}
        onDismiss={() => {
          setGeminiOpen(false);
        }}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: md3.surface },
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
    color: md3.onSurface,
    backgroundColor: md3.surfaceContainerLowest,
  },
  primary: {
    marginTop: 20,
    backgroundColor: md3.primary,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  primaryText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  secondary: {
    marginTop: 10,
    borderWidth: 1,
    borderColor: md3.primary,
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
  },
  secondaryText: { color: md3.primary, fontSize: 16, fontWeight: '700' },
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
