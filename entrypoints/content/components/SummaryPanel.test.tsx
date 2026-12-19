import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { PROMPT_ID } from "~/utils/constants";
import type { SettingsSchema } from "~/utils/settings/def";

const settings = {
	summary: {
		summaryModel: {
			modelId: "11111111-1111-4111-8111-111111111111",
		},
	},
	translate: { sourceLang: "en", targetLang: "zh-CN" },
} as unknown as SettingsSchema;

mock.module("~/hooks/settings", () => ({
	useSettings: () => ({ settings }),
}));
mock.module("~/hooks/animation", () => ({
	animatedHover: () => {},
	animatedPress: () => {},
	animateClose: () => {},
}));
mock.module("~/utils/i18n", () => ({
	t: (key: string) => key,
}));
mock.module("~/components/MD/Md", () => ({
	MdStyled: (props: { text?: string }) => <span>{props.text}</span>,
}));

const unary = mock(async (..._args: unknown[]) => ({
	output: "Summary text",
	skipped: false,
}));
// Solid registers delegated events against window.document when Alert loads.
Object.assign(globalThis, { window: { document, rpc: { unary } } });

const { default: SummaryPanel } = await import("./SummaryPanel");
const DomEvent = (
	document as unknown as { defaultView: { Event: typeof Event } }
).defaultView.Event;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const disposers: (() => void)[] = [];

beforeEach(() => {
	unary.mockReset();
	unary.mockResolvedValue({ output: "Summary text", skipped: false });
	Object.assign(globalThis, { window: { document, rpc: { unary } } });
});

afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
	document.body.replaceChildren();
});

const cleanCacheArg = (callIndex: number) =>
	(unary.mock.calls[callIndex][1] as { cleanCache?: boolean }).cleanCache;

test("repeated summary triggers are cache-first while explicit refresh forces a fresh translation", async () => {
	const [refreshToken, setRefreshToken] = createSignal(0);
	const host = document.createElement("div");
	document.body.append(host);
	disposers.push(
		render(
			() => (
				<SummaryPanel
					content="Article body content"
					truncated={false}
					pageContext={{ domain: "example.com", title: "Article" }}
					refreshToken={refreshToken()}
				/>
			),
			host,
		),
	);
	await flush();

	expect(unary).toHaveBeenCalledTimes(1);
	expect(unary.mock.calls[0][1]).toMatchObject({
		promptId: PROMPT_ID.summary,
		modelId: "11111111-1111-4111-8111-111111111111",
		srcLang: "en",
		dstLang: "zh-CN",
	});
	expect(cleanCacheArg(0)).toBeUndefined();

	// Repeated shortcut/toolbar trigger while the panel is open: cache-first.
	setRefreshToken(1);
	await flush();
	expect(unary).toHaveBeenCalledTimes(2);
	expect(cleanCacheArg(1)).toBe(false);

	// The footer button is the explicit refresh: it must bypass the cache.
	const buttons = [...host.querySelectorAll("button")];
	expect(buttons).toHaveLength(1);
	buttons[0]?.dispatchEvent(new DomEvent("click", { bubbles: true }));
	await flush();
	expect(unary).toHaveBeenCalledTimes(3);
	expect(cleanCacheArg(2)).toBe(true);
});
