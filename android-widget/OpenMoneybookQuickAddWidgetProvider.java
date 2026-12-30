package org.openmoneybook.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.widget.RemoteViews;

public class OpenMoneybookQuickAddWidgetProvider extends AppWidgetProvider {

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        for (int appWidgetId : appWidgetIds) {
            updateAppWidget(context, appWidgetManager, appWidgetId);
        }
    }

    public static void updateAppWidget(Context context, AppWidgetManager appWidgetManager, int appWidgetId) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.openmoneybook_quick_add_widget);
        views.setOnClickPendingIntent(R.id.btnQaExpense, makeDeepLinkIntent(context, "openmoneybook://quick/expense", 201));
        views.setOnClickPendingIntent(R.id.btnQaIncome, makeDeepLinkIntent(context, "openmoneybook://quick/income", 202));
        views.setOnClickPendingIntent(R.id.btnQaTransfer, makeDeepLinkIntent(context, "openmoneybook://quick/transfer", 203));
        views.setOnClickPendingIntent(R.id.btnQaVoice, makeDeepLinkIntent(context, "openmoneybook://quick/voice", 204));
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
