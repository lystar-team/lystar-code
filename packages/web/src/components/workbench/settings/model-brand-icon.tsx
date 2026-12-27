import { cn } from "../../../lib/utils";
import { modelIconId, providerIconId } from "../model-utils";

export function ModelBrandIcon({
	providerId,
	modelId,
	name,
	small = false,
	plain = false,
}: {
	providerId: string;
	modelId: string;
	name: string;
	small?: boolean;
	plain?: boolean;
}) {
	const iconId = modelIconId(providerId, modelId, name);
	const src = iconId ? `/brand/models/${iconId}.svg` : `/brand/providers/${providerIconId(providerId)}.svg`;
	return (
		<span
			className={cn(
				"inline-flex shrink-0 items-center justify-center rounded-md border border-border bg-background",
				plain ? "size-5 border-0 bg-transparent" : "size-9",
			)}
			aria-hidden="true"
		>
			<span className={cn("bg-foreground", small && !plain ? "size-6" : "size-5")}
				style={{ mask: `url(${src}) center / contain no-repeat` }} />
		</span>
	);
}
