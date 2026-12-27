/** Immutable, credential-blind models.json snapshot. */

import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Api, Model, NativeSteeringMode } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { TLocalizedValidationError } from "typebox/error";
import { stripJsonComments } from "../utils/json.ts";
import { normalizePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import {
	ModelCostSchema,
	ModelInputLimitsSchema,
	ModelInputModalitySchema,
	ModelPromptCacheSchema,
	NativeSteeringModeSchema,
	PartialModelCostSchema,
	ProviderCompatSchema,
	SystemOneCompatSchema,
	ThinkingLevelMapSchema,
} from "./pi-ai-schemas.ts";

const SamplingParamsSchema = Type.Record(Type.String(), Type.Unknown());
const SamplingParamsByThinkingLevelSchema = Type.Object(
	{
		off: Type.Optional(SamplingParamsSchema),
		minimal: Type.Optional(SamplingParamsSchema),
		low: Type.Optional(SamplingParamsSchema),
		medium: Type.Optional(SamplingParamsSchema),
		high: Type.Optional(SamplingParamsSchema),
		xhigh: Type.Optional(SamplingParamsSchema),
		max: Type.Optional(SamplingParamsSchema),
		ultra: Type.Optional(SamplingParamsSchema),
	},
	{ description: "samplingParams per thinking level, merged over samplingParams." },
);

const SamplingParamsFieldSchema = Type.Record(Type.String(), Type.Unknown(), {
	description: "Fields merged into every request body. Applies only to OpenAI-compatible APIs.",
});
const HeadersSchema = Type.Record(Type.String(), Type.String(), {
	description: "Request headers. Values resolve like apiKey.",
});

/** Model fields shared by models entries and modelOverrides entries. Defaults apply only to models entries. */
const ModelFieldDescriptions = {
	name: "Display name, also matched by --model patterns.",
	reasoning: "Whether the model supports thinking.",
	contextWindow: "Context window in tokens.",
	maxTokens: "Maximum output tokens.",
	output: 'Output modalities. Must include "image"; "text" means the model can also return text.',
} as const;

const NativeSteeringSettingSchema = Type.Union([NativeSteeringModeSchema, Type.Literal("inherit")]);
const NativeSteeringFailureSchema = Type.Object({
	modelId: Type.String({ minLength: 1 }),
	baseUrl: Type.String({ minLength: 1 }),
	api: Type.String({ minLength: 1 }),
});

/** An image model's output modalities, with the default a models entry fills in. */
function modelOutputSchema(defaultValue?: ["image"]) {
	return Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]), {
		contains: Type.Literal("image"),
		description: ModelFieldDescriptions.output,
		...(defaultValue && { default: defaultValue }),
	});
}

/** The ID and name every models entry has, listed before its api. */
const ModelIdentityFields = {
	id: Type.String({ minLength: 1, description: "Model ID sent to the API." }),
	name: Type.Optional(Type.String({ minLength: 1, description: ModelFieldDescriptions.name })),
};

/** The other fields every models entry has, whatever its type. */
const ModelDefinitionFields = {
	baseUrl: Type.Optional(Type.String({ minLength: 1, description: "Overrides the provider baseUrl." })),

	input: Type.Optional(Type.Array(ModelInputModalitySchema, { default: ["text"] })),
	inputLimits: Type.Optional(ModelInputLimitsSchema),
	cost: Type.Optional(ModelCostSchema),
	headers: Type.Optional(HeadersSchema),
};

/** The api of image and classifier entries: the provider api describes its chat models. */
const NonChatApiSchema = Type.Optional(
	Type.String({
		minLength: 1,
		description:
			"API for this model. Required unless the entry replaces the provider's model of the same type and ID, whose api it then keeps; the provider api applies to chat models only.",
	}),
);

const ChatModelDefinitionSchema = Type.Object({
	type: Type.Optional(Type.Literal("chat", { default: "chat", description: "A chat model." })),
	...ModelIdentityFields,
	api: Type.Optional(Type.String({ minLength: 1, description: "Overrides the provider api." })),
	...ModelDefinitionFields,
	reasoning: Type.Optional(Type.Boolean({ default: false, description: ModelFieldDescriptions.reasoning })),
	fastModeSupported: Type.Optional(Type.Boolean()),
	nativeSteering: Type.Optional(NativeSteeringSettingSchema),
	thinkingLevelMap: Type.Optional(ThinkingLevelMapSchema),
	promptCache: Type.Optional(ModelPromptCacheSchema),
	contextWindows: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { uniqueItems: true })),
	contextWindow: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, default: 128000, description: ModelFieldDescriptions.contextWindow }),
	),
	maxTokens: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, default: 16384, description: ModelFieldDescriptions.maxTokens }),
	),
	samplingParams: Type.Optional(SamplingParamsFieldSchema),
	samplingParamsByThinkingLevel: Type.Optional(SamplingParamsByThinkingLevelSchema),
	compat: Type.Optional(ProviderCompatSchema),
});

const ImageModelDefinitionSchema = Type.Object({
	type: Type.Literal("image", { description: "An image generation model." }),
	...ModelIdentityFields,
	api: NonChatApiSchema,
	...ModelDefinitionFields,
	output: Type.Optional(modelOutputSchema(["image"])),
});

const ClassifierModelDefinitionSchema = Type.Object({
	type: Type.Literal("classifier", { description: "A decision model." }),
	...ModelIdentityFields,
	api: NonChatApiSchema,
	...ModelDefinitionFields,
	contextWindow: Type.Number({ exclusiveMinimum: 0, description: ModelFieldDescriptions.contextWindow }),
	compat: Type.Optional(SystemOneCompatSchema),
});

const ModelDefinitionSchema = Type.Union([
	ChatModelDefinitionSchema,
	ImageModelDefinitionSchema,
	ClassifierModelDefinitionSchema,
]);

/** Override fields every model type has. */
const ModelOverrideFields = {
	name: Type.Optional(Type.String({ minLength: 1, description: ModelFieldDescriptions.name })),

	input: Type.Optional(Type.Array(ModelInputModalitySchema)),
	inputLimits: Type.Optional(ModelInputLimitsSchema),
	cost: Type.Optional(PartialModelCostSchema),
	headers: Type.Optional(HeadersSchema),
};

const ModelOverrideSchema = Type.Object({
	name: ModelOverrideFields.name,
	reasoning: Type.Optional(Type.Boolean({ description: ModelFieldDescriptions.reasoning })),
	fastModeSupported: Type.Optional(Type.Boolean()),
	nativeSteering: Type.Optional(NativeSteeringSettingSchema),
	thinkingLevelMap: Type.Optional(ThinkingLevelMapSchema),
	input: ModelOverrideFields.input,
	inputLimits: ModelOverrideFields.inputLimits,
	cost: ModelOverrideFields.cost,
	promptCache: Type.Optional(ModelPromptCacheSchema),
	contextWindows: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { uniqueItems: true })),
	contextWindow: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, description: ModelFieldDescriptions.contextWindow }),
	),
	maxTokens: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: ModelFieldDescriptions.maxTokens })),
	samplingParams: Type.Optional(SamplingParamsFieldSchema),
	samplingParamsByThinkingLevel: Type.Optional(SamplingParamsByThinkingLevelSchema),
	headers: ModelOverrideFields.headers,
	compat: Type.Optional(ProviderCompatSchema),
});

const ImageModelOverrideSchema = Type.Object({
	...ModelOverrideFields,
	output: Type.Optional(modelOutputSchema()),
});

const ClassifierModelOverrideSchema = Type.Object({
	...ModelOverrideFields,
	contextWindow: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, description: ModelFieldDescriptions.contextWindow }),
	),
	compat: Type.Optional(SystemOneCompatSchema),
});

/** Provider fields besides its models and model override maps. */
const ProviderFields = {
	name: Type.Optional(Type.String({ minLength: 1, description: "Display name." })),
	baseUrl: Type.Optional(
		Type.String({ minLength: 1, description: "API base URL. Also applies to the provider's built-in models." }),
	),
	apiKey: Type.Optional(
		Type.String({
			minLength: 1,
			description: 'Literal key, "$NAME" environment interpolation, or "!command" output.',
		}),
	),
	api: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				'API for the provider\'s chat models, such as "openai-completions", "openai-responses", "anthropic-messages", or "google-generative-ai".',
		}),
	),
	catalogProvider: Type.Optional(Type.String({ minLength: 1 })),
	oauth: Type.Optional(Type.Literal("radius", { description: "OAuth login flow. Requires baseUrl." })),
	headers: Type.Optional(HeadersSchema),
	compat: Type.Optional(ProviderCompatSchema),
	authHeader: Type.Optional(
		Type.Boolean({ default: false, description: "Whether to send the resolved API key as Authorization: Bearer." }),
	),
	nativeSteering: Type.Optional(NativeSteeringModeSchema),
	nativeSteeringFailures: Type.Optional(Type.Array(NativeSteeringFailureSchema)),
};

const ProviderConfigSchema = Type.Object({
	...ProviderFields,
	models: Type.Optional(Type.Array(ModelDefinitionSchema)),
	modelOverrides: Type.Optional(Type.Record(Type.String(), ModelOverrideSchema)),
	disabledModels: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	syncedModels: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	imageModelOverrides: Type.Optional(Type.Record(Type.String(), ImageModelOverrideSchema)),
	classifierModelOverrides: Type.Optional(Type.Record(Type.String(), ClassifierModelOverrideSchema)),
});

const ImageModelProvidersSchema = Type.Record(Type.String({ minLength: 1 }), Type.String({ minLength: 1 }));

const ModelsConfigProperties = {
	providers: Type.Record(Type.String(), ProviderConfigSchema),
	imageModelProfiles: Type.Optional(
		Type.Object({
			fast: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
			standard: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
			precision: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		}),
	),
	imageModelProviders: Type.Optional(ImageModelProvidersSchema),
};

export const ModelsConfigSchema = Type.Object({
	$schema: Type.Optional(Type.String()),
	...ModelsConfigProperties,
});

/** Entry schemas rendered into docs/models-configuration.md. */
export const ModelsJsonSchemas = {
	provider: ProviderConfigSchema,
	models: {
		chat: ChatModelDefinitionSchema,
		image: ImageModelDefinitionSchema,
		classifier: ClassifierModelDefinitionSchema,
	},
	modelOverride: ModelOverrideSchema,
	imageModelOverride: ImageModelOverrideSchema,
	classifierModelOverride: ClassifierModelOverrideSchema,
};

const validateModelsConfig = Compile(ModelsConfigSchema);

/**
 * models.json with its models entries left open. Each entry matches one of three schemas; errors are
 * reported against the one its `type` selects, not against all three.
 */
const ModelsConfigShapeSchema = Type.Object({
	$schema: Type.Optional(Type.String()),
	providers: Type.Record(
		Type.String(),
		Type.Object({
			...ProviderFields,
			models: Type.Optional(Type.Array(Type.Unknown())),
			modelOverrides: Type.Optional(Type.Record(Type.String(), ModelOverrideSchema)),
			imageModelOverrides: Type.Optional(Type.Record(Type.String(), ImageModelOverrideSchema)),
			classifierModelOverrides: Type.Optional(Type.Record(Type.String(), ClassifierModelOverrideSchema)),
		}),
	),
});

const modelDefinitionSchemas = {
	chat: ChatModelDefinitionSchema,
	image: ImageModelDefinitionSchema,
	classifier: ClassifierModelDefinitionSchema,
};

export type ModelsJsonModel = Static<typeof ModelDefinitionSchema>;
export type ModelsJsonModelOverride = Static<typeof ModelOverrideSchema>;
export type ModelsJsonImageModelOverride = Static<typeof ImageModelOverrideSchema>;
export type ModelsJsonClassifierModelOverride = Static<typeof ClassifierModelOverrideSchema>;
export type ModelsJsonProvider = Static<typeof ProviderConfigSchema>;
export type ModelsJsonImageModelProviders = Static<typeof ImageModelProvidersSchema>;
type ModelsJson = Static<typeof ModelsConfigSchema>;

function parseModelsJson(content: string, path: string): ModelsJson {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripJsonComments(content));
	} catch (error) {
		throw new Error(
			`Failed to parse models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${path}`,
		);
	}
	if (!validateModelsConfig.Check(parsed)) {
		const errors = modelsConfigErrors(parsed).join("\n") || "Unknown schema error";
		throw new Error(`Invalid models.json schema:\n${errors}\n\nFile: ${path}`);
	}
	return parsed as ModelsJson;
}

function writeModelsJson(path: string, config: ModelsJson): void {
	const directory = dirname(path);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const temporaryPath = join(directory, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
	let file: number | undefined;
	try {
		file = openSync(temporaryPath, "wx", 0o600);
		writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
		fsyncSync(file);
		closeSync(file);
		file = undefined;
		renameSync(temporaryPath, path);
		chmodSync(path, 0o600);
		if (process.platform !== "win32") {
			const directoryFile = openSync(directory, "r");
			try {
				fsyncSync(directoryFile);
			} finally {
				closeSync(directoryFile);
			}
		}
	} finally {
		if (file !== undefined) closeSync(file);
		if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
	}
}

async function updateModelsJson(path: string, update: (config: ModelsJson) => void): Promise<void> {
	const normalized = normalizePath(path);
	mkdirSync(dirname(normalized), { recursive: true, mode: 0o700 });
	if (!existsSync(normalized)) writeModelsJson(normalized, { providers: {} });
	const release = await lockfile.lock(normalized, { realpath: false });
	try {
		const config = parseModelsJson(readFileSync(normalized, "utf-8"), normalized);
		update(config);
		if (!validateModelsConfig.Check(config)) throw new Error(`Invalid models.json update\n\nFile: ${normalized}`);
		writeModelsJson(normalized, config);
	} finally {
		await release();
	}
}

export function resolveNativeSteering(
	provider: ModelsJsonProvider | undefined,
	modelId: string,
	fallback?: NativeSteeringMode,
): NativeSteeringMode {
	const setting =
		provider?.modelOverrides?.[modelId]?.nativeSteering ??
		provider?.models?.find(
			(model): model is Extract<ModelsJsonModel, { type?: "chat" }> =>
				(model.type === undefined || model.type === "chat") && model.id === modelId,
		)?.nativeSteering;
	if (setting === "inherit") return provider?.nativeSteering ?? "auto";
	return setting ?? provider?.nativeSteering ?? fallback ?? "auto";
}

export function isNativeSteeringUnavailable(
	provider: ModelsJsonProvider | undefined,
	model: Pick<Model<Api>, "id" | "baseUrl" | "api">,
): boolean {
	return (
		provider?.nativeSteeringFailures?.some(
			(failure) =>
				failure.modelId === model.id &&
				failure.baseUrl === model.baseUrl.replace(/\/+$/u, "") &&
				failure.api === model.api,
		) ?? false
	);
}

function clearNativeSteeringFailures(provider: ModelsJsonProvider, modelId?: string): void {
	const failures = modelId
		? provider.nativeSteeringFailures?.filter((failure) => failure.modelId !== modelId)
		: undefined;
	if (failures?.length) provider.nativeSteeringFailures = failures;
	else delete provider.nativeSteeringFailures;
}

export async function saveModelsJsonNativeSteeringFailure(modelsJsonPath: string, model: Model<Api>): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = config.providers[model.provider] ?? {};
		if (!isNativeSteeringUnavailable(provider, model)) {
			provider.nativeSteeringFailures = [
				...(provider.nativeSteeringFailures ?? []),
				{ modelId: model.id, baseUrl: model.baseUrl.replace(/\/+$/u, ""), api: model.api },
			];
		}
		config.providers[model.provider] = provider;
	});
}

export async function resetModelsJsonNativeSteering(modelsJsonPath: string, providerId: string): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = config.providers[providerId];
		if (!provider) return;
		clearNativeSteeringFailures(provider);
		if (Object.keys(provider).length === 0) delete config.providers[providerId];
	});
}

export async function saveModelsJsonProvider(
	modelsJsonPath: string,
	providerId: string,
	provider: ModelsJsonProvider,
): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		config.providers[providerId] = { ...config.providers[providerId], ...structuredClone(provider) };
		clearNativeSteeringFailures(config.providers[providerId]);
	});
}

export async function saveModelsJsonImageModelProvidersConfig(
	modelsJsonPath: string,
	imageModelProviders: ModelsJsonImageModelProviders,
	profiles?: ImageProfiles,
): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		if (Object.keys(imageModelProviders).length === 0) delete config.imageModelProviders;
		else config.imageModelProviders = structuredClone(imageModelProviders);
		if (profiles) config.imageModelProfiles = structuredClone(profiles);
	});
}

export async function clearModelsJsonImageModelProvidersConfig(modelsJsonPath: string): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		delete config.imageModelProviders;
		delete config.imageModelProfiles;
	});
}
export async function saveModelsJsonModel(
	modelsJsonPath: string,
	providerId: string,
	model: ModelsJsonModel,
): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = config.providers[providerId] ?? {};
		clearNativeSteeringFailures(provider, model.id);
		const models = [...(provider.models ?? [])];
		const index = models.findIndex((candidate) => candidate.id === model.id);
		if (index >= 0) models[index] = structuredClone(model);
		else models.push(structuredClone(model));
		config.providers[providerId] = { ...provider, models };
	});
}

export async function saveModelsJsonModels(
	modelsJsonPath: string,
	providerId: string,
	models: readonly ModelsJsonModel[],
): Promise<void> {
	if (models.length === 0) return;
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = config.providers[providerId] ?? {};
		const current = [...(provider.models ?? [])];
		for (const model of models) {
			clearNativeSteeringFailures(provider, model.id);
			const index = current.findIndex((candidate) => candidate.id === model.id);
			if (index >= 0) current[index] = structuredClone(model);
			else current.push(structuredClone(model));
		}
		config.providers[providerId] = { ...provider, models: current };
	});
}

export async function saveModelsJsonModelOverride(
	modelsJsonPath: string,
	providerId: string,
	modelId: string,
	override: ModelsJsonModelOverride,
): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = config.providers[providerId] ?? {};
		clearNativeSteeringFailures(provider, modelId);
		const previous = provider.modelOverrides?.[modelId] ?? {};
		config.providers[providerId] = {
			...provider,
			modelOverrides: {
				...(provider.modelOverrides ?? {}),
				[modelId]: { ...previous, ...structuredClone(override) },
			},
		};
	});
}

export async function removeModelsJsonProvider(modelsJsonPath: string, providerId: string): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		delete config.providers[providerId];
	});
}

function stripModelsFromProvider(provider: ModelsJsonProvider, removing: ReadonlySet<string>): ModelsJsonProvider {
	const nextProvider = { ...provider };
	const models = (provider.models ?? []).filter((model) => !removing.has(model.id));
	if (models.length > 0) nextProvider.models = models;
	else delete nextProvider.models;
	const modelOverrides = Object.fromEntries(
		Object.entries(provider.modelOverrides ?? {}).filter(([modelId]) => !removing.has(modelId)),
	);
	if (Object.keys(modelOverrides).length > 0) nextProvider.modelOverrides = modelOverrides;
	else delete nextProvider.modelOverrides;
	const disabledModels = (provider.disabledModels ?? []).filter((modelId) => !removing.has(modelId));
	if (disabledModels.length > 0) nextProvider.disabledModels = disabledModels;
	else delete nextProvider.disabledModels;
	return nextProvider;
}

export async function removeModelsJsonModels(
	modelsJsonPath: string,
	providerId: string,
	modelIds: readonly string[],
): Promise<void> {
	if (modelIds.length === 0) return;
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = config.providers[providerId];
		if (!provider) return;
		config.providers[providerId] = stripModelsFromProvider(provider, new Set(modelIds));
	});
}

/** 把模型的配置整体迁到新 ID：旧 ID 的定义、覆盖与禁用记录一并清理。 */
export async function renameModelsJsonModel(
	modelsJsonPath: string,
	providerId: string,
	previousId: string,
	model: ModelsJsonModel,
): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = stripModelsFromProvider(config.providers[providerId] ?? {}, new Set([previousId, model.id]));
		clearNativeSteeringFailures(provider, previousId);
		clearNativeSteeringFailures(provider, model.id);
		config.providers[providerId] = {
			...provider,
			models: [...(provider.models ?? []), structuredClone(model)],
		};
	});
}

export async function setModelsJsonModelDisabled(
	modelsJsonPath: string,
	providerId: string,
	modelId: string,
	disabled: boolean,
): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = config.providers[providerId] ?? {};
		const disabledModels = new Set(provider.disabledModels ?? []);
		if (disabled) disabledModels.add(modelId);
		else disabledModels.delete(modelId);
		const nextProvider = { ...provider };
		if (disabledModels.size > 0) nextProvider.disabledModels = [...disabledModels];
		else delete nextProvider.disabledModels;
		if (Object.keys(nextProvider).length === 0) delete config.providers[providerId];
		else config.providers[providerId] = nextProvider;
	});
}

export async function saveModelsJsonSyncedModels(
	modelsJsonPath: string,
	providerId: string,
	modelIds: readonly string[],
): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = config.providers[providerId];
		if (!provider) return;
		const nextProvider = { ...provider };
		if (modelIds.length > 0) nextProvider.syncedModels = [...modelIds];
		else delete nextProvider.syncedModels;
		config.providers[providerId] = nextProvider;
	});
}

export async function clearModelsJsonProviderCatalogProvider(
	modelsJsonPath: string,
	providerId: string,
): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = config.providers[providerId];
		if (!provider?.catalogProvider) return;
		const nextProvider = { ...provider };
		delete nextProvider.catalogProvider;
		config.providers[providerId] = nextProvider;
	});
}

export async function clearModelsJsonModelOverride(
	modelsJsonPath: string,
	providerId: string,
	modelId: string,
): Promise<void> {
	await updateModelsJson(modelsJsonPath, (config) => {
		const provider = config.providers[providerId];
		if (!provider?.modelOverrides?.[modelId]) return;
		const modelOverrides = { ...provider.modelOverrides };
		clearNativeSteeringFailures(provider, modelId);
		delete modelOverrides[modelId];
		const nextProvider = { ...provider };
		if (Object.keys(modelOverrides).length > 0) nextProvider.modelOverrides = modelOverrides;
		else delete nextProvider.modelOverrides;
		config.providers[providerId] = nextProvider;
	});
}

function formatValidationPath(error: TLocalizedValidationError): string {
	if (error.keyword === "required") {
		const requiredProperties = (error.params as { requiredProperties?: string[] }).requiredProperties;
		const requiredProperty = requiredProperties?.[0];
		if (requiredProperty) {
			const basePath = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
			return basePath ? `${basePath}.${requiredProperty}` : requiredProperty;
		}
	}
	const path = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
	return path || "root";
}

/** The schema errors of a models.json value, one line each. Runs only for a file that failed validation. */
function modelsConfigErrors(value: unknown): string[] {
	// Compiled here, not at startup: they serve only a file that failed validation.
	const lines = [...Compile(ModelsConfigShapeSchema).Errors(value)].map(formatValidationError);
	// The value failed validation, so any part of it may be malformed: walk only what is there.
	const providers = isRecord(value) && isRecord(value.providers) ? value.providers : {};
	for (const [providerId, provider] of Object.entries(providers)) {
		const models = isRecord(provider) && Array.isArray(provider.models) ? provider.models : [];
		const path = `/providers/${providerId.replaceAll("~", "~0").replaceAll("/", "~1")}/models`;
		for (const [index, entry] of models.entries()) lines.push(...modelEntryErrors(entry, `${path}/${index}`));
	}
	return lines;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatValidationError(error: TLocalizedValidationError): string {
	return `  - ${formatValidationPath(error)}: ${error.message}`;
}

/** The errors of one models entry against the schema its `type` (omitted: chat) selects. */
function modelEntryErrors(entry: unknown, path: string): string[] {
	const type = isRecord(entry) ? entry.type : undefined;
	const selected = type === undefined ? "chat" : type;
	if (selected !== "chat" && selected !== "image" && selected !== "classifier") {
		return [`  - ${path.slice(1).replaceAll("/", ".")}.type: must be "chat", "image" or "classifier"`];
	}
	const validator = Compile(modelDefinitionSchemas[selected]);
	return [...validator.Errors(entry)].map((error) =>
		formatValidationError({ ...error, instancePath: `${path}${error.instancePath}` }),
	);
}

function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	for (const child of Object.values(value)) deepFreeze(child);
	return Object.freeze(value);
}

type ImageProfiles = Partial<Record<"fast" | "standard" | "precision", string[]>>;

/** One immutable load of models.json. */
export class ModelConfig {
	// Keep only the last immutable parse; still read the file to observe edits even with unchanged timestamps.
	private static lastLoad?: { path: string; content: string; config: ModelConfig };
	private readonly providers: ReadonlyMap<string, ModelsJsonProvider>;
	private readonly imageModelProviders: ModelsJsonImageModelProviders | undefined;
	readonly imageModelProfiles?: ImageProfiles;
	private readonly error: string | undefined;

	private constructor(
		providers: ReadonlyMap<string, ModelsJsonProvider>,
		imageModelProviders?: ModelsJsonImageModelProviders,
		error?: string,
		profiles?: ImageProfiles,
	) {
		this.providers = providers;
		this.imageModelProviders = imageModelProviders;
		this.imageModelProfiles = profiles;
		this.error = error;
	}

	static async load(modelsJsonPath: string | undefined): Promise<ModelConfig> {
		if (!modelsJsonPath) return new ModelConfig(new Map());
		const path = normalizePath(modelsJsonPath);
		let content: string;
		try {
			content = await readFile(path, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return new ModelConfig(new Map());
			return new ModelConfig(
				new Map(),
				undefined,
				`Failed to load models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${path}`,
			);
		}

		if (ModelConfig.lastLoad?.path === path && ModelConfig.lastLoad.content === content)
			return ModelConfig.lastLoad.config;
		let config: ModelsJson;
		try {
			config = parseModelsJson(stripBom(content), path);
		} catch (error) {
			return new ModelConfig(new Map(), undefined, error instanceof Error ? error.message : String(error));
		}

		const providers = new Map<string, ModelsJsonProvider>();
		for (const [providerId, provider] of Object.entries(config.providers)) {
			providers.set(providerId, deepFreeze(structuredClone(provider)));
		}
		const imageModelProviders = config.imageModelProviders
			? deepFreeze(structuredClone(config.imageModelProviders))
			: undefined;
		const result = new ModelConfig(providers, imageModelProviders, undefined, deepFreeze(config.imageModelProfiles));
		ModelConfig.lastLoad = { path, content, config: result };
		return result;
	}

	getProvider(providerId: string): ModelsJsonProvider | undefined {
		return this.providers.get(providerId);
	}

	getImageModelProviders(): ModelsJsonImageModelProviders | undefined {
		return this.imageModelProviders;
	}

	getProviderIds(): readonly string[] {
		return [...this.providers.keys()];
	}

	getError(): string | undefined {
		return this.error;
	}
}
