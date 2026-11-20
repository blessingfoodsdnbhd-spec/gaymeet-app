import React, { useEffect, useState } from 'react';
import { View, Text, Image, Pressable, StyleSheet, Platform, Alert, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import * as AppleAuthentication from 'expo-apple-authentication';
import { useTranslation } from 'react-i18next';

import { Button } from '../../components/Button';
import { useTheme } from '../../theme/ThemeProvider';
import { useAuth } from '../../store/auth';
import { PRIVACY_URL, TERMS_URL, openLegal } from '../../utils/legalUrls';
import { signInApple, signInGoogle } from '../../api/auth';
import { signInWithGoogle } from '../../utils/googleSignin';
import { warmBackend } from '../../utils/warmup';
import type { AuthStackParamList } from '../../navigation/types';

type Nav = NativeStackNavigationProp<AuthStackParamList, 'Welcome'>;

export function WelcomeScreen() {
  const nav = useNavigation<Nav>();
  const theme = useTheme();
  const { t } = useTranslation();
  const signIn = useAuth((s) => s.signIn);
  const [busy, setBusy] = useState<'apple' | 'google' | null>(null);
  // True once an auth request hits a cold-start network stall — drives the
  // "server is waking up…" hint under the buttons.
  const [waking, setWaking] = useState(false);

  // Keep warming the Render free-tier dyno while the user is on this screen.
  // App boot fires one ping, but a fully-cold dyno can take longer than that
  // single ping's window to wake; these spaced retries close the gap so the
  // backend is up by the time the user taps a sign-in button. Fire-and-forget.
  useEffect(() => {
    warmBackend();
  }, []);

  const onApple = async () => {
    if (busy) return;
    let credential: AppleAuthentication.AppleAuthenticationCredential;
    try {
      credential = await AppleAuthentication.signInAsync({
        requestedScopes: [
          AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
          AppleAuthentication.AppleAuthenticationScope.EMAIL,
        ],
      });
    } catch (e: any) {
      // ERR_CANCELED → user dismissed the sheet; stay silent.
      if (e?.code === 'ERR_REQUEST_CANCELED') return;
      Alert.alert(t('welcome.appleFailedTitle'), t('welcome.appleFailedRetry'));
      return;
    }
    if (!credential.identityToken) {
      Alert.alert(t('welcome.appleFailedTitle'), t('welcome.appleNoCredential'));
      return;
    }
    setBusy('apple');
    try {
      // Apple only includes fullName on the FIRST sign-in for a given Apple
      // ID — pass it through so the backend can persist the user's name.
      const name = credential.fullName
        ? [credential.fullName.givenName, credential.fullName.familyName]
            .filter(Boolean)
            .join(' ')
            .trim() || undefined
        : undefined;
      const res = await signInApple(credential.identityToken, name, {
        onWaking: () => setWaking(true),
      });
      await signIn(res.accessToken, res.refreshToken, res.user, res.hasPassword);
    } catch (e: any) {
      const status = e?.response?.status;
      const body = e?.response?.data;
      const detail =
        body?.error ||
        body?.message ||
        e?.message ||
        'unknown';
      console.warn('apple sign-in failed', { status, body, error: e });
      Alert.alert(t('welcome.appleErrorTitle'), `${detail}${status ? ` (HTTP ${status})` : ''}`);
    } finally {
      setBusy(null);
      setWaking(false);
    }
  };

  const onGoogle = async () => {
    if (busy) return;
    setBusy('google');
    // Build #12 diagnostics — every post-native-signin step accumulates a
    // trail. If anything fails or returns silently, the alert shows the
    // last step we reached. Strip once Google sign-in is confirmed stable.
    const diag: string[] = ['onGoogle start'];
    try {
      const result = await signInWithGoogle();
      diag.push(`native signIn: ${result ? 'idToken got' : 'null (wrapper alerted)'}`);
      if (!result) return; // cancelled or config missing — wrapper alerted

      // Decode the idToken's `aud` claim for diagnostic visibility. JWT
      // is three base64url segments; the middle one is the JSON payload.
      try {
        const mid = result.idToken.split('.')[1] ?? '';
        // RN's atob exists on modern engines; fall back to a manual decode.
        const padded = mid + '='.repeat((4 - (mid.length % 4)) % 4);
        const b64 = padded.replace(/-/g, '+').replace(/_/g, '/');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        // Hermes ships atob (RN 0.74+); the old Buffer fallback referenced a
        // Node global that RN does not provide, so it could only ever have
        // thrown if it were reached.
        const decoded: string = (globalThis as any).atob(b64);
        const payload = JSON.parse(decoded);
        const audShort = String(payload.aud ?? '').match(/-(\w{8})/)?.[1] ?? 'unknown';
        diag.push(`aud=${audShort} iss=${payload.iss ?? '?'} exp=${payload.exp ?? '?'}`);
      } catch (e: any) {
        diag.push(`aud-decode failed: ${e?.message ?? String(e)}`);
      }

      diag.push('calling backend /auth/google');
      const res = await signInGoogle(result.idToken, {
        onWaking: () => setWaking(true),
      });
      diag.push(
        `backend ok: user=${res.user?.id?.slice(-6) ?? '?'} ` +
        `interestsOnboardedAt=${res.user?.interestsOnboardedAt ?? 'null'}`,
      );

      await signIn(res.accessToken, res.refreshToken, res.user, res.hasPassword);
      diag.push('auth store signIn done');
      // RootNavigator should now flip: if interestsOnboardedAt is null,
      // needsTags becomes true and (thanks to the key-remount fix in
      // RootNavigator) AuthStack remounts on InterestTagsPicker. If
      // interestsOnboardedAt is set, signedIn flips true and we land in
      // MainTabs. Either way navigation is reactive — no manual nav here.
    } catch (e: any) {
      const status = e?.response?.status;
      const body = e?.response?.data;
      const message =
        body?.error ||
        body?.message ||
        e?.userFriendlyMessage ||
        e?.message ||
        t('googleSignIn.loginFailed');
      Alert.alert(
        t('welcome.googleErrorTitle'),
        `${message}${status ? ` (HTTP ${status})` : ''}\n\nDIAG: ${diag.join(' → ')}`,
      );
    } finally {
      setBusy(null);
      setWaking(false);
    }
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.colors.bg }}>
      <View style={styles.center}>
        <Image
          source={require('../../assets/logo.jpg')}
          style={{ width: 148, height: 148, borderRadius: 38 }}
        />
        <View style={{ marginTop: 22, alignItems: 'center' }}>
          {/* Wordmark — uses Fraunces italic with background-clip-text equivalent.
              On RN we approximate with a MaskedView later; for now solid color. */}
          <GradientText style={{ fontFamily: 'Fraunces', fontSize: 48, fontStyle: 'italic' }}>
            Meyou
          </GradientText>
          <Text
            style={{
              marginTop: 6,
              fontSize: 13,
              color: theme.colors.muted,
              letterSpacing: 6,
              fontWeight: '500',
            }}
          >
            {t('welcome.wordmarkSubtitle')}
          </Text>
        </View>

        <View style={{ marginTop: 28, alignItems: 'center' }}>
          <Text
            style={{
              fontSize: 15,
              lineHeight: 22,
              color: theme.colors.text2,
              textAlign: 'center',
              maxWidth: 280,
            }}
          >
            {t('welcome.tagline')}
          </Text>
        </View>
      </View>

      <View style={styles.cta}>
        {Platform.OS === 'ios' && (
          <Button
            label={t('welcome.continueApple')}
            variant="dark"
            onPress={onApple}
            loading={busy === 'apple'}
            disabled={busy === 'google'}
            fullWidth
          />
        )}
        <Button
          label={t('welcome.continueGoogle')}
          variant="ghost"
          onPress={onGoogle}
          loading={busy === 'google'}
          disabled={busy === 'apple'}
          fullWidth
        />
        <Button
          label={t('welcome.continueEmail')}
          variant="ghost"
          onPress={() => nav.navigate('EmailLogin')}
          disabled={!!busy}
          fullWidth
        />
        {/* Cold-start hint — shown while an auth request is retrying through a
            sleeping Render dyno, so the wait reads as "waking up" not "broken". */}
        {waking && busy && (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              marginTop: 4,
            }}
          >
            <ActivityIndicator size="small" color={theme.colors.primary} />
            <Text style={{ fontSize: 13, color: theme.colors.text2 }}>
              {t('welcome.serverWaking')}
            </Text>
          </View>
        )}
        <Text
          style={{
            fontSize: 11.5,
            color: theme.colors.muted,
            textAlign: 'center',
            marginTop: 14,
            lineHeight: 16,
          }}
        >
          {t('welcome.disclaimer')}
        </Text>
        {/* Functional Terms / Privacy links — required for App Store
            review (3.1.2(c) for in-app subscriptions, and good
            practice for the pre-login disclaimer line too). */}
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 4,
            marginTop: 6,
          }}
        >
          <Pressable onPress={() => openLegal(TERMS_URL)} hitSlop={10}>
            <Text
              style={{
                fontSize: 11.5,
                color: theme.colors.primaryDeep,
                fontWeight: '500',
                textDecorationLine: 'underline',
              }}
            >
              {t('premium.termsOfUse')}
            </Text>
          </Pressable>
          <Text style={{ fontSize: 11.5, color: theme.colors.muted }}>·</Text>
          <Pressable onPress={() => openLegal(PRIVACY_URL)} hitSlop={10}>
            <Text
              style={{
                fontSize: 11.5,
                color: theme.colors.primaryDeep,
                fontWeight: '500',
                textDecorationLine: 'underline',
              }}
            >
              {t('premium.privacyPolicy')}
            </Text>
          </Pressable>
        </View>
      </View>
    </SafeAreaView>
  );
}

/** Approximates the CSS `background-clip: text` over the brand gradient.
 *  Until a proper MaskedView implementation is wired up, render the text in
 *  the brand-pink solid color — close enough for v0.
 */
function GradientText({
  children,
  style,
}: {
  children: React.ReactNode;
  style?: any;
}) {
  return <Text style={[{ color: '#E25CAE' }, style]}>{children}</Text>;
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 28 },
  cta: { paddingHorizontal: 20, paddingBottom: 24, gap: 12 },
});
