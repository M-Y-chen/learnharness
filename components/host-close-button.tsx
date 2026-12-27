"use client";

import type { ComponentProps } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n/react.tsx";

/** Host-owned dismissal affordance. Placement and close policy belong to
 * the containing surface, not to this control. */
export function HostCloseButton({ className, "aria-label": label, ...props }: Omit<ComponentProps<"button">, "children" | "type">) {
	const t = useT();
	return <Button {...props} type="button" variant="ghost" size="icon-xs" aria-label={label ?? t("Close")}
		className={cn("lh-no-drag", className)}><X aria-hidden="true" /></Button>;
}
