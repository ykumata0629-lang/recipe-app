/**
 * @jest-environment node
 */
import { readFileSync } from 'fs';
import { join } from 'path';

import { transformAppBuildGradle } from './withReleaseSigningGuard';

const SNIPPET = readFileSync(
  join(process.cwd(), 'plugins', '__fixtures__', 'app-build.gradle'),
  'utf8',
);

describe('withReleaseSigningGuard', () => {
  it('nulls release signing and adds an idempotent guard on the template snippet', () => {
    const once = transformAppBuildGradle(SNIPPET);
    const twice = transformAppBuildGradle(once);

    expect(twice).toBe(once);
    expect(once.match(/BEGIN recipe-app-release-signing-guard/g)).toHaveLength(1);
    expect(once).toContain('signingConfig null');
    expect(once).toContain('throw new GradleException(');
    expect(once).toContain('android.injected.signing.store.file');
    expect(once).toContain('android.injected.signing.store.password');
    expect(once).toContain('android.injected.signing.key.alias');
    expect(once).toContain('android.injected.signing.key.password');
    expect(once).not.toMatch(/GradleException\([^)]*\$\{/);
    expect(once).not.toMatch(/GradleException\([^)]*\+/);
    expect(once).not.toMatch(/release\s*\{[^}]*signingConfig\s+signingConfigs\.debug/);
    expect(once).toMatch(/debug\s*\{[^}]*signingConfig\s+signingConfigs\.debug/);
  });
});
