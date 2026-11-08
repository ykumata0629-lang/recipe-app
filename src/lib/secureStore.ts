import * as SecureStore from 'expo-secure-store';

/**
 * Thin SecureStore boundary so Jest can mock this module.
 * Callers must not log values stored here.
 */
export async function secureGet(key: string): Promise<string | null> {
  return SecureStore.getItemAsync(key);
}

export async function secureSet(key: string, value: string): Promise<void> {
  await SecureStore.setItemAsync(key, value);
}

export async function secureDelete(key: string): Promise<void> {
  await SecureStore.deleteItemAsync(key);
}
