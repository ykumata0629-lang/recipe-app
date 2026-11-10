import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect } from 'react';
import 'react-native-reanimated';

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
          name="recipe/video-review"
          options={{ title: '動画の確認', presentation: 'modal' }}
        />
        <Stack.Screen name="+not-found" />
      </Stack>
    </DatabaseProvider>
  );
}
