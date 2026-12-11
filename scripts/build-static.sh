#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
package_dir="$(mktemp -d)"
trap 'rm -rf "$package_dir"' EXIT
npm pack --silent --ignore-scripts --pack-destination "$package_dir" @supabase/supabase-js@2.120.0
tar -xzf "$package_dir/supabase-supabase-js-2.120.0.tgz" -C "$package_dir" package/dist/umd/supabase.js package/LICENSE
mkdir -p "$root/public/vendor"
cp "$package_dir/package/dist/umd/supabase.js" "$root/public/vendor/supabase.js"
cp "$package_dir/package/LICENSE" "$root/public/vendor/SUPABASE-LICENSE"
