/**
 * Expo config plugin — call `FirebaseApp.configure()` on the iOS 27 scene-based
 * AppDelegate.
 *
 * @react-native-firebase/app ships its own plugin, but its Swift insertion
 * anchor is:
 *
 *   /(?:self\.moduleName\s*=\s*"([^"]*)")|(?:factory\.startReactNative\()/
 *
 * Neither token survives SDK 58's scene-based template: `startReactNative` moved
 * to SceneDelegate and `self.moduleName` is gone entirely. The anchor misses, the
 * plugin logs "Unable to determine correct Firebase insertion point" and silently
 * skips the call — while still adding `import FirebaseCore`, because that part is
 * an unconditional string replace. The result builds and launches, then every
 * Firebase call throws at runtime:
 *
 *   No Firebase App '[DEFAULT]' has been created - call firebase.initializeApp()
 *
 * So we insert the call ourselves, anchored on the opening brace of
 * `didFinishLaunchingWithOptions`, which the scene template does still have.
 * Idempotent: a no-op once the call (or the upstream plugin's version of it) is
 * present, so this can stay in place after RNFB fixes its anchor upstream.
 */
const { withAppDelegate } = require('@expo/config-plugins');

const CALL = 'FirebaseApp.configure()';

const withFirebaseAppDelegateFix = (config) =>
  withAppDelegate(config, (cfg) => {
    let contents = cfg.modResults.contents;

    if (cfg.modResults.language !== 'swift') {
      // Objective-C templates are still handled correctly by the upstream plugin.
      return cfg;
    }

    if (contents.includes(CALL)) {
      return cfg; // upstream plugin got there first, or we already ran
    }

    if (!contents.includes('import FirebaseCore')) {
      contents = contents.replace(
        /^import Expo$/m,
        'import Expo\nimport FirebaseCore',
      );
    }

    // Anchor on the body of didFinishLaunchingWithOptions. Configure has to run
    // before any Firebase module is touched, and this method still runs first
    // under the scene life cycle even though the window is built in SceneDelegate.
    const anchor = /(didFinishLaunchingWithOptions[\s\S]*?->\s*Bool\s*\{\n)/;
    if (!anchor.test(contents)) {
      throw new Error(
        '[withFirebaseAppDelegateFix] Could not find didFinishLaunchingWithOptions ' +
          'in AppDelegate.swift. The template changed again — re-check where ' +
          'FirebaseApp.configure() has to go before shipping.',
      );
    }

    contents = contents.replace(
      anchor,
      `$1    // @react-native-firebase/app's own plugin cannot find its anchor in the\n` +
        `    // iOS 27 scene-based template, so this call is injected by\n` +
        `    // plugins/withFirebaseAppDelegateFix.js instead.\n` +
        `    ${CALL}\n\n`,
    );

    cfg.modResults.contents = contents;
    return cfg;
  });

module.exports = withFirebaseAppDelegateFix;
