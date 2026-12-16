/** biome-ignore-all lint/suspicious/noExplicitAny: any type can be returned */

import type { DictionaryResponse } from "./dictionary";
import type { RpcService } from "./rpc/factory";
import type { ModelSelectionSettings } from "./settings/model-selection";
import type { LRUStats } from "./storage/lru";
import type {
	TranslationResponse,
	TranslationStreamChunk,
} from "./translation-result";
import type { TranslateContext, TranslateQueueStatus } from "./types";
import type {
	AdaptationProposal,
	AdaptationRule,
} from "./web-adaptation/model";

/** Live translation-cache snapshot reported by the background service worker. */
export type CacheStats = LRUStats;

export interface CoreService extends RpcService {
	ping(): Promise<string>;
}

export interface TranslateService extends RpcService {
	cacheSnapshot(): AsyncGenerator<string>;
	cachedUnary(
		ctx: TranslateContext,
		options: TranslateOptions,
		text?: string | string[],
	): Promise<TranslationResponse<any> | null>;
	unary(
		ctx: TranslateContext,
		options: TranslateOptions,
		text?: string | string[],
	): Promise<TranslationResponse<any>>;
	stream(
		ctx: TranslateContext,
		options: TranslateOptions,
		text?: string | string[],
	): AsyncGenerator<TranslationStreamChunk, void, unknown>;
	queueStatus(modelId: string): AsyncGenerator<TranslateQueueStatus>;
	clearCache(): Promise<void>;
	cacheStats(): Promise<CacheStats>;
}

export interface TranslateOptions extends ModelSelectionSettings {
	promptId: string;
	cleanCache?: boolean;
	thinCache?: boolean;
	/** Evicted cache entries retained until the scan and pending batches finish. */
	cacheSnapshot?: string;
	srcLang: string;
	dstLang: string;
}

export interface StyleService extends RpcService {
	getContentStyles(): Promise<[documentCss: string, shadowCss: string]>;
}

export interface MatchService extends RpcService {
	matchParser(domain: string): Promise<number | null>;
	matchWebsiteRule(domain: string): Promise<number | null>;
}

export interface DictionaryService extends RpcService {
	lookup(word: string): Promise<DictionaryResponse | null>;
}

export interface WebAdaptationService extends RpcService {
	reserveWebAdaptationCheck(key: string): Promise<boolean>;
	completeWebAdaptationCheck(key: string): Promise<void>;
	releaseWebAdaptationCheck(key: string): Promise<void>;
	commitWebAdaptation(
		proposal: AdaptationProposal,
	): Promise<"added" | "updated" | "unchanged" | "stale">;
	deleteWebAdaptationRule(
		id: string,
		baselineRule?: AdaptationRule,
	): Promise<boolean>;
}

export interface AllServices
	extends CoreService,
		TranslateService,
		StyleService,
		MatchService,
		DictionaryService,
		WebAdaptationService {}

export interface AudioService extends RpcService {
	play(url: string): Promise<void>;
	stop(): Promise<void>;
}

export interface IframeServices extends AudioService {}

export * from "./rpc/core";
export * from "./rpc/factory";
export * from "./rpc/iframe";
export * from "./rpc/iframe-def";
export * from "./rpc/logger";
export * from "./rpc/resilience";
export * from "./rpc/wxt";
export * from "./rpc/wxt-def";
