import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const sdkHome = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
assert(sdkHome, 'Set ANDROID_HOME to the Android SDK with platform 37 and Build Tools 36.0.0.');
const platformJar = ['android-37.0', 'android-37']
    .map(platform => resolve(sdkHome, 'platforms', platform, 'android.jar'))
    .find(existsSync);
assert(platformJar, 'Android SDK platform 37 is missing.');
const buildTools = resolve(sdkHome, 'build-tools', '36.0.0');
const extension = process.platform === 'win32' ? '.exe' : '';
const sdkTool = name => join(buildTools, name + extension);
const jdkTool = name => process.env.JAVA_HOME
    ? resolve(process.env.JAVA_HOME, 'bin', name + extension)
    : name + extension;

const source = import.meta.dirname;
const output = resolve(source, '../../../out/android/listening-focus');
mkdirSync(output, { recursive: true });
const work = realpathSync(mkdtempSync(join(output, 'build-')));
assert.equal(dirname(work), realpathSync(output));

function run(program, ...args) {
    execFileSync(program, args, { cwd: work, stdio: 'inherit', timeout: 60_000, windowsHide: true });
}

try {
    const classes = join(work, 'classes');
    mkdirSync(classes);
    run(jdkTool('javac'), '--release', '17', '-Xlint:all', '-cp', platformJar, '-d', classes, join(source, 'FocusActivity.java'));
    run(jdkTool('jar'), '--create', '--file', 'classes.jar', '-C', classes, '.');
    run(jdkTool('java'), '-cp', join(buildTools, 'lib', 'd8.jar'), 'com.android.tools.r8.D8',
        '--lib', platformJar, '--min-api', '29', 'classes.jar');

    run(sdkTool('aapt2'), 'link', '-I', platformJar, '--manifest', join(source, 'AndroidManifest.xml'),
        '--min-sdk-version', '29', '--target-sdk-version', '37', '--version-code', '1', '--version-name', '1.0', '-o', 'unaligned.apk');
    run(sdkTool('aapt'), 'add', 'unaligned.apk', 'classes.dex');
    run(sdkTool('zipalign'), '4', 'unaligned.apk', 'aligned.apk');

    const key = join(output, 'test-signing.p12');
    if (!existsSync(key)) {
        run(jdkTool('keytool'), '-genkeypair', '-keystore', key, '-storetype', 'PKCS12',
            '-storepass', 'android', '-alias', 'listening-focus', '-dname', 'CN=EffeTune Listening Focus Test',
            '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000');
    }
    const signer = join(buildTools, 'lib', 'apksigner.jar');
    run(jdkTool('java'), '-jar', signer, 'sign', '--ks', key, '--ks-pass', 'pass:android', '--out', 'listening-focus.apk', 'aligned.apk');
    run(jdkTool('java'), '-jar', signer, 'verify', '--verbose', 'listening-focus.apk');

    const apk = join(output, 'listening-focus.apk');
    renameSync(join(work, 'listening-focus.apk'), apk);
    console.log(apk);
} finally {
    rmSync(work, { recursive: true, force: true });
}
