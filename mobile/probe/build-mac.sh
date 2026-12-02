#!/bin/sh
# Builds the probe as a Mac Catalyst app with the Command Line Tools, no Xcode.
set -eu
cd "$(dirname "$0")"
out=build/PeelProbe.app/Contents
rm -rf build
mkdir -p "$out/MacOS"
sed 's/$(PRODUCT_BUNDLE_IDENTIFIER)/dev.peel.probe/' Info.plist > "$out/Info.plist"
sdk=$(xcrun --show-sdk-path)
swiftc -O -parse-as-library -target "$(uname -m)-apple-ios17.0-macabi" -sdk "$sdk" \
  -Fsystem "$sdk/System/iOSSupport/System/Library/Frameworks" \
  -L "$sdk/System/iOSSupport/usr/lib" \
  -o "$out/MacOS/PeelProbe" Probe.swift
codesign --force --sign - build/PeelProbe.app
echo build/PeelProbe.app
