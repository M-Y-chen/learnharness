import { ReviewCenter } from "@/components/review/review-center";

/**
 * /review — the review centre (SPEC §6.1). The client surface reads the
 * shared ReviewProvider (mounted in AppShell) for state/reminders; the
 * provider's first fetch happens on mount, so no server data is needed here.
 */
export const dynamic = "force-dynamic";

export default function ReviewPage() {
	return <ReviewCenter />;
}
