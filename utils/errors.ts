import { RequestTimeoutError } from "~/utils/async/timeout";
import { LLMError } from "~/utils/llm/types";

export enum TranslateErrorType {
	MODEL_NOT_FOUND = "MODEL_NOT_FOUND",
	VALIDATION_ERROR = "VALIDATION_ERROR",
	NETWORK_ERROR = "NETWORK_ERROR",
	API_ERROR = "API_ERROR",
	CACHE_ERROR = "CACHE_ERROR",
	UNSUPPORTED_OPERATION = "UNSUPPORTED_OPERATION",
	SERVICE_UNAVAILABLE = "SERVICE_UNAVAILABLE",
	QUOTA_EXCEEDED = "QUOTA_EXCEEDED",
	INVALID_LANGUAGE = "INVALID_LANGUAGE",
	CONTENT_TOO_LONG = "CONTENT_TOO_LONG",
	INVALID_PROMPT = "INVALID_PROMPT",
}

export interface TranslateError {
	type: TranslateErrorType;
	message: string;
	code?: string;
	details?: Record<string, unknown>;
}

export const createTranslateError = (
	type: TranslateErrorType,
	message: string,
	code?: string,
	details?: Record<string, unknown>,
): TranslateError => ({
	type,
	message,
	code,
	details,
});

export const isTranslationConfigurationError = (
	error: unknown,
): error is TranslateError =>
	typeof error === "object" &&
	error !== null &&
	"type" in error &&
	"message" in error &&
	typeof error.message === "string" &&
	(error.type === TranslateErrorType.INVALID_PROMPT ||
		error.type === TranslateErrorType.MODEL_NOT_FOUND);

/** Whether a failed request was refused by the service's rate limit. */
export const isRateLimitError = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	(error as { type?: unknown }).type === TranslateErrorType.QUOTA_EXCEEDED;

/**
 * Transport, gateway, and account-level failures that must remain channel
 * errors even if their wording contains generic words like "refused" or
 * "blocked".
 */
const NON_CONTENT_API_ERROR_PATTERN =
	/connection\s+refused|econnrefused|connect\s+error|upstream\s+connect|bad\s+gateway|service\s+unavailable|\b(?:account|user|organization|org|tenant|billing|subscription|api[_ -]?key|ip|region|country|access)\b.{0,40}\b(?:blocked|suspended|banned|disabled|restricted|revoked|flagged|refused|prohibited|denied)\b|\b(?:blocked|suspended|banned|disabled|restricted|revoked|denied)\b.{0,40}\b(?:account|user|organization|org|tenant|api[_ -]?key|ip|region|country|access)\b/i;

/**
 * Provider policy messages are the only signal that survives error conversion
 * when a content-moderation rejection arrives with a non-400 status (e.g.
 * 403/422/451/500 mapped to API_ERROR). Generic transport/account terms such
 * as bare "refused" or "blocked" are excluded so outages still fall back.
 */
const CONTENT_REJECTION_PATTERN =
	/content[_ -]?(?:policy|filter|violation|blocked|refus)|content_policy_violation|data_inspection_failed|exists risk|high risk|inappropriate|input_sensitive|output_sensitive|sensitive[_ -]?(?:content|word|text|info|topic|material)|safety|moderat|flagged|prohibited[_ -]?content|block[_ -]?reason|refusal|blocked\s+by\s+(?:safety|policy|filter|moderat|content)|敏感|内容审核|审核不通过|违规|违禁|不安全|高风险/i;

/**
 * Whether an error is an API_ERROR whose message or code reports a content
 * moderation/safety rejection rather than a channel outage.
 */
export const isContentRejectionError = (error: unknown): boolean => {
	const translated: TranslateError = isTranslateError(error)
		? error
		: isLLMError(error)
			? convertFromLLMError(error)
			: convertGenericError(error);
	if (translated.type !== TranslateErrorType.API_ERROR) return false;
	const text = `${translated.message} ${translated.code ?? ""}`;
	if (NON_CONTENT_API_ERROR_PATTERN.test(text)) return false;
	return CONTENT_REJECTION_PATTERN.test(text);
};

// Helper function to extract meaningful error message from any error object
const extractMeaningfulMessage = (error: unknown, fallback: string): string => {
	if (!error) return fallback;

	// If it's a string, return it directly
	if (typeof error === "string") return error;

	// If it's an Error object, get its message
	if (error instanceof Error) return error.message;

	// If it's an object, try to find a meaningful message
	if (typeof error === "object") {
		const errorObj = error as Record<string, unknown>;

		// Check common message fields recursively
		const messageFields = ["message", "error", "details", "description"];
		for (const field of messageFields) {
			if (
				typeof errorObj[field] === "string" &&
				(errorObj[field] as string).trim()
			) {
				return errorObj[field] as string;
			}
			// Recursively check nested objects
			if (errorObj[field] && typeof errorObj[field] === "object") {
				const nested = extractMeaningfulMessage(errorObj[field], "");
				if (nested) return nested;
			}
		}

		// Check for originalError
		if (errorObj.originalError) {
			const nested = extractMeaningfulMessage(errorObj.originalError, "");
			if (nested) return nested;
		}
	}

	return fallback;
};

const RETRYABLE_TRANSPORT_PATTERNS = [
	"message port closed",
	"message channel closed",
	"receiving end does not exist",
	"could not establish connection",
	"disconnected port",
	"port is disconnected",
	"port is already closed",
	"port disconnected",
	"extension background is unavailable",
	"connection closed",
];

/**
 * Whether the extension itself was reloaded or unloaded. Retrying against an
 * invalidated extension context can never succeed and must stop immediately.
 */
export const isExtensionContextInvalidatedError = (error: unknown): boolean => {
	const message = extractMeaningfulMessage(error, "").toLowerCase();
	return message.includes("extension context invalidated");
};

/**
 * Whether an error represents a transient extension transport/SW interruption
 * that can recover by reconnecting and replaying an idempotent call.
 */
export const isRetryableTransportError = (error: unknown): boolean => {
	if (!error || isExtensionContextInvalidatedError(error)) return false;
	// Explicit TranslateErrors originate from application/upstream layers unless
	// tagged with RPC_CLOSED; never match upstream messages like "connection closed".
	if (isTranslateError(error)) {
		return error.code === "RPC_CLOSED";
	}
	if (typeof error === "object") {
		const obj = error as { name?: unknown; code?: unknown };
		if (obj.name === "AbortError") return false;
		if (obj.name === "Closed" || obj.name === "TransportationError") {
			return true;
		}
		if (obj.code === "RPC_CLOSED") return true;
	}
	const message = extractMeaningfulMessage(error, "").toLowerCase();
	if (!message) return false;
	return RETRYABLE_TRANSPORT_PATTERNS.some((pattern) =>
		message.includes(pattern),
	);
};

export const isTimeoutError = (error: unknown): boolean => {
	if (error instanceof RequestTimeoutError) return true;
	if (typeof error === "object" && error !== null) {
		const obj = error as { name?: unknown; code?: unknown };
		if (
			obj.name === "RequestTimeoutError" ||
			obj.name === "TimeoutError" ||
			obj.code === "TIMEOUT"
		) {
			return true;
		}
	}
	return false;
};

// Helper function to extract error code from any error object
const extractErrorCode = (error: unknown): string | undefined => {
	if (!error || typeof error !== "object") return undefined;

	const errorObj = error as Record<string, unknown>;

	// Check common code fields
	const codeFields = ["code", "statusCode", "status", "errorCode"];
	for (const field of codeFields) {
		if (
			typeof errorObj[field] === "string" ||
			typeof errorObj[field] === "number"
		) {
			return String(errorObj[field]);
		}
	}

	// Recursively check nested objects
	for (const field of ["error", "details", "originalError"]) {
		if (errorObj[field] && typeof errorObj[field] === "object") {
			const nested = extractErrorCode(errorObj[field]);
			if (nested) return nested;
		}
	}

	return undefined;
};

export const isTranslateError = (error: unknown): error is TranslateError => {
	return (
		typeof error === "object" &&
		error !== null &&
		"type" in error &&
		"message" in error &&
		Object.values(TranslateErrorType).includes((error as TranslateError).type)
	);
};

// Type guards for external error types
const isLLMError = (error: unknown): error is LLMError => {
	return error instanceof LLMError;
};

const isTranslationError = (
	error: unknown,
): error is import("~/utils/translate").TranslationError => {
	return (
		typeof error === "object" &&
		error !== null &&
		"type" in error &&
		"message" in error &&
		"service" in error
	);
};

// Convert LLM errors to TranslateError
export const convertFromLLMError = (error: unknown): TranslateError => {
	if (!isLLMError(error)) {
		const message = extractMeaningfulMessage(error, "Unknown LLM error");
		const code = extractErrorCode(error);
		return createTranslateError(TranslateErrorType.API_ERROR, message, code);
	}

	let errorType = TranslateErrorType.API_ERROR;

	switch (error.type) {
		case "authentication_error":
		case "api_error":
			errorType = TranslateErrorType.API_ERROR;
			break;
		case "rate_limit_error":
			errorType = TranslateErrorType.QUOTA_EXCEEDED;
			break;
		case "network_error":
			errorType = TranslateErrorType.NETWORK_ERROR;
			break;
		case "validation_error":
			errorType = TranslateErrorType.VALIDATION_ERROR;
			break;
		default:
			errorType = TranslateErrorType.API_ERROR;
	}

	// Extract the most meaningful message and code
	const message = extractMeaningfulMessage(
		error.originalError,
		error.message || "Unknown LLM error",
	);
	const code = extractErrorCode(error.originalError);

	return createTranslateError(errorType, message, code);
};

// Convert TranslationError to TranslateError
export const convertFromTranslationError = (error: unknown): TranslateError => {
	if (!isTranslationError(error)) {
		const message = extractMeaningfulMessage(
			error,
			"Unknown translation error",
		);
		const code = extractErrorCode(error);
		return createTranslateError(TranslateErrorType.API_ERROR, message, code);
	}

	let errorType = TranslateErrorType.API_ERROR;

	switch (error.type) {
		case "AUTHENTICATION_ERROR":
		case "API_ERROR":
			errorType = TranslateErrorType.API_ERROR;
			break;
		case "RATE_LIMIT_ERROR":
			errorType = TranslateErrorType.QUOTA_EXCEEDED;
			break;
		case "NETWORK_ERROR":
			errorType = TranslateErrorType.NETWORK_ERROR;
			break;
		default:
			errorType = TranslateErrorType.API_ERROR;
	}

	// Extract the most meaningful message and code
	const message = extractMeaningfulMessage(
		error.details,
		error.message || "Unknown translation error",
	);
	const code = extractErrorCode(error.details) || error.statusCode?.toString();

	return createTranslateError(
		errorType,
		message,
		code,
		{ service: error.service }, // Keep service info but remove nested originalError
	);
};

// Convert generic errors to TranslateError
export const convertGenericError = (error: unknown): TranslateError => {
	if (isTranslateError(error)) {
		return error;
	}
	if (isRetryableTransportError(error)) {
		const message = extractMeaningfulMessage(error, "Connection closed");
		return createTranslateError(
			TranslateErrorType.NETWORK_ERROR,
			message,
			"RPC_CLOSED",
		);
	}
	if (isTimeoutError(error)) {
		const message = extractMeaningfulMessage(error, "Request timed out");
		return createTranslateError(
			TranslateErrorType.NETWORK_ERROR,
			message,
			"TIMEOUT",
		);
	}
	const message = extractMeaningfulMessage(error, "Unknown error");
	const code = extractErrorCode(error);

	return createTranslateError(TranslateErrorType.API_ERROR, message, code);
};
