export interface PageContext extends Record<string, string> {
	title: string;
	domain: string;
}

export interface TextContext {
	text: string;
	surr?: {
		before?: string;
		after?: string;
	};
}

export interface TranslateContext extends Record<string, unknown> {
	page?: PageContext;
	pageContext?: string;
	surr?: {
		before?: string;
		after?: string;
	};
}

export interface TranslateQueueStatus {
	modelId: string;
	queued: number;
	running: number;
	tokensAvailable: number;
	tokensPerMinute: number;
	requestConcurrency: number;
	/** True while this model is in fallback cooldown/recovery after a channel failure. */
	fallbackDegraded?: boolean;
}
