#!/bin/sh
set -eu
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
build="$DERIVED_FILE_DIR/native-audio"
arches=$(echo "$ARCHS" | tr ' ' ';')
set --
if [ -n "${Python3_EXECUTABLE:-}" ]; then set -- "-DPython3_EXECUTABLE=$Python3_EXECUTABLE"; fi
cmake "$@" -S "$SRCROOT/native-audio" -B "$build" -DCMAKE_SYSTEM_NAME=iOS \
  -DCMAKE_OSX_SYSROOT="$SDKROOT" -DCMAKE_OSX_ARCHITECTURES="$arches" \
  -DCMAKE_OSX_DEPLOYMENT_TARGET="$IPHONEOS_DEPLOYMENT_TARGET" \
  -DCMAKE_BUILD_TYPE="$CONFIGURATION" -DCMAKE_ARCHIVE_OUTPUT_DIRECTORY="$build/lib"
cmake --build "$build" --config "$CONFIGURATION" --target effetune_ios_engine --parallel 4
