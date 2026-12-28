// electron-builder afterPack hook — mac only.
//
// Since the 2026-12-27 轻学 Qingxue rebrand, mac.icon is build/icon.icns —
// the original open-book + star artwork generated from build/icon-flat.svg
// by scripts/make-icons.mjs (16→1024 PNG entries, no Xcode/iconutil needed;
// the upstream Icon Composer document and its spiral mark were removed).
// This hook re-applies the committed full-res icns to the bundle AFTER
// packaging and BEFORE signing, so a builder-converted or capped variant
// can never replace the icon that ships.
//
// Windows/Linux builds return immediately (their icons are static files:
// build/icon.ico / build/icon.png).
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function afterPack(context) {
	if (context.electronPlatformName !== "darwin") return;
	const appBundle = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
	const target = path.join(appBundle, "Contents", "Resources", "icon.icns");
	const source = path.join(context.packager.info.projectDir, "build", "icon.icns");
	fs.copyFileSync(source, target);
	console.log(`[after-pack] pre-Tahoe fallback icns (full-res) → ${target}`);
};
