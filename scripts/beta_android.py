"""Prepare a disposable Capacitor checkout with an independent app ID and link scheme."""
from pathlib import Path
import json, shutil, subprocess, sys

conf = Path('capacitor.config.json')
config = json.loads(conf.read_text())
config.update(appId='org.openmoneybook.beta', appName='OpenMoneybook Beta')
conf.write_text(json.dumps(config, indent=2))
subprocess.run(['npx','cap','add','android'], check=True)
src = Path('android/app/src/main')
pkg = src / 'java/org/openmoneybook/beta'
for java in Path('android-widget').glob('*.java'):
    (pkg/java.name).write_text(java.read_text().replace('org.openmoneybook.app','org.openmoneybook.beta').replace('openmoneybook://','openmoneybookbeta://'))
shutil.copytree('android-widget/res',src/'res',dirs_exist_ok=True)
inject = Path('scripts/inject_android_widget.py').read_text()
inject = inject.replace('org/openmoneybook/app/', 'org/openmoneybook/beta/').replace('android:scheme="openmoneybook"', 'android:scheme="openmoneybookbeta"').replace('android:label="OpenMoneybook ', 'android:label="OpenMoneybook Beta ')
Path('android/inject_beta.py').write_text(inject)
subprocess.run([sys.executable,'android/inject_beta.py'],check=True)
assert 'applicationId "org.openmoneybook.beta"' in Path('android/app/build.gradle').read_text()
assert 'android:scheme="openmoneybookbeta"' in (src/'AndroidManifest.xml').read_text()
subprocess.run(['npx','cap','sync','android'],check=True)
