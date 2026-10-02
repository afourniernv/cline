import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { AgentResult, BasicLogger } from "@cline/shared";
import { resolveClientSessionSource } from "../../session/history-origin";
import { SessionSource } from "../../types/common";
import type {
	NemoRelayMode,
	NemoRelayRunContext,
	NemoRelayRunInstrumentation,
	NemoRelayRunObserver,
	NemoRelayRuntimeOwner,
	NemoRelayState,
	NemoRelaySurface,
	RelayModule,
	RelayModules,
	RelayPluginModule,
	RelayScopeHandle,
} from "./contracts";
import {
	errorSummary,
	logRelayDiagnostic,
	RelayRunInstrumentation,
} from "./instrumentation";
import { RunMetrics } from "./metrics";

export type {
	NemoRelayMode,
	NemoRelayRunContext,
	NemoRelayRunInstrumentation,
	NemoRelayRunObserver,
	NemoRelayRuntimeOwner,
	NemoRelayState,
	NemoRelaySurface,
} from "./contracts";

interface NemoRelayRuntimeManagerOptions {
	load?: () => Promise<RelayModules>;
	explicitPluginsToml?: string;
	env?: Readonly<Record<string, string | undefined>>;
}

interface OwnedActivation {
	modules: RelayModules;
	activation: Awaited<ReturnType<RelayPluginModule["initialize"]>>;
	accepting: boolean;
	operations: Set<Promise<unknown>>;
}

interface ActiveRuntime extends Omit<OwnedActivation, "activation"> {
	state: "active" | "disabled";
	/** Absent when Cline reports to a Relay activation that another host owns. */
	activation?: OwnedActivation["activation"];
}

interface InactiveRuntime {
	state: "failed" | "off" | "unsupported" | "unavailable";
	/** Refuse agent execution when continuing would bypass requested policy. */
	blockingCode?: string;
}

type RuntimeGeneration = ActiveRuntime | InactiveRuntime;

const RELAY_MODE_ENV = "CLINE_NEMO_RELAY";
const RELAY_CONFIG_ENV = "CLINE_NEMO_RELAY_PLUGINS_TOML";
const EXPLICIT_CONFIG_MISSING = "plugin.configuration_file_missing";
const HOST_CONFLICT_MESSAGES = [
	"plugin configuration is owned by an active dynamic plugin host",
	"a static plugin configuration is already active",
];

const SHUTDOWN_STEP_TIMEOUT_MS = 5_000;
const RETRY_INITIAL_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
const MAX_CWD_CHARS = 4_096;
const UNSUPPORTED_EXECUTION_REGISTRATIONS = new Set([
	"tool_conditional_execution_guardrail",
	"tool_request_intercept",
	"tool_execution_intercept",
	"llm_conditional_execution_guardrail",
	"llm_request_intercept",
	"llm_execution_intercept",
	"llm_stream_execution_intercept",
]);
const RELAY_SURFACES = new Set<string>([
	...Object.values(SessionSource),
	"automation",
	"hub",
	"sdk",
]);

function relaySurface(value: string | undefined): NemoRelaySurface | undefined {
	const normalized = value?.trim().toLowerCase();
	return normalized && RELAY_SURFACES.has(normalized)
		? (normalized as NemoRelaySurface)
		: undefined;
}

function unsupportedRegistrationKinds(
	registrations: Array<{ kind: string }>,
): string[] {
	return [
		...new Set(
			registrations
				.map((registration) => registration.kind)
				.filter((kind) => UNSUPPORTED_EXECUTION_REGISTRATIONS.has(kind)),
		),
	];
}

function unsupportedRegistrationError(kinds: string[]): Error {
	return Object.assign(
		new Error(
			`Configured NeMo Relay policy cannot be enforced by Cline's observation-only integration: ${kinds.join(", ")}`,
		),
		{ code: "CLINE_RELAY_EXECUTION_MIDDLEWARE_UNSUPPORTED" },
	);
}

function blockingRuntimeMessage(
	state: RuntimeGeneration["state"],
	code: string | undefined,
): string {
	if (state === "unsupported") {
		return "Configured NeMo Relay policy cannot be enforced by Cline's observation-only integration";
	}
	if (code === "CLINE_RELAY_HOST_CONFLICT") {
		return "Another host owns NeMo Relay, so Cline cannot activate its explicitly selected configuration";
	}
	if (code === "CLINE_RELAY_INITIALIZATION_FAILED") {
		return "NeMo Relay is installed but could not initialize; Cline will not bypass user- or system-managed policy";
	}
	if (code === "CLINE_RELAY_HOST_NOT_REPLACEABLE") {
		return "The preceding NeMo Relay host has not closed yet; Cline keeps retrying the close and will not replace it until it does";
	}
	return "The selected NeMo Relay configuration could not be activated";
}

const importRelayModule = (specifier: string): Promise<unknown> =>
	import(specifier);

function defaultRelayLoader(): Promise<RelayModules> {
	return Promise.all([
		importRelayModule("nemo-relay-node"),
		importRelayModule("nemo-relay-node/plugin"),
	]).then(([relay, plugin]) => ({
		relay: relay as unknown as RelayModule,
		plugin: plugin as unknown as RelayPluginModule,
	}));
}

function normalizeExplicitPath(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function relayConfigPaths(
	env: Readonly<Record<string, string | undefined>>,
	explicitPluginsToml: string | undefined,
): string[] {
	const xdg = env.XDG_CONFIG_HOME;
	const home = env.HOME ?? env.USERPROFILE;
	const userDir =
		xdg && isAbsolute(xdg)
			? join(xdg, "nemo-relay")
			: home !== undefined
				? join(home, ".config", "nemo-relay")
				: undefined;
	const systemDir =
		process.platform === "win32"
			? join(env.ProgramData ?? "C:\\ProgramData", "nemo-relay")
			: "/etc/nemo-relay";
	return [
		...(explicitPluginsToml
			? [explicitPluginsToml]
			: userDir
				? [join(userDir, "plugins.toml")]
				: []),
		join(systemDir, "plugins.toml"),
	];
}

function fileStamp(path: string): string | undefined {
	try {
		const stat = statSync(path);
		return `${stat.mtimeMs}:${stat.size}`;
	} catch {
		return undefined;
	}
}

function retryDelay(attempts: number): number {
	return Math.min(
		RETRY_INITIAL_MS * 2 ** Math.max(0, attempts - 1),
		RETRY_MAX_MS,
	);
}

function isRetryable(generation: RuntimeGeneration): boolean {
	return generation.state === "failed" || generation.state === "unsupported";
}

function isOwnedRuntime(
	generation: RuntimeGeneration | undefined,
): generation is ActiveRuntime & OwnedActivation {
	return (
		(generation?.state === "active" || generation?.state === "disabled") &&
		generation.activation !== undefined
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isConfigured(
	report: Awaited<ReturnType<RelayPluginModule["initialize"]>>["report"],
): boolean {
	const resolved = isRecord(report.resolved_config)
		? report.resolved_config
		: {};
	const components = Array.isArray(resolved.components)
		? resolved.components
		: [];
	const hasEnabledComponent = components.some(
		(component) =>
			isRecord(component) &&
			(component.enabled === undefined || component.enabled === true),
	);
	return (
		hasEnabledComponent ||
		report.dynamic_plugins.some((candidate) => candidate.selected)
	);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isHostConflict(error: unknown): boolean {
	const message = errorMessage(error);
	return HOST_CONFLICT_MESSAGES.some((conflict) => message.includes(conflict));
}

function classifyModuleLoadFailure(error: unknown): "failed" | "unavailable" {
	const message = errorMessage(error);
	if (
		message.includes("Cannot find package 'nemo-relay-node'") ||
		message.includes("Cannot find module 'nemo-relay-node'") ||
		message.includes("Cannot find package 'nemo-relay-node-") ||
		message.includes("Cannot find module 'nemo-relay-node-") ||
		message.includes("Failed to load native binding") ||
		message.includes("Unsupported OS") ||
		message.includes("Unsupported platform") ||
		message.includes("Unsupported architecture")
	) {
		return "unavailable";
	}
	return "failed";
}

function logState(
	logger: BasicLogger | undefined,
	state: Exclude<NemoRelayState, "uninitialized">,
	error?: unknown,
	configured = false,
): void {
	if (state === "active") {
		logRelayDiagnostic(logger, "log", "NeMo Relay integration active", {
			component: "nemo-relay",
			state,
		});
		return;
	}
	if (state === "off") {
		logRelayDiagnostic(
			logger,
			"log",
			`NeMo Relay integration is off (${RELAY_MODE_ENV}=off)`,
			{
				component: "nemo-relay",
				state,
			},
		);
		return;
	}
	if (state === "disabled") {
		logRelayDiagnostic(
			logger,
			"debug",
			"NeMo Relay found no configured components",
			{
				component: "nemo-relay",
				state,
			},
		);
		return;
	}
	if (state === "unavailable") {
		logRelayDiagnostic(
			logger,
			configured ? "log" : "debug",
			configured
				? "NeMo Relay is configured, but nemo-relay-node is not available on this runtime. It requires Node 24.13.1 or later on a supported platform."
				: "NeMo Relay is unavailable on this runtime",
			{ component: "nemo-relay", state },
		);
		return;
	}
	if (state === "unsupported") {
		logRelayDiagnostic(
			logger,
			"error",
			"Cline could not establish that the active NeMo Relay configuration is observation-only; Cline will refuse the run rather than bypass policy",
			{ component: "nemo-relay", state, error: errorSummary(error) },
		);
		return;
	}
	logRelayDiagnostic(logger, "error", "NeMo Relay initialization failed", {
		component: "nemo-relay",
		state,
		error: errorSummary(error),
	});
}

function taskOutcome(
	result: AgentResult | undefined,
	threw: boolean,
): "completed" | "aborted" | "limited" | "failed" {
	if (threw) return "failed";
	if (result?.finishReason === "completed") return "completed";
	if (result?.finishReason === "aborted") return "aborted";
	if (
		result?.finishReason === "max_iterations" ||
		result?.finishReason === "mistake_limit"
	) {
		return "limited";
	}
	return "failed";
}

async function settleWithin(
	promise: Promise<unknown>,
	timeoutMs: number,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), timeoutMs);
		timer.unref?.();
	});
	try {
		return await Promise.race([promise.then(() => true), timedOut]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function closeActivationWithin(
	activation: Awaited<ReturnType<RelayPluginModule["initialize"]>>,
	logger: BasicLogger | undefined,
	operation: string,
): Promise<boolean> {
	try {
		const closed = await settleWithin(
			activation.close(),
			SHUTDOWN_STEP_TIMEOUT_MS,
		);
		if (!closed) {
			logRelayDiagnostic(
				logger,
				"error",
				`Timed out ${operation}; leaving NeMo Relay loaded`,
				{
					component: "nemo-relay",
				},
			);
		}
		return closed;
	} catch (error) {
		logRelayDiagnostic(logger, "error", `Failed to ${operation}`, {
			component: "nemo-relay",
			error: errorSummary(error),
		});
		return false;
	}
}

export class NemoRelayRuntimeManager {
	private readonly load: () => Promise<RelayModules>;
	private readonly explicitPluginsToml?: string;
	private readonly env: Readonly<Record<string, string | undefined>>;
	private owners = 0;
	private generation?: Promise<RuntimeGeneration>;
	private activationRetry?: {
		at: number;
		attempts: number;
		fingerprint: string;
	};
	private retainedForClose?: OwnedActivation;
	private closeRetryTimer?: ReturnType<typeof setTimeout>;
	private shutdownPromise: Promise<void> = Promise.resolve();
	private loggedState?: NemoRelayState;

	constructor(options: NemoRelayRuntimeManagerOptions = {}) {
		this.load = options.load ?? defaultRelayLoader;
		this.explicitPluginsToml = options.explicitPluginsToml;
		this.env = options.env ?? process.env;
	}

	acquire(logger?: BasicLogger): NemoRelayRuntimeOwner {
		this.owners += 1;
		let released = false;
		return {
			observeRun: (context, execute) =>
				released ? execute() : this.observeRun(context, execute, logger),
			state: async () =>
				released
					? "uninitialized"
					: (await this.ensureGeneration(logger)).state,
			release: async () => {
				if (released) return;
				released = true;
				await this.release(logger);
			},
		};
	}

	borrow(logger?: BasicLogger): NemoRelayRunObserver {
		return {
			observeRun: (context, execute) => {
				if (this.owners === 0) return execute();
				return this.observeRun(context, execute, logger);
			},
		};
	}

	private async observeRun<T extends AgentResult>(
		context: NemoRelayRunContext,
		execute: (instrumentation?: NemoRelayRunInstrumentation) => Promise<T>,
		logger?: BasicLogger,
	): Promise<T> {
		const generation = await this.ensureGeneration(logger);
		if (generation.state !== "active" || !generation.accepting) {
			const blockingCode =
				"blockingCode" in generation ? generation.blockingCode : undefined;
			if (generation.state === "unsupported" || blockingCode) {
				throw Object.assign(
					new Error(blockingRuntimeMessage(generation.state, blockingCode)),
					{
						code:
							blockingCode ?? "CLINE_RELAY_EXECUTION_MIDDLEWARE_UNSUPPORTED",
					},
				);
			}
			return execute();
		}

		// Registrations can be added after plugin initialization. Recheck at the
		// admission boundary so Cline never starts a run after incompatible policy
		// has appeared in the process-wide Relay registry.
		let unsupportedKinds: string[];
		let hasSubscriber: boolean;
		try {
			const registrations = generation.modules.relay.listRuntimeRegistrations();
			unsupportedKinds = unsupportedRegistrationKinds(registrations);
			hasSubscriber = registrations.some(
				(registration) => registration.kind === "subscriber",
			);
		} catch (error) {
			logRelayDiagnostic(
				logger,
				"error",
				"Cline could not inspect active NeMo Relay registrations; refusing the run",
				{ component: "nemo-relay", error: errorSummary(error) },
			);
			throw Object.assign(
				new Error(
					"Cline could not verify that the active NeMo Relay configuration is observation-only",
				),
				{ code: "CLINE_RELAY_CONFIGURATION_UNVERIFIED" },
			);
		}
		if (unsupportedKinds.length > 0) {
			throw unsupportedRegistrationError(unsupportedKinds);
		}
		if (!generation.activation && !hasSubscriber) return execute();

		const operation = this.observeActiveRun(
			generation,
			context,
			execute,
			logger,
		);
		generation.operations.add(operation);
		void operation.then(
			() => generation.operations.delete(operation),
			() => generation.operations.delete(operation),
		);
		return operation;
	}

	private async observeActiveRun<T extends AgentResult>(
		runtime: ActiveRuntime,
		context: NemoRelayRunContext,
		execute: (instrumentation?: NemoRelayRunInstrumentation) => Promise<T>,
		logger?: BasicLogger,
	): Promise<T> {
		const { relay } = runtime.modules;
		let stack: ReturnType<RelayModule["createScopeStack"]>;
		try {
			// Ambient async context is not, by itself, a causal relationship. Cline
			// can dispatch independent sessions and queued teammate work while another
			// run's context is still active. Only an explicitly identified subagent may
			// inherit that parent; every other run starts on an isolated root stack.
			stack =
				context.isSubagent && relay.scopeStackActive()
					? relay.createScopeStackFromPropagation(
							relay.capturePropagationContext(),
						)
					: relay.createScopeStack();
		} catch (error) {
			try {
				stack = relay.createScopeStack();
			} catch {
				logRelayDiagnostic(
					logger,
					"debug",
					"Failed to create NeMo Relay run context",
					{
						component: "nemo-relay",
						error: errorSummary(error),
					},
				);
				return execute();
			}
		}

		let scopedExecution: Promise<T> | undefined;
		try {
			const wrapped = relay.withScopeStack(stack, () => {
				scopedExecution = this.observeScopedRun(
					relay,
					context,
					execute,
					logger,
				);
				return scopedExecution;
			});
			return (await wrapped) as T;
		} catch (error) {
			if (scopedExecution) return await scopedExecution;
			logRelayDiagnostic(
				logger,
				"debug",
				"Failed to enter NeMo Relay run context",
				{
					component: "nemo-relay",
					error: errorSummary(error),
				},
			);
			return execute();
		}
	}

	private async observeScopedRun<T extends AgentResult>(
		relay: RelayModule,
		context: NemoRelayRunContext,
		execute: (instrumentation?: NemoRelayRunInstrumentation) => Promise<T>,
		logger?: BasicLogger,
	): Promise<T> {
		let handle: RelayScopeHandle;
		try {
			handle = relay.pushScope(
				"cline.run",
				relay.ScopeType.Agent,
				null,
				null,
				null,
				{
					"cline.surface": context.surface,
					"cline.mode": context.mode,
					"cline.is_subagent": context.isSubagent,
					...(context.sessionId
						? { "cline.session_id": context.sessionId }
						: {}),
				},
				context.cwd ? { cwd: context.cwd } : null,
			);
		} catch (error) {
			logRelayDiagnostic(
				logger,
				"debug",
				"Failed to start NeMo Relay run observation",
				{
					component: "nemo-relay",
					error: errorSummary(error),
				},
			);
			return execute();
		}
		const metrics = new RunMetrics(relay, handle, context, (error) => {
			logRelayDiagnostic(logger, "debug", "Failed to emit NeMo Relay metric", {
				component: "nemo-relay",
				error: errorSummary(error),
			});
		});
		const startedAt = performance.now();
		metrics.runStarted();

		let result: T | undefined;
		let threw = false;
		try {
			result = await execute(
				new RelayRunInstrumentation(relay, handle, metrics, logger),
			);
			return result;
		} catch (error) {
			threw = true;
			throw error;
		} finally {
			const outcome = taskOutcome(result, threw);
			metrics.runCompleted({
				outcome,
				durationMs: performance.now() - startedAt,
				iterations: result?.iterations,
			});
			try {
				relay.popScope(handle, { outcome }, null, {
					...(outcome === "completed"
						? { "otel.status_code": "OK" }
						: outcome === "failed"
							? { "otel.status_code": "ERROR" }
							: {}),
				});
			} catch (error) {
				logRelayDiagnostic(
					logger,
					"debug",
					"Failed to finish NeMo Relay run observation",
					{
						component: "nemo-relay",
						error: errorSummary(error),
					},
				);
			}
		}
	}

	private ensureGeneration(logger?: BasicLogger): Promise<RuntimeGeneration> {
		if (this.generation && !this.retryDue()) return this.generation;
		const attempts = this.activationRetry?.attempts ?? 0;
		const fingerprint = this.configFingerprint();
		this.activationRetry = undefined;
		const generation: Promise<RuntimeGeneration> = this.shutdownPromise
			.then<RuntimeGeneration>(() =>
				this.retainedForClose
					? {
							state: "failed",
							blockingCode: "CLINE_RELAY_HOST_NOT_REPLACEABLE",
						}
					: this.initialize(logger),
			)
			.catch((error): RuntimeGeneration => {
				this.logStateChange(logger, "failed", error);
				return {
					state: "failed",
					blockingCode: "CLINE_RELAY_INITIALIZATION_FAILED",
				};
			})
			.then((settled) => {
				if (this.generation === generation && isRetryable(settled)) {
					this.activationRetry = {
						at: Date.now() + retryDelay(attempts + 1),
						attempts: attempts + 1,
						fingerprint,
					};
				}
				return settled;
			});
		this.generation = generation;
		return generation;
	}

	private retryDue(): boolean {
		const activationRetry = this.activationRetry;
		if (!activationRetry || this.retainedForClose) return false;
		return (
			Date.now() >= activationRetry.at ||
			this.configFingerprint() !== activationRetry.fingerprint
		);
	}

	private configFingerprint(): string {
		const explicitPluginsToml = normalizeExplicitPath(
			this.explicitPluginsToml ?? this.env[RELAY_CONFIG_ENV],
		);
		return JSON.stringify([
			this.env[RELAY_MODE_ENV] ?? null,
			...relayConfigPaths(this.env, explicitPluginsToml).map((path) => [
				path,
				fileStamp(path) ?? null,
			]),
		]);
	}

	private logStateChange(
		logger: BasicLogger | undefined,
		state: Exclude<NemoRelayState, "uninitialized">,
		error?: unknown,
		configured?: boolean,
	): void {
		if (state === this.loggedState) return;
		this.loggedState = state;
		logState(logger, state, error, configured);
	}

	private async initialize(logger?: BasicLogger): Promise<RuntimeGeneration> {
		if (this.env[RELAY_MODE_ENV]?.trim().toLowerCase() === "off") {
			this.logStateChange(logger, "off");
			return { state: "off" };
		}
		const explicitPluginsToml = normalizeExplicitPath(
			this.explicitPluginsToml ?? this.env[RELAY_CONFIG_ENV],
		);
		let modules: RelayModules;
		try {
			modules = await this.load();
		} catch (error) {
			const state = classifyModuleLoadFailure(error);
			this.logStateChange(
				logger,
				state,
				error,
				explicitPluginsToml !== undefined ||
					relayConfigPaths(this.env, undefined).some(
						(path) => fileStamp(path) !== undefined,
					),
			);
			return {
				state,
				...(explicitPluginsToml
					? { blockingCode: "CLINE_RELAY_CONFIGURATION_REQUIRED" }
					: state === "failed"
						? { blockingCode: "CLINE_RELAY_INITIALIZATION_FAILED" }
						: {}),
			};
		}

		let activation: Awaited<ReturnType<RelayPluginModule["initialize"]>>;
		try {
			activation = await modules.plugin.initialize(
				modules.plugin.defaultConfig(),
				explicitPluginsToml,
			);
		} catch (error) {
			const hostConflict = isHostConflict(error);
			if (hostConflict && !explicitPluginsToml)
				return this.attach(modules, logger);
			this.logStateChange(logger, "failed", error);
			return {
				state: "failed",
				blockingCode: hostConflict
					? "CLINE_RELAY_HOST_CONFLICT"
					: explicitPluginsToml
						? "CLINE_RELAY_CONFIGURATION_REQUIRED"
						: "CLINE_RELAY_INITIALIZATION_FAILED",
			};
		}

		let missingExplicitConfig: boolean;
		try {
			missingExplicitConfig =
				explicitPluginsToml !== undefined &&
				activation.report.config.diagnostics.some(
					(diagnostic) => diagnostic.code === EXPLICIT_CONFIG_MISSING,
				);
		} catch (error) {
			return this.rejectActivation(
				modules,
				activation,
				logger,
				"close Relay after configuration inspection failed",
				{
					state: "failed",
					blockingCode: "CLINE_RELAY_CONFIGURATION_REQUIRED",
				},
				error,
			);
		}
		if (missingExplicitConfig) {
			const error = new Error(
				`Selected NeMo Relay configuration could not be loaded: ${explicitPluginsToml}`,
			);
			return this.rejectActivation(
				modules,
				activation,
				logger,
				"close Relay after a missing explicit configuration",
				{
					state: "failed",
					blockingCode: "CLINE_RELAY_CONFIGURATION_REQUIRED",
				},
				error,
			);
		}

		let unsupportedKinds: string[];
		try {
			unsupportedKinds = unsupportedRegistrationKinds(
				modules.relay.listRuntimeRegistrations(),
			);
		} catch (error) {
			return this.rejectActivation(
				modules,
				activation,
				logger,
				"close Relay after registration inspection failed",
				{
					state: "failed",
					blockingCode: "CLINE_RELAY_CONFIGURATION_UNVERIFIED",
				},
				error,
			);
		}
		if (unsupportedKinds.length > 0) {
			return this.rejectActivation(
				modules,
				activation,
				logger,
				"close unsupported Relay middleware",
				{ state: "unsupported" },
				unsupportedRegistrationError(unsupportedKinds),
			);
		}

		let state: ActiveRuntime["state"];
		try {
			state = isConfigured(activation.report) ? "active" : "disabled";
		} catch (error) {
			return this.rejectActivation(
				modules,
				activation,
				logger,
				"close Relay after configuration classification failed",
				{
					state: "failed",
					blockingCode: "CLINE_RELAY_CONFIGURATION_UNVERIFIED",
				},
				error,
			);
		}
		this.logStateChange(logger, state);
		const runtime: ActiveRuntime = {
			modules,
			activation,
			state,
			accepting: true,
			operations: new Set(),
		};
		return runtime;
	}

	private attach(
		modules: RelayModules,
		logger?: BasicLogger,
	): RuntimeGeneration {
		let unsupportedKinds: string[];
		try {
			unsupportedKinds = unsupportedRegistrationKinds(
				modules.relay.listRuntimeRegistrations(),
			);
		} catch (error) {
			this.logStateChange(logger, "failed", error);
			return {
				state: "failed",
				blockingCode: "CLINE_RELAY_CONFIGURATION_UNVERIFIED",
			};
		}
		if (unsupportedKinds.length > 0) {
			this.logStateChange(
				logger,
				"unsupported",
				unsupportedRegistrationError(unsupportedKinds),
			);
			return { state: "unsupported" };
		}
		if (this.loggedState !== "active") {
			this.loggedState = "active";
			logRelayDiagnostic(
				logger,
				"log",
				"NeMo Relay is owned by another host in this process; Cline will report to that host's Relay",
				{ component: "nemo-relay", state: "active" },
			);
		}
		return { state: "active", modules, accepting: true, operations: new Set() };
	}

	private async rejectActivation(
		modules: RelayModules,
		activation: OwnedActivation["activation"],
		logger: BasicLogger | undefined,
		operation: string,
		failure: InactiveRuntime,
		error: unknown,
	): Promise<InactiveRuntime> {
		const closed = await closeActivationWithin(activation, logger, operation);
		if (!closed) {
			this.retainForClose(
				{ modules, activation, accepting: false, operations: new Set() },
				logger,
			);
		}
		this.logStateChange(logger, failure.state, error);
		return failure;
	}

	private retainForClose(
		generation: OwnedActivation,
		logger: BasicLogger | undefined,
		attempt = 1,
	): void {
		this.retainedForClose = generation;
		if (this.closeRetryTimer) return;
		this.closeRetryTimer = setTimeout(() => {
			this.closeRetryTimer = undefined;
			this.shutdownPromise = this.shutdownPromise.then(async () => {
				const retained = this.retainedForClose;
				if (!retained) return;
				try {
					if (await this.shutdown(retained, logger)) {
						this.retainedForClose = undefined;
						if (this.activationRetry) this.activationRetry.at = 0;
						return;
					}
				} catch (error) {
					logRelayDiagnostic(logger, "error", "Failed to stop NeMo Relay", {
						component: "nemo-relay",
						error: errorSummary(error),
					});
				}
				this.retainForClose(retained, logger, attempt + 1);
			});
		}, retryDelay(attempt));
		this.closeRetryTimer.unref?.();
	}

	private async shutdown(
		generation: OwnedActivation,
		logger: BasicLogger | undefined,
	): Promise<boolean> {
		generation.accepting = false;
		const drained = await settleWithin(
			Promise.allSettled([...generation.operations]),
			SHUTDOWN_STEP_TIMEOUT_MS,
		);
		if (!drained) {
			logRelayDiagnostic(
				logger,
				"error",
				"Timed out waiting for active NeMo Relay runs; leaving the activation loaded",
				{ component: "nemo-relay" },
			);
			return false;
		}
		try {
			const flushed = await settleWithin(
				generation.modules.relay.flushSubscribers(),
				SHUTDOWN_STEP_TIMEOUT_MS,
			);
			if (!flushed) {
				logRelayDiagnostic(
					logger,
					"error",
					"Timed out draining NeMo Relay subscribers; leaving the activation loaded",
					{ component: "nemo-relay" },
				);
				return false;
			}
		} catch (error) {
			logRelayDiagnostic(
				logger,
				"error",
				"Failed to flush NeMo Relay subscribers",
				{
					component: "nemo-relay",
					error: errorSummary(error),
				},
			);
		}
		return closeActivationWithin(
			generation.activation,
			logger,
			"close NeMo Relay",
		);
	}

	private async release(logger?: BasicLogger): Promise<void> {
		this.owners = Math.max(0, this.owners - 1);
		if (this.owners !== 0 || (!this.generation && !this.retainedForClose))
			return;

		const generationPromise = this.generation;
		this.generation = undefined;
		this.activationRetry = undefined;
		this.loggedState = undefined;
		const precedingClose = this.shutdownPromise;
		this.shutdownPromise = precedingClose.then(async () => {
			let generation: OwnedActivation | undefined;
			try {
				const resolvedGeneration = generationPromise
					? await generationPromise
					: undefined;
				if (
					!this.retainedForClose &&
					resolvedGeneration?.state === "active" &&
					!resolvedGeneration.activation
				) {
					resolvedGeneration.accepting = false;
					await settleWithin(
						Promise.allSettled([...resolvedGeneration.operations]),
						SHUTDOWN_STEP_TIMEOUT_MS,
					);
					return;
				}
				generation =
					this.retainedForClose ??
					(isOwnedRuntime(resolvedGeneration) ? resolvedGeneration : undefined);
				if (!generation) {
					return;
				}
				if (await this.shutdown(generation, logger)) {
					if (this.retainedForClose === generation) {
						this.retainedForClose = undefined;
					}
				} else {
					this.retainForClose(generation, logger);
				}
				return;
			} catch (error) {
				if (generation) this.retainForClose(generation, logger);
				logRelayDiagnostic(logger, "error", "Failed to stop NeMo Relay", {
					component: "nemo-relay",
					error: errorSummary(error),
				});
			}
		});
		await this.shutdownPromise;
	}
}

const processRelayRuntime = new NemoRelayRuntimeManager();

export function acquireNemoRelayRuntime(
	logger?: BasicLogger,
): NemoRelayRuntimeOwner {
	return processRelayRuntime.acquire(logger);
}

export function borrowNemoRelayRuntime(
	logger?: BasicLogger,
): NemoRelayRunObserver {
	return processRelayRuntime.borrow(logger);
}

export function resolveNemoRelayRunContext(
	config: Pick<
		import("@cline/shared").AgentConfig,
		"extensionContext" | "parentAgentId" | "schedule" | "sessionId"
	>,
	hostContext: {
		source?: string;
		originMode?: string;
		mode?: string;
		cwd?: string;
	} = {},
): NemoRelayRunContext {
	const clientName = config.extensionContext?.client?.name?.toLowerCase() ?? "";
	const source = relaySurface(hostContext.source);
	const clientSurface = relaySurface(
		resolveClientSessionSource(config.extensionContext?.client),
	);
	const surface: NemoRelaySurface =
		hostContext.originMode === "automation" ||
		config.schedule ||
		config.extensionContext?.automation
			? "automation"
			: (source ??
				(clientName === "cline-sdk" ? "sdk" : (clientSurface ?? "unknown")));

	const configuredMode =
		hostContext.mode ?? config.extensionContext?.workspace?.mode;
	const mode: NemoRelayMode =
		configuredMode === "act" ||
		configuredMode === "plan" ||
		configuredMode === "yolo" ||
		configuredMode === "zen"
			? configuredMode
			: "unknown";
	const sessionId =
		typeof config.sessionId === "string" &&
		/^[A-Za-z0-9._:-]{1,128}$/.test(config.sessionId)
			? config.sessionId
			: undefined;
	const effectiveCwd =
		hostContext.cwd ?? config.extensionContext?.workspace?.rootPath;
	const cwd =
		typeof effectiveCwd === "string" && effectiveCwd.length > 0
			? effectiveCwd.slice(0, MAX_CWD_CHARS)
			: undefined;
	return {
		surface,
		mode,
		isSubagent:
			Boolean(config.parentAgentId) ||
			source === "subagent" ||
			hostContext.originMode === "subagent",
		...(sessionId ? { sessionId } : {}),
		...(cwd ? { cwd } : {}),
	};
}
