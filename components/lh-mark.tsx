/**
 * 轻学 Qingxue brand mark — the open book + guiding star from the desktop
 * icon set (build/icon-flat.svg), redrawn as compact JSX so it rides along
 * with the components (no network fetch, recolorable, crisp at any size).
 * Replaces the upstream LearnHarness spiral in the sidebar band. The page
 * shapes follow the strong line ink (white in dark, the foreground in
 * light); the star keeps the brand gold. 64×64 viewBox, no padding: sizing
 * is the consumer's job (the sidebar uses size-6).
 */
export function LhMark({ className = "" }: { className?: string }) {
	return (
		<svg viewBox="0 0 64 64" className={className} aria-hidden="true">
			{/* Left page */}
			<path
				d="M8,29 C14,25 22,25.5 32,31 L32,55 C22,50.5 14,50 8,54 Z"
				style={{ fill: "var(--lh-line-strong)" }}
			/>
			{/* Right page — lighter, so the fold reads at 24px */}
			<path
				d="M56,29 C50,25 42,25.5 32,31 L32,55 C42,50.5 50,50 56,54 Z"
				style={{ fill: "var(--lh-line-strong)", fillOpacity: 0.72 }}
			/>
			{/* Spine fold */}
			<path
				d="M31.2,31.2 h1.6 v23.6 h-1.6 z"
				style={{ fill: "var(--lh-line-strong)", fillOpacity: 0.35 }}
			/>
			{/* Guiding star (brand gold) */}
			<path d="M48,7 L50.4,13.6 L57,16 L50.4,18.4 L48,25 L45.6,18.4 L39,16 L45.6,13.6 Z" fill="#f5b301" />
			{/* Companion light dot */}
			<circle cx="14" cy="16" r="1.8" fill="#fbbf24" />
		</svg>
	);
}
