import { createHash } from "node:crypto";
import type { AgentMessage, AgentModelRequest } from "@cline/shared";
import { describe, expect, it } from "vitest";
import type { RelayJson } from "./contracts";
import { projectJson, projectModelRequestForRelay } from "./projection";
import { NemoRelayRuntimeManager } from "./runtime";
import { agentResult, createRelayHarness, runContext } from "./test-support";

const EVENT_LIMIT = 256 * 1024;

function jsonBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function textMessage(
	id: string,
	role: AgentMessage["role"],
	text: string,
): AgentMessage {
	return {
		id,
		role,
		content: [{ type: "text", text }],
		createdAt: 0,
		metadata: undefined,
	};
}

function session(turns: number, toolResultChars: number): AgentMessage[] {
	const messages = [textMessage("first", "user", "initial task")];
	for (let turn = 1; turn <= turns; turn += 1) {
		messages.push({
			id: `assistant-${turn}`,
			role: "assistant",
			content: [
				{ type: "text", text: `turn ${turn}` },
				{
					type: "tool-call",
					toolCallId: `call-${turn}`,
					toolName: "read_files",
					input: { path: `src/f${turn}.ts` },
				},
			],
			createdAt: turn,
		});
		messages.push({
			id: `tool-${turn}`,
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: `call-${turn}`,
					toolName: "read_files",
					output: "x".repeat(toolResultChars),
				},
			],
			createdAt: turn,
		});
	}
	messages.push(textMessage("latest", "user", "now fix the failing test"));
	return messages;
}

function modelRequest(
	messages: AgentMessage[],
	overrides: Partial<AgentModelRequest> = {},
): AgentModelRequest {
	return {
		systemPrompt: "You are Cline.",
		messages,
		tools: [
			{
				name: "read_files",
				description: "Read files",
				inputSchema: { type: "object" },
			},
		],
		options: { temperature: 0 },
		...overrides,
	};
}

type ProjectedClineRequest = {
	system_prompt?: string;
	system_prompt_chars?: number;
	system_prompt_sha256?: string;
	messages: Array<{ id: string }>;
	history: { total_messages: number; omitted_messages: number };
	tools: Array<{ name: string; description?: string }>;
};

function clineRequest(value: RelayJson): ProjectedClineRequest {
	return (
		value as unknown as { content: { cline_request: ProjectedClineRequest } }
	).content.cline_request;
}

describe("NemoRelay observable payload projection", () => {
	it.each([
		Number.NaN,
		1n,
		undefined,
		() => undefined,
		Symbol("value"),
		new Error("secret"),
		new Uint8Array([1, 2, 3]),
	])("marks lossy projection of %p as unsupported", (value) => {
		expect(projectJson(value).omissionReason).toBe("unsupported_value");
	});

	it("preserves __proto__ as data without changing the projected prototype", () => {
		const source = JSON.parse('{"__proto__":{"polluted":true},"ok":true}');
		const projected = projectJson(source);
		const value = projected.value as Record<string, unknown>;

		expect(Object.hasOwn(value, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(value, "__proto__")?.value).toEqual({
			polluted: true,
		});
		expect(value.ok).toBe(true);
		expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
		expect(projected.omissionReason).toBeUndefined();
	});

	it("never lets hostile projected values change model or tool behavior", async () => {
		const harness = createRelayHarness({ configured: true });
		const manager = new NemoRelayRuntimeManager({
			load: async () => harness.modules,
		});
		const owner = manager.acquire();
		const invalidDate = new Date(Number.NaN);
		const output = new Proxy(
			{ ok: true },
			{
				ownKeys: () => {
					throw new Error("projection canary");
				},
			},
		);
		let providerRequest: unknown;

		await owner.observeRun(runContext, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const model = instrumentation.wrapModel(
				{
					async *stream(request) {
						providerRequest = request;
						yield { type: "finish", reason: "stop" };
					},
				},
				"provider",
				"model",
			);
			const request = {
				messages: [],
				tools: [],
				options: { invalidDate },
			};
			for await (const _event of await model.stream(request)) {
				// Consume the physical stream.
			}
			expect(providerRequest).toBe(request);

			const [tool] = instrumentation.wrapTools([
				{
					name: "proxy-output",
					description: "test",
					inputSchema: {},
					execute: () => output,
				},
			]);
			await expect(
				tool.execute(
					{ invalidDate },
					{ agentId: "agent", iteration: 1, toolCallId: "call" },
				),
			).resolves.toBe(output);
			return agentResult();
		});

		expect(JSON.stringify(harness.toolEnds)).toContain("projection_failed");
		await owner.release();
	});

	it("does not invoke accessors while copying observable payloads", () => {
		let getterReads = 0;
		const payload = Object.defineProperty({ visible: true }, "secret", {
			enumerable: true,
			get() {
				getterReads += 1;
				return "do-not-read";
			},
		});
		const projected = projectJson(payload);

		expect(getterReads).toBe(0);
		expect(projected.value).toEqual({
			visible: true,
			secret: { omitted: true, reason: "accessor" },
		});
		expect(projected.omissionReason).toBe("unsupported_value");
	});

	it.each([
		["escape-heavy", '"\\\n'.repeat(30_000)],
		["non-ASCII", "日本語🙂".repeat(20_000)],
		["control-character", "\u0001".repeat(70_000)],
	])("keeps an over-limit %s payload as structured JSON within the byte limit", (_label, text) => {
		const projected = projectJson({
			text,
			reasoning: text,
			items: Array.from({ length: 300 }, () => text),
		});
		const serialized = JSON.stringify(projected.value);

		expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(EVENT_LIMIT);
		expect(serialized).not.toContain("\\ud");
		expect(projected.value).toMatchObject({
			text: expect.any(String),
			reasoning: expect.any(String),
			items: expect.any(Array),
		});
		expect(projected.omissionReason).toBe("payload_truncated");
	});

	it("keeps the head and tail of text it shortens", () => {
		const projected = projectJson(`HEAD ${"x".repeat(300_000)} TAIL`);

		expect(projected.value).toMatch(
			/^HEAD x+…\[\d+ characters omitted\]…x+ TAIL$/,
		);
		expect(projected.omissionReason).toBe("payload_truncated");
	});

	it("drops undefined properties the way JSON does, without reporting an omission", () => {
		expect(projectJson({ kept: 1, dropped: undefined })).toEqual({
			value: { kept: 1 },
		});
	});
});

describe("NemoRelay model request projection", () => {
	it("keeps a short session intact", () => {
		const messages = session(5, 2_000);
		const { value, omissionReasons } = projectModelRequestForRelay(
			modelRequest(messages),
		);
		const projected = clineRequest(value);

		expect(projected.messages.map((message) => message.id)).toEqual(
			messages.map((message) => message.id),
		);
		expect(projected.history).toEqual({
			total_messages: 12,
			omitted_messages: 0,
		});
		expect(omissionReasons).toEqual([]);
	});

	it("drops the oldest messages of a long session and keeps the newest", () => {
		const messages = session(80, 4_000);
		const { value, omissionReasons } = projectModelRequestForRelay(
			modelRequest(messages),
		);
		const kept = clineRequest(value).messages.map((message) => message.id);

		expect(jsonBytes(value)).toBeLessThanOrEqual(EVENT_LIMIT);
		expect(kept.length).toBeLessThan(messages.length);
		expect(kept).toEqual(
			messages.slice(-kept.length).map((message) => message.id),
		);
		expect(clineRequest(value).history).toEqual({
			total_messages: messages.length,
			omitted_messages: messages.length - kept.length,
		});
		expect(omissionReasons).toEqual(["history_truncated"]);
	});

	it("keeps more than 256 messages when they fit", () => {
		const projected = clineRequest(
			projectModelRequestForRelay(modelRequest(session(200, 500))).value,
		);

		expect(projected.messages).toHaveLength(402);
	});

	it("always keeps the newest message, shortened to the per-message limit", () => {
		const messages = [
			textMessage("first", "user", "hello"),
			textMessage("latest", "tool", `start ${"🙂".repeat(30_000)} end`),
		];
		const { value, omissionReasons } = projectModelRequestForRelay(
			modelRequest(messages),
		);
		const [first, latest] = clineRequest(value).messages;

		expect(first?.id).toBe("first");
		expect(latest?.id).toBe("latest");
		expect(jsonBytes(latest)).toBeLessThanOrEqual(32 * 1024);
		expect(JSON.stringify(latest)).toMatch(
			/start 🙂+…\[\d+ characters omitted\]…🙂+ end/u,
		);
		expect(JSON.stringify(latest)).not.toContain("\\ud");
		expect(omissionReasons).toEqual(["message_truncated"]);
	});

	it("keeps the head and tail of a long system prompt, with its length and hash", () => {
		const systemPrompt = `START ${"s".repeat(100_000)} END`;
		const { value, omissionReasons } = projectModelRequestForRelay(
			modelRequest([], { systemPrompt }),
		);
		const projected = clineRequest(value);

		expect(projected.system_prompt).toMatch(
			/^START s+…\[\d+ characters omitted\]…s+ END$/,
		);
		expect(jsonBytes(projected.system_prompt)).toBeLessThanOrEqual(16 * 1024);
		expect(projected.system_prompt_chars).toBe(systemPrompt.length);
		expect(projected.system_prompt_sha256).toBe(
			createHash("sha256").update(systemPrompt).digest("hex"),
		);
		expect(omissionReasons).toEqual(["system_prompt_truncated"]);
	});

	it("keeps every tool name and adds descriptions and schemas while they fit", () => {
		const tools = Array.from({ length: 40 }, (_, index) => ({
			name: `tool_${index}`,
			description: "d".repeat(2_000),
			inputSchema: { type: "object" },
		}));
		const { value, omissionReasons } = projectModelRequestForRelay(
			modelRequest([], { tools }),
		);
		const projected = clineRequest(value).tools;
		const detailed = projected.filter((tool) => tool.description);

		expect(projected.map((tool) => tool.name)).toEqual(
			tools.map((tool) => tool.name),
		);
		expect(detailed.length).toBeGreaterThan(0);
		expect(detailed.length).toBeLessThan(tools.length);
		expect(omissionReasons).toEqual(["tools_truncated"]);
	});

	it.each([
		["escape-heavy", '"\\\n'.repeat(4_000)],
		["non-ASCII", "日本語🙂".repeat(3_000)],
	])("keeps a large %s request as valid JSON within the event limit", (_label, filler) => {
		const messages = Array.from({ length: 150 }, (_, index) =>
			textMessage(
				`message-${index}`,
				index % 2 === 0 ? "assistant" : "tool",
				filler,
			),
		);
		messages.push(textMessage("latest", "user", "latest question"));
		const { value, omissionReasons } = projectModelRequestForRelay(
			modelRequest(messages, { systemPrompt: filler.repeat(10) }),
		);
		const serialized = JSON.stringify(value);
		const projected = clineRequest(value);

		expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(EVENT_LIMIT);
		expect(serialized).not.toContain("\\ud");
		expect(projected.messages.at(-1)?.id).toBe("latest");
		expect(projected.history.omitted_messages).toBe(
			messages.length - projected.messages.length,
		);
		expect(omissionReasons).toEqual(
			expect.arrayContaining(["history_truncated", "system_prompt_truncated"]),
		);
	});

	it.each([
		"界",
		"\u0001",
	])("bounds tool names by their serialized bytes: %j", (character) => {
		const request = modelRequest(
			[textMessage("latest", "user", `HEAD ${"x".repeat(40_000)} TAIL`)],
			{
				systemPrompt: "s".repeat(20_000),
				tools: Array.from({ length: 256 }, (_, index) => ({
					name: `${character.repeat(250)}${index}`,
					description: "d".repeat(20_000),
					inputSchema: { type: "object" },
				})),
			},
		);
		const original = structuredClone(request);
		const { value, omissionReasons } = projectModelRequestForRelay(request);
		const projected = clineRequest(value);

		expect(jsonBytes(value)).toBeLessThanOrEqual(EVENT_LIMIT);
		expect(projected.tools).toHaveLength(256);
		expect(projected.messages.at(-1)?.id).toBe("latest");
		expect(JSON.stringify(projected.messages.at(-1))).toMatch(/HEAD .* TAIL/);
		expect(omissionReasons).toContain("tools_truncated");
		expect(request).toEqual(original);
	});

	it("projects a 2 MB request quickly", () => {
		const request = modelRequest(session(100, 20_000), {
			systemPrompt: "s".repeat(100_000),
		});
		const started = performance.now();
		const { value } = projectModelRequestForRelay(request);

		expect(performance.now() - started).toBeLessThan(1_000);
		expect(jsonBytes(value)).toBeLessThanOrEqual(EVENT_LIMIT);
	});
});
