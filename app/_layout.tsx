import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect } from 'react';
import 'react-native-reanimated';

import { DatabaseProvider } from '@/src/db/DatabaseProvider';

export { ErrorBoundary } from 'expo-router';

SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  useEffect(() => {
    SplashScreen.hideAsync();
  }, []);

  return (
    <DatabaseProvider>
      <Stack>
        <Stack.Screen name="index" options={{ title: 'レシピ一覧' }} />
        <Stack.Screen name="recipe/[id]" options={{ title: 'レシピ詳細' }} />
        <Stack.Screen name="recipe/edit" options={{ title: 'レシピ編集', presentation: 'modal' }} />
        <Stack.Screen name="+not-found" />
      </Stack>
    </DatabaseProvider>
  );
}
