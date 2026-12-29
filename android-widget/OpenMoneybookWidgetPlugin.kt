package org.openmoneybook.app

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "OpenMoneybookWidget")
class OpenMoneybookWidgetPlugin : Plugin() {

    @PluginMethod
    fun updateSummary(call: PluginCall) {
        val monthLabel = call.getString("monthLabel", "This Month")
        val spentText = call.getString("spentText", "—")
        val liquidText = call.getString("liquidText", "—")

        val ctx = context
        val prefs = ctx.getSharedPreferences(OpenMoneybookWidgetProvider.PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putString("monthLabel", monthLabel)
            .putString("spentText", spentText)
            .putString("liquidText", liquidText)
            .apply()

        val mgr = AppWidgetManager.getInstance(ctx)
        val ids = mgr.getAppWidgetIds(ComponentName(ctx, OpenMoneybookWidgetProvider::class.java))
        for (id in ids) {
            OpenMoneybookWidgetProvider.updateAppWidget(ctx, mgr, id)
        }
        call.resolve()
    }
}
