#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE="$ROOT/.cache/alirtc"
mkdir -p "$CACHE"
URL='https://alivc-demo-cms.alicdn.com/versionProduct/sdk/rtc/mac/AliRTCSdk_7.8.10000-SNAPSHOT.zip'
SHA='1a97a9c5d6b7962438ccc97441041d9443405016213390c69bc4532d2cdcb0ec'
if [ ! -f "$CACHE/sdk.zip" ]; then
  curl -fL --retry 2 --max-time 120 "$URL" -o "$CACHE/sdk.zip.part"
  mv "$CACHE/sdk.zip.part" "$CACHE/sdk.zip"
fi
python3 - "$CACHE/sdk.zip" "$SHA" <<'PY'
import hashlib,sys
from pathlib import Path
if hashlib.sha256(Path(sys.argv[1]).read_bytes()).hexdigest() != sys.argv[2]:
    sys.exit('RTC SDK checksum changed. Review the official SDK before changing the pinned checksum.')
PY
unzip -q -o "$CACHE/sdk.zip" -d "$CACHE"
