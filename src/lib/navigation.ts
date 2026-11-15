import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { Alert } from 'react-native';

/** Go back when there is history (deep link / cold start has none); otherwise show the list. */
type BackRouter = { canGoBack(): boolean; back(): void; replace(href: '/'): void };

export function goBackOrHome(r: BackRouter = router): void {
  if (r.canGoBack()) r.back();
  else r.replace('/');
}

/** Return to the list without stacking a second list screen. */
export function goHome(): void {
  router.dismissTo('/');
}

/** Only http(s) URLs are opened. Anything else (javascript:, intent:, file:) is refused. */
export function isOpenableUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

export async function openExternalUrl(raw: string | null | undefined): Promise<void> {
  if (!isOpenableUrl(raw)) {
    Alert.alert('開けません', 'http または https の URL だけを開きます。');
    return;
  }
  try {
    await WebBrowser.openBrowserAsync(raw.trim());
  } catch {
    Alert.alert('開けません', 'ブラウザを開けませんでした。');
  }
}
