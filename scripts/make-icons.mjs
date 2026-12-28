// Regenerate the 轻学 Qingxue app icon set from the original flat design
// source (build/icon-flat.svg — an indigo squircle carrying the open book +
// guiding star, shared conceptually with the Android launcher icon).
//
//   build/icon.ico        — Windows (16/24/32/48/64/128/256 PNG entries)
//   build/icon.png        — Linux (512×512; AppImage/deb/desktop entry)
//   build/icon.icns       — macOS (16→1024 PNG entries; electron-builder
//                           copies it and after-pack.cjs keeps the full-res one)
//   app/icon.svg          — favicon / app icon served by Next.js
//   docs/assets/qingxue-icon.png — README / docs brand image (512×512)
//
// Renders each size DIRECTLY from the SVG (resvg) — sharper squircle
// edges than downsampling a raster. Committed outputs; rerun only when
// the design changes: `node scripts/make-icons.mjs`.
//
// The previous upstream LearnHarness spiral artwork (build/icon.icon,
// build/icon.icns from the Icon Composer document) was removed with the
// 2026-12-27 rebrand; nothing here is derived from it.
import { Resvg } from "@resvg/resvg-js";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const svg = readFileSync(path.join(root, "build", "icon-flat.svg"), "utf8");

const cache = new Map();
const render = (size) => {
	if (!cache.has(size)) cache.set(size, new Resvg(svg, { fitTo: { mode: "width", value: size } }).render(size, size).asPng());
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

// ---- app/icon.svg: Next.js favicon + docs icon --------------------------
writeFileSync(path.join(root, "app", "icon.svg"), svg);
writeFileSync(path.join(root, "docs", "assets", "qingxue-icon.png"), png512);
console.log("app/icon.svg + docs/assets/qingxue-icon.png updated");
