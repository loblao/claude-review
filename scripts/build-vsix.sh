#!/usr/bin/env bash
# Builds dist/<name>-<version>.vsix with plain zip, without downloading vsce.
# A VSIX is a zip with [Content_Types].xml, extension.vsixmanifest and the
# extension files under extension/. `npx @vscode/vsce package` builds an
# equivalent package and is what to use for publishing to a marketplace.
set -euo pipefail
cd "$(dirname "$0")/.."

field() { node -p "require('./package.json').$1"; }
NAME=$(field name)
VERSION=$(field version)
PUBLISHER=$(field publisher)
DISPLAY_NAME=$(field displayName)
DESCRIPTION=$(field description)
ENGINE=$(field engines.vscode)

mkdir -p dist
OUT="dist/${NAME}-${VERSION}.vsix"
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/extension"
cp -r package.json src media README.md CHANGELOG.md "$STAGE/extension/"
cp LICENSE "$STAGE/extension/LICENSE.txt"

cat > "$STAGE/[Content_Types].xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".svg" ContentType="image/svg+xml"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".txt" ContentType="text/plain"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>
XML

cat > "$STAGE/extension.vsixmanifest" <<XML
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${NAME}" Version="${VERSION}" Publisher="${PUBLISHER}"/>
    <DisplayName>${DISPLAY_NAME}</DisplayName>
    <Description xml:space="preserve">${DESCRIPTION}</Description>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${ENGINE}"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace"/>
    </Properties>
    <License>extension/LICENSE.txt</License>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true"/>
  </Assets>
</PackageManifest>
XML

rm -f "$OUT"
(cd "$STAGE" && zip -qr -X "$OLDPWD/$OUT" '[Content_Types].xml' extension.vsixmanifest extension)
echo "$OUT"
