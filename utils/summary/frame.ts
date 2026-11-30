import { makeDomainMatcher } from "~/utils/domain-matcher";
import type { WebsiteRuleSettings } from "~/utils/settings/def";
import type { PageContext } from "~/utils/types";

export type SummaryInput = {
	content: string;
	truncated: boolean;
	pageContext: PageContext;
};

export const FRAME_SUMMARY_MESSAGE = "read-summary-frame";

export function getSummaryFrameUrl(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
		parsed.hash = "";
		return parsed.href;
	} catch {
		return undefined;
	}
}

export function isFrameSummaryMessage(
	message: unknown,
): message is { type: typeof FRAME_SUMMARY_MESSAGE; url: string } {
	return (
		!!message &&
		typeof message === "object" &&
		"type" in message &&
		message.type === FRAME_SUMMARY_MESSAGE &&
		"url" in message &&
		typeof message.url === "string"
	);
}

export function isSummaryDisabled(
	rules: readonly WebsiteRuleSettings[],
	hostname: string,
): boolean {
	const patterns = rules.flatMap((rule) =>
		rule.enableSummary === false ? rule.urlPatterns : [],
	);
	return patterns.length > 0 && makeDomainMatcher(patterns)(hostname) !== null;
}
