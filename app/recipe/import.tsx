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
  clearGeminiImageConsent,
  clearGeminiVideoConsent,
  clearYoutubeConsent,
  consentChoiceAfter,
  getExtractorToken,
  getGeminiImageConsent,
  getGeminiVideoConsent,
  getRecipe,
  getYoutubeConsent,
  setExtractorToken,
  setGeminiVideoConsent,
  setYoutubeConsent,
  type GeminiImageConsent,
  type GeminiVideoConsent,
  type YoutubeConsent,
} from '@/src/db';
import { requestExtraction } from '@/src/lib/extractorClient';
import { revokeImageAnalysisConsent } from '@/src/lib/imageAnalyzeRun';
import { videoTitleFromExtraction } from '@/src/lib/videoAnalyzeTitle';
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
  descriptionLinesFromDraft,
  formatVideoAnalyzeProgress,
  shouldOfferVideoAnalysis,
  videoAnalyzeStageHint,
} from '@/src/lib/videoAnalyzeFlow';
import { VIDEO_ANALYZE_RESUME_HINT, waitForClipPoll } from '@/src/lib/videoAnalyzePollWait';
import { useKeyboardOffset } from '@/src/lib/useKeyboardOffset';
import {
  noteVideoAnalysisConsentGranted,
  registerVideoAnalysisListener,
  revokeVideoAnalysisConsent,
  startVideoAnalysis,
  videoAnalysisConsentGate,
  videoAnalysisConsentRevoked,
  videoAnalysisInFlight,
  type VideoAnalysisListener,
} from '@/src/lib/videoAnalyzeRun';
import {
  hydrateVideoAnalyzeSession,
  isSessionResumable,
  readVideoAnalyzePersistNotice,
  readVideoAnalyzeSession,
  subscribeVideoAnalyzePersistNotice,
  type VideoAnalyzeSession,
} from '@/src/lib/videoAnalyzeSession';
import type { ExtractedDraft } from '@/src/shared/extract/types';
import { extractYouTubeVideoId } from '@/src/shared/youtube/videoId';
import { md3 } from '@/constants/theme';

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const ANALYSIS_ALREADY_RUNNING = '別の動画解析が進行中です。終わってから始めてください。';

function formatProgress(session: VideoAnalyzeSession): string {
  return formatVideoAnalyzeProgress(session);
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

function sameYouTubeVideo(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = left ? extractYouTubeVideoId(left) : null;
  const b = right ? extractYouTubeVideoId(right) : null;
  return a != null && a === b;
}

/** Latest consent write. A revoke DELETE that finishes after a new grant must not erase it. */
let videoConsentIntent: 'granted' | 'revoked' = 'revoked';

function beginVideoConsentRevoke(): void {
  videoConsentIntent = 'revoked';
  revokeVideoAnalysisConsent();
  void Promise.resolve()
    .then(() => clearGeminiVideoConsent())
    .catch(() => undefined)
    .finally(() => {
      if (videoConsentIntent === 'granted') {
        void setGeminiVideoConsent('granted').catch(() => undefined);
      }
    });
}

function rememberVideoConsentGrant(): void {
  videoConsentIntent = 'granted';
}

/** Test-only. The intent is module state, so a later test must not inherit a grant. */
export function resetImportVideoConsentIntentForTests(): void {
  videoConsentIntent = 'revoked';
}

/**
 * Ask again while the revoke latch is up, even if the row is still granted.
 * A null row during the restore after a re-grant is still a grant.
 */
function mustAskVideoConsent(stored: GeminiVideoConsent | null): boolean {
  if (videoAnalysisConsentRevoked()) return true;
  if (stored === 'granted') return false;
  if (stored == null && videoConsentIntent === 'granted') return false;
  return true;
}

function readVideoConsentForRun(): Promise<GeminiVideoConsent | null> {
  if (videoAnalysisConsentRevoked()) return Promise.resolve(null);
  return getGeminiVideoConsent().then((stored) => {
    if (videoAnalysisConsentRevoked()) return null;
    if (stored === 'granted') return 'granted';
    if (stored == null && videoConsentIntent === 'granted') return 'granted';
    return stored;
  });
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
  const [imageConsent, setImageConsent] = useState<GeminiImageConsent | null>(null);
  const [videoConsent, setVideoConsent] = useState<GeminiVideoConsent | null>(null);
  const [geminiPurpose, setGeminiPurpose] = useState<'analyze' | 'resume'>('analyze');
  const [heldDraft, setHeldDraft] = useState<ExtractedDraft | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [analyzeSession, setAnalyzeSession] = useState<VideoAnalyzeSession | null>(null);
  const [canResume, setCanResume] = useState(false);
  const [analysisRunning, setAnalysisRunning] = useState(false);
  const [persistNotice, setPersistNotice] = useState<string | null>(() => readVideoAnalyzePersistNotice());
  const heldRef = useRef<ExtractedDraft | null>(null);
  const routerRef = useRef(router);
  // One import or plan at a time; set synchronously so a double tap cannot start two.
  const busyRef = useRef(false);
  // Aborted when the screen goes away so URL extraction and the plan request stop with it.
  // A started video run is not tied to this screen: it lives in videoAnalyzeRun and
  // delivers its result to the next mount.
  const abortRef = useRef<AbortController | null>(null);
  const keyboardOffset = useKeyboardOffset();

  useEffect(() => {
    heldRef.current = heldDraft;
  }, [heldDraft]);

  useEffect(() => {
    routerRef.current = router;
  }, [router]);

  useEffect(() => {
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    return () => ctrl.abort();
  }, []);

  const isGone = () => abortRef.current?.signal.aborted === true;

  const setHeld = (draft: ExtractedDraft | null) => {
    heldRef.current = draft;
    setHeldDraft(draft);
  };

  const showVideoConsent = (purpose: 'analyze' | 'resume', stored: GeminiVideoConsent | null) => {
    if (isGone()) return;
    setVideoConsent(videoAnalysisConsentRevoked() ? null : stored);
    setGeminiPurpose(purpose);
    setGeminiOpen(true);
  };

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
    void getGeminiImageConsent().then((value) => {
      if (!cancelled) setImageConsent(value);
    });
    void getGeminiVideoConsent().then((value) => {
      if (cancelled || videoAnalysisConsentRevoked()) return;
      setVideoConsent(value);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => subscribeVideoAnalyzePersistNotice(setPersistNotice), []);

  useEffect(() => {
    let cancelled = false;
    const listener: VideoAnalysisListener = {
      onSession(session) {
        setAnalysisRunning(true);
        setAnalyzeSession(session);
        setBusy(true);
        setCanResume(false);
        setProgress(formatProgress(session));
      },
      onComplete(result) {
        setAnalysisRunning(false);
        setBusy(false);
        if (result.type === 'review') {
          setCanResume(false);
          setProgress(null);
          setAnalyzeSession(null);
          routerRef.current.push({ pathname: '/recipe/video-review', params: { reviewId: result.reviewId } });
          return;
        }
        setProgress(null);
        if (!result.canResume) setAnalyzeSession(null);
        if (result.type === 'failed') {
          setCanResume(result.canResume);
          setNotice(result.message);
          Alert.alert(result.message, result.message);
          return;
        }
        setCanResume(result.canResume);
        setNotice(result.message);
        Alert.alert('動画解析に失敗しました', result.message);
      },
    };
    const unsubscribe = registerVideoAnalysisListener(listener);
    if (!videoAnalysisInFlight()) {
      void hydrateVideoAnalyzeSession().then((existing) => {
        if (cancelled || videoAnalysisInFlight()) return;
        const resumable = existing != null && isSessionResumable(existing, Date.now());
        setCanResume(resumable);
        if (existing && resumable) {
          setAnalyzeSession(existing);
          setProgress(formatProgress(existing));
        }
      });
    }
    return () => {
      cancelled = true;
      unsubscribe();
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
      setHeld(outcome.drafts[0] ?? null);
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
    setHeld(null);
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

  // A filled field returns a string so the press handler can paint progress
  // before its first await. An empty field reads the device store.
  const resolveAuthToken = (): string | Promise<string> => {
    const typed = token.trim();
    if (typed) return typed;
    return getExtractorToken().then((value) => {
      const stored = value?.trim() ?? '';
      if (stored) setToken(stored);
      return stored;
    });
  };

  const executeClips = async (
    session: VideoAnalyzeSession,
    authToken: string,
    mode: 'fresh' | 'resume',
    pendingTitle?: Promise<string | null>,
  ): Promise<boolean> => {
    if (videoAnalysisConsentRevoked()) {
      showVideoConsent(mode === 'resume' ? 'resume' : 'analyze', null);
      return false;
    }
    if (videoAnalysisInFlight()) {
      const existing = readVideoAnalyzeSession();
      if (existing) {
        setAnalysisRunning(true);
        setAnalyzeSession(existing);
        setBusy(true);
        setCanResume(false);
        setProgress(formatProgress(existing));
      }
      return true;
    }
    setAnalysisRunning(true);
    setAnalyzeSession(session);
    setBusy(true);
    setCanResume(false);
    setProgress(formatProgress(session));
    const matchedHeld = sameYouTubeVideo(heldRef.current?.sourceUrl, session.sourceUrl) ? heldRef.current : null;
    const heldTitle = matchedHeld?.title?.trim() || null;
    const keptTitle = session.title?.trim() || null;
    // Resume keeps a title already stored on this video. A held draft is used
    // only when it is the same video. A fresh run prefers that draft title.
    const title = mode === 'resume' ? keptTitle || heldTitle : heldTitle || keptTitle;
    await startVideoAnalysis({
      session,
      token: authToken,
      title,
      pendingTitle: mode === 'fresh' ? pendingTitle : undefined,
      readConsent: readVideoConsentForRun,
      client: { requestVideoStart, requestVideoStatus },
      nowMs: () => Date.now(),
      sleep: (ms) => waitForClipPoll(ms),
      mode,
    });
    return true;
  };

  const planAndRun = async (rawUrl: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    let handedOff = false;
    try {
      handedOff = await planThenStart(rawUrl);
    } catch {
      if (!isGone()) Alert.alert('動画を解析できません', '動画解析を開始できませんでした');
    } finally {
      busyRef.current = false;
      if (!handedOff && !videoAnalysisInFlight() && !isGone()) setBusy(false);
    }
  };

  /** True once the run was handed to videoAnalyzeRun, which then owns the busy state. */
  const planThenStart = async (rawUrl: string): Promise<boolean> => {
    setNotice(null);
    if (videoAnalysisInFlight()) {
      setNotice(ANALYSIS_ALREADY_RUNNING);
      Alert.alert('動画解析', ANALYSIS_ALREADY_RUNNING);
      return false;
    }
    const resolved = resolveAuthToken();
    const authToken = typeof resolved === 'string' ? resolved : await resolved;
    if (!authToken) {
      Alert.alert('入力エラー', 'この端末の取り込みトークンが未入力です');
      return false;
    }
    const saved = await persistExtractorToken(authToken, setExtractorToken);
    if (!saved.ok) {
      setNotice(saved.notice);
      Alert.alert('トークンを保存できません', saved.notice);
      return false;
    }
    if (videoAnalysisConsentRevoked()) {
      showVideoConsent('analyze', null);
      return false;
    }
    const videoConsentNow = await getGeminiVideoConsent();
    if (isGone()) return false;
    if (mustAskVideoConsent(videoConsentNow)) {
      showVideoConsent('analyze', videoAnalysisConsentRevoked() ? null : videoConsentNow);
      return false;
    }
    setBusy(true);
    const matchedHeld = sameYouTubeVideo(heldRef.current?.sourceUrl, rawUrl) ? heldRef.current : null;
    const heldTitle = matchedHeld?.title?.trim() || null;
    if (videoAnalysisConsentRevoked()) {
      showVideoConsent('analyze', null);
      return false;
    }
    // Title fetch runs beside the plan. Its ingredients and steps are not kept.
    // A held title is used only when that draft is this video.
    const titlePromise = heldTitle
      ? Promise.resolve(heldTitle)
      : videoTitleFromExtraction(() => {
          if (videoAnalysisConsentRevoked()) {
            return Promise.resolve({
              ok: false as const,
              code: 'consent_required',
              message: '動画の解析に同意していないため、始めません。',
            });
          }
          return requestExtraction(rawUrl, {
            youtubeConsent: true,
            token: authToken,
            signal: abortRef.current?.signal,
          });
        });
    const planned = await requestVideoPlan({
      url: rawUrl,
      youtubeConsent: true,
      geminiConsent: true,
      token: authToken,
      signal: abortRef.current?.signal,
    });
    if (isGone()) return false;
    if (videoAnalysisConsentRevoked()) {
      showVideoConsent('analyze', null);
      return false;
    }
    if (!planned.ok) {
      setNotice(planned.message);
      Alert.alert('動画を解析できません', planned.message);
      return false;
    }
    const description = descriptionForSession(matchedHeld);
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
      ...(heldTitle ? { title: heldTitle } : {}),
    };
    if (videoAnalysisInFlight()) {
      // Another run took the lock during plan. Keep its busy state; do not start this one.
      const running = readVideoAnalyzeSession();
      setAnalysisRunning(true);
      setBusy(true);
      setCanResume(false);
      if (running) {
        setAnalyzeSession(running);
        setProgress(formatProgress(running));
      }
      setNotice(ANALYSIS_ALREADY_RUNNING);
      Alert.alert('動画解析', ANALYSIS_ALREADY_RUNNING);
      return false;
    }
    if (videoAnalysisConsentRevoked()) {
      showVideoConsent('analyze', null);
      return false;
    }
    // The run owns busy state from here; release the tap guard before it starts.
    busyRef.current = false;
    return executeClips(session, authToken, 'fresh', heldTitle ? undefined : titlePromise);
  };

  const openVideoConsentOrRun = async (rawUrl: string) => {
    if (videoAnalysisConsentRevoked()) {
      showVideoConsent('analyze', null);
      return;
    }
    const video = await getGeminiVideoConsent();
    if (isGone()) return;
    if (mustAskVideoConsent(video)) {
      showVideoConsent('analyze', videoAnalysisConsentRevoked() ? null : video);
      return;
    }
    void planAndRun(rawUrl);
  };

  const beginAnalyze = async () => {
    const raw = url.trim();
    if (!shouldOfferVideoAnalysis(raw)) return;
    const resolved = resolveAuthToken();
    const authToken = typeof resolved === 'string' ? resolved : await resolved;
    if (!authToken) {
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
    await openVideoConsentOrRun(raw);
  };

  const continueResume = async () => {
    setNotice(null);
    if (videoAnalysisConsentRevoked()) {
      showVideoConsent('resume', null);
      return;
    }
    const existing = readVideoAnalyzeSession();
    if (!existing || !isSessionResumable(existing, Date.now())) {
      setCanResume(false);
      return;
    }
    const resolved = resolveAuthToken();
    const authToken = typeof resolved === 'string' ? resolved : await resolved;
    if (!authToken) {
      Alert.alert('入力エラー', 'この端末の取り込みトークンが未入力です');
      return;
    }
    if (videoAnalysisConsentRevoked()) {
      showVideoConsent('resume', null);
      return;
    }
    const video = await getGeminiVideoConsent();
    if (isGone()) return;
    if (mustAskVideoConsent(video)) {
      showVideoConsent('resume', videoAnalysisConsentRevoked() ? null : video);
      return;
    }
    await executeClips(existing, authToken, 'resume');
  };

  const resumeAnalysis = async () => {
    const existing = readVideoAnalyzeSession();
    if (!existing || !isSessionResumable(existing, Date.now())) {
      setCanResume(false);
      setNotice(null);
      return;
    }
    if (videoAnalysisConsentRevoked()) {
      setNotice(null);
      showVideoConsent('resume', null);
      return;
    }
    const video = await getGeminiVideoConsent();
    if (isGone()) return;
    if (mustAskVideoConsent(video)) {
      setNotice(null);
      showVideoConsent('resume', videoAnalysisConsentRevoked() ? null : video);
      return;
    }
    await continueResume();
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

        {imageConsent === 'granted' ? (
          <Pressable
            onPress={() => {
              revokeImageAnalysisConsent();
              void clearGeminiImageConsent().then(() => setImageConsent(null));
            }}
          >
            <Text style={styles.hint}>写真の解析の同意を取り消す（次回、もう一度確認します）</Text>
          </Pressable>
        ) : null}

        {videoConsent === 'granted' ? (
          <Pressable
            onPress={() => {
              beginVideoConsentRevoke();
              setVideoConsent(null);
            }}
          >
            <Text style={styles.hint}>動画の解析の同意を取り消す（次回、もう一度確認します）</Text>
          </Pressable>
        ) : null}

        <Pressable
          style={[styles.primary, busy && styles.disabled]}
          disabled={busy}
          onPress={() => void run(url)}
        >
          <Text style={styles.primaryText}>{busy ? '取得中…' : 'このURLを取り込む'}</Text>
        </Pressable>

        <Pressable
          style={[styles.secondary, busy && styles.disabled]}
          disabled={busy}
          onPress={() => router.push('/recipe/image-import')}
        >
          <Text style={styles.secondaryText}>写真から取り込む</Text>
        </Pressable>

        {offerAnalysis || canResume || analysisRunning || progress ? (
          <Text style={styles.hint}>{videoAnalyzeStageHint(analyzeSession, { running: analysisRunning })}</Text>
        ) : null}

        {offerAnalysis ? (
          <>
            <Text style={styles.hint}>
              Gemini の動画解析を使います。初めてのときと、同意を取り消したあとに、無料枠の確認を表示します。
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

        {canResume && !analysisRunning ? (
          <>
            <Pressable
              style={[styles.secondary, busy && styles.disabled]}
              disabled={busy}
              onPress={() => void resumeAnalysis()}
            >
              <Text style={styles.secondaryText}>中断した解析を続ける</Text>
            </Pressable>
            <Text style={styles.hint}>{VIDEO_ANALYZE_RESUME_HINT}</Text>
          </>
        ) : null}

        {progress ? <Text style={styles.notice}>{progress}</Text> : null}
        {persistNotice ? <Text style={styles.notice}>{persistNotice}</Text> : null}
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
              if (next) await openVideoConsentOrRun(next);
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
          void (async () => {
            const gate = videoAnalysisConsentGate();
            try {
              await setGeminiVideoConsent('granted');
            } catch {
              return;
            }
            if (!noteVideoAnalysisConsentGranted(gate)) {
              if (!isGone()) setVideoConsent(null);
              return;
            }
            rememberVideoConsentGrant();
            if (isGone()) return;
            setVideoConsent('granted');
            setGeminiOpen(false);
            if (videoAnalysisConsentRevoked()) {
              showVideoConsent(geminiPurpose, null);
              return;
            }
            if (geminiPurpose === 'resume') {
              await continueResume();
              return;
            }
            const next = pendingUrl;
            if (!next) return;
            await planAndRun(next);
          })();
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
