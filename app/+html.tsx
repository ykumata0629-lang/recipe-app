import { ScrollViewStyleReset } from 'expo-router/html';
import type { ReactNode } from 'react';

import { md3 } from '@/constants/theme';

// Web-only root HTML used during static rendering (runs in Node, no DOM).
export default function Root({ children }: { children: ReactNode }) {
  return (
    <html lang="ja">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no" />
        <ScrollViewStyleReset />
        <style dangerouslySetInnerHTML={{ __html: `body { background-color: ${md3.surface}; }` }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
