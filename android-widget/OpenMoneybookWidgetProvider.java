package org.openmoneybook.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.widget.RemoteViews;

public class OpenMoneybookWidgetProvider extends AppWidgetProvider {

    public static final String PREFS_NAME = "OpenMoneybookWidgetPrefs";

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        for (int appWidgetId : appWidgetIds) {
            updateAppWidget(context, appWidgetManager, appWidgetId);
        }
    }

    public static void updateAppWidget(Context context, AppWidgetManager appWidgetManager, int appWidgetId) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String monthLabel = prefs.getString("monthLabel", "This Month");
        boolean locked = prefs.getBoolean("privacyLocked", false);
        String spentText = locked ? "••••••" : prefs.getString("spentText", "—");
        String liquidText = locked ? "••••••" : prefs.getString("liquidText", "—");

        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.openmoneybook_widget);
        views.setTextViewText(R.id.widgetTitle, "OpenMoneybook — " + (monthLabel != null ? monthLabel : "This Month"));
        views.setTextViewText(R.id.widgetSpentValue, spentText != null ? spentText : "—");
        views.setTextViewText(R.id.widgetLiquidValue, liquidText != null ? liquidText : "—");

        views.setOnClickPendingIntent(R.id.widgetRoot, makeDeepLinkIntent(context, "openmoneybook://quick/dashboard", 100));
        views.setOnClickPendingIntent(R.id.btnWidgetExpense, makeDeepLinkIntent(context, "openmoneybook://quick/expense", 101));
        views.setOnClickPendingIntent(R.id.btnWidgetIncome, makeDeepLinkIntent(context, "openmoneybook://quick/income", 102));
        views.setOnClickPendingIntent(R.id.btnWidgetSplit, makeDeepLinkIntent(context, "openmoneybook://quick/split", 103));

        appWidgetManager.updateAppWidget(appWidgetId, views);
    }

    private static PendingIntent makeDeepLinkIntent(Context context, String uriStr, int reqCode) {
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(uriStr));
        intent.setPackage(context.getPackageName());
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(
            context,
            reqCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }
}
