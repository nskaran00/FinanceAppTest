#!/usr/bin/env python3
"""Inject OpenMoneybook pure-Java Android widgets (Summary 4x2 + Quick-Add 4x1), OAuth/Quick deep links, and Capacitor plugin."""
import os

MF_PATH = "android/app/src/main/AndroidManifest.xml"
MA_PATH = "android/app/src/main/java/org/openmoneybook/app/MainActivity.java"

DEEP_LINK_XML = """
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="openmoneybook" android:host="quick" />
                <data android:scheme="openmoneybook" android:host="oauth" />
            </intent-filter>"""

WIDGET_RECEIVERS_XML = """
        <receiver
            android:name=".OpenMoneybookWidgetProvider"
            android:exported="true"
            android:label="OpenMoneybook Financial Summary (4x2)">
            <intent-filter>
                <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />
            </intent-filter>
            <meta-data
                android:name="android.appwidget.provider"
                android:resource="@xml/openmoneybook_widget_info" />
        </receiver>
        <receiver
            android:name=".OpenMoneybookQuickAddWidgetProvider"
            android:exported="true"
            android:label="OpenMoneybook Quick Add Bar (4x1)">
            <intent-filter>
                <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />
            </intent-filter>
            <meta-data
                android:name="android.appwidget.provider"
                android:resource="@xml/openmoneybook_quick_add_widget_info" />
        </receiver>"""


def main():
    if not os.path.exists(MF_PATH):
        raise FileNotFoundError(f"Missing {MF_PATH}; run 'npx cap add android' first.")

    with open(MF_PATH, "r", encoding="utf-8") as f:
        mf = f.read()

    import re
    mf=re.sub(r'android:allowBackup="[^"]*"', 'android:allowBackup="false"', mf)
    if 'android:allowBackup=' not in mf:mf=mf.replace('<application','<application android:allowBackup="false"',1)
    assert 'android:allowBackup="false"' in mf
    if "android.permission.RECORD_AUDIO" not in mf:
        mf = mf.replace(
            "<application",
            '    <uses-permission android:name="android.permission.RECORD_AUDIO" />\n'
            '    <queries>\n'
            '        <intent>\n'
            '            <action android:name="android.speech.action.RECOGNIZE_SPEECH" />\n'
            '        </intent>\n'
            '    </queries>\n'
            '    <application',
            1,
        )
    if 'android:scheme="openmoneybook"' not in mf:
        mf = mf.replace("</activity>", DEEP_LINK_XML + "\n        </activity>", 1)
    if "OpenMoneybookWidgetProvider" not in mf:
        mf = mf.replace("</application>", WIDGET_RECEIVERS_XML + "\n    </application>", 1)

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
                "    if (getBridge()!=null) getBridge().getWebView().getSettings().setCacheMode(android.webkit.WebSettings.LOAD_NO_CACHE);\n"
                "  }\n"
                "}",
                1,
            )
            with open(MA_PATH, "w", encoding="utf-8") as f:
                f.write(ma)

    print("Injected OpenMoneybook Android widgets (4x2 + 4x1), OAuth/Quick deep links, and plugin successfully.")


if __name__ == "__main__":
    main()

from pathlib import Path
import re
plugin=Path(MA_PATH).with_name("OpenMoneybookWidgetPlugin.java")
if plugin.exists():
    code=plugin.read_text(encoding='utf8')
    repo=os.getenv("GITHUB_REPOSITORY","")
    if re.fullmatch(r"[\w.-]+/[\w.-]+",repo):
        code=code.replace("nskaran00/FinanceAppTest/releases/",repo.replace(".","[.]")+"/releases/").replace("nskaran00/FinanceAppTest",repo)
    if os.getenv("OMB_ANDROID_AUTH")=="true" and "authorizeGoogle(" not in code:
        code=code.rstrip()[:-1]+Path("scripts/android_auth.java.inc").read_text()+"\n}\n"
        code=code.replace("super.handleOnDestroy();","if(googleLauncher!=null)googleLauncher.unregister(); super.handleOnDestroy();")
        with open("android/app/build.gradle","a",encoding="utf8") as f:
            f.write("\ndependencies { implementation 'com.google.android.gms:play-services-auth:21.3.0' }\n")
    plugin.write_text(code,encoding="utf8")
