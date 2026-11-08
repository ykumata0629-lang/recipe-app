import React, { createContext, useContext, useEffect, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';

import { getDb } from './client';
import { purgeExpiredYoutubeData } from './recipes';

type DbContextValue = { ready: boolean; error: string | null };

const DbContext = createContext<DbContextValue>({ ready: false, error: null });

export function DatabaseProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await getDb();
        await purgeExpiredYoutubeData(new Date());
        if (!cancelled) setReady(true);
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <Text style={{ color: '#b00020', fontSize: 16 }}>データベース初期化エラー</Text>
        <Text style={{ marginTop: 8, color: '#333' }}>{error}</Text>
      </View>
    );
  }

  if (!ready) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator size="large" />
        <Text style={{ marginTop: 12 }}>読み込み中…</Text>
      </View>
    );
  }

  return <DbContext.Provider value={{ ready, error }}>{children}</DbContext.Provider>;
}

export function useDatabaseReady(): boolean {
  return useContext(DbContext).ready;
}
