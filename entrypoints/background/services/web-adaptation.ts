import { browser } from "#imports";
import { STORAGE_KEYS } from "~/utils/constants";
import type { WebAdaptationService } from "~/utils/rpc";
import { updateStoredSettings } from "~/utils/settings/coordinator";
import {
	AdaptationProposalSchema,
	AdaptationRule,
	adaptationRulesEqual,
	parseAdaptationRules,
	upsertAdaptationRule,
	WebAdaptationSettings,
} from "~/utils/web-adaptation/model";

const CHECK_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CHECKS = 150;

export function createWebAdaptationService(): WebAdaptationService {
	let pending: Promise<unknown> = Promise.resolve();
	const pendingChecks = new Set<string>();
	const serialize = <T>(task: () => Promise<T>): Promise<T> => {
		const result = pending.then(task, task);
		pending = result.catch(() => {});
		return result;
	};

	return {
		reserveWebAdaptationCheck(key: string) {
			return serialize(async () => {
				if (!/^[a-f0-9]{8,32}$/i.test(key)) return false;
				if (pendingChecks.has(key)) return false;
				const stored = await browser.storage.local.get(
					STORAGE_KEYS.webAdaptationChecks,
				);
				const checks = (stored[STORAGE_KEYS.webAdaptationChecks] ??
					{}) as Record<string, number>;
				const now = Date.now();
				if (now - (checks[key] ?? 0) < CHECK_COOLDOWN_MS) return false;
				pendingChecks.add(key);
				return true;
			});
		},
		completeWebAdaptationCheck(key: string) {
			return serialize(async () => {
				if (!/^[a-f0-9]{8,32}$/i.test(key) || !pendingChecks.has(key)) return;
				try {
					const stored = await browser.storage.local.get(
						STORAGE_KEYS.webAdaptationChecks,
					);
					const checks = (stored[STORAGE_KEYS.webAdaptationChecks] ??
						{}) as Record<string, number>;
					checks[key] = Date.now();
					const recent = Object.fromEntries(
						Object.entries(checks)
							.filter(([, time]) => Number.isFinite(time))
							.sort((a, b) => b[1] - a[1])
							.slice(0, MAX_CHECKS),
					);
					await browser.storage.local.set({
						[STORAGE_KEYS.webAdaptationChecks]: recent,
					});
				} finally {
					pendingChecks.delete(key);
				}
			});
		},
		releaseWebAdaptationCheck(key: string) {
			return serialize(async () => {
				pendingChecks.delete(key);
			});
		},
		commitWebAdaptation(input) {
			return serialize(() =>
				updateStoredSettings((settings) => {
					const proposal = AdaptationProposalSchema.parse(input);
					// The user can turn automation off while a model request is pending.
					if (
						proposal.source === "automatic" &&
						!settings.webAdaptation.autoEnabled
					)
						return { result: "stale" as const };
					const result = upsertAdaptationRule(
						parseAdaptationRules(settings.webAdaptation.rules),
						proposal,
						Date.now(),
					);
					if (result.result === "unchanged" || result.result === "stale")
						return { result: result.result };
					const webAdaptation = {
						...settings.webAdaptation,
						rules: result.rules,
					};
					// Storage is written without validation, so an out-of-spec rule
					// would only surface during the next settings migration and block
					// the whole extension. Refuse it here instead: the caller reports a
					// failure and keeps the analysis out of the cooldown.
					if (!WebAdaptationSettings.safeParse(webAdaptation).success) {
						throw new Error("Generated web adaptation rule is invalid");
					}
					return {
						settings: { ...settings, webAdaptation },
						result: result.result,
					};
				}),
			);
		},
		deleteWebAdaptationRule(id: string, baselineRule?: AdaptationRule) {
			return serialize(() =>
				updateStoredSettings((settings) => {
					if (typeof id !== "string" || !id) return { result: false };
					const rules = parseAdaptationRules(settings.webAdaptation.rules);
					if (baselineRule !== undefined) {
						const expected = AdaptationRule.safeParse(baselineRule);
						if (
							!expected.success ||
							!adaptationRulesEqual(
								rules.find((rule) => rule.id === id),
								expected.data,
							)
						)
							return { result: false };
					}
					const remaining = rules.filter((rule) => rule.id !== id);
					if (remaining.length === rules.length) return { result: false };
					return {
						settings: {
							...settings,
							webAdaptation: { ...settings.webAdaptation, rules: remaining },
						},
						result: true,
					};
				}),
			);
		},
	};
}
