// Regenerate the LearnHarness 非官方二创版 app icon set.
//
// The artwork is the upstream LearnHarness mark — the black rounded square
// with the white/gray spiral (build/icon-flat.svg, restored from upstream) —
// with an amber "非官方" badge overlaid in the bottom-right corner. Nothing
// here is the retired open-book + star design.
//
//   build/icon.ico        — Windows (16/24/32/48/64/128/256 PNG entries)
//   build/icon.png        — Linux (512×512; AppImage/deb/desktop entry)
//   build/icon.icns       — macOS (16→1024 PNG entries; electron-builder
//                           copies it and after-pack.cjs keeps the full-res one)
//   build/icon-badge.svg  — transparent 1024×1024 badge overlay (vector) that
//                           can be layered over build/icon-flat.svg
//   build/icon-badge.png  — the same overlay rendered at 1024×1024
//   app/icon.svg          — favicon / app icon served by Next.js (upstream
//                           icon + the badge overlay embedded as a data URI)
//
// Badge: amber capsule (#FBBF24 → #F59E0B → #EA8A0A) with dark bold
// "非官方" (Microsoft YaHei Bold, #111827), bottom-right, ~44% × 18% of the
// icon. Small sizes use dedicated simplifications so the tag never turns to
// mush: 128+ show the full "非官方", 48/64 show "非", 24/32 show "!", and 16
// keeps the plain amber tag. These are chosen per rendered size — each PNG
// is rendered DIRECTLY from vector at its target size (no downsampling).
//
// Fonts: Microsoft YaHei Bold (C:/Windows/Fonts/msyhbd.ttc), SimHei
// (C:/Windows/Fonts/simhei.ttf) as fallback, then common macOS/Linux CJK
// fonts. Set LH_BADGE_FONT to point at another bold CJK font. The committed
// outputs are self-contained; regenerating only needs this script's fonts.
//
// Rerun only when the design changes: `node scripts/make-icons.mjs`.
import { Resvg } from "@resvg/resvg-js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Upstream LearnHarness mark (1024×1024: black squircle + white/gray spiral).
const baseSvg = readFileSync(path.join(root, "build", "icon-flat.svg"), "utf8");
const baseInner = baseSvg.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");

// ---- badge design (all coordinates in the 1024×1024 icon space) ---------
// margin is the gap to the two nearest edges; width/height are the capsule
// size; fontSize is the bold text size. `style` names are picked per target
// pixel size by badgeStyle().
const BADGES = {
	full: { text: "非官方", width: 450, height: 186, margin: 36, fontSize: 116, letterSpacing: 2, stroke: 7, shadow: true },
	short: { text: "非", width: 280, height: 196, margin: 36, fontSize: 150, letterSpacing: 0, stroke: 8, shadow: true },
	warning: { text: "!", width: 300, height: 240, margin: 24, fontSize: 240, letterSpacing: 0, stroke: 10, shadow: false },
	tag: { text: "", width: 390, height: 240, margin: 20, fontSize: 0, letterSpacing: 0, stroke: 11, shadow: false },
};

/** Badge variant for a rendered pixel size. */
const badgeStyle = (size) => (size >= 128 ? "full" : size >= 48 ? "short" : size >= 24 ? "warning" : "tag");

/** Self-contained badge overlay markup (no outer <svg>), in 1024 space. */
function badgeMarkup(style) {
	const b = BADGES[style];
	const x = 1024 - b.margin - b.width;
	const y = 1024 - b.margin - b.height;
	const radius = b.height / 2;
	const cx = x + b.width / 2;
	const cy = y + b.height / 2;
	const highlight = b.shadow
		? `\n    <rect x="${(x + b.height * 0.14).toFixed(2)}" y="${(y + b.height * 0.09).toFixed(2)}" width="${(b.width - b.height * 0.28).toFixed(2)}" height="${(b.height * 0.16).toFixed(2)}" rx="${(b.height * 0.08).toFixed(2)}" fill="#FFFFFF" fill-opacity="0.22"/>`
		: "";
	const shadowFilter = b.shadow
		? `\n    <filter id="lh-badge-shadow" x="-20%" y="-30%" width="140%" height="180%">\n      <feDropShadow dx="0" dy="8" stdDeviation="9" flood-color="#000000" flood-opacity="0.38"/>\n    </filter>`
		: "";
	const label = b.text
		? `\n  <text x="${cx}" y="${(cy + b.fontSize * 0.36).toFixed(2)}" text-anchor="middle" font-family="'Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans SC', 'SimHei', sans-serif" font-weight="700" font-size="${b.fontSize}"${b.letterSpacing ? ` letter-spacing="${b.letterSpacing}"` : ""} fill="#111827">${b.text}</text>`
		: "";
	return `<defs>
    <linearGradient id="lh-badge-amber" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#FBBF24"/>
      <stop offset="0.5" stop-color="#F59E0B"/>
      <stop offset="1" stop-color="#EA8A0A"/>
    </linearGradient>${shadowFilter}
  </defs>
  <g${b.shadow ? ' filter="url(#lh-badge-shadow)"' : ""}>
    <rect x="${x}" y="${y}" width="${b.width}" height="${b.height}" rx="${radius}" fill="url(#lh-badge-amber)" stroke="#111827" stroke-width="${b.stroke}"/>${highlight}
  </g>${label}`;
}

// ---- fonts for the badge text ------------------------------------------
const FONT_CANDIDATES = [
	process.env.LH_BADGE_FONT,
	"C:/Windows/Fonts/msyhbd.ttc",
	"C:/Windows/Fonts/simhei.ttf",
	"/System/Library/Fonts/PingFang.ttc",
	"/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
	"/usr/share/fonts/noto-cjk/NotoSansCJK-Bold.ttc",
	"/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
].filter(Boolean);
const fontFiles = [...new Set(FONT_CANDIDATES.filter((file) => existsSync(file)))];
if (!fontFiles.length) {
	console.warn("[make-icons] No bundled CJK font found — falling back to system fonts for the badge text.");
}
const font = fontFiles.length
	? { loadSystemFonts: false, fontFiles, defaultFontFamily: "Microsoft YaHei" }
	: { loadSystemFonts: true, defaultFontFamily: "sans-serif" };

// ---- rendering ----------------------------------------------------------
/** Full icon (upstream mark + the badge variant appropriate for `size`). */
function iconSvg(size) {
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 1024 1024">${baseInner}${badgeMarkup(badgeStyle(size))}</svg>`;
}

const cache = new Map();
const render = (size) => {
	if (!cache.has(size)) {
		const png = new Resvg(iconSvg(size), { fitTo: { mode: "width", value: size }, font }).render().asPng();
		cache.set(size, png);
	}
	return cache.get(size);
};

// ---- build/icon.ico: ICONDIR + PNG entries ------------------------------
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const pngs = ICO_SIZES.map(render);
// Header (6) + one 16-byte directory entry per image, then the PNGs.
const header = Buffer.alloc(6 + ICO_SIZES.length * 16);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(ICO_SIZES.length, 4);
let offset = header.length;
ICO_SIZES.forEach((size, i) => {
	const e = 6 + i * 16;
	header.writeUInt8(size === 256 ? 0 : size, e); // 0 encodes 256
	header.writeUInt8(size === 256 ? 0 : size, e + 1);
	header.writeUInt8(0, e + 2); // colors
	header.writeUInt8(0, e + 3); // reserved
	header.writeUInt16LE(1, e + 4); // planes
	header.writeUInt16LE(32, e + 6); // bpp
	header.writeUInt32LE(pngs[i].length, e + 8);
	header.writeUInt32LE(offset, e + 12);
	offset += pngs[i].length;
});
const ico = Buffer.concat([header, ...pngs]);
writeFileSync(path.join(root, "build", "icon.ico"), ico);
console.log(`build/icon.ico  ${ICO_SIZES.join("/")} — ${(ico.length / 1024).toFixed(1)} KB`);

// ---- build/icon.png: the Linux icon -------------------------------------
const png512 = render(512);
writeFileSync(path.join(root, "build", "icon.png"), png512);
console.log(`build/icon.png  512×512 — ${(png512.length / 1024).toFixed(1)} KB`);

// ---- build/icon.icns: Apple icon container with PNG payloads ------------
// Chunk types carry a fixed pixel size; ic11–ic14 are the @2x variants.
// Modern macOS (10.7+) reads PNG data for every type below, so no iconutil
// or Xcode is needed to regenerate the icon on Windows/Linux.
const ICNS_ENTRIES = [
	["icp4", 16], ["icp5", 32], ["icp6", 64],
	["ic07", 128], ["ic08", 256], ["ic09", 512], ["ic10", 1024],
	["ic11", 32], ["ic12", 64], ["ic13", 256], ["ic14", 512],
];
const chunks = ICNS_ENTRIES.map(([type, size]) => {
	const data = render(size);
	const chunk = Buffer.alloc(8 + data.length);
	chunk.write(type, 0, 4, "ascii");
	chunk.writeUInt32BE(8 + data.length, 4);
	data.copy(chunk, 8);
	return chunk;
});
const icnsBody = Buffer.concat(chunks);
const icnsHead = Buffer.alloc(8);
icnsHead.write("icns", 0, 4, "ascii");
icnsHead.writeUInt32BE(8 + icnsBody.length, 4);
const icns = Buffer.concat([icnsHead, icnsBody]);
writeFileSync(path.join(root, "build", "icon.icns"), icns);
console.log(`build/icon.icns ${ICNS_ENTRIES.map(([, size]) => size).join("/")} — ${(icns.length / 1024).toFixed(1)} KB`);

// ---- build/icon-badge.svg / .png: transparent badge overlay -------------
// Layer this over build/icon-flat.svg (both are 1024×1024, same origin).
const overlaySvg = `<?xml version="1.0" encoding="UTF-8"?>
<!-- LearnHarness 非官方二创版 — transparent 1024×1024 amber "非官方" badge overlay.
     Layer it over build/icon-flat.svg (same 1024×1024 origin); generated by scripts/make-icons.mjs. -->
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">${badgeMarkup("full")}</svg>\n`;
const overlayPng = new Resvg(overlaySvg, { fitTo: { mode: "width", value: 1024 }, font }).render().asPng();
writeFileSync(path.join(root, "build", "icon-badge.svg"), overlaySvg);
writeFileSync(path.join(root, "build", "icon-badge.png"), overlayPng);
console.log(`build/icon-badge.svg/.png  1024×1024 overlay — ${(overlayPng.length / 1024).toFixed(1)} KB`);

// ---- app/icon.svg: upstream icon + embedded badge overlay ----------------
// The upstream vector (black plate + spiral) is kept as-is; the badge is
// embedded as a PNG data URI so the "非官方" text renders identically even in
// clients without a CJK font. This is also the file Next.js serves as favicon.
const badgeDataUri = `data:image/png;base64,${overlayPng.toString("base64")}`;
const appIconSvg = baseSvg
	.replace(/^(<\?xml[^>]*\?>\s*)/, "$1<!-- LearnHarness 非官方二创版 — upstream LearnHarness mark (build/icon-flat.svg) + amber \"非官方\" badge (build/icon-badge.png), generated by scripts/make-icons.mjs. -->\n")
	.replace(/<\/svg>\s*$/, `    <image x="0" y="0" width="1024" height="1024" xlink:href="${badgeDataUri}"/>\n</svg>\n`);
writeFileSync(path.join(root, "app", "icon.svg"), appIconSvg);
console.log(`app/icon.svg  upstream mark + embedded badge — ${(appIconSvg.length / 1024).toFixed(1)} KB`);
