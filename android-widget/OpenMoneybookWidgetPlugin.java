package org.openmoneybook.app;

import android.Manifest;
import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.view.Window;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.ArrayList;

@CapacitorPlugin(
    name = "OpenMoneybookWidget",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
    }
)
public class OpenMoneybookWidgetPlugin extends Plugin {

    // Keep the workbook binding and the unexpired session in app-private encrypted storage.
    private javax.crypto.SecretKey sessionKey() throws Exception {
        String alias = "omb-session-v1";
        java.security.KeyStore store = java.security.KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(alias)) return (javax.crypto.SecretKey)store.getKey(alias, null);
        javax.crypto.KeyGenerator gen = javax.crypto.KeyGenerator.getInstance("AES", "AndroidKeyStore");
        gen.init(new android.security.keystore.KeyGenParameterSpec.Builder(alias, 3)
            .setBlockModes("GCM").setEncryptionPaddings("NoPadding").setKeySize(256).build());
        return gen.generateKey();
    }

    @PluginMethod
    public void sessionVault(PluginCall call) {
        if (android.os.Build.VERSION.SDK_INT < 23) {
            call.reject("Secure session storage requires Android 6 or above."); return;
        }
        try {
            SharedPreferences prefs = getContext().getSharedPreferences("omb-secure", Context.MODE_PRIVATE);
            JSObject result = new JSObject();
            String value = call.getString("value");
            if (value != null && value.isEmpty()) {
                if (!prefs.edit().clear().commit()) throw new java.io.IOException();
            } else {
                javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding");
                if (value != null) {
                    cipher.init(javax.crypto.Cipher.ENCRYPT_MODE, sessionKey());
                    byte[] body = cipher.doFinal(value.getBytes("UTF-8"));
                    if (!prefs.edit().putString("iv", android.util.Base64.encodeToString(cipher.getIV(), 2))
                        .putString("value", android.util.Base64.encodeToString(body, 2)).commit()) throw new java.io.IOException();
                } else if (prefs.contains("value")) {
                    cipher.init(javax.crypto.Cipher.DECRYPT_MODE, sessionKey(), new javax.crypto.spec.GCMParameterSpec(
                        128, android.util.Base64.decode(prefs.getString("iv", ""), 2)));
                    result.put("value", new String(cipher.doFinal(android.util.Base64.decode(prefs.getString("value", ""), 2)), "UTF-8"));
                }
            }
            call.resolve(result);
        } catch (Exception e) {
            if(e instanceof javax.crypto.AEADBadTagException || e instanceof java.security.UnrecoverableKeyException ||
               e instanceof android.security.keystore.KeyPermanentlyInvalidatedException){
                getContext().getSharedPreferences("omb-secure",Context.MODE_PRIVATE).edit().clear().apply();
                try {java.security.KeyStore ks=java.security.KeyStore.getInstance("AndroidKeyStore");ks.load(null);ks.deleteEntry("omb-session-v1");}catch(Exception ignored){}
            }
            call.reject("Device storage unavailable. Reconnect the existing workbook."); }
    }

    @PluginMethod
    public void saveJson(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/json");
        intent.putExtra(Intent.EXTRA_TITLE, call.getString("filename", "OpenMoneybook.json"));
        startActivityForResult(call, intent, "saveJsonResult");
    }

    @com.getcapacitor.annotation.ActivityCallback
    private void saveJsonResult(PluginCall call, androidx.activity.result.ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("Backup cancelled. No changes removed."); return;
        }
        try (java.io.OutputStream output = getContext().getContentResolver().openOutputStream(result.getData().getData(), "wt")) {
            output.write(call.getString("json").getBytes("UTF-8"));
            output.flush();
        } catch (Exception e) { call.reject("Backup could not be saved."); return; }
        call.resolve();
    }

    private SpeechRecognizer speechRecognizer;
    private boolean isListening = false;

    @PluginMethod
    public void updateSummary(PluginCall call) {
        String monthLabel = call.getString("monthLabel", "This Month");
        String spentText = call.getString("spentText", "—");
        String liquidText = call.getString("liquidText", "—");
        Boolean privacyLocked = call.getBoolean("privacyLocked", false);

        Context ctx = getContext();
        SharedPreferences prefs = ctx.getSharedPreferences(
            OpenMoneybookWidgetProvider.PREFS_NAME,
            Context.MODE_PRIVATE
        );
        SharedPreferences.Editor ed = prefs.edit();
        ed.putString("monthLabel", monthLabel != null ? monthLabel : "This Month");
        if (Boolean.TRUE.equals(privacyLocked)) {
            ed.putString("spentText", "••••••");
            ed.putString("liquidText", "••••••");
            ed.putBoolean("privacyLocked", true);
        } else {
            ed.putString("spentText", spentText != null ? spentText : "—");
            ed.putString("liquidText", liquidText != null ? liquidText : "—");
            ed.putBoolean("privacyLocked", false);
        }
        ed.apply();

        AppWidgetManager mgr = AppWidgetManager.getInstance(ctx);
        int[] ids = mgr.getAppWidgetIds(new ComponentName(ctx, OpenMoneybookWidgetProvider.class));
        for (int id : ids) {
            OpenMoneybookWidgetProvider.updateAppWidget(ctx, mgr, id);
        }
        int[] qIds = mgr.getAppWidgetIds(new ComponentName(ctx, OpenMoneybookQuickAddWidgetProvider.class));
        for (int id : qIds) {
            OpenMoneybookQuickAddWidgetProvider.updateAppWidget(ctx, mgr, id);
        }
        call.resolve();
    }

    @PluginMethod
    public void launchOAuthUrl(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || !url.startsWith("https://accounts.google.com/o/oauth2/")) {
            call.reject("Invalid OAuth URL");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity unavailable");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                activity.startActivity(intent);
                call.resolve();
            } catch (Exception e) {
                call.reject("Could not open browser for Google Sign-In: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void setStatusBarTheme(PluginCall call) {
        Boolean isLight = call.getBoolean("light", false);
        String colorHex = call.getString("color", Boolean.TRUE.equals(isLight) ? "#e6e8eb" : "#0b0f19");
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve();
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                Window window = activity.getWindow();
                int parsedColor = Color.parseColor(colorHex != null ? colorHex : (Boolean.TRUE.equals(isLight) ? "#e6e8eb" : "#0b0f19"));
                window.setStatusBarColor(parsedColor);
                window.setNavigationBarColor(parsedColor);
                WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
                if (controller != null) {
                    controller.setAppearanceLightStatusBars(Boolean.TRUE.equals(isLight));
                    controller.setAppearanceLightNavigationBars(Boolean.TRUE.equals(isLight));
                }
            } catch (Exception ignored) {}
            call.resolve();
        });
    }

    @PluginMethod
    public void startNativeVoiceRecognition(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermissionCallback");
            return;
        }
        beginHeadlessSpeech(call);
    }

    @PermissionCallback
    private void micPermissionCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            beginHeadlessSpeech(call);
        } else {
            call.reject("Microphone permission denied. Please allow Microphone access in Android App Settings.");
        }
    }

    private void beginHeadlessSpeech(PluginCall call) {
        final String lang = call.getString("lang", "en-IN");
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity unavailable");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                if (!SpeechRecognizer.isRecognitionAvailable(getContext())) {
                    call.reject("Speech recognition service unavailable on this device.");
                    return;
                }
                destroyRecognizerLocked();
                speechRecognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
                speechRecognizer.setRecognitionListener(new RecognitionListener() {
                    @Override public void onReadyForSpeech(Bundle params) {
                        isListening = true;
                        JSObject ev = new JSObject();
                        ev.put("listening", true);
                        notifyListeners("voiceState", ev);
                    }
                    @Override public void onBeginningOfSpeech() {}
                    @Override public void onRmsChanged(float rmsdB) {}
                    @Override public void onBufferReceived(byte[] buffer) {}
                    @Override public void onEndOfSpeech() {
                        isListening = false;
                        JSObject ev = new JSObject();
                        ev.put("listening", false);
                        notifyListeners("voiceEnd", ev);
                    }
                    @Override public void onError(int error) {
                        isListening = false;
                        JSObject ev = new JSObject();
                        ev.put("code", error);
                        ev.put("message", mapSpeechError(error));
                        notifyListeners("voiceError", ev);
                    }
                    @Override public void onResults(Bundle results) {
                        isListening = false;
                        ArrayList<String> matches = results != null ? results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) : null;
                        String text = (matches != null && !matches.isEmpty() && matches.get(0) != null) ? matches.get(0) : "";
                        JSObject ev = new JSObject();
                        ev.put("transcript", text);
                        notifyListeners("voiceFinal", ev);
                    }
                    @Override public void onPartialResults(Bundle partialResults) {
                        ArrayList<String> matches = partialResults != null ? partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) : null;
                        String text = (matches != null && !matches.isEmpty() && matches.get(0) != null) ? matches.get(0) : "";
                        if (!text.isEmpty()) {
                            JSObject ev = new JSObject();
                            ev.put("transcript", text);
                            notifyListeners("voicePartial", ev);
                        }
                    }
                    @Override public void onEvent(int eventType, Bundle params) {}
                });

                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang != null && !lang.isEmpty() ? lang : "en-IN");
                intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
                intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);

                isListening = true;
                speechRecognizer.startListening(intent);
                JSObject ok = new JSObject();
                ok.put("started", true);
                call.resolve(ok);
            } catch (Exception e) {
                isListening = false;
                call.reject("Could not start live microphone: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void stopNativeVoiceRecognition(PluginCall call) {
        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(() -> {
                try {
                    if (speechRecognizer != null) {
                        speechRecognizer.stopListening();
                    }
                } catch (Exception ignored) {}
                isListening = false;
                call.resolve();
            });
        } else {
            isListening = false;
            call.resolve();
        }
    }

    private void destroyRecognizerLocked() {
        try {
            if (speechRecognizer != null) {
                speechRecognizer.cancel();
                speechRecognizer.destroy();
                speechRecognizer = null;
            }
        } catch (Exception ignored) {}
        isListening = false;
    }

    private String mapSpeechError(int code) {
        switch (code) {
            case SpeechRecognizer.ERROR_AUDIO: return "Audio recording error. Check your microphone.";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS: return "Microphone permission required.";
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT: return "Speech recognition requires a brief network connection or offline voice pack.";
            case SpeechRecognizer.ERROR_NO_MATCH:
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT: return "No speech heard. Tap the mic button and speak clearly.";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY: return "Microphone is busy — tap again in a second.";
            default: return "Mic paused. Tap the mic button to speak again.";
        }
    }

    @Override
    protected void handleOnDestroy() {
        destroyRecognizerLocked();
        super.handleOnDestroy();
    }
    @PluginMethod
    public void openExternalUrl(PluginCall call) {
        String url = call.getString("url", "");
        boolean allowed = url != null && (
            url.matches("https://docs[.]google[.]com/spreadsheets/d/[A-Za-z0-9_-]+/edit") ||
            url.equals("https://github.com/nskaran00/FinanceAppTest") || url.equals("https://github.com/nskaran00/FinanceAppTest/issues") ||
            url.matches("https://github[.]com/nskaran00/FinanceAppTest/releases/(latest|tag/v[0-9.]+|download/v[0-9.]+/OpenMoneybook-v[0-9.]+-Android[.]apk)")
        );
        if (!allowed) {
            call.reject("Unsupported external URL");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity unavailable");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                activity.startActivity(intent);
                call.resolve();
            } catch (Exception e) {
                call.reject("Failed to open URL: " + e.getMessage());
            }
        });
    }
}
