#!/usr/bin/env python3
"""Inject OpenMoneybook pure-Java Android widget, deep links, and Capacitor plugin."""
import os

MF_PATH = "android/app/src/main/AndroidManifest.xml"
MA_PATH = "android/app/src/main/java/org/openmoneybook/app/MainActivity.java"

DEEP_LINK_XML = """
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="openmoneybook" android:host="quick" />
            </intent-filter>"""

WIDGET_RECEIVER_XML = """
        <receiver
            android:name=".OpenMoneybookWidgetProvider"
            android:exported="true"
            android:label="OpenMoneybook Quick Summary">
            <intent-filter>
                <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />
            </intent-filter>
            <meta-data
                android:name="android.appwidget.provider"
                android:resource="@xml/openmoneybook_widget_info" />
        </receiver>"""


def main():
    if not os.path.exists(MF_PATH):
        raise FileNotFoundError(f"Missing {MF_PATH}; run 'npx cap add android' first.")

    with open(MF_PATH, "r", encoding="utf-8") as f:
        mf = f.read()

    if 'android:scheme="openmoneybook"' not in mf:
        mf = mf.replace("</activity>", DEEP_LINK_XML + "\n        </activity>", 1)
    if "OpenMoneybookWidgetProvider" not in mf:
        mf = mf.replace("</application>", WIDGET_RECEIVER_XML + "\n    </application>", 1)

    with open(MF_PATH, "w", encoding="utf-8") as f:
        f.write(mf)

    if os.path.exists(MA_PATH):
        with open(MA_PATH, "r", encoding="utf-8") as f:
            ma = f.read()
        if "OpenMoneybookWidgetPlugin" not in ma:
            if "import android.os.Bundle;" not in ma:
                ma = ma.replace(
                    "import com.getcapacitor.BridgeActivity;",
                    "import android.os.Bundle;\nimport com.getcapacitor.BridgeActivity;",
                    1,
                )
            ma = ma.replace(
                "public class MainActivity extends BridgeActivity {}",
                "public class MainActivity extends BridgeActivity {\n"
                "  @Override\n"
                "  public void onCreate(Bundle savedInstanceState) {\n"
                "    registerPlugin(OpenMoneybookWidgetPlugin.class);\n"
                "    super.onCreate(savedInstanceState);\n"
                "  }\n"
                "}",
                1,
            )
            with open(MA_PATH, "w", encoding="utf-8") as f:
                f.write(ma)

    print("Injected OpenMoneybook Android widget, deep links, and plugin successfully.")


if __name__ == "__main__":
    main()
