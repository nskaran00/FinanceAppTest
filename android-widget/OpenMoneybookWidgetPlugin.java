package org.openmoneybook.app;

import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.view.Window;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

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
}
