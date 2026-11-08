const { withAppBuildGradle } = require('@expo/config-plugins');

const MARKER = 'recipe-app-release-signing-guard';

const GUARD = `
// BEGIN ${MARKER}
def recipeAppReleaseSigningProject = project
gradle.taskGraph.whenReady { graph ->
    def needsReleaseSigning = false
    graph.allTasks.each { task ->
        def name = task.name == null ? '' : task.name.toLowerCase()
        def assembleOrBundle = name.contains('assemble') || name.contains('bundle')
        if (assembleOrBundle && name.contains('release')) {
            needsReleaseSigning = true
        }
    }
    if (!needsReleaseSigning) {
        return
    }
    def storeFile = recipeAppReleaseSigningProject.findProperty('android.injected.signing.store.file')
    def storePassword = recipeAppReleaseSigningProject.findProperty('android.injected.signing.store.password')
    def keyAlias = recipeAppReleaseSigningProject.findProperty('android.injected.signing.key.alias')
    def keyPassword = recipeAppReleaseSigningProject.findProperty('android.injected.signing.key.password')
    def present = { value ->
        value != null && value.toString().trim().length() > 0
    }
    if (!present(storeFile) || !present(storePassword) || !present(keyAlias) || !present(keyPassword)) {
        throw new GradleException('Release signing requires android.injected.signing.store.file, android.injected.signing.store.password, android.injected.signing.key.alias, and android.injected.signing.key.password in a private GRADLE_USER_HOME. Refusing to fall back to the debug keystore.')
    }
}
// END ${MARKER}
`.trim();

const RELEASE_DEBUG_SIGNING =
  /release\s*\{[^}]*?signingConfig\s+signingConfigs\.debug/;

/**
 * Pure rewrite of android/app/build.gradle.
 * Release builds do not use signingConfigs.debug. Injected signing applies
 * only when all four android.injected.signing.* properties are non-empty.
 * Applying this twice yields the same text.
 */
function transformAppBuildGradle(contents) {
  if (typeof contents !== 'string' || contents.length === 0) {
    throw new Error('withReleaseSigningGuard: app/build.gradle contents missing');
  }
  let next = contents;
  if (RELEASE_DEBUG_SIGNING.test(next)) {
    next = next.replace(RELEASE_DEBUG_SIGNING, (match) =>
      match.replace(/signingConfig\s+signingConfigs\.debug/, 'signingConfig null'),
    );
  }
  if (!/release\s*\{[^}]*?signingConfig\s+null/.test(next)) {
    throw new Error(
      'withReleaseSigningGuard: could not clear release signingConfig signingConfigs.debug',
    );
  }
  if (!next.includes(MARKER)) {
    next = `${next.replace(/\s*$/, '')}\n\n${GUARD}\n`;
  }
  return next;
}

function withReleaseSigningGuard(config) {
  return withAppBuildGradle(config, (cfg) => {
    cfg.modResults.contents = transformAppBuildGradle(cfg.modResults.contents);
    return cfg;
  });
}

module.exports = withReleaseSigningGuard;
module.exports.transformAppBuildGradle = transformAppBuildGradle;
