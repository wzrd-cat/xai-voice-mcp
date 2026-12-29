#!/usr/bin/env bash
# Build xai-voice.mcpb, the one-click extension for the Claude app, and test the packaged copy.
set -euo pipefail
cd "$(dirname "$0")/.."

rm -rf build xai-voice.mcpb
npm run build
mkdir -p build/extension
cp -R dist manifest.json icon.png package.json package-lock.json README.md LICENSE build/extension/
npm ci --omit=dev --ignore-scripts --prefix build/extension
npx -y @anthropic-ai/mcpb@2.1.2 pack build/extension xai-voice.mcpb

unzip -q xai-voice.mcpb -d build/unpacked
XAI_TEST_ENTRY="$PWD/build/unpacked/dist/index.js" node --test test/*.test.mjs
