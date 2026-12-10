import type { AgentMessage } from "@cline/shared";
import { describe, expect, it } from "vitest";
import type { RelayJson } from "./contracts";
import { projectModelRequestForRelay } from "./projection";
import {
	decodeClineRequest,
	encodeClineRequest,
	requestCodecSupported,
} from "./request-codec";

const IMAGE_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
const SANITIZED = {
	headers: {},
	content: { cline_request: { omitted: true, reason: "sanitized" } },
};

function message(
	id: string,
	role: AgentMessage["role"],
	content: AgentMessage["content"],
): AgentMessage {
	return { id, role, content, createdAt: 0 };
}

function projectedRequest(): RelayJson {
	return projectModelRequestForRelay({
		systemPrompt: "You are Cline.",
		messages: [
			message("u1", "user", [
				{ type: "text", text: "Read src/app.ts" },
				{ type: "file", path: "notes.md", content: "context" },
			]),
			message("a1", "assistant", [
				{ type: "reasoning", text: "I need the file first." },
				{ type: "text", text: "Reading it now." },
				{
					type: "tool-call",
					toolCallId: "call_1",
					toolName: "read_files",
					input: { path: "src/app.ts" },
				},
				{
					type: "tool-call",
					toolCallId: "call_2",
					toolName: "read_files",
					input: { path: "logo.png" },
				},
			]),
			message("t1", "tool", [
				{
					type: "tool-result",
					toolCallId: "call_1",
					toolName: "read_files",
					output: "export const x = 1;",
				},
				{
					type: "tool-result",
					toolCallId: "call_2",
					toolName: "read_files",
					output: [
						{ type: "text", text: "Read image" },
						{ type: "image", data: IMAGE_DATA, mediaType: "image/png" },
					],
				},
			]),
			message("u2", "user", [
				{ type: "text", text: "Now add a test." },
				{ type: "image", image: IMAGE_DATA, mediaType: "image/png" },
			]),
		],
		tools: [
			{
				name: "read_files",
				description: "Read files",
				inputSchema: { type: "object" },
			},
		],
		options: {
			temperature: 0.2,
			maxTokensPerTurn: 1024,
			thinking: { type: "enabled" },
		},
	}).value;
}

type ProjectedClineRequest = {
	messages: Array<{ id: string }>;
	history: { total_messages: number; omitted_messages: number };
};

function clineRequest(value: RelayJson): ProjectedClineRequest {
	return (
		value as unknown as { content: { cline_request: ProjectedClineRequest } }
	).content.cline_request;
}

function reversedKeys(value: RelayJson): RelayJson {
	if (Array.isArray(value)) return value.map(reversedKeys);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.reverse()
			.map(([key, item]) => [key, reversedKeys(item)]),
	);
}

describe("NemoRelay Cline request codec", () => {
	it("decodes a projected request into Relay's annotated request without media bytes", () => {
		expect(decodeClineRequest(projectedRequest())).toEqual({
			instructions: "You are Cline.",
			params: { temperature: 0.2, max_tokens: 1024 },
			tools: [
				{
					type: "function",
					function: {
						name: "read_files",
						description: "Read files",
						parameters: { type: "object" },
					},
				},
			],
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Read src/app.ts" },
						{ type: "file", file: { path: "notes.md", content: "context" } },
					],
				},
				{
					role: "assistant",
					content: [
						{
							type: "provider_native",
							provider: "cline",
							kind: "reasoning",
							value: { reasoning: "I need the file first." },
						},
						{ type: "text", text: "Reading it now." },
					],
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: {
								name: "read_files",
								arguments: '{"path":"src/app.ts"}',
							},
						},
						{
							id: "call_2",
							type: "function",
							function: {
								name: "read_files",
								arguments: '{"path":"logo.png"}',
							},
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call_1",
					content: "export const x = 1;",
				},
				{
					role: "tool",
					tool_call_id: "call_2",
					content: [
						{ type: "text", text: "Read image" },
						{
							type: "image",
							image: { omitted: true, media_type: "image/png" },
						},
					],
				},
				{
					role: "user",
					content: [
						{ type: "text", text: "Now add a test." },
						{
							type: "image",
							image: { omitted: true, media_type: "image/png" },
						},
					],
				},
			],
		});
	});

	it("skips projection markers and returns an empty annotation for anything else", () => {
		const request = projectedRequest();
		const withMarker = structuredClone(request) as {
			content: { cline_request: { messages: RelayJson[] } };
		};
		withMarker.content.cline_request.messages.unshift({
			omitted: true,
			reason: "payload_truncated",
		});

		expect(decodeClineRequest(withMarker)).toEqual(decodeClineRequest(request));
		expect(
			decodeClineRequest({
				headers: {},
				content: {
					cline_request: { omitted: true, reason: "projection_failed" },
				},
			}),
		).toEqual({ messages: [] });
		expect(decodeClineRequest(null)).toEqual({ messages: [] });
	});

	it("returns the original request for an unchanged annotation, whatever its key order", () => {
		const original = projectedRequest();
		const annotated = reversedKeys(decodeClineRequest(original));

		expect(encodeClineRequest({ annotated, original })).toBe(original);
	});

	it("trims the projected history the way Relay trims the annotation", () => {
		const original = projectedRequest();
		const baseline = decodeClineRequest(original) as {
			messages: Array<{ role: string }>;
		};
		const lastUser = baseline.messages
			.map((item) => item.role)
			.lastIndexOf("user");
		const annotated = {
			...baseline,
			messages: baseline.messages.slice(lastUser),
		};
		const encoded = encodeClineRequest({ annotated, original });

		expect(clineRequest(encoded).messages.map((item) => item.id)).toEqual([
			"u2",
		]);
		expect(clineRequest(encoded).history).toEqual({
			total_messages: 4,
			omitted_messages: 3,
		});
		expect(decodeClineRequest(encoded)).toEqual(annotated);
	});

	it("omits the request content for any other edit, such as a redaction", () => {
		const original = projectedRequest();
		const baseline = decodeClineRequest(original) as {
			messages: RelayJson[];
		};
		const redacted = JSON.parse(
			JSON.stringify(baseline).replace("Read src/app.ts", "[REDACTED]"),
		);
		const splitsAToolMessage = {
			...baseline,
			messages: baseline.messages.slice(3),
		};

		expect(encodeClineRequest({ annotated: redacted, original })).toEqual(
			SANITIZED,
		);
		expect(
			encodeClineRequest({ annotated: splitsAToolMessage, original }),
		).toEqual(SANITIZED);
	});

	it.each([
		[{ node: "24.13.1" }, true],
		[{ node: "24.21.0" }, true],
		[{ node: "25.4.0" }, true],
		[{ node: "24.13.0" }, false],
		[{ node: "22.23.5" }, false],
		[{ node: "24.21.0", bun: "1.4.4" }, false],
	])("enables the codec only on Node 24.13.1 or later: %j", (versions, expected) => {
		expect(requestCodecSupported(versions)).toBe(expected);
	});
});
