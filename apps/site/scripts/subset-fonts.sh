#!/usr/bin/env bash
# Writes the Latin subsets in src/styles/fonts and the web app's src/fonts. Run it after updating
# allo-font or @fontsource/maple-mono. Needs uv.
set -euo pipefail
cd "$(dirname "$0")/.."

fonttools="fonttools[woff]==4.60.1"
web=../web/src/fonts
allo="$(mktemp --suffix=.woff2)"
trap 'rm -f "$allo"' EXIT

# Same ranges as src/styles/fonts.css and the web app's fonts.css, which add ⌘ and ⋯ to Allo, and the lines of file
# trees and █ (the terminal cursor) to Maple Mono.
unicodes="U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+2000-206F,U+20AC,U+2122,U+2190-2193,U+2212,U+FEFF,U+FFFD"

subset() {
    uvx --from "$fonttools" pyftsubset "$1" --output-file="$2" \
        --unicodes="$unicodes,$3" --layout-features="$4" --name-IDs="*" --flavor=woff2
}

# Allo without its stylistic alternates, and with only the weights in use: the light ones are the web app's
# large numbers. Its optical sizes stay, or headings would grow 12% wider.
allo() {
    uvx --from "$fonttools" fonttools varLib.instancer node_modules/allo-font/fonts/webfonts/AlloVariableFriendly.woff2 \
        "wght=$1" -o "$allo" -q
    subset "$allo" "$2/allo-latin.woff2" U+2318,U+22EF ccmp,locl,mark,mkmk,kern,liga,clig,calt,tnum,case
}

allo 400:700 src/styles/fonts
allo 300:700 "$web"

for weight in 400 500; do
    file="maple-mono-latin-$weight"
    subset "node_modules/@fontsource/maple-mono/files/$file-normal.woff2" "src/styles/fonts/$file.woff2" U+2500,U+2502,U+2514,U+251C,U+2588 "*"
    cp "src/styles/fonts/$file.woff2" "$web/$file.woff2"
done
