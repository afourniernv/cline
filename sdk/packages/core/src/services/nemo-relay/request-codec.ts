import type { RelayJson } from "./contracts";

type JsonObject = { [key: string]: RelayJson };

const MIN_NODE_VERSION = [24, 13, 1];

export function requestCodecSupported(
	versions: Readonly<Record<string, string | undefined>> = process.versions,
): boolean {
	if (versions.bun !== undefined || versions.node === undefined) return false;
	const parts = versions.node.split(".").map(Number);
	for (let index = 0; index < MIN_NODE_VERSION.length; index += 1) {
		const part = parts[index] ?? 0;
		const minimum = MIN_NODE_VERSION[index] ?? 0;
		if (part !== minimum) return part > minimum;
	}
	return true;
}

function isObject(value: RelayJson | undefined): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(
	value: JsonObject,
	key: string,
	as = key,
): Record<string, string> {
	const field = value[key];
	return typeof field === "string" ? { [as]: field } : {};
}

function jsonEqual(
	left: RelayJson | undefined,
	right: RelayJson | undefined,
): boolean {
	if (left === right) return true;
	if (Array.isArray(left)) {
		return (
			Array.isArray(right) &&
			left.length === right.length &&
			left.every((item, index) => jsonEqual(item, right[index]))
		);
	}
	if (!isObject(left) || !isObject(right)) return false;
	const keys = Object.keys(left);
	return (
		keys.length === Object.keys(right).length &&
		keys.every(
			(key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]),
		)
	);
}

function clineRequestOf(
	request: RelayJson | undefined,
): (JsonObject & { messages: RelayJson[] }) | undefined {
	const content = isObject(request) ? request.content : undefined;
	const clineRequest = isObject(content) ? content.cline_request : undefined;
	return isObject(clineRequest) && Array.isArray(clineRequest.messages)
		? (clineRequest as JsonObject & { messages: RelayJson[] })
		: undefined;
}

function decodeContentPart(part: JsonObject): RelayJson {
	switch (part.type) {
		case "text":
			return {
				type: "text",
				text: typeof part.text === "string" ? part.text : "",
			};
		case "image":
			return {
				type: "image",
				image: {
					omitted: true,
					...stringField(part, "mediaType", "media_type"),
				},
			};
		case "file":
			return {
				type: "file",
				file: { ...stringField(part, "path"), ...stringField(part, "content") },
			};
		case "reasoning":
			return {
				type: "provider_native",
				provider: "cline",
				kind: "reasoning",
				value:
					part.redacted === true
						? { redacted: true }
						: { reasoning: typeof part.text === "string" ? part.text : "" },
			};
		case "media": {
			const media = isObject(part.media) ? part.media : {};
			return {
				type: "provider_native",
				provider: "cline",
				kind: "media",
				value: {
					omitted: true,
					...stringField(media, "mediaType", "media_type"),
					...stringField(media, "name"),
				},
			};
		}
		default:
			return {
				type: "provider_native",
				provider: "cline",
				kind: typeof part.type === "string" ? part.type : "unknown",
				value: part,
			};
	}
}

function decodeToolOutput(output: RelayJson | undefined): RelayJson {
	if (typeof output === "string") return output;
	if (
		Array.isArray(output) &&
		output.length > 0 &&
		output.every(
			(part) =>
				isObject(part) && (part.type === "text" || part.type === "image"),
		)
	) {
		const texts = output.map((part) =>
			isObject(part) && part.type === "text" && typeof part.text === "string"
				? part.text
				: undefined,
		);
		return texts.every((text) => text !== undefined)
			? texts.join("\n")
			: output.map((part) => decodeContentPart(part as JsonObject));
	}
	return JSON.stringify(output ?? null);
}

function decodeMessage(message: RelayJson): RelayJson[] {
	if (!isObject(message) || !Array.isArray(message.content)) return [];
	const parts = message.content.filter(isObject);
	switch (message.role) {
		case "user":
			return [{ role: "user", content: parts.map(decodeContentPart) }];
		case "assistant": {
			const content = parts
				.filter((part) => part.type !== "tool-call")
				.map(decodeContentPart);
			const toolCalls = parts
				.filter((part) => part.type === "tool-call")
				.map((part) => ({
					id: typeof part.toolCallId === "string" ? part.toolCallId : "",
					type: "function",
					function: {
						name: typeof part.toolName === "string" ? part.toolName : "",
						arguments: JSON.stringify(part.input ?? null),
					},
				}));
			return [
				{
					role: "assistant",
					...(content.length > 0 ? { content } : {}),
					...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
				},
			];
		}
		case "tool":
			return parts.map(
				(part): RelayJson =>
					part.type === "tool-result"
						? {
								role: "tool",
								tool_call_id:
									typeof part.toolCallId === "string" ? part.toolCallId : "",
								content: decodeToolOutput(part.output),
							}
						: {
								role: "provider_native",
								provider: "cline",
								kind: "tool_message_part",
								value: part,
							},
			);
		default:
			return [];
	}
}

function decodeTools(tools: RelayJson | undefined): RelayJson[] {
	if (!Array.isArray(tools)) return [];
	return tools.filter(isObject).flatMap((tool) =>
		typeof tool.name === "string"
			? [
					{
						type: "function",
						function: {
							name: tool.name,
							...stringField(tool, "description"),
							...(tool.inputSchema !== undefined && tool.inputSchema !== null
								? { parameters: tool.inputSchema }
								: {}),
						},
					},
				]
			: [],
	);
}

function decodeParams(options: RelayJson | undefined): JsonObject | undefined {
	if (!isObject(options)) return undefined;
	const params: JsonObject = {};
	if (typeof options.temperature === "number") {
		params.temperature = options.temperature;
	}
	const maxTokens = options.maxTokensPerTurn;
	if (
		typeof maxTokens === "number" &&
		Number.isSafeInteger(maxTokens) &&
		maxTokens >= 0
	) {
		params.max_tokens = maxTokens;
	}
	return Object.keys(params).length > 0 ? params : undefined;
}

function decodeWithSources(
	clineRequest: JsonObject & { messages: RelayJson[] },
): {
	annotated: JsonObject;
	sources: number[];
} {
	const messages: RelayJson[] = [];
	const sources: number[] = [];
	clineRequest.messages.forEach((message, index) => {
		for (const decoded of decodeMessage(message)) {
			messages.push(decoded);
			sources.push(index);
		}
	});
	const annotated: JsonObject = { messages };
	if (typeof clineRequest.system_prompt === "string") {
		annotated.instructions = clineRequest.system_prompt;
	}
	const params = decodeParams(clineRequest.options);
	if (params) annotated.params = params;
	const tools = decodeTools(clineRequest.tools);
	if (tools.length > 0) annotated.tools = tools;
	return { annotated, sources };
}

export function decodeClineRequest(request: RelayJson): RelayJson {
	const clineRequest = clineRequestOf(request);
	return clineRequest
		? decodeWithSources(clineRequest).annotated
		: { messages: [] };
}

function trimmedMessageCount(
	annotated: RelayJson | undefined,
	baseline: JsonObject,
	sources: number[],
): number | undefined {
	if (!isObject(annotated) || !Array.isArray(annotated.messages))
		return undefined;
	const baselineMessages = baseline.messages as RelayJson[];
	const dropped = baselineMessages.length - annotated.messages.length;
	if (dropped <= 0 || sources[dropped] === sources[dropped - 1]) {
		return undefined;
	}
	const sameFields = jsonEqual(
		{ ...annotated, messages: [] },
		{ ...baseline, messages: [] },
	);
	return sameFields &&
		jsonEqual(annotated.messages, baselineMessages.slice(dropped))
		? dropped
		: undefined;
}

export function encodeClineRequest(argument: RelayJson): RelayJson {
	const original = isObject(argument) ? argument.original : undefined;
	const annotated = isObject(argument) ? argument.annotated : undefined;
	const clineRequest = clineRequestOf(original);
	if (clineRequest && isObject(original) && isObject(original.content)) {
		const { annotated: baseline, sources } = decodeWithSources(clineRequest);
		if (jsonEqual(annotated, baseline)) return original;
		const dropped = trimmedMessageCount(annotated, baseline, sources);
		if (dropped !== undefined) {
			const firstKept = sources[dropped] ?? 0;
			const history = isObject(clineRequest.history)
				? clineRequest.history
				: undefined;
			const omitted =
				typeof history?.omitted_messages === "number"
					? history.omitted_messages
					: 0;
			return {
				...original,
				content: {
					...original.content,
					cline_request: {
						...clineRequest,
						messages: clineRequest.messages.slice(firstKept),
						...(history
							? {
									history: {
										...history,
										omitted_messages: omitted + firstKept,
									},
								}
							: {}),
					},
				},
			};
		}
	}
	return {
		headers:
			isObject(original) && isObject(original.headers) ? original.headers : {},
		content: { cline_request: { omitted: true, reason: "sanitized" } },
	};
}
