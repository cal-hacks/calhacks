import { useEffect, useState } from "react";
import { KeyboardAvoidingView, Platform, View } from "react-native";
import { Text } from "../components/Text";
import * as AppleAuthentication from "expo-apple-authentication";
import { signInWithApple, signInWithEmail, signInWithGoogle } from "../lib/api";
import { appleSignIn, appleSignInAvailable, googleConfigured, googleSignIn } from "../lib/integrations";
import { APP_NAME } from "../lib/meta";
import { EMAIL_LOGIN } from "../lib/supabase";
import { Button, Card, ErrorText, Input, Row, Screen, Txt } from "../components/ui";
import { useColors } from "../components/theme";
import { BeeLogo } from "../components/Bee";

// Signing in changes the session, and the route guards in _layout.tsx take it
// from there: /welcome for new accounts, the app for everyone else.

export default function AuthScreen() {
  const c = useColors();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [appleAvailable, setAppleAvailable] = useState(false);

  useEffect(() => {
    appleSignInAvailable().then(setAppleAvailable).catch(() => {});
  }, []);

  const run = async (signIn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await signIn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onGoogle = () =>
    run(async () => {
      const idToken = await googleSignIn();
      if (idToken) await signInWithGoogle(idToken);
    });
  const onApple = () =>
    run(async () => {
      const apple = await appleSignIn();
      if (apple) await signInWithApple(apple);
    });
  const onEmail = (mode: "signup" | "login") => run(() => signInWithEmail(mode, email.trim(), password, name.trim()));

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <Screen>
        <View style={{ gap: 10, paddingTop: 24, paddingBottom: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <BeeLogo size={64} label={`${APP_NAME} bee logo`} />
            <Text style={{ color: c.text, fontSize: 48, lineHeight: 54 }}>{APP_NAME}</Text>
          </View>
          <Text style={{ color: c.text, fontSize: 32, lineHeight: 36 }}>
            <Text style={{ backgroundColor: c.accent }}> Stay in each other's lives </Text> after graduation.
          </Text>
          <Txt muted>Your agent notices the wins worth sharing and turns them into plans with the friends who moved away.</Txt>
        </View>

        <Card>
          {appleAvailable && (
            <AppleAuthentication.AppleAuthenticationButton
              buttonType={AppleAuthentication.AppleAuthenticationButtonType.CONTINUE}
              buttonStyle={AppleAuthentication.AppleAuthenticationButtonStyle.BLACK}
              cornerRadius={999}
              style={{ height: 48 }}
              onPress={onApple}
            />
          )}
          {googleConfigured ? (
            <Button variant="secondary" title="Continue with Google" disabled={busy} icon={<Text style={{ fontWeight: "800", color: "#4285F4" }}>G</Text>} onPress={onGoogle} />
          ) : (
            <Txt small muted center>Google sign-in isn't set up in this build.</Txt>
          )}
          <ErrorText>{error}</ErrorText>
        </Card>

        {EMAIL_LOGIN && (
          <Card>
            <Txt small muted center>Development only</Txt>
            <Input label="Email" value={email} onChangeText={setEmail} placeholder="riley@example.com" keyboardType="email-address" autoCapitalize="none" autoCorrect={false} />
            <Input label="Password" value={password} onChangeText={setPassword} secureTextEntry />
            <Input label="Your name (new accounts)" value={name} onChangeText={setName} placeholder="Riley Chen" />
            <Row>
              <Button title="Log in" disabled={busy} onPress={() => void onEmail("login")} />
              <Button variant="secondary" title="Create account" disabled={busy} onPress={() => void onEmail("signup")} />
            </Row>
          </Card>
        )}
      </Screen>
    </KeyboardAvoidingView>
  );
}
