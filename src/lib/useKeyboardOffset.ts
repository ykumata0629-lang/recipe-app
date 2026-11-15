import { HeaderHeightContext } from 'expo-router/react-navigation';
import { useContext } from 'react';

/**
 * Header height (including status bar) for KeyboardAvoidingView's
 * keyboardVerticalOffset. Falls back to 0 outside a navigator (tests).
 * Expo apps are edge-to-edge on Android, so the window no longer resizes for
 * the keyboard: the view needs behavior="padding" on both platforms.
 */
export function useKeyboardOffset(): number {
  return useContext(HeaderHeightContext) ?? 0;
}
