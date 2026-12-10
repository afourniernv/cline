import { createHash } from "node:crypto";
import type { AgentModelRequest } from "@cline/shared";
import type { RelayJson } from "./contracts";

export const PROJECTION_VERSION = 2;

const MAX_EVENT_BYTES = 256 * 1024;
const MAX_MESSAGE_BYTES = 32 * 1024;
const MAX_SYSTEM_PROMPT_BYTES = 16 * 1024;
const MAX_TOOL_BYTES = 8 * 1024;
const MAX_TOOL_DETAIL_BYTES = 32 * 1024;
const MAX_TOOL_NAME_BYTES = 512;
const MAX_REQUEST_FIELD_BYTES = 8 * 1024;
const MAX_TEXT_CHARS = 64 * 1024;
const MAX_PROJECTION_DEPTH = 16;
const SCALE_SEARCH_STEPS = 10;
export const MAX_COLLECTION_ITEMS = 256;
export const MAX_KEY_CHARS = 512;
const MAX_METADATA_ID_CHARS = 256;

interface ProjectionBudget {
	remaining: number;
	textChars: number;
	items: number;
	truncated: boolean;
	unsupported: boolean;
	seen: WeakSet<object>;
}

export type ProjectionOmissionReason =
	| "payload_truncated"
	| "projection_failed"
	| "unsupported_value";

export type ObservationOmissionReason =
	| ProjectionOmissionReason
	| "history_truncated"
	| "message_truncated"
	| "system_prompt_truncated"
	| "tools_truncated"
	| "non_text_output_not_projected"
	| "redacted_reasoning_not_projected"
	| "tool_call_count_truncated";

interface Projection {
	value: RelayJson;
	omissionReason?: ProjectionOmissionReason;
}

function omittedPayload(): Projection {
	return {
		value: { omitted: true, reason: "payload_truncated" },
		omissionReason: "payload_truncated",
	};
}

function jsonBytes(value: RelayJson): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

function cutText(value: string, keepChars: number): string {
	if (keepChars >= value.length) return value;
	let headEnd = Math.ceil(keepChars / 2);
	let tailStart = value.length - (keepChars - headEnd);
	if (isHighSurrogate(value.charCodeAt(headEnd - 1))) headEnd -= 1;
	if (isLowSurrogate(value.charCodeAt(tailStart))) tailStart += 1;
	const cut = `${value.slice(0, headEnd)}…[${tailStart - headEnd} characters omitted]…${value.slice(tailStart)}`;
	return cut.length < value.length ? cut : value;
}

function takeProjectedText(
	value: string,
	budget: ProjectionBudget,
	limit = budget.textChars,
): string {
	const projected = cutText(
		value,
		Math.max(0, Math.min(limit, budget.remaining)),
	);
	budget.remaining -= projected.length;
	if (projected !== value) budget.truncated = true;
	return projected;
}

function projectValue(
	value: unknown,
	budget: ProjectionBudget,
	depth: number,
): RelayJson {
	if (value === null) return null;
	switch (typeof value) {
		case "boolean":
			return value;
		case "number":
			if (Number.isFinite(value)) return value;
			budget.unsupported = true;
			return String(value);
		case "string":
			return takeProjectedText(value, budget);
		case "bigint":
			budget.unsupported = true;
			return takeProjectedText(value.toString(), budget);
		case "undefined":
		case "function":
		case "symbol":
			budget.unsupported = true;
			return null;
	}

	if (value instanceof Error) {
		budget.unsupported = true;
		return { error: true };
	}
	if (value instanceof Date)
		return takeProjectedText(value.toISOString(), budget);
	if (value instanceof Uint8Array) {
		budget.unsupported = true;
		return { binary: true, bytes: value.byteLength };
	}
	const prototype = Object.getPrototypeOf(value);
	if (
		!Array.isArray(value) &&
		prototype !== Object.prototype &&
		prototype !== null
	) {
		budget.unsupported = true;
		return { omitted: true, reason: "unsupported_object" };
	}
	if (depth >= MAX_PROJECTION_DEPTH || budget.remaining <= 0) {
		budget.truncated = true;
		return { truncated: true };
	}
	if (budget.seen.has(value)) {
		budget.truncated = true;
		return { circular: true };
	}
	budget.seen.add(value);

	if (Array.isArray(value)) {
		const result: RelayJson[] = [];
		const count = Math.min(value.length, budget.items);
		for (let index = 0; index < count && budget.remaining > 0; index += 1) {
			budget.remaining = Math.max(0, budget.remaining - 2);
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !("value" in descriptor)) {
				budget.unsupported = true;
				result.push({ omitted: true, reason: "accessor" });
				continue;
			}
			result.push(projectValue(descriptor.value, budget, depth + 1));
		}
		if (count < value.length || result.length < count) budget.truncated = true;
		budget.seen.delete(value);
		return result;
	}

	const result: Record<string, RelayJson> = Object.create(null) as Record<
		string,
		RelayJson
	>;
	let count = 0;
	for (const rawKey in value) {
		const descriptor = Object.getOwnPropertyDescriptor(value, rawKey);
		if (!descriptor?.enumerable) continue;
		if ("value" in descriptor && descriptor.value === undefined) continue;
		if (count >= budget.items || budget.remaining <= 0) {
			budget.truncated = true;
			break;
		}
		count += 1;
		const key = takeProjectedText(rawKey, budget, MAX_KEY_CHARS);
		budget.remaining = Math.max(0, budget.remaining - 4);
		if (!("value" in descriptor)) {
			budget.unsupported = true;
			result[key] = { omitted: true, reason: "accessor" };
			continue;
		}
		result[key] = projectValue(descriptor.value, budget, depth + 1);
	}
	budget.seen.delete(value);
	return result;
}

function projectWithin(value: unknown, scale: number, limitBytes: number) {
	const budget: ProjectionBudget = {
		remaining: limitBytes * 2,
		textChars: Math.floor(MAX_TEXT_CHARS * scale),
		items: Math.max(1, Math.floor(MAX_COLLECTION_ITEMS * scale)),
		truncated: false,
		unsupported: false,
		seen: new WeakSet(),
	};
	const serialized = JSON.stringify(projectValue(value, budget, 0));
	return {
		serialized,
		bytes: Buffer.byteLength(serialized, "utf8"),
		truncated: budget.truncated,
		unsupported: budget.unsupported,
	};
}

function projectText(value: string, limitBytes: number): Projection {
	if (value.length <= MAX_TEXT_CHARS && jsonBytes(value) <= limitBytes) {
		return { value };
	}
	let low = 0;
	let high = Math.min(value.length, MAX_TEXT_CHARS, limitBytes);
	while (low < high) {
		const keep = Math.ceil((low + high) / 2);
		if (jsonBytes(cutText(value, keep)) <= limitBytes) low = keep;
		else high = keep - 1;
	}
	const text = cutText(value, low);
	return jsonBytes(text) <= limitBytes
		? { value: text, omissionReason: "payload_truncated" }
		: omittedPayload();
}

export function projectJson(
	value: unknown,
	limitBytes = MAX_EVENT_BYTES,
): Projection {
	try {
		if (typeof value === "string") return projectText(value, limitBytes);
		let projection = projectWithin(value, 1, limitBytes);
		if (projection.bytes > limitBytes) {
			let fitted: typeof projection | undefined;
			let low = 0;
			let high = 1;
			for (let step = 0; step < SCALE_SEARCH_STEPS; step += 1) {
				const scale = (low + high) / 2;
				const candidate = projectWithin(value, scale, limitBytes);
				if (candidate.bytes <= limitBytes) {
					fitted = candidate;
					low = scale;
				} else {
					high = scale;
				}
			}
			if (!fitted) return omittedPayload();
			projection = fitted;
		}
		return {
			value: JSON.parse(projection.serialized) as RelayJson,
			...(projection.truncated
				? { omissionReason: "payload_truncated" as const }
				: projection.unsupported
					? { omissionReason: "unsupported_value" as const }
					: {}),
		};
	} catch {
		return {
			value: { omitted: true, reason: "projection_failed" },
			omissionReason: "projection_failed",
		};
	}
}

function noteOmission(
	omissions: Set<ObservationOmissionReason>,
	projection: Projection,
	truncation: ObservationOmissionReason,
): RelayJson {
	if (projection.omissionReason === "payload_truncated") {
		omissions.add(truncation);
	} else if (projection.omissionReason) {
		omissions.add(projection.omissionReason);
	}
	return projection.value;
}

function projectTools(
	tools: AgentModelRequest["tools"],
	omissions: Set<ObservationOmissionReason>,
): RelayJson[] {
	const projected: RelayJson[] = [];
	let detailBytes = 0;
	for (const tool of tools.slice(0, MAX_COLLECTION_ITEMS)) {
		const detail = projectJson(tool, MAX_TOOL_BYTES);
		const bytes = jsonBytes(detail.value);
		if (detailBytes + bytes <= MAX_TOOL_DETAIL_BYTES) {
			projected.push(noteOmission(omissions, detail, "tools_truncated"));
			detailBytes += bytes;
		} else {
			omissions.add("tools_truncated");
			projected.push(
				projectJson({ name: boundedMetadataId(tool.name) }, MAX_TOOL_NAME_BYTES)
					.value,
			);
		}
	}
	if (tools.length > MAX_COLLECTION_ITEMS) omissions.add("tools_truncated");
	return projected;
}

export function projectModelRequestForRelay(request: AgentModelRequest): {
	value: RelayJson;
	omissionReasons: ObservationOmissionReason[];
} {
	try {
		const omissions = new Set<ObservationOmissionReason>();
		const clineRequest: Record<string, RelayJson> = {};
		const { systemPrompt } = request;
		if (systemPrompt !== undefined) {
			clineRequest.system_prompt = noteOmission(
				omissions,
				projectJson(systemPrompt, MAX_SYSTEM_PROMPT_BYTES),
				"system_prompt_truncated",
			);
			clineRequest.system_prompt_chars = systemPrompt.length;
			clineRequest.system_prompt_sha256 = createHash("sha256")
				.update(systemPrompt)
				.digest("hex");
		}
		const total = request.messages.length;
		const messages: RelayJson[] = [];
		clineRequest.messages = messages;
		clineRequest.history = { total_messages: total, omitted_messages: total };
		clineRequest.tools = projectTools(request.tools, omissions);
		if (request.modelTools !== undefined) {
			clineRequest.model_tools = noteOmission(
				omissions,
				projectJson(request.modelTools, MAX_REQUEST_FIELD_BYTES),
				"payload_truncated",
			);
		}
		if (request.options !== undefined) {
			clineRequest.options = noteOmission(
				omissions,
				projectJson(request.options, MAX_REQUEST_FIELD_BYTES),
				"payload_truncated",
			);
		}
		const value: RelayJson = {
			headers: {},
			content: {
				// Keep Cline's normalized request under a Cline-specific key. Relay's
				// provider codecs must not mistake this for an OpenAI wire payload.
				cline_request: clineRequest,
			},
		};
		let bytes = jsonBytes(value);
		for (let index = total - 1; index >= 0; index -= 1) {
			const message = projectJson(request.messages[index], MAX_MESSAGE_BYTES);
			const added = jsonBytes(message.value) + (messages.length > 0 ? 1 : 0);
			if (messages.length > 0 && bytes + added > MAX_EVENT_BYTES) break;
			messages.push(noteOmission(omissions, message, "message_truncated"));
			bytes += added;
		}
		messages.reverse();
		clineRequest.history = {
			total_messages: total,
			omitted_messages: total - messages.length,
		};
		if (messages.length < total) omissions.add("history_truncated");
		return { value, omissionReasons: [...omissions] };
	} catch {
		return {
			value: {
				headers: {},
				content: {
					cline_request: { omitted: true, reason: "projection_failed" },
				},
			},
			omissionReasons: ["projection_failed"],
		};
	}
}

export function boundedText(
	current: string,
	next: string,
): { text: string; truncated: boolean } {
	if (current.length >= MAX_TEXT_CHARS) {
		return { text: current, truncated: next.length > 0 };
	}
	const remaining = MAX_TEXT_CHARS - current.length;
	return {
		text: current + next.slice(0, remaining),
		truncated: next.length > remaining,
	};
}

export function boundedMetadataId(value: string): string {
	return value.slice(0, MAX_METADATA_ID_CHARS);
}
