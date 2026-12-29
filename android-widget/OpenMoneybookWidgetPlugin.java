package org.openmoneybook.app;

import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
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
        call.resolve();
    }
}
