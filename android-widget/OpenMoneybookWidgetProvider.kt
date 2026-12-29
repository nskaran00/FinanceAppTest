package org.openmoneybook.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews

class OpenMoneybookWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        for (appWidgetId in appWidgetIds) {
            updateAppWidget(context, appWidgetManager, appWidgetId)
        }
    }

    companion object {
        const val PREFS_NAME = "OpenMoneybookWidgetPrefs"

        fun updateAppWidget(context: Context, appWidgetManager: AppWidgetManager, appWidgetId: Int) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val monthLabel = prefs.getString("monthLabel", "This Month") ?: "This Month"
            val spentText = prefs.getString("spentText", "—") ?: "—"
            val liquidText = prefs.getString("liquidText", "—") ?: "—"

            val views = RemoteViews(context.packageName, R.layout.openmoneybook_widget)
            views.setTextViewText(R.id.widgetTitle, "OpenMoneybook — $monthLabel")
            views.setTextViewText(R.id.widgetSpentValue, spentText)
            views.setTextViewText(R.id.widgetLiquidValue, liquidText)

            views.setOnClickPendingIntent(R.id.widgetRoot, makeDeepLinkIntent(context, "openmoneybook://quick/dashboard", 100))
            views.setOnClickPendingIntent(R.id.btnWidgetExpense, makeDeepLinkIntent(context, "openmoneybook://quick/expense", 101))
            views.setOnClickPendingIntent(R.id.btnWidgetIncome, makeDeepLinkIntent(context, "openmoneybook://quick/income", 102))
            views.setOnClickPendingIntent(R.id.btnWidgetSplit, makeDeepLinkIntent(context, "openmoneybook://quick/split", 103))

            appWidgetManager.updateAppWidget(appWidgetId, views)
        }

        private fun makeDeepLinkIntent(context: Context, uriStr: String, reqCode: Int): PendingIntent {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(uriStr)).apply {
                setPackage(context.packageName)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            return PendingIntent.getActivity(
                context,
                reqCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }
    }
}
