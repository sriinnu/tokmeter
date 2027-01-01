#!/usr/bin/env bash
# bundle.sh — build, sign, notarize, and package TokmeterBar.app
#
# Four modes:
#
#   ./bundle.sh                  # dev:      ad-hoc signed (no Apple ID needed)
#   ./bundle.sh --unsigned       # unsigned: assembled .app, NO signature at all.
#                                #           The release workflow's secret-free
#                                #           build job; sign-app.sh signs it in
#                                #           a separate job. Never installs.
#   ./bundle.sh --signed         # signed:   Developer ID signed (no notarization)
#   ./bundle.sh --release        # release:  signed + notarized + stapled + zipped
#                                #           + appcast.xml entry generated + feed signed
#
# Signing itself lives in sign-app.sh, shared by every mode and by CI.
#
# Required environment variables for --signed and --release:
#   DEV_ID                       # "Developer ID Application: Your Name (TEAMID)"
#
# Additionally required for --release:
#   APPLE_ID                     # your Apple ID email
#   APPLE_TEAM_ID                # 10-char Team ID from developer.apple.com
#   APPLE_APP_PASSWORD           # app-specific password (NOT your Apple password)
#                                # generate at appleid.apple.com
#   SPARKLE_PRIVATE_KEY_PATH     # path to ed25519 private key (default: ./sparkle_ed25519_priv)
#   RELEASE_DOWNLOAD_URL         # public URL where the .zip will be hosted
#                                # e.g. https://github.com/owner/repo/releases/download/vX.Y.Z/TokmeterBar.zip
#
# Optional:
#   CFBundleShortVersionString   # semver, default 0.4.0
#   CFBundleVersion              # build number (integer), default 4
#   APP_NAME                     # default "TokmeterBar"
#
# Outputs (relative to packages/macos-bar):
#   build.noindex/TokmeterBar.app  # the .app bundle (always; removed once installed)
#   TokmeterBar-X.Y.Z.zip          # ditto-zipped, ready for upload (--release)
#   appcast.xml                    # updated with new release item (--release)
#
# The bundle is built under build.noindex/ because Spotlight skips any
# directory whose name ends in ".noindex". Built anywhere else, every dev
# build shows up in Spotlight and Launchpad as one more "TokmeterBar" beside
# the real one in /Applications. The zip root is still TokmeterBar.app/:
# `ditto --keepParent` archives the bundle directory itself, not its parents.

set -euo pipefail

cd "$(dirname "$0")"

# ─── Mode selection ─────────────────────────────────────────────────────
# Default: ALWAYS install to /Applications, in every mode. A build must never
# be left sitting only in the repo dir (or /tmp) — the canonical home is
# /Applications. If you explicitly want to keep the .app local without
# installing (e.g. CI producing an upload artifact), pass --no-install.
MODE="dev"
INSTALL=1
BUILD_ARCH="${BUILD_ARCH:-host}"
for arg in "$@"; do
    case "${arg}" in
        --release)    MODE="release" ;;
        --signed)     MODE="signed" ;;
        --unsigned)   MODE="unsigned" ;;
        --universal)  BUILD_ARCH="universal" ;;
        --install)    INSTALL=1 ;;          # explicit, but it's the default
        --no-install) INSTALL=0 ;;
        "")           ;;
        *)            echo "Unknown flag: ${arg}"; exit 2 ;;
    esac
done
# An unsigned bundle is an intermediate for sign-app.sh, not something to run.
if [[ "${MODE}" == "unsigned" ]]; then
    INSTALL=0
fi

# ─── Config ─────────────────────────────────────────────────────────────
APP_NAME="${APP_NAME:-TokmeterBar}"
APP_BUNDLE="${APP_NAME}.app"          # the bundle's own name: zip root, /Applications entry
BUILD_DIR="build.noindex"             # Spotlight never indexes a *.noindex directory
APP_DIR="${BUILD_DIR}/${APP_BUNDLE}"  # where this script assembles it
CONTENTS="${APP_DIR}/Contents"
MACOS_DIR="${CONTENTS}/MacOS"
RESOURCES_DIR="${CONTENTS}/Resources"
FRAMEWORKS_DIR="${CONTENTS}/Frameworks"
ENTITLEMENTS="entitlements.plist"
SHORT_VERSION="${CFBundleShortVersionString:-1.31.0}"
BUILD_VERSION="${CFBundleVersion:-102}"
SUFEED_URL="${SUFEED_URL:-https://raw.githubusercontent.com/sriinnu/tokmeter/main/packages/macos-bar/appcast.xml}"
SUPUBLIC_KEY="${SUPUBLIC_KEY:-}"  # populated below if private key is present

# ─── 1. Build the binary ────────────────────────────────────────────────
echo "==> [${MODE}] Building release binary (arch: ${BUILD_ARCH})"
if [[ "${BUILD_ARCH}" == "universal" ]]; then
    swift build -c release --arch arm64 --arch x86_64
    if [[ -f ".build/apple/Products/Release/${APP_NAME}" ]]; then
        BINARY_PATH=".build/apple/Products/Release/${APP_NAME}"
    elif [[ -f ".build/release/${APP_NAME}" ]]; then
        BINARY_PATH=".build/release/${APP_NAME}"
    else
        echo "ERROR: Universal build binary not found in .build/apple/Products/Release or .build/release" >&2
        exit 1
    fi
    ARCHS="$(lipo -archs "${BINARY_PATH}")"
    if [[ "${ARCHS}" != *"arm64"* || "${ARCHS}" != *"x86_64"* ]]; then
        echo "ERROR: Universal build requested, but ${BINARY_PATH} has archs: ${ARCHS}" >&2
        exit 1
    fi
else
    swift build -c release
    BINARY_PATH=".build/release/${APP_NAME}"
fi
if [[ ! -f "${BINARY_PATH}" ]]; then
    echo "Build failed: ${BINARY_PATH} not found" >&2
    exit 1
fi

# ─── 2. Wipe + skeleton ─────────────────────────────────────────────────
rm -rf "${APP_DIR}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}" "${FRAMEWORKS_DIR}"

# ─── 3. Copy the binary + fix rpath so it finds Sparkle.framework ────────
cp "${BINARY_PATH}" "${MACOS_DIR}/${APP_NAME}"
chmod +x "${MACOS_DIR}/${APP_NAME}"

# The binary was linked with @rpath/Sparkle.framework/... but SPM didn't add
# an rpath pointing at @executable_path/../Frameworks. Add it now so dyld
# can locate Sparkle.framework relative to the binary's location in the .app.
# This mutates the binary after the linker is done with it, which invalidates
# any existing code signature — that's fine because we re-sign in step 7.
# I don't swallow errors here; a silent failure puts us right back where we
# started (dyld can't find Sparkle, app refuses to launch).
if otool -l "${MACOS_DIR}/${APP_NAME}" | grep -q "@executable_path/../Frameworks"; then
    echo "==> rpath already present"
else
    echo "==> Adding LC_RPATH @executable_path/../Frameworks"
    install_name_tool -add_rpath "@executable_path/../Frameworks" "${MACOS_DIR}/${APP_NAME}"
fi

# ─── 4. Copy Sparkle.framework (required) ────────────────────────────────
# SPM resolves Sparkle into .build/artifacts/sparkle/Sparkle/Sparkle.xcframework.
SPARKLE_XC=".build/artifacts/sparkle/Sparkle/Sparkle.xcframework"
SPARKLE_SLICE="${SPARKLE_XC}/macos-arm64_x86_64"
if [[ ! -d "${SPARKLE_SLICE}/Sparkle.framework" ]]; then
    echo "ERROR: Sparkle.framework not found at ${SPARKLE_SLICE}/Sparkle.framework" >&2
    echo "       Refusing to build an un-updateable bundle without Sparkle." >&2
    exit 3
fi
cp -R "${SPARKLE_SLICE}/Sparkle.framework" "${FRAMEWORKS_DIR}/"
echo "==> Bundled Sparkle.framework"

# Copy SwiftPM processed resource bundle (works for both host and --universal builds).
SPM_RESOURCE_BUNDLE="$(dirname "${BINARY_PATH}")/TokmeterBar_TokmeterBar.bundle"
if [[ -d "${SPM_RESOURCE_BUNDLE}" ]]; then
    cp -R "${SPM_RESOURCE_BUNDLE}" "${RESOURCES_DIR}/"
    echo "==> Bundled TokmeterBar_TokmeterBar.bundle"
fi

# Bundle code-only web assets. Never ship public/data.json from this machine.
(cd ../web && TOKMETER_APP_BUILD=1 bunx vite build --outDir dist/dashboard --emptyOutDir)
mkdir -p "${RESOURCES_DIR}/Dashboard"
cp ../web/dist/dashboard/index.html "${RESOURCES_DIR}/Dashboard/"
cp -R ../web/dist/dashboard/assets "${RESOURCES_DIR}/Dashboard/"
cp ../web/scripts/dashboard-server.mjs "${RESOURCES_DIR}/Dashboard/"

# License notices and matching source travel with the signed app.
python3 ../../scripts/prepare-license-materials.py macos --destination "${RESOURCES_DIR}/Licenses"
cp ../web/dist/dashboard/THIRD_PARTY_NOTICES.txt "${RESOURCES_DIR}/Licenses/WebThirdPartyNotices.txt"
cp THIRD_PARTY_NOTICES.md "${RESOURCES_DIR}/Licenses/AgentLogos.md"

# ─── 4b. Copy the app icon so Finder/Dock don't show a grey placeholder ──
# AppIcon.icns is produced by ./generate-icon.sh and committed to the repo.
# If it's missing, fall back to generating it on the fly.
if [[ ! -f "AppIcon.icns" ]]; then
    if [[ -x "./generate-icon.sh" ]]; then
        echo "==> AppIcon.icns missing; running generate-icon.sh"
        ./generate-icon.sh
    else
        echo "WARNING: AppIcon.icns missing and generate-icon.sh not executable"
    fi
fi
if [[ -f "AppIcon.icns" ]]; then
    cp "AppIcon.icns" "${RESOURCES_DIR}/AppIcon.icns"
    echo "==> Bundled AppIcon.icns"
fi

# ─── 5. Resolve public Sparkle key from private key (if available) ──────
PRIV_KEY_PATH="${SPARKLE_PRIVATE_KEY_PATH:-./sparkle_ed25519_priv}"
if [[ -z "${SUPUBLIC_KEY}" && -f "${PRIV_KEY_PATH}.pub" ]]; then
    SUPUBLIC_KEY=$(cat "${PRIV_KEY_PATH}.pub")
fi
# Strip all surrounding whitespace/newlines: a .pub file that is just a
# trailing newline would otherwise pass the non-empty guard below and emit a
# blank <string> for SUPublicEDKey — a key that can never validate an update.
SUPUBLIC_KEY="$(printf '%s' "${SUPUBLIC_KEY}" | tr -d '[:space:]')"

# For any distributable build, refuse to proceed without the public key.
# A bundle missing SUPublicEDKey can never validate a Sparkle update — it
# ships un-updateable and strands every user on that build (this exact hole
# shipped build 21). Dev builds may skip it; signed/release must not.
if [[ "${MODE}" == "signed" || "${MODE}" == "release" ]] && [[ -z "${SUPUBLIC_KEY}" ]]; then
    echo "ERROR: SUPUBLIC_KEY is empty in ${MODE} mode — refusing to build an"
    echo "       un-updateable app with no SUPublicEDKey in Info.plist."
    echo "       Fix: source packages/macos-bar/.env (or export SUPUBLIC_KEY),"
    echo "       or place the public key at ${PRIV_KEY_PATH}.pub."
    exit 4
fi

# A Sparkle EdDSA public key is 44 base64 chars (32 bytes) ending in '='.
# A value that survives the emptiness check but is malformed (truncated env,
# partial paste) would also ship un-updateable — fail loud in signed/release.
if [[ "${MODE}" == "signed" || "${MODE}" == "release" ]] && \
   [[ ! "${SUPUBLIC_KEY}" =~ ^[A-Za-z0-9+/]{43}=$ ]]; then
    echo "ERROR: SUPUBLIC_KEY does not look like a 44-char base64 Ed25519 key:"
    echo "       '${SUPUBLIC_KEY}'"
    echo "       Refusing to embed a malformed SUPublicEDKey. Check .env."
    exit 4
fi

# ─── 6. Write Info.plist ────────────────────────────────────────────────
cat > "${CONTENTS}/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>CFBundleExecutable</key>
    <string>${APP_NAME}</string>
    <key>CFBundleIdentifier</key>
    <string>com.sriinnu.tokmeterbar</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>${APP_NAME}</string>
    <key>CFBundleDisplayName</key>
    <string>Tokmeter</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon</string>
    <key>CFBundleIconName</key>
    <string>AppIcon</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${SHORT_VERSION}</string>
    <key>CFBundleVersion</key>
    <string>${BUILD_VERSION}</string>
    <key>LSMinimumSystemVersion</key>
    <string>14.0</string>
    <key>LSUIElement</key>
    <true/>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSPrincipalClass</key>
    <string>NSApplication</string>
    <key>NSHumanReadableCopyright</key>
    <string>© 2026 sriinnu. All rights reserved.</string>
    <key>NSLocationWhenInUseUsageDescription</key>
    <string>Tokmeter uses your approximate location once to compute local sunrise and sunset times for Surya and Soma themes. Coordinates stay in memory only.</string>
PLIST

# Sparkle auto-update config is written ONLY when a public key is embedded.
# Without SUPublicEDKey, Sparkle can validate no signature, so pointing the app
# at the live appcast (SUFeedURL + SUEnableAutomaticChecks) only produces an
# endless "improperly signed and could not be validated" nag and a bricked
# updater. A keyless build (dev without a key) must therefore ship with no
# auto-update config at all — it simply never checks. The signed/release guards
# above guarantee a distributable build always reaches this branch with a key.
#
# --unsigned is the exception: CI's build job holds no secrets, so it writes
# the config without SUPublicEDKey and sign-app.sh embeds the key in the
# privileged job — refusing to sign if it is still missing afterwards.
#
# Hardening (Sparkle 2.9+; pinned 2.10.0 in Package.resolved):
#   SUVerifyUpdateBeforeExtraction  check the archive's EdDSA signature
#                                   before unpacking any of it
#   SURequireSignedFeed             reject an appcast whose trailing
#                                   sparkle-signatures block does not verify
#                                   (Sparkle refuses it without the key above)
# Every appcast.xml change must therefore be re-signed: release-macos.yml
# and --release below do it with sign_update.
if [[ -n "${SUPUBLIC_KEY}" || "${MODE}" == "unsigned" ]]; then
    cat >> "${CONTENTS}/Info.plist" <<PLIST
    <!-- Sparkle: where to fetch the appcast and how to verify updates -->
    <key>SUFeedURL</key>
    <string>${SUFEED_URL}</string>
    <key>SUEnableAutomaticChecks</key>
    <true/>
    <key>SUScheduledCheckInterval</key>
    <integer>86400</integer>
    <key>SUVerifyUpdateBeforeExtraction</key>
    <true/>
    <key>SURequireSignedFeed</key>
    <true/>
PLIST
    if [[ -n "${SUPUBLIC_KEY}" ]]; then
        cat >> "${CONTENTS}/Info.plist" <<PLIST
    <key>SUPublicEDKey</key>
    <string>${SUPUBLIC_KEY}</string>
PLIST
    fi
else
    echo "==> No SUPUBLIC_KEY: omitting Sparkle auto-update config (build will not self-update)"
fi

cat >> "${CONTENTS}/Info.plist" <<'PLIST'
</dict>
</plist>
PLIST

# Remove packaging metadata before any signature/notarization evidence is
# collected. The distributed bundle must be byte-for-byte the state we verify.
xattr -cr "${APP_DIR}" 2>/dev/null || true
find "${APP_DIR}" -name '._*' -delete 2>/dev/null || true

# ─── 7. Sign (sign-app.sh) ──────────────────────────────────────────────
case "${MODE}" in
    unsigned)
        echo "==> Not signing (--unsigned): sign-app.sh signs this bundle later"
        ;;
    dev)
        ./sign-app.sh --adhoc "${APP_DIR}"
        ;;
    signed|release)
        SUPUBLIC_KEY="${SUPUBLIC_KEY}" SUFEED_URL="${SUFEED_URL}" \
            ENTITLEMENTS="${ENTITLEMENTS}" ./sign-app.sh "${APP_DIR}"
        ;;
esac

echo "==> Built ${APP_DIR} ($(du -sh "${APP_DIR}" | cut -f1))"

# ─── 8. Notarize + staple (release only) ────────────────────────────────
if [[ "${MODE}" == "release" ]]; then
    # Supports two auth methods:
    #   a) API Key file: TOKMETER_API_KEY_FILE (or auto-detected) + KEY_ID + ISSUER_ID (preferred)
    #   b) Apple ID: APPLE_ID + APPLE_APP_PASSWORD + APPLE_TEAM_ID (legacy)
    # Notarization defaults come from the environment only — no account key IDs,
    # issuer UUIDs, or personal key paths are baked into this tracked file.
    # Set these (or the APP_STORE_CONNECT_* vars, or the APPLE_ID trio) in
    # packages/macos-bar/.env. See .env.example.
    TOKMETER_DEFAULT_KEY="${TOKMETER_DEFAULT_KEY:-}"
    TOKMETER_DEFAULT_KEY_ID="${TOKMETER_DEFAULT_KEY_ID:-}"
    TOKMETER_DEFAULT_ISSUER="${TOKMETER_DEFAULT_ISSUER:-}"

    USE_API_KEY=0
    USE_KEY_FILE=0
    if [[ -n "${APP_STORE_CONNECT_API_KEY_P8:-}" && -n "${APP_STORE_CONNECT_KEY_ID:-}" && -n "${APP_STORE_CONNECT_ISSUER_ID:-}" ]]; then
        USE_API_KEY=1
    elif [[ -f "${TOKMETER_API_KEY_FILE:-${TOKMETER_DEFAULT_KEY}}" ]]; then
        # Auto-detect the tokmeter key file — no env vars needed for local release builds
        TOKMETER_API_KEY_FILE="${TOKMETER_API_KEY_FILE:-${TOKMETER_DEFAULT_KEY}}"
        APP_STORE_CONNECT_KEY_ID="${APP_STORE_CONNECT_KEY_ID:-${TOKMETER_DEFAULT_KEY_ID}}"
        APP_STORE_CONNECT_ISSUER_ID="${APP_STORE_CONNECT_ISSUER_ID:-${TOKMETER_DEFAULT_ISSUER}}"
        USE_KEY_FILE=1
    elif [[ -z "${APPLE_ID:-}" || -z "${APPLE_TEAM_ID:-}" || -z "${APPLE_APP_PASSWORD:-}" ]]; then
        echo "ERROR: --release requires notarization credentials."
        echo "       Option A (preferred): APP_STORE_CONNECT_API_KEY_P8 + KEY_ID + ISSUER_ID"
        echo "       Option A2 (local): set TOKMETER_DEFAULT_KEY[_ID]/_ISSUER (or TOKMETER_API_KEY_FILE)"
        echo "       Option B: APPLE_ID + APPLE_TEAM_ID + APPLE_APP_PASSWORD"
        exit 4
    fi
    if [[ -z "${RELEASE_DOWNLOAD_URL:-}" ]]; then
        echo "ERROR: --release requires RELEASE_DOWNLOAD_URL env var"
        echo "       This is the public URL where the .zip will be hosted."
        echo "       Use {VERSION} as a placeholder for the semver — it gets"
        echo "       substituted with \$SHORT_VERSION so the URL never drifts."
        echo "       Example: https://github.com/owner/repo/releases/download/v{VERSION}/${APP_NAME}-{VERSION}.zip"
        exit 4
    fi
    # Substitute {VERSION} → $SHORT_VERSION so the URL tracks the build automatically.
    # Without this, .env hardcodes a version literal and quietly drifts every release.
    RELEASE_DOWNLOAD_URL="${RELEASE_DOWNLOAD_URL//\{VERSION\}/${SHORT_VERSION}}"
    # Sanity check: URL must contain $SHORT_VERSION literally now. If user hardcoded
    # an old version and forgot to use the placeholder, fail loudly BEFORE notarizing.
    if [[ "${RELEASE_DOWNLOAD_URL}" != *"${SHORT_VERSION}"* ]]; then
        echo "ERROR: RELEASE_DOWNLOAD_URL does not contain SHORT_VERSION=${SHORT_VERSION}"
        echo "       URL: ${RELEASE_DOWNLOAD_URL}"
        echo "       Either use {VERSION} placeholder in .env or update the URL."
        echo "       Bailing now — submitting to Apple notary with a wrong-version"
        echo "       URL would publish an appcast item that points nowhere."
        exit 4
    fi
    if [[ ! -f "${PRIV_KEY_PATH}" ]]; then
        echo "ERROR: --release requires a Sparkle private key at ${PRIV_KEY_PATH}"
        echo "       Generate one: ./generate-sparkle-keys.sh"
        echo "       Without it, your appcast can't be signed and existing"
        echo "       users will refuse the update."
        exit 4
    fi

    ZIP_PATH="${APP_NAME}-${SHORT_VERSION}.zip"
    echo "==> Creating notarization zip: ${ZIP_PATH}"
    rm -f "${ZIP_PATH}"
    /usr/bin/ditto --norsrc -c -k --keepParent "${APP_DIR}" "${ZIP_PATH}"

    echo "==> Submitting to Apple notary service (this can take 5-30 minutes)"
    NOTARY_FAILED=0

    if [[ "${USE_KEY_FILE}" == "1" ]]; then
        # API Key auth using key file path directly (local release build)
        echo "==> Notarizing with configured API key file"
        xcrun notarytool submit "${ZIP_PATH}" \
            --key "${TOKMETER_API_KEY_FILE}" \
            --key-id "${APP_STORE_CONNECT_KEY_ID}" \
            --issuer "${APP_STORE_CONNECT_ISSUER_ID}" \
            --wait || NOTARY_FAILED=1
    elif [[ "${USE_API_KEY}" == "1" ]]; then
        # API Key auth via env var (CI)
        API_KEY_FILE=$(mktemp "${TMPDIR:-/tmp}/tokmeter-api-key.XXXXXX")
        API_KEY_CONTENT="${APP_STORE_CONNECT_API_KEY_P8//\\n/$'\n'}"
        printf '%s' "${API_KEY_CONTENT}" > "${API_KEY_FILE}"
        unset API_KEY_CONTENT
        chmod 600 "${API_KEY_FILE}"
        cleanup_api_key() { rm -f -- "${API_KEY_FILE}"; }
        trap cleanup_api_key EXIT

        xcrun notarytool submit "${ZIP_PATH}" \
            --key "${API_KEY_FILE}" \
            --key-id "${APP_STORE_CONNECT_KEY_ID}" \
            --issuer "${APP_STORE_CONNECT_ISSUER_ID}" \
            --wait || NOTARY_FAILED=1
    else
        # Apple ID + app-specific password auth (legacy)
        xcrun notarytool submit "${ZIP_PATH}" \
            --apple-id "${APPLE_ID}" \
            --team-id "${APPLE_TEAM_ID}" \
            --password "${APPLE_APP_PASSWORD}" \
            --wait || NOTARY_FAILED=1
    fi

    if [[ "${NOTARY_FAILED}" == "1" ]]; then
        echo "ERROR: notarytool submit failed"
        exit 5
    fi

    echo "==> Stapling notarization ticket to ${APP_DIR}"
    xcrun stapler staple "${APP_DIR}"
    xcrun stapler validate "${APP_DIR}"

    # Re-zip the stapled .app for distribution
    rm -f "${ZIP_PATH}"
    /usr/bin/ditto --norsrc -c -k --keepParent "${APP_DIR}" "${ZIP_PATH}"
    ZIP_SIZE=$(stat -f%z "${ZIP_PATH}")

    echo "==> Stapled & zipped: ${ZIP_PATH} (${ZIP_SIZE} bytes)"

    # ─── 9. Sign the update with Sparkle's sign_update ──────────────
    # Find the sign_update tool — search both locations Sparkle has used.
    SIGN_TOOL=""
    for candidate in \
        ".build/artifacts/sparkle/Sparkle/bin/sign_update" \
        ".build/checkouts/Sparkle/bin/sign_update"; do
        if [[ -x "${candidate}" ]]; then
            SIGN_TOOL="${candidate}"
            break
        fi
    done
    if [[ -z "${SIGN_TOOL}" ]]; then
        SIGN_TOOL=$(find .build -name "sign_update" -type f -perm +111 2>/dev/null | head -1)
    fi
    if [[ -z "${SIGN_TOOL}" || ! -x "${SIGN_TOOL}" ]]; then
        echo "ERROR: Sparkle sign_update tool not found in .build/"
        echo "       Run 'swift build' first to fetch the SPM artifact."
        exit 6
    fi

    ED_SIG=$("${SIGN_TOOL}" -f "${PRIV_KEY_PATH}" "${ZIP_PATH}")
    echo "==> Sparkle signature: ${ED_SIG}"

    # Append a new <item> to appcast.xml.
    # Pass values via environment variables — NOT shell interpolation into a
    # heredoc — so quotes, backslashes, and Python triple-quote sequences in
    # any variable can never break the Python parser. The Python script reads
    # everything from os.environ and uses xml.etree to mutate the appcast,
    # which is whitespace-tolerant (the regex approach was fragile).
    PUB_DATE=$(date -u +"%a, %d %b %Y %H:%M:%S +0000")
    export DRISHTI_APP_NAME="${APP_NAME}"
    export DRISHTI_SHORT_VERSION="${SHORT_VERSION}"
    export DRISHTI_BUILD_VERSION="${BUILD_VERSION}"
    export DRISHTI_PUB_DATE="${PUB_DATE}"
    export DRISHTI_DOWNLOAD_URL="${RELEASE_DOWNLOAD_URL}"
    export DRISHTI_ZIP_SIZE="${ZIP_SIZE}"
    export DRISHTI_ED_SIG="${ED_SIG}"

    python3 - <<'PY'
import os
import sys
import xml.etree.ElementTree as ET

# Sparkle uses an XML namespace; register it so the writer keeps the prefix.
SPARKLE_NS = "http://www.andymatuschak.org/xml-namespaces/sparkle"
ET.register_namespace("sparkle", SPARKLE_NS)
ET.register_namespace("dc", "http://purl.org/dc/elements/1.1/")

appcast_path = "appcast.xml"
tree = ET.parse(appcast_path)
root = tree.getroot()
channel = root.find("channel")
if channel is None:
    print("ERROR: appcast.xml has no <channel> element", file=sys.stderr)
    sys.exit(1)

# Build the new <item>
item = ET.Element("item")
ET.SubElement(item, "title").text = (
    f"{os.environ['DRISHTI_APP_NAME']} {os.environ['DRISHTI_SHORT_VERSION']}"
)
ET.SubElement(item, "pubDate").text = os.environ["DRISHTI_PUB_DATE"]
ET.SubElement(item, f"{{{SPARKLE_NS}}}version").text = os.environ["DRISHTI_BUILD_VERSION"]
ET.SubElement(item, f"{{{SPARKLE_NS}}}shortVersionString").text = os.environ[
    "DRISHTI_SHORT_VERSION"
]
ET.SubElement(item, f"{{{SPARKLE_NS}}}minimumSystemVersion").text = "14.0"
desc = ET.SubElement(item, "description")
desc.text = "<p>See release notes on GitHub.</p>"

# Parse the sign_update output: "sparkle:edSignature=\"...\" length=\"...\""
# Sparkle's tool prints the attribute pair already formatted; we extract the
# signature value and reuse the length we computed locally.
import re

ed_sig = os.environ["DRISHTI_ED_SIG"]
match = re.search(r'sparkle:edSignature="([^"]+)"', ed_sig)
if not match:
    print(f"ERROR: could not extract sparkle:edSignature from: {ed_sig!r}", file=sys.stderr)
    sys.exit(1)
sig_value = match.group(1)

enclosure = ET.SubElement(item, "enclosure")
enclosure.set("url", os.environ["DRISHTI_DOWNLOAD_URL"])
enclosure.set("length", os.environ["DRISHTI_ZIP_SIZE"])
enclosure.set("type", "application/octet-stream")
enclosure.set(f"{{{SPARKLE_NS}}}edSignature", sig_value)

# Insert as the first <item> child of <channel> so newest is on top.
existing_items = list(channel.findall("item"))
insert_at = list(channel).index(existing_items[0]) if existing_items else len(list(channel))
channel.insert(insert_at, item)

# Pretty-print and write back. ET.indent is Python 3.9+.
ET.indent(tree, space="    ")
tree.write(appcast_path, encoding="utf-8", xml_declaration=True)
print("==> appcast.xml updated with new <item>")
PY

    # Builds carry SURequireSignedFeed, so an edited feed must be re-signed or
    # every such install rejects it. sign_update strips the old trailing
    # sparkle-signatures block and appends a fresh one over the new bytes.
    # --disable-signing-warning: without it sign_update re-serialises the
    # whole document (every <enclosure/> rewritten) just to add a comment.
    "${SIGN_TOOL}" -f "${PRIV_KEY_PATH}" --disable-signing-warning appcast.xml
    echo "==> appcast.xml feed signature updated"
fi

# ─── 10. Install to /Applications + relaunch ────────────────────────────
if [[ "${INSTALL}" == "1" ]]; then
    echo "==> Installing to /Applications"

    # Stop any running instance so we can replace the .app cleanly.
    if pgrep -x "${APP_NAME}" > /dev/null; then
        echo "    Stopping running ${APP_NAME}"
        osascript -e "tell application \"${APP_NAME}\" to quit" 2>/dev/null || \
            killall "${APP_NAME}" 2>/dev/null || true
        # Give it a moment to clean up
        sleep 0.5
    fi

    rm -rf "/Applications/${APP_BUNDLE}"
    cp -R "${APP_DIR}" "/Applications/${APP_BUNDLE}"

    # Remove the build-dir copy once it's installed — otherwise Spotlight and
    # Launchpad index BOTH it and the /Applications copy, so the user sees two
    # "TokmeterBar" apps. The distributable .zip (release mode) is kept; only
    # the loose .app is redundant after install. Skipped for --no-install so CI
    # still has the artifact to upload.
    rm -rf "${APP_DIR}"
    rmdir "${BUILD_DIR}" 2>/dev/null || true

    # Launch it. Use `open` so it's a fresh launch via LaunchServices,
    # which Sparkle's installer logic relies on.
    echo "    Launching /Applications/${APP_BUNDLE}"
    open "/Applications/${APP_BUNDLE}"
fi

# Older builds left the bundle at ./TokmeterBar.app, where Spotlight
# indexes it. It's this script's own output, but say so rather than delete it.
if [[ -d "${APP_BUNDLE}" ]]; then
    echo ""
    echo "Note: an old build sits at $(pwd)/${APP_BUNDLE}, where Spotlight lists it"
    echo "      as another ${APP_NAME}. Builds now go to ${BUILD_DIR}/. Remove it with:"
    echo "      rm -rf '$(pwd)/${APP_BUNDLE}'"
fi

echo ""
echo "Done."
case "${MODE}" in
    unsigned)
        echo "Status: UNSIGNED ./${APP_DIR}, an input for sign-app.sh; not runnable or distributable."
        ;;
    dev)
        if [[ "${INSTALL}" == "1" ]]; then
            echo "Status: installed to /Applications/${APP_BUNDLE} and launched."
        else
            echo "Status: built ./${APP_DIR} (ad-hoc signed). Pass --install to deposit to /Applications."
        fi
        ;;
    signed)
        if [[ "${INSTALL}" == "1" ]]; then
            echo "Status: signed + installed to /Applications/${APP_BUNDLE} (also Gatekeeper-friendly for AirDrop)."
        else
            echo "Status: signed .app at ./${APP_DIR} (Gatekeeper-friendly for AirDrop). Pass --install to install."
        fi
        ;;
    release)
        if [[ "${INSTALL}" == "1" ]]; then
            echo "Status: notarized + stapled + installed to /Applications/${APP_BUNDLE}. Upload ${APP_NAME}-${SHORT_VERSION}.zip + appcast.xml."
        else
            echo "Status: notarized + stapled. Upload ${APP_NAME}-${SHORT_VERSION}.zip + appcast.xml."
        fi
        ;;
esac
