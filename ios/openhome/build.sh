#!/bin/sh
set -eu
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
root="$SRCROOT/.."
build="$DERIVED_FILE_DIR/openhome"
arches=$(echo "$ARCHS" | tr ' ' ';')
cmake -S "$SRCROOT/openhome" -B "$build" -DCMAKE_SYSTEM_NAME=iOS \
  -DCMAKE_OSX_SYSROOT="$SDKROOT" -DCMAKE_OSX_ARCHITECTURES="$arches" \
  -DCMAKE_OSX_DEPLOYMENT_TARGET="$IPHONEOS_DEPLOYMENT_TARGET" \
  -DCMAKE_BUILD_TYPE="$CONFIGURATION" -DCMAKE_ARCHIVE_OUTPUT_DIRECTORY="$build/lib"
cmake --build "$build" --config "$CONFIGURATION" --parallel 4
resources="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/OpenHome"
mkdir -p "$resources"
cp "$root/native/openhome-sidecar/THIRD_PARTY_NOTICES.txt" "$resources/"
ditto "$root/native/openhome-sidecar/licenses" "$resources/licenses"
