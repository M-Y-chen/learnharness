/**
 * Qingxue account cloud — which `data/graph` files sync (pure).
 *
 * `desktop.graph` carries UTF-8 text snapshots of the knowledge graph
 * (nodes/chains/sessions/coverage ledgers, format/render/layout JSON). Two
 * kinds of files stay strictly local:
 *
 *  - `sources.json`: NotesSource records contain the learner's local absolute
 *    file paths (and path-derived ids); uploading them would leak local paths
 *    and write dead paths on another machine. Lead-approved exclusion.
 *  - atomic-write temp files (`<file>.tmp-<uuid>`), dotfiles, editor backups,
 *    symlinks, binary files and invalid UTF-8 (filtered by the scanner).
 */

export const GRAPH_EXCLUDED_ROOT_FILES: ReadonlySet<string> = new Set(["sources.json"]);
export const GRAPH_MAX_FILE_BYTES = 8 * 1024 * 1024;

const TEMP_SUFFIX = /\.(?:tmp|temp|part|bak|swp|swo|lock)$/i;
const TEMP_MARKER = /\.tmp-[0-9a-f-]+$/i;

/** Validate a sync record id for `desktop.graph`: a POSIX path relative to
 *  data/graph with no traversal, no absolute/drive prefix, no hidden segment,
 *  no temp/backup suffix, and not an excluded file. */
export function isSyncedGraphPath(relPath: unknown): relPath is string {
	if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 512) return false;
	if (relPath.includes("\\") || relPath.includes("\u0000")) return false;
	if (relPath.startsWith("/") || /^[A-Za-z]:/.test(relPath)) return false;
	if (relPath !== relPath.trim() || relPath.endsWith("/")) return false;
	const segments = relPath.split("/");
	if (segments.length === 0) return false;
	for (const segment of segments) {
		if (!segment || segment === "." || segment === "..") return false;
		if (segment.startsWith(".")) return false;
		if (/[\u0000-\u001f\u007f]/.test(segment)) return false;
		if (/[<>:"|?*]/.test(segment)) return false; // Windows-illegal characters
		// Windows device names (CON, NUL, COM1, …) and trailing dots/spaces are
		// never safe cross-device file names.
		if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(segment)) return false;
		if (/[ .]$/.test(segment)) return false;
	}
	const name = segments[segments.length - 1]!;
	if (TEMP_SUFFIX.test(name) || TEMP_MARKER.test(name) || name.endsWith("~")) return false;
	if (segments.length === 1 && GRAPH_EXCLUDED_ROOT_FILES.has(name)) return false;
	return true;
}

/** Names skipped while scanning, before any read. */
export function isScannableGraphFileName(name: string): boolean {
	if (!name || name.startsWith(".")) return false;
	if (TEMP_SUFFIX.test(name) || TEMP_MARKER.test(name) || name.endsWith("~")) return false;
	if (GRAPH_EXCLUDED_ROOT_FILES.has(name)) return false;
	return true;
}

/** Whether bytes are plausible UTF-8 text (no NUL/control-heavy binary). */
export function isTextualGraphContent(content: string): boolean {
	if (content.length > GRAPH_MAX_FILE_BYTES) return false;
	if (content.includes("\u0000")) return false;
	// Count replacement/control characters; allow newlines, tabs, CR, FF.
	let suspicious = 0;
	for (let i = 0; i < content.length; i++) {
		const code = content.charCodeAt(i);
		if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c) suspicious++;
		if (code === 0xfffd) suspicious++;
	}
	return suspicious <= Math.max(2, Math.floor(content.length * 0.001));
}
