import { deleteAsync } from 'expo-file-system/legacy';

/**
 * Gallery content URIs can point at the user's original photo.
 * Only file URIs (picker cache and manipulator output) are deleted.
 */
export function isDeletableTempUri(uri: string): boolean {
  if (!uri) return false;
  if (uri.startsWith('content:') || uri.startsWith('ph://') || uri.startsWith('assets-library:')) return false;
  return uri.startsWith('file:');
}

/** Idempotent delete. A missing file is success. Paths are not logged. */
export async function deleteTempUris(uris: readonly string[]): Promise<void> {
  for (const uri of uris) {
    if (!isDeletableTempUri(uri)) continue;
    try {
      await deleteAsync(uri, { idempotent: true });
    } catch {
      // The cache file may already be gone.
    }
  }
}
