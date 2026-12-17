"""Build the development APK and optionally install this build on ANDROID_SERIAL."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--install", action="store_true", help="Update the selected device and verify its APK.")
args = parser.parse_args()
root = Path(__file__).resolve().parents[2]
sdk = os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT")
serial = os.environ.get("ANDROID_SERIAL")
if args.install and not (sdk and serial):
    parser.error("Set ANDROID_HOME and ANDROID_SERIAL before using --install.")

build = root / "android/app/build"
apk = build / "outputs/apk/debug/app-debug.apk"
package = "com.frieve.effetune.development"

# An IDE-targeted build can leave a previous CLI APK with the same version behind.
for directory in (apk.parent, build / "intermediates/apk/debug"):
    (directory / apk.name).unlink(missing_ok=True)
    (directory / "output-metadata.json").unlink(missing_ok=True)

subprocess.run(["node", "scripts/build-android-assets.mjs"], cwd=root, check=True)
gradle = [str(root / "android/gradlew.bat")] if os.name == "nt" else ["sh", "android/gradlew"]
subprocess.run([*gradle, "-p", "android", ":app:assembleDebug", "--no-daemon"], cwd=root, check=True)
if not apk.is_file():
    raise SystemExit(f"Gradle did not produce {apk}. Run without Android Studio injected build properties.")
metadata = json.loads(apk.with_name("output-metadata.json").read_text(encoding="utf-8"))
if metadata["applicationId"] != package or [item["outputFile"] for item in metadata["elements"]] != [apk.name]:
    raise SystemExit("Gradle did not report the expected development APK.")

digest = hashlib.sha256(apk.read_bytes()).hexdigest()
print(f"Development APK: {apk}\nSHA-256: {digest}", flush=True)
if args.install:
    adb = Path(sdk) / "platform-tools" / ("adb.exe" if os.name == "nt" else "adb")
    device = [str(adb), "-s", serial]
    subprocess.run([*device, "install", "-r", str(apk)], check=True)
    command = f'sha256sum "$(pm path {package} | cut -d: -f2)"'
    installed = subprocess.check_output([*device, "shell", command], text=True).split()
    if not installed or installed[0] != digest:
        raise SystemExit(f"Installed APK on {serial} does not match this build.")
    print(f"Verified {package} on {serial}.")
