package org.openmoneybook.app;

import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.speech.RecognizerIntent;
import android.view.Window;
import androidx.activity.result.ActivityResult;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;

@CapacitorPlugin(name = "OpenMoneybookWidget")
public class OpenMoneybookWidgetPlugin extends Plugin {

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
        if (url == null || !(url.startsWith("https://accounts.google.com/") || url.startsWith("https://"))) {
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
        String lang = call.getString("lang", "en-IN");
        String prompt = call.getString("prompt", "Speak your transaction (e.g. Coffee 450 via Instant Pay)");
        try {
            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang != null && !lang.isEmpty() ? lang : "en-IN");
            intent.putExtra(RecognizerIntent.EXTRA_PROMPT, prompt != null ? prompt : "Speak your transaction");
            intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            startActivityForResult(call, intent, "handleNativeVoiceResult");
        } catch (Exception e) {
            call.reject("Voice dictation service unavailable on this device: " + e.getMessage());
        }
    }

    @ActivityCallback
    private void handleNativeVoiceResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject ret = new JSObject();
            ret.put("transcript", "");
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }
        ArrayList<String> matches = result.getData().getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
        String transcript = (matches != null && !matches.isEmpty() && matches.get(0) != null) ? matches.get(0) : "";
        JSObject ret = new JSObject();
        ret.put("transcript", transcript);
        ret.put("cancelled", false);
        call.resolve(ret);
    }
}
