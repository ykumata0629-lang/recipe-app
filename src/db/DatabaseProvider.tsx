import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';

import { md3 } from '@/constants/theme';

import { getDb } from './client';
import { purgeExpiredYoutubeData } from './recipes';

export function DatabaseProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await getDb();
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
        return;
      }
      try {
        await purgeExpiredYoutubeData(new Date());
      } catch (e) {
        // List and detail purge again before showing rows; startup must not block on it.
        console.warn('startup purge failed', e instanceof Error ? e.message : e);
      }
      if (!cancelled) setReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const retry = useCallback(() => {
    setError(null);
    setAttempt((n) => n + 1);
  }, []);

  if (error) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, backgroundColor: md3.surface }}>
        <Text style={{ color: md3.error, fontSize: 16 }}>データベース初期化エラー</Text>
        <Text style={{ marginTop: 8, color: md3.onSurfaceVariant }}>{error}</Text>
        <Pressable
          onPress={retry}
          accessibilityRole="button"
          style={{ marginTop: 16, minHeight: 44, paddingHorizontal: 20, justifyContent: 'center', borderRadius: 22, backgroundColor: md3.primary }}
        >
          <Text style={{ color: md3.onPrimary, fontWeight: '600' }}>再試行</Text>
        </Pressable>
      </View>
    );
  }

  if (!ready) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: md3.surface }}>
        <ActivityIndicator size="large" color={md3.primary} />
        <Text style={{ marginTop: 12, color: md3.onSurface }}>読み込み中…</Text>
      </View>
    );
  }

  return <>{children}</>;
}
