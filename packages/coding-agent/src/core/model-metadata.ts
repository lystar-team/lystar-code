import { type AnyModel, type Api, isModelType, type Model, type Provider } from "@earendil-works/pi-ai";
import { ModelsDevCatalog } from "@earendil-works/pi-ai/utils/models-dev";
import { getFileRevision, normalizePath } from "../utils/paths.ts";
import { FileAuthStorageBackend } from "./auth-storage.ts";
import type { ModelsJsonProvider } from "./model-config.ts";
import { applyModelOverride, type ProviderConfigInput } from "./provider-composer.ts";

// One immutable directory per process. Do not retain a second multi-megabyte JSON string.
let cachedCatalog: { path: string; revision: string; catalog: ModelsDevCatalog } | undefined;

/** 使用现有原子写入和文件锁保存目录，不写用户的模型配置。 */
export class ModelMetadataStore {
	private readonly storage: FileAuthStorageBackend;
	private readonly path: string;

	constructor(path: string) {
		this.path = normalizePath(path);
		this.storage = new FileAuthStorageBackend(path);
	}

	async read(signal?: AbortSignal): Promise<ModelsDevCatalog | undefined> {
		signal?.throwIfAborted();
		const cached = cachedCatalog;
		if (cached?.path === this.path && cached.revision === getFileRevision(this.path)) return cached.catalog;
		return this.storage.withLockAsync<ModelsDevCatalog | undefined>(
			async (content) => {
				if (!content) return { result: undefined };
				// A concurrent cold reader may already have parsed this revision while we waited for the lock.
				const revision = getFileRevision(this.path);
				if (cachedCatalog?.path === this.path && cachedCatalog.revision === revision)
					return { result: cachedCatalog.catalog };
				const value = JSON.parse(content) as { catalog?: unknown; checkedAt?: unknown };
				if (value.catalog === undefined) return { result: undefined };
				if (typeof value.checkedAt !== "number" || !Number.isFinite(value.checkedAt)) {
					throw new Error("models.dev 缓存缺少有效的更新时间");
				}
				const catalog = new ModelsDevCatalog(value.catalog, value.checkedAt);
				if (revision) cachedCatalog = { path: this.path, revision, catalog };
				return { result: catalog };
			},
			{ signal },
		);
	}

	write(catalog: ModelsDevCatalog, signal?: AbortSignal): Promise<void> {
		return this.storage.withLockAsync(
			async () => ({
				result: undefined,
				next: JSON.stringify({ catalog: catalog.toJSON(), checkedAt: catalog.checkedAt }),
			}),
			{ signal },
		);
	}
}

/** 能力补齐不改变供应商的认证、协议、请求地址和模型过滤逻辑。 */
export function withModelMetadata(
	provider: Provider,
	readCatalog: () => ModelsDevCatalog | undefined,
	config: ModelsJsonProvider | undefined,
	extension: ProviderConfigInput | undefined,
): Provider {
	const definitions = new Map(config?.models?.map((model) => [model.id, model]));
	const synced = new Set(config?.syncedModels ?? []);
	const extensionModelIds = new Set(extension?.models?.map((model) => model.id));
	let previousModels: readonly AnyModel[] | undefined;
	let previousCatalog: ModelsDevCatalog | undefined;
	let enriched: readonly AnyModel[] = [];
	const getAllModels = (): readonly AnyModel[] => {
		const models = provider.getAllModels?.() ?? provider.getModels();
		const catalog = readCatalog();
		if (!catalog) return models;
		if (
			catalog === previousCatalog &&
			models.length === previousModels?.length &&
			models.every((model, index) => model === previousModels?.[index])
		)
			return enriched;
		previousModels = models;
		previousCatalog = catalog;
		enriched = models.map((model): AnyModel => {
			if (!isModelType(model, "chat")) return model;
			// 扩展提供完整模型定义；保留其静态或刷新后的能力，而不是重放旧定义。
			if (extensionModelIds.has(model.id) || extension?.refreshModels) return model;
			const metadata = catalog.find(model.id, config?.catalogProvider ?? provider.id);
			if (!metadata) return model;
			let updated: Model<Api> = {
				...model,
				...metadata,
				cost: metadata.cost ? { ...model.cost, ...metadata.cost } : model.cost,
				thinkingLevelMap: metadata.thinkingLevelMap
					? { ...model.thinkingLevelMap, ...metadata.thinkingLevelMap }
					: model.thinkingLevelMap,
			};
			const definition = definitions.get(model.id);
			if (definition && !synced.has(model.id)) updated = applyModelOverride(updated, definition);
			const override = config?.modelOverrides?.[model.id];
			return override ? applyModelOverride(updated, override) : updated;
		});
		return enriched;
	};
	return {
		...provider,
		getModels: () => getAllModels().filter((model) => isModelType(model, "chat")),
		getAllModels,
	};
}
