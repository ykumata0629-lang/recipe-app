import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';

import { md3 } from '@/constants/theme';
import { DatabaseProvider } from '@/src/db/DatabaseProvider';

export { ErrorBoundary } from 'expo-router';

SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  useEffect(() => {
    SplashScreen.hideAsync();
  }, []);

  return (
    <DatabaseProvider>
      {/* Light theme only (app.json userInterfaceStyle: light): dark status bar content. */}
      <StatusBar style="dark" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: md3.surface },
          headerTintColor: md3.onSurface,
          headerTitleStyle: { fontWeight: '600', color: md3.onSurface },
          headerShadowVisible: false,
          contentStyle: { backgroundColor: md3.surface },
        }}
      >
        <Stack.Screen name="index" options={{ title: 'レシピ' }} />
        <Stack.Screen name="recipe/[id]" options={{ title: 'レシピ詳細' }} />
        <Stack.Screen
          name="recipe/import"
          options={{ title: 'URLから取り込む', presentation: 'modal' }}
        />
        <Stack.Screen
          name="recipe/edit"
          options={{ title: 'レシピ編集', presentation: 'modal' }}
        />
        <Stack.Screen
          name="recipe/chat"
          options={{ title: 'AIと相談して直す', presentation: 'modal' }}
        />
        <Stack.Screen
          name="recipe/video-review"
          options={{ title: '動画のレシピ', presentation: 'modal' }}
        />
        <Stack.Screen
          name="recipe/image-import"
          options={{ title: '写真から取り込む', presentation: 'modal' }}
        />
        <Stack.Screen
          name="recipe/image-review"
          options={{ title: '写真の確認', presentation: 'modal' }}
        />
        <Stack.Screen name="+not-found" />
        {/* Dev-only synthetic review screen: unreachable (even by deep link) in release builds. */}
        <Stack.Protected guard={__DEV__}>
          <Stack.Screen name="dev/video-draft" options={{ title: '開発: 動画下書き' }} />
        </Stack.Protected>
      </Stack>
    </DatabaseProvider>
  );
}
