import * as ImagePicker from 'expo-image-picker';
import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Alert, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { GeminiConsentModal } from '@/components/GeminiConsentModal';
import { md3 } from '@/constants/theme';
import { getExtractorToken, getGeminiImageConsent, setGeminiImageConsent } from '@/src/db';
import { requestImageStart, requestImageStatus } from '@/src/lib/imageAnalyzeClient';
import {
  discardImageAnalysisResult,
  registerImageAnalysisListener,
  retainImageAnalysisResult,
  startImageAnalysis,
  imageAnalysisInFlight,
  type ImageAnalysisResult,
  type ImageAnalyzeCaller,
} from '@/src/lib/imageAnalyzeRun';
import {
  hydrateImageAnalyzeSession,
  isImageSessionKept,
  isImageSessionResumable,
  isUnopenedImageResult,
  markImageResultOpened,
  readImageAnalyzeSession,
} from '@/src/lib/imageAnalyzeSession';
import { shouldAskImageConsent } from '@/src/lib/imageImport/consent';
import {
  IMAGE_CONSENT_DECLINED_MESSAGE,
  IMAGE_TOO_MANY_MESSAGE,
  IMAGE_UNOPENED_RESULT_MESSAGE,
  imageErrorMessage,
} from '@/src/lib/imageImport/messages';
import { IMAGE_MAX_COUNT } from '@/src/lib/imageImport/budget';
import { expoPageManipulator, preparePageImages, type PageSource } from '@/src/lib/imageImport/prepare';
import { deleteTempUris } from '@/src/lib/imageImport/tempFiles';

const PHOTO_BODY =
  '選んだ写真を Google の Gemini に送って、材料と手順の下書きを作ります。下書きは、確認して保存するまで端末内の一時データです。このアプリのサーバーは写真を保存しません。Google は解析が終わるまでリクエストを保持し、終わらない場合は無料枠でおおよそ1日保持します。無料枠の扱いは次のとおりです。';

type Page = PageSource & { key: string };

let pageSeq = 0;
function nextPageKey(): string {
  pageSeq += 1;
  return `page-${pageSeq}`;
}

function makeClient(token: string): ImageAnalyzeCaller {
  return {
    start: (input) => requestImageStart({ ...input, token }),
    status: (input) => requestImageStatus({ ...input, token }),
  };
}

export default function ImageImportScreen() {
  const router = useRouter();
  const routerRef = useRef(router);
  const [pages, setPages] = useState<Page[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [canResume, setCanResume] = useState(false);
  const [canOpenResult, setCanOpenResult] = useState(false);
  const busyRef = useRef(false);
  const pagesRef = useRef(pages);
  const goneRef = useRef(false);
  const preparingRef = useRef(false);
  const deliverRef = useRef<(result: ImageAnalysisResult) => void>(() => undefined);

  useEffect(() => {
    routerRef.current = router;
  }, [router]);

  useEffect(() => {
    pagesRef.current = pages;
  }, [pages]);

  useEffect(() => {
    goneRef.current = false;
    const unsubscribe = registerImageAnalysisListener({
      onSession(session) {
        if (goneRef.current) return;
        setBusy(true);
        busyRef.current = true;
        setCanResume(false);
        setCanOpenResult(false);
        setProgress(`写真 ${session.pageCount} 枚を解析しています`);
      },
      onComplete(result) {
        if (goneRef.current) {
          retainImageAnalysisResult(result);
          return;
        }
        deliverRef.current(result);
      },
    });
    let cancelled = false;
    void hydrateImageAnalyzeSession().then((session) => {
      if (cancelled || goneRef.current) return;
      const now = Date.now();
      if (session && isImageSessionResumable(session, now)) {
        setCanResume(true);
        setCanOpenResult(false);
      } else if (
        session &&
        session.status === 'completed' &&
        session.recipes &&
        session.recipes.length >= 1 &&
        isImageSessionKept(session, now)
      ) {
        setCanResume(false);
        setCanOpenResult(true);
      }
      if (imageAnalysisInFlight()) {
        setBusy(true);
        busyRef.current = true;
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
      goneRef.current = true;
      if (!preparingRef.current) {
        void deleteTempUris(pagesRef.current.map((page) => page.uri));
      }
    };
  }, []);

  function deliver(result: ImageAnalysisResult) {
    setBusy(false);
    busyRef.current = false;
    setProgress(null);
    if (result.type === 'review') {
      markImageResultOpened();
      setCanResume(false);
      setCanOpenResult(false);
      setNotice(null);
      routerRef.current.push({ pathname: '/recipe/image-review', params: { reviewId: result.reviewId } });
      return;
    }
    if (result.type === 'empty') {
      setCanResume(false);
      setCanOpenResult(false);
      setNotice(result.message);
      return;
    }
    if (result.type === 'unopened') {
      setCanResume(false);
      setCanOpenResult(true);
      setNotice(result.message);
      Alert.alert('写真の解析', result.message);
      return;
    }
    setCanResume(result.canResume);
    setNotice(result.message);
    Alert.alert('写真の解析', result.message);
  }
  deliverRef.current = deliver;

  async function pick(append: boolean) {
    if (busyRef.current) return;
    const room = IMAGE_MAX_COUNT - (append ? pages.length : 0);
    if (room <= 0) return;
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: room,
      quality: 1,
    });
    if (result.canceled || !result.assets) return;
    const chosen: Page[] = result.assets.map((asset) => ({
      key: nextPageKey(),
      uri: asset.uri,
      width: asset.width ?? 0,
      height: asset.height ?? 0,
    }));
    const next = append ? [...pages, ...chosen] : chosen;
    if (next.length > IMAGE_MAX_COUNT) {
      const dropped = next.slice(IMAGE_MAX_COUNT);
      void deleteTempUris(dropped.map((page) => page.uri));
      setPages(next.slice(0, IMAGE_MAX_COUNT));
      setNotice(IMAGE_TOO_MANY_MESSAGE);
      return;
    }
    setPages(next);
    setNotice(null);
  }

  function move(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= pages.length) return;
    const next = pages.slice();
    const [item] = next.splice(index, 1);
    if (!item) return;
    next.splice(target, 0, item);
    setPages(next);
  }

  function removeAt(index: number) {
    const page = pages[index];
    if (!page) return;
    void deleteTempUris([page.uri]);
    setPages(pages.filter((_, itemIndex) => itemIndex !== index));
  }

  async function blockIfUnopened(): Promise<boolean> {
    const session = readImageAnalyzeSession() ?? (await hydrateImageAnalyzeSession());
    if (!session || !isUnopenedImageResult(session, Date.now())) return false;
    setCanOpenResult(true);
    setCanResume(false);
    setNotice(IMAGE_UNOPENED_RESULT_MESSAGE);
    Alert.alert('写真の解析', IMAGE_UNOPENED_RESULT_MESSAGE);
    return true;
  }

  function confirmDiscard() {
    Alert.alert('この結果を破棄する', '保存していない解析結果を破棄します。', [
      { text: 'キャンセル', style: 'cancel' },
      {
        text: '破棄する',
        style: 'destructive',
        onPress: () => {
          discardImageAnalysisResult();
          setCanOpenResult(false);
          setCanResume(false);
          setNotice(null);
        },
      },
    ]);
  }

  async function begin() {
    if (busyRef.current || imageAnalysisInFlight() || pages.length === 0) return;
    if (await blockIfUnopened()) return;
    if (goneRef.current) return;
    const stored = await getGeminiImageConsent();
    if (shouldAskImageConsent(stored)) {
      setConsentOpen(true);
      return;
    }
    await send();
  }

  async function send() {
    if (busyRef.current || imageAnalysisInFlight() || pages.length === 0) return;
    if (await blockIfUnopened()) return;
    if (goneRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    const sources = pages.map((page) => ({ uri: page.uri, width: page.width, height: page.height }));
    const pickerUris = pages.map((page) => page.uri);
    preparingRef.current = true;
    let prepared: Awaited<ReturnType<typeof preparePageImages>>;
    try {
      prepared = await preparePageImages(sources, {
        manipulate: expoPageManipulator(),
        deleteFile: (uri) => deleteTempUris([uri]),
      });
    } finally {
      preparingRef.current = false;
    }
    if (goneRef.current) {
      const temps = prepared.ok ? prepared.tempUris : [];
      await deleteTempUris([...temps, ...pickerUris]);
      if (prepared.ok) {
        for (const image of prepared.images) image.data = '';
      }
      busyRef.current = false;
      return;
    }
    if (!prepared.ok) {
      busyRef.current = false;
      setBusy(false);
      const message = imageErrorMessage(prepared.code);
      setNotice(message);
      Alert.alert('写真の解析', message);
      return;
    }
    const images = prepared.images;
    await deleteTempUris([...prepared.tempUris, ...pickerUris]);
    if (goneRef.current) {
      for (const image of images) image.data = '';
      busyRef.current = false;
      return;
    }
    setPages([]);
    const token = (await getExtractorToken())?.trim() ?? '';
    if (goneRef.current) {
      for (const image of images) image.data = '';
      busyRef.current = false;
      return;
    }
    if (!token) {
      for (const image of images) image.data = '';
      busyRef.current = false;
      setBusy(false);
      const message = imageErrorMessage('not_configured');
      setNotice(message);
      Alert.alert('写真の解析', message);
      return;
    }
    void startImageAnalysis({
      token,
      images,
      client: makeClient(token),
      mode: 'fresh',
      readConsent: getGeminiImageConsent,
    });
  }

  async function resume(mode: 'resume') {
    if (busyRef.current || imageAnalysisInFlight()) return;
    const token = (await getExtractorToken())?.trim() ?? '';
    if (!token) {
      const message = imageErrorMessage('not_configured');
      setNotice(message);
      Alert.alert('写真の解析', message);
      return;
    }
    if (goneRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    void startImageAnalysis({
      token,
      images: null,
      client: makeClient(token),
      mode,
      readConsent: getGeminiImageConsent,
    });
  }

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.hint}>
          選んだ写真は解析にだけ使い、レシピには残しません。解析を始めたら、端末の一時ファイルも消します。
        </Text>
        <Text style={styles.hint}>回転と切り抜きは、この版ではできません。</Text>
        <Text style={styles.hint}>写真は 1 枚から 4 枚までです。カメラは使いません。</Text>

        {pages.length === 0 ? (
          <Pressable
            accessibilityRole="button"
            style={[styles.primary, busy && styles.disabled]}
            disabled={busy}
            onPress={() => void pick(false)}
          >
            <Text style={styles.primaryText}>写真を選ぶ</Text>
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            style={[styles.secondary, (busy || pages.length >= IMAGE_MAX_COUNT) && styles.disabled]}
            disabled={busy || pages.length >= IMAGE_MAX_COUNT}
            onPress={() => void pick(true)}
          >
            <Text style={styles.secondaryText}>写真を追加</Text>
          </Pressable>
        )}

        {pages.map((page, index) => (
          <View key={page.key} style={styles.row} accessibilityLabel={`写真 ${index + 1}`}>
            <Image source={{ uri: page.uri }} style={styles.thumb} testID={`thumb:${page.uri}`} />
            <View style={styles.rowBody}>
              <Text style={styles.rowTitle}>{`写真 ${index + 1}`}</Text>
              <View style={styles.rowActions}>
                <Pressable
                  accessibilityRole="button"
                  disabled={index === 0 || busy}
                  onPress={() => move(index, -1)}
                >
                  <Text style={styles.action}>上へ</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={index === pages.length - 1 || busy}
                  onPress={() => move(index, 1)}
                >
                  <Text style={styles.action}>下へ</Text>
                </Pressable>
                <Pressable accessibilityRole="button" disabled={busy} onPress={() => removeAt(index)}>
                  <Text style={styles.action}>削除</Text>
                </Pressable>
              </View>
            </View>
          </View>
        ))}

        {pages.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            style={[styles.primary, busy && styles.disabled]}
            disabled={busy}
            onPress={() => void begin()}
          >
            <Text style={styles.primaryText}>{busy ? '解析中…' : '解析する'}</Text>
          </Pressable>
        ) : null}

        {canResume && !busy ? (
          <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => void resume('resume')}>
            <Text style={styles.secondaryText}>中断した写真の解析を続ける</Text>
          </Pressable>
        ) : null}

        {canOpenResult && !busy ? (
          <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => void resume('resume')}>
            <Text style={styles.secondaryText}>解析結果を開く</Text>
          </Pressable>
        ) : null}

        {canOpenResult && !busy ? (
          <Pressable accessibilityRole="button" style={styles.secondary} onPress={confirmDiscard}>
            <Text style={styles.secondaryText}>この結果を破棄する</Text>
          </Pressable>
        ) : null}

        {progress ? <Text style={styles.notice}>{progress}</Text> : null}
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
      </ScrollView>
      <GeminiConsentModal
        visible={consentOpen}
        title="写真の解析について"
        body={PHOTO_BODY}
        grantLabel="同意して解析"
        onGrant={() => {
          setConsentOpen(false);
          void setGeminiImageConsent('granted').then(() => send());
        }}
        onDecline={() => {
          setConsentOpen(false);
          void setGeminiImageConsent('declined');
          setNotice(IMAGE_CONSENT_DECLINED_MESSAGE);
        }}
        onDismiss={() => {
          setConsentOpen(false);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: md3.surface },
  content: { padding: 16, paddingBottom: 48 },
  hint: { fontSize: 12, color: '#777', marginBottom: 8, lineHeight: 18 },
  primary: {
    marginTop: 12,
    backgroundColor: md3.primary,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  primaryText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  secondary: {
    marginTop: 10,
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
    backgroundColor: md3.surfaceContainerHigh,
  },
  secondaryText: { color: md3.onSurface, fontSize: 15, fontWeight: '700' },
  disabled: { opacity: 0.45 },
  row: {
    marginTop: 12,
    flexDirection: 'row',
    gap: 12,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: md3.outlineVariant,
    borderRadius: 12,
    padding: 8,
    backgroundColor: md3.surfaceContainerLowest,
  },
  thumb: { width: 72, height: 72, borderRadius: 8, backgroundColor: md3.surfaceContainerHigh },
  rowBody: { flex: 1 },
  rowTitle: { fontSize: 15, fontWeight: '700', color: md3.onSurface },
  rowActions: { flexDirection: 'row', gap: 16, marginTop: 8 },
  action: { fontSize: 14, fontWeight: '700', color: md3.primary },
  notice: { marginTop: 12, fontSize: 14, lineHeight: 20, color: '#6a4b00', fontWeight: '700' },
});
