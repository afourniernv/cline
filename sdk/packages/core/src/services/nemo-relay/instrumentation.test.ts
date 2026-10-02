import { AgentRuntime } from "@cline/agents";
import type {
	AgentModel,
	AgentModelEvent,
	AgentResult,
	AgentTool,
} from "@cline/shared";
import { describe, expect, it, vi } from "vitest";
import {
	createSkillsTool,
	type SkillsExecutorWithMetadata,
} from "../../extensions/tools";
import { registerObservedSkillsExecutor } from "../../extensions/tools/skill-invocation";
import {
	decodeClineRequest,
	encodeClineRequest,
	requestCodecSupported,
} from "./request-codec";
import {
	type NemoRelayRunInstrumentation,
	NemoRelayRuntimeManager,
} from "./runtime";
import { agentResult, createRelayHarness, runContext } from "./test-support";

const EMPTY_MODEL_REQUEST = { messages: [], tools: [] };

async function drainModel(model: AgentModel): Promise<AgentModelEvent[]> {
	const events: AgentModelEvent[] = [];
	for await (const event of await model.stream(EMPTY_MODEL_REQUEST)) {
		events.push(event);
	}
	return events;
}

async function observeWithHarness(
	harness: ReturnType<typeof createRelayHarness>,
	execute: (
		instrumentation?: NemoRelayRunInstrumentation,
	) => Promise<AgentResult>,
): Promise<AgentResult> {
	const owner = new NemoRelayRuntimeManager({
		load: async () => harness.modules,
	}).acquire();
	try {
		return await owner.observeRun(runContext, execute);
	} finally {
		await owner.release();
	}
}

async function skillsDescriptionsSentToModel(
	wrapTools: (tools: AgentTool[]) => AgentTool[],
): Promise<string[]> {
	const executor: SkillsExecutorWithMetadata = Object.assign(
		async () => "skill output",
		{ configuredSkills: [{ id: "pdf", name: "pdf", disabled: false }] },
	);
	const enableSkill: AgentTool = {
		name: "enable_skill",
		description: "test",
		inputSchema: {},
		execute: async () => {
			executor.configuredSkills?.push({
				id: "changelog",
				name: "changelog",
				disabled: false,
			});
			return "enabled";
		},
	};
	const descriptions: string[] = [];
	const model: AgentModel = {
		async *stream(request) {
			descriptions.push(
				request.tools.find((tool) => tool.name === "skills")?.description ?? "",
			);
			if (descriptions.length === 1) {
				yield {
					type: "tool-call-delta",
					toolCallId: "call-1",
					toolName: enableSkill.name,
					inputText: "{}",
				};
				yield { type: "finish", reason: "tool-calls" };
				return;
			}
			yield { type: "finish", reason: "stop" };
		},
	};
	await new AgentRuntime({
		model,
		tools: wrapTools([createSkillsTool(executor) as AgentTool, enableSkill]),
	}).run("Use a skill");
	return descriptions;
}

describe("NemoRelay runtime instrumentation", () => {
	it("observes Cline-visible model invocations and actual post-approval tool executions", async () => {
		const harness = createRelayHarness({ configured: true });
		const events: AgentModelEvent[] = [
			{ type: "text-delta", text: "hello" },
			{
				type: "usage",
				usage: { inputTokens: 3, outputTokens: 1, totalCost: 0.0125 },
			},
			{ type: "tool-call-delta", toolCallId: "model-tool-call" },
			{ type: "finish", reason: "stop" },
		];
		const model: AgentModel = {
			async *stream() {
				for (const event of events) yield event;
			},
		};
		const tool: AgentTool = {
			name: "secret-tool-name",
			description: "test",
			inputSchema: {},
			execute: async () => ({ secret: "tool-result" }),
		};

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const wrappedModel = instrumentation.wrapModel(
				model,
				"secret-provider",
				"secret-model",
			);
			const observed = await drainModel(wrappedModel);
			expect(observed).toEqual(events);

			const [wrappedTool] = instrumentation.wrapTools([tool]);
			await expect(
				wrappedTool.execute(
					{ secret: "tool-input" },
					{ agentId: "agent", iteration: 1, toolCallId: "call" },
				),
			).resolves.toEqual({ secret: "tool-result" });
			return agentResult();
		});

		expect(harness.llmStarts).toHaveLength(1);
		expect(harness.llmStarts[0]?.[0]).toBe("cline.agent_model");
		expect(harness.llmStarts[0]?.[5]).toMatchObject({
			"cline.provider_id": "secret-provider",
		});
		expect(harness.llmStarts[0]?.[1]).toMatchObject({
			content: { cline_request: expect.any(Object) },
		});
		expect(harness.llmStarts[0]?.[1]).not.toHaveProperty("content.messages");
		expect(harness.llmEnds).toHaveLength(1);
		expect(harness.toolStarts).toHaveLength(1);
		expect(harness.toolEnds).toHaveLength(1);
		expect(harness.metrics.map(({ name }) => name)).toContain(
			"cline.agent.model.completed",
		);
		expect(harness.metrics.map(({ name }) => name)).toContain(
			"cline.agent.tool.completed",
		);
		expect(harness.metrics.map(({ name }) => name)).toContain(
			"cline.agent.run.completed",
		);
		const modelCompleted = harness.metrics.find(
			({ name }) => name === "cline.agent.model.completed",
		);
		expect(modelCompleted?.measurements).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "cline.agent.model.time_to_first_event",
				}),
			]),
		);
	});

	it("records the projection version and each request omission on the model call", async () => {
		const harness = createRelayHarness({ configured: true });
		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const model = instrumentation.wrapModel(
				{
					async *stream() {
						yield { type: "finish", reason: "stop" } as const;
					},
				},
				"provider",
				"model",
			);
			const request = {
				systemPrompt: "s".repeat(100_000),
				messages: Array.from({ length: 20 }, (_, index) => ({
					id: `message-${index}`,
					role: "user" as const,
					content: [{ type: "text" as const, text: "x".repeat(20_000) }],
					createdAt: index,
				})),
				tools: [],
			};
			for await (const _event of await model.stream(request)) {
				// Consume the physical stream.
			}
			return agentResult();
		});

		expect(harness.llmStarts[0]?.[5]).toMatchObject({
			"cline.projection_version": 2,
			"cline.request_omissions": [
				"system_prompt_truncated",
				"history_truncated",
			],
		});
		expect(
			harness.metrics
				.filter(({ name }) => name === "cline.agent.observation.omitted")
				.flatMap(({ measurements }) => measurements),
		).toMatchObject([
			{ attributes: { reason: "system_prompt_truncated" } },
			{ attributes: { reason: "history_truncated" } },
		]);
	});

	it("passes Cline's request codec to Relay where the runtime supports it", async () => {
		const harness = createRelayHarness({ configured: true });
		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			await drainModel(
				instrumentation.wrapModel(
					{
						async *stream() {
							yield { type: "finish", reason: "stop" } as const;
						},
					},
					"provider",
					"model",
				),
			);
			return agentResult();
		});

		const [, , , , , , , , decode, encode] = harness.llmStarts[0] ?? [];
		expect(decode).toBe(
			requestCodecSupported() ? decodeClineRequest : undefined,
		);
		expect(encode).toBe(
			requestCodecSupported() ? encodeClineRequest : undefined,
		);
	});

	it("tracks overlapping post-approval tool executions", async () => {
		const harness = createRelayHarness({ configured: true });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started = 0;
		let bothStarted!: () => void;
		const both = new Promise<void>((resolve) => {
			bothStarted = resolve;
		});

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const [tool] = instrumentation.wrapTools([
				{
					name: "private-tool-name",
					description: "test",
					inputSchema: {},
					execute: async () => {
						started += 1;
						if (started === 2) bothStarted();
						await gate;
						return "done";
					},
				},
			]);
			const calls = ["one", "two"].map((toolCallId) =>
				tool.execute(undefined, { agentId: "agent", iteration: 1, toolCallId }),
			);
			await both;
			release();
			await Promise.all(calls);
			return agentResult();
		});

		const values = harness.metrics
			.filter(({ name }) => name === "cline.agent.tool.active")
			.flatMap(({ measurements }) =>
				(measurements as Array<{ value: number }>).map(({ value }) => value),
			);
		expect(values).toEqual([1, 1, -1, -1]);
		expect(JSON.stringify(harness.metrics)).not.toContain("private-tool-name");
	});

	it("records typed skill resolution without metric identity labels", async () => {
		const harness = createRelayHarness({ configured: true });
		const skillName = "private-skill-name";
		const failingSkillName = "private-failing-skill";
		const failureCanary = "PRIVATE_SKILL_FAILURE";
		const executor = Object.assign(async () => "fallback", {
			configuredSkills: [
				{ id: skillName, name: skillName, disabled: false },
				{ id: failingSkillName, name: failingSkillName, disabled: false },
			],
		}) as SkillsExecutorWithMetadata;
		registerObservedSkillsExecutor(executor, async (requestedSkill) => {
			if (requestedSkill === failingSkillName) {
				throw new Error(failureCanary);
			}
			return {
				output: "loaded instructions",
				observation: { outcome: "resolved", source: "standalone" },
			};
		});

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const [tool] = instrumentation.wrapTools([
				createSkillsTool(executor) as unknown as AgentTool,
			]);
			const sharedContext = {
				agentId: "agent",
				iteration: 1,
				toolCallId: "shared-skill-call",
			};
			const [resolved, failed] = await Promise.allSettled([
				tool.execute({ skill: skillName }, sharedContext),
				tool.execute({ skill: failingSkillName }, sharedContext),
			]);
			expect(resolved).toMatchObject({ status: "fulfilled" });
			expect(failed).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({ message: failureCanary }),
			});
			return agentResult();
		});

		const invocations = harness.metrics.filter(
			({ name }) => name === "cline.agent.skill.invocation",
		);
		expect(invocations).toHaveLength(2);
		expect(invocations[0]?.measurements[0]).toMatchObject({
			name: "cline.agent.skill.invocations",
			attributes: {
				outcome: "resolved",
				skill_source: "standalone",
			},
		});
		expect(invocations[1]?.measurements[0]).toMatchObject({
			attributes: { outcome: "failed" },
		});
		const run = harness.metrics.find(
			({ name }) => name === "cline.agent.run.completed",
		);
		expect(run?.measurements).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "cline.agent.run.available_skills",
					value: 2,
				}),
				expect.objectContaining({
					name: "cline.agent.run.skills_resolved",
					value: 1,
				}),
				expect.objectContaining({
					name: "cline.agent.run.skills_unresolved",
					value: 1,
				}),
			]),
		);
		expect(JSON.stringify(harness.metrics)).not.toContain(skillName);
		expect(JSON.stringify(harness.metrics)).not.toContain(failureCanary);
	});

	it("closes concurrent model streams once when they finish out of order", async () => {
		const harness = createRelayHarness({ configured: true });
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		let slowClosed = 0;
		let fastClosed = 0;

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const slow = instrumentation.wrapModel(
				{
					async *stream() {
						try {
							yield { type: "text-delta", text: "slow" } as const;
							await slowGate;
							yield { type: "finish", reason: "stop" } as const;
						} finally {
							slowClosed += 1;
						}
					},
				},
				"provider",
				"slow",
			);
			const fast = instrumentation.wrapModel(
				{
					async *stream() {
						try {
							yield { type: "finish", reason: "stop" } as const;
						} finally {
							fastClosed += 1;
						}
					},
				},
				"provider",
				"fast",
			);

			const slowDrain = drainModel(slow);
			await drainModel(fast);
			releaseSlow();
			await slowDrain;
			return agentResult();
		});

		expect([fastClosed, slowClosed]).toEqual([1, 1]);
		expect(harness.llmEnds).toHaveLength(2);
		expect(
			harness.metrics
				.filter(({ name }) => name === "cline.agent.model.active")
				.flatMap(({ measurements }) =>
					(measurements as Array<{ value: number }>).map(({ value }) => value),
				),
		).toEqual([1, 1, -1, -1]);
	});

	it("omits first-event latency for an empty model stream", async () => {
		const harness = createRelayHarness({ configured: true });

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			await drainModel(
				instrumentation.wrapModel({ async *stream() {} }, "provider", "empty"),
			);
			return agentResult();
		});

		const completed = harness.metrics.find(
			({ name }) => name === "cline.agent.model.completed",
		);
		expect(completed?.measurements).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "cline.agent.model.time_to_first_event",
				}),
			]),
		);
	});

	it("bounds tool names and call IDs without changing the executed tool", async () => {
		const harness = createRelayHarness({ configured: true });
		const longName = "n".repeat(300);
		const longCallId = "c".repeat(300);
		const execute = vi.fn(async () => "done");

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const [tool] = instrumentation.wrapTools([
				{ name: longName, description: "test", inputSchema: {}, execute },
			]);
			await expect(
				tool.execute("input", {
					agentId: "agent",
					iteration: 1,
					toolCallId: longCallId,
				}),
			).resolves.toBe("done");
			return agentResult();
		});

		expect(execute).toHaveBeenCalledWith("input", {
			agentId: "agent",
			iteration: 1,
			toolCallId: longCallId,
		});
		expect(harness.toolStarts[0]?.[0]).toBe("n".repeat(256));
		expect(harness.toolStarts[0]?.[5]).toMatchObject({
			"cline.tool_name_truncated": true,
			"cline.tool_call_id_truncated": true,
		});
		expect(harness.toolStarts[0]?.[6]).toBe("c".repeat(256));
	});

	it("sends the model the same live tool descriptions with Relay on and off", async () => {
		const withoutRelay = await skillsDescriptionsSentToModel((tools) => tools);
		const harness = createRelayHarness({ configured: true });
		let withRelay: string[] = [];

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			withRelay = await skillsDescriptionsSentToModel((tools) =>
				instrumentation.wrapTools(tools),
			);
			return agentResult();
		});

		expect(withoutRelay).toHaveLength(2);
		expect(withoutRelay[0]).toMatch(/Available skills:\n- pdf$/);
		expect(withoutRelay[1]).toMatch(/Available skills:\n- pdf\n- changelog$/);
		expect(withRelay).toEqual(withoutRelay);
		expect(harness.toolStarts).toHaveLength(1);
	});

	it("keeps the tool's getters live, its prototype, and its property attributes", async () => {
		const harness = createRelayHarness({ configured: true });
		const toolPrototype = { source: "prototype" };
		let description = "before";
		let receiver: unknown;
		const tool: AgentTool = Object.setPrototypeOf(
			{
				name: "tool",
				get description() {
					return description;
				},
				inputSchema: {},
				async execute(this: unknown) {
					receiver = this;
					return "done";
				},
			},
			toolPrototype,
		);
		Object.defineProperty(tool, "hidden", { value: "kept", enumerable: false });

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const [wrapped] = instrumentation.wrapTools([tool]);
			description = "after";
			expect(wrapped.description).toBe("after");
			expect(Object.getPrototypeOf(wrapped)).toBe(toolPrototype);
			expect(Object.keys(wrapped)).toEqual(Object.keys(tool));
			expect(Object.getOwnPropertyDescriptor(wrapped, "hidden")).toEqual(
				Object.getOwnPropertyDescriptor(tool, "hidden"),
			);
			await expect(
				wrapped.execute(undefined, {
					agentId: "agent",
					iteration: 1,
					toolCallId: "call",
				}),
			).resolves.toBe("done");
			return agentResult();
		});

		expect(receiver).toBe(tool);
		expect(harness.toolEnds).toHaveLength(1);
	});

	it("does not copy provider-redacted reasoning into Relay events", async () => {
		const harness = createRelayHarness({ configured: true });
		const canary = "SECRET_REDACTED_REASONING";

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const model = instrumentation.wrapModel(
				{
					async *stream() {
						yield {
							type: "reasoning-delta",
							text: canary,
							redacted: true,
						} as const;
						yield {
							type: "tool-call-delta",
							toolCallId: "x".repeat(513),
						} as const;
						yield { type: "finish", reason: "stop" } as const;
					},
				},
				"provider",
				"model",
			);
			await drainModel(model);
			return agentResult();
		});

		expect(JSON.stringify(harness.llmEnds)).not.toContain(canary);
		expect(JSON.stringify(harness.llmEnds)).toContain(
			"redacted_reasoning_not_projected",
		);
		expect(JSON.stringify(harness.llmEnds)).toContain(
			"tool_call_count_truncated",
		);
		expect(JSON.stringify(harness.metrics)).toContain(
			'"reason":"redacted_reasoning_not_projected"',
		);
	});

	it("records actual tool execution when starting Relay observation fails", async () => {
		const harness = createRelayHarness({ configured: true });
		harness.relay.toolCall.mockImplementationOnce(() => {
			throw new Error("observation unavailable");
		});
		let executions = 0;

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const [tool] = instrumentation.wrapTools([
				{
					name: "tool",
					description: "test",
					inputSchema: {},
					execute: async () => {
						executions += 1;
						return "done";
					},
				},
			]);
			await expect(
				tool.execute(undefined, {
					agentId: "agent",
					iteration: 1,
					toolCallId: "call",
				}),
			).resolves.toBe("done");
			return agentResult();
		});

		expect(executions).toBe(1);
		expect(harness.toolEnds).toHaveLength(0);
	});

	it("records a bounded tool error type without exporting custom error metadata", async () => {
		const harness = createRelayHarness({ configured: true });
		const failure = Object.assign(new Error("SECRET_ERROR_MESSAGE"), {
			name: "SECRET_ERROR_NAME",
			code: "SECRET_ERROR_CODE",
		});

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const [tool] = instrumentation.wrapTools([
				{
					name: "tool",
					description: "test",
					inputSchema: {},
					execute: async () => {
						throw failure;
					},
				},
			]);
			await expect(
				tool.execute(undefined, {
					agentId: "agent",
					iteration: 1,
					toolCallId: "call",
				}),
			).rejects.toBe(failure);
			return agentResult("error");
		});

		expect(harness.toolEnds[0]?.[3]).toMatchObject({
			"cline.outcome": "failed",
			"otel.status_code": "ERROR",
			"error.type": "Error",
		});
		expect(JSON.stringify(harness.toolEnds)).not.toContain("SECRET_ERROR");
	});

	it("records a yielded model error as failed without exporting its text", async () => {
		const harness = createRelayHarness({ configured: true });
		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const model = instrumentation.wrapModel(
				{
					async *stream() {
						yield {
							type: "finish",
							reason: "error",
							error: "SECRET_PROVIDER_ERROR",
							errorClass: "auth",
							errorRetryable: false,
						};
					},
				},
				"provider",
				"model",
			);
			await drainModel(model);
			return agentResult("error");
		});

		expect(harness.llmEnds[0]?.[3]).toMatchObject({
			"cline.outcome": "failed",
			"cline.error_class": "auth",
			"cline.error_retryable": false,
		});
		expect(harness.llmEnds[0]?.[3]).not.toHaveProperty("otel.status_code");
		expect(JSON.stringify(harness.llmEnds)).not.toContain(
			"SECRET_PROVIDER_ERROR",
		);
	});

	it("bounds invalid model error dimensions and ignores stale success fields", async () => {
		const harness = createRelayHarness({ configured: true });
		const canary = "SECRET_INVALID_ERROR_CLASS";

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			for (const event of [
				{
					type: "finish",
					reason: "error",
					errorClass: canary,
					errorRetryable: canary,
				},
				{
					type: "finish",
					reason: "stop",
					errorClass: "auth",
					errorRetryable: true,
				},
			] as const) {
				const model = instrumentation.wrapModel(
					{
						async *stream() {
							yield event as AgentModelEvent;
						},
					},
					"not-really-openai",
					"private-model",
				);
				await drainModel(model);
			}
			return agentResult();
		});

		expect(harness.llmStarts.map((args) => args[0])).toEqual([
			"cline.agent_model",
			"cline.agent_model",
		]);
		expect(harness.llmEnds[0]?.[3]).toMatchObject({
			"cline.error_class": "unknown",
		});
		expect(harness.llmEnds[0]?.[3]).not.toHaveProperty("cline.error_retryable");
		expect(harness.llmEnds[1]?.[3]).not.toHaveProperty("cline.error_class");
		expect(harness.llmEnds[1]?.[3]).not.toHaveProperty("cline.error_retryable");
		expect(JSON.stringify(harness.llmEnds)).not.toContain(canary);
	});

	it("accumulates repeated model usage deltas", async () => {
		const harness = createRelayHarness({ configured: true });
		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const model = instrumentation.wrapModel(
				{
					async *stream() {
						yield {
							type: "usage",
							usage: {
								inputTokens: 3,
								outputTokens: 1,
								cacheReadTokens: 2,
								cacheWriteTokens: 0,
								totalCost: 0.01,
							},
						} as const;
						yield {
							type: "usage",
							usage: {
								inputTokens: 4,
								outputTokens: 2,
								cacheReadTokens: 0,
								cacheWriteTokens: 1,
								totalCost: 0.02,
							},
						} as const;
						yield { type: "finish", reason: "stop" } as const;
					},
				},
				"provider",
				"model",
			);
			await drainModel(model);
			return agentResult();
		});

		expect(harness.llmEnds[0]?.[1]).toEqual({
			cline_response: { text: "", finish_reason: "stop", truncated: false },
			usage: {
				inputTokens: 7,
				outputTokens: 3,
				cacheReadTokens: 2,
				cacheWriteTokens: 1,
				cost_usd: 0.03,
			},
		});
	});

	it("leaves out a cost that isn't positive and usage the model didn't report", async () => {
		const harness = createRelayHarness({ configured: true });
		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			for (const usage of [
				{ inputTokens: 5, outputTokens: 2, totalCost: 0 },
				undefined,
			]) {
				const model = instrumentation.wrapModel(
					{
						async *stream() {
							if (usage) yield { type: "usage", usage } as const;
							yield { type: "finish", reason: "stop" } as const;
						},
					},
					"provider",
					"model",
				);
				await drainModel(model);
			}
			return agentResult();
		});

		expect(harness.llmEnds[0]?.[1]).toMatchObject({
			usage: { inputTokens: 5, outputTokens: 2 },
		});
		expect(harness.llmEnds[0]?.[1]).not.toHaveProperty("usage.cost_usd");
		expect(harness.llmEnds[1]?.[1]).not.toHaveProperty("usage");
	});

	it.each([
		["content-filter", "filtered"],
		["max-tokens", "limited"],
		["aborted", "aborted"],
	] as const)("records model finish reason %s as bounded outcome %s without an infrastructure error", async (finishReason, expectedOutcome) => {
		const harness = createRelayHarness({ configured: true });
		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const model = instrumentation.wrapModel(
				{
					async *stream() {
						yield { type: "finish", reason: finishReason };
					},
				},
				"provider",
				"model",
			);
			await drainModel(model);
			return agentResult();
		});

		expect(harness.llmEnds[0]?.[3]).toMatchObject({
			"cline.outcome": expectedOutcome,
		});
		expect(harness.llmEnds[0]?.[3]).not.toHaveProperty("otel.status_code");
	});

	it("closes the physical model iterator and records interruption on early return", async () => {
		const harness = createRelayHarness({ configured: true });
		let sourceClosed = false;

		await observeWithHarness(harness, async (instrumentation) => {
			if (!instrumentation) throw new Error("expected Relay instrumentation");
			const model = instrumentation.wrapModel(
				{
					async *stream() {
						try {
							yield { type: "text-delta", text: "first" } as const;
							yield { type: "text-delta", text: "second" } as const;
						} finally {
							sourceClosed = true;
						}
					},
				},
				"provider",
				"model",
			);
			const stream = await model.stream(EMPTY_MODEL_REQUEST);
			for await (const _event of stream) break;
			return agentResult("aborted");
		});

		expect(sourceClosed).toBe(true);
		expect(harness.llmEnds[0]?.[3]).toMatchObject({
			"cline.outcome": "interrupted",
		});
		expect(harness.llmEnds[0]?.[3]).not.toHaveProperty("otel.status_code");
	});
});
