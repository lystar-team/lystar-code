import { Check, ChevronDown, Search, Star } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cn } from "../../lib/utils";
import type { WorkbenchState } from "../../state/use-workbench";
import { PromptInputButton } from "../ai-elements/prompt-input";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { VirtualList } from "../ui/virtual-list";
import { THINKING_LEVEL_LABELS, visibleThinkingLevels } from "./constants";
import { formatContextTokens } from "./context-ring";
import { formatModelDisplayName } from "./model-utils";
import { ModelBrandIcon } from "./settings/model-brand-icon";

type Option = WorkbenchState["modelOptions"][number];
type Props = {
	disabled: boolean;
	modelLabel: string;
	modelsByProvider: Array<[string, Option[]]>;
	open: boolean;
	search: string;
	selectedModel?: { provider: string; id: string } | null;
	thinkingLabel?: string;
	thinkingLevel: string;
	thinkingLevels: string[];
	contextWindow: number;
	usedTokens: number;
	onOpenChange: (open: boolean) => void;
	onSearchChange: (value: string) => void;
	onSelectModel: (provider: string, id: string, contextWindow?: number) => Promise<void>;
	onSelectThinking: (level: string) => Promise<void>;
};

function keyOf(model: { provider: string; id: string }) {
	return `${model.provider}/${model.id}`;
}

function levelName(level: string) {
	return (THINKING_LEVEL_LABELS[level] ?? level).replace(/\s*\([^)]*\)\s*$/u, "").trim();
}

function readOrder(name: string): string[] {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(name) ?? "[]");
		return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

const favoritesKey = "lystar.models.favorites";
const recentKey = "lystar.models.recent";

export function ComposerRuntimeSettings(props: Props) {
	const { open, onOpenChange, modelLabel, thinkingLabel, selectedModel, modelsByProvider } = props;
	const selected = useMemo(() => modelsByProvider.find(([id]) => id === selectedModel?.provider)?.[1]
		.find((model) => model.id === selectedModel?.id), [modelsByProvider, selectedModel]);
	return <Popover open={open} onOpenChange={onOpenChange}>
		<PopoverTrigger asChild>
			<PromptInputButton disabled={props.disabled}
				aria-label={thinkingLabel ? `模型与思考强度：${modelLabel}，${thinkingLabel}` : `模型：${modelLabel}`}
				className="min-w-7 shrink gap-1.5 px-1.5 has-[>svg]:px-1.5 data-[state=open]:bg-accent">
				{selected && <ModelBrandIcon plain providerId={selected.provider} modelId={selected.id} name={selected.name} />}
				<span className="min-w-0 max-w-24 truncate md:max-w-40">{modelLabel}</span>
				{thinkingLabel && <span className="shrink-0 border-l pl-1.5 text-muted-foreground">{thinkingLabel}</span>}
				<ChevronDown className="size-3" />
			</PromptInputButton>
		</PopoverTrigger>
		<PopoverContent side="top" align="end" sideOffset={8} aria-label="模型与会话参数"
			className="grid max-h-[var(--radix-popover-content-available-height)] w-[720px] max-w-[calc(100vw-1.5rem)] grid-cols-1 overflow-auto rounded-2xl p-0 shadow-lg md:grid-cols-[48%_52%]">
			{open && <ModelPicker {...props} selected={selected} />}
		</PopoverContent>
	</Popover>;
}

function ModelPicker({ selected, search, onSearchChange, modelsByProvider, contextWindow, usedTokens, thinkingLevels, thinkingLevel, onSelectModel, onSelectThinking }: Props & { selected?: Option }) {
	const [favorites, setFavorites] = useState(() => readOrder(favoritesKey));
	const [recent] = useState(() => readOrder(recentKey));
	const [preview, setPreview] = useState<Option>();
	const [request, setRequest] = useState(0);
	const [pending, setPending] = useState(false);
	const [draft, setDraft] = useState<number>();
	const rows = useMemo(() => {
		const query = search.trim().toLowerCase();
		const priority = new Map([...new Set([...favorites, ...recent])].map((key, index) => [key, index]));
		return modelsByProvider.flatMap(([, models]) => models).filter((model) =>
			!query || `${keyOf(model)} ${model.name} ${formatModelDisplayName(model)}`.toLowerCase().includes(query))
			.sort((a, b) => (priority.get(keyOf(a)) ?? Infinity) - (priority.get(keyOf(b)) ?? Infinity));
	}, [search, modelsByProvider, favorites, recent]);
	const focus = preview && rows.includes(preview) ? preview : selected && rows.includes(selected) ? selected : rows[0];
	const current = focus === selected;
	const levels = current ? thinkingLevels : visibleThinkingLevels(focus?.supportedThinkingLevels ?? []);
	const position = draft ?? Math.max(0, levels.indexOf(thinkingLevel));
	const index = Math.round(position);
	const activeWindow = current ? contextWindow : focus?.contextWindows?.[0] ?? focus?.contextWindow;
	const windows = focus ? [...new Set([...(focus.contextWindows?.length ? focus.contextWindows : [32000, 64000, 128000, 200000, 400000]), focus.contextWindow, activeWindow ?? 0])]
		.filter((size) => size > 0 && size <= focus.contextWindow).sort((a, b) => a - b) : [];
	useEffect(() => {
		if (!selected) return;
		const key = keyOf(selected);
		localStorage.setItem(recentKey, JSON.stringify([key, ...recent.filter((id) => id !== key)].slice(0, 6)));
	}, [recent, selected]);
	const apply = async (action: () => Promise<void>) => {
		if (pending) return;
		setPending(true);
		try { await action(); } finally { setPending(false); setPreview(undefined); setDraft(undefined); }
	};
	const commitLevel = (value: number) => {
		const level = levels[Math.round(value)];
		if (!level || level === thinkingLevel) {
			setDraft(undefined);
			return;
		}
		setDraft(Math.round(value));
		void apply(() => onSelectThinking(level));
	};
	const choose = (model: Option) => {
		if (model !== selected) void apply(() => onSelectModel(model.provider, model.id));
		else setPreview(undefined);
	};
	const [target, setTarget] = useState(selected ? keyOf(selected) : undefined);
	return <>
		<div className="flex h-[min(32vh,244px)] min-h-0 min-w-0 flex-col gap-2 border-b p-3 md:h-[min(374px,var(--radix-popover-content-available-height))] md:border-r md:border-b-0">
			<label className="flex h-9 shrink-0 items-center gap-2 rounded-lg border px-2.5 text-muted-foreground focus-within:border-ring">
				<Search className="size-4" />
				<input type="search" aria-label="搜索模型" placeholder="搜索模型…" value={search} className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none"
					onChange={(e) => { onSearchChange(e.target.value); setPreview(undefined); setTarget(undefined); }}
					onKeyDown={(event) => {
						if (!focus || event.nativeEvent.isComposing) return;
						if (event.key === "Enter") { event.preventDefault(); choose(focus); return; }
						if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
						event.preventDefault();
						const next = rows[(rows.indexOf(focus) + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]!;
						setPreview(next); setTarget(keyOf(next)); setRequest((id) => id + 1);
					}} />
			</label>
			{!rows.length && <p className="p-4 text-center text-muted-foreground">没有找到模型</p>}
			<div className="min-h-0 flex-1" onMouseLeave={() => setPreview(undefined)}>
				<VirtualList items={rows} getKey={keyOf} estimateSize={() => 42} scrollToKey={target} scrollRequestId={request}
					renderItem={(model) => {
						const key = keyOf(model);
						const star = favorites.includes(key);
						return <div className={cn("group flex h-[42px] items-center gap-1 rounded-lg px-2", model === selected ? "bg-foreground/10 text-foreground" : model === focus && "bg-muted")}
							onMouseMove={() => setPreview(model)}>
							<button type="button" disabled={pending} title={key} aria-pressed={model === selected} className="flex h-full min-w-0 flex-1 items-center gap-2.5 text-left" onClick={() => choose(model)}>
								<ModelBrandIcon plain providerId={model.provider} modelId={model.id} name={model.name} />
								<span className="min-w-0 flex-1 truncate text-sm font-medium">{formatModelDisplayName(model)}</span>
								{model === selected && <Check className="size-4 shrink-0" />}
							</button>
							<button type="button" aria-label={`${star ? "取消收藏" : "收藏"} ${model.name}`} aria-pressed={star}
								className={cn("p-1 text-muted-foreground hover:text-primary", !star && "md:opacity-0 group-hover:opacity-100 focus-visible:opacity-100")}
								onClick={() => {
									const next = star ? favorites.filter((id) => id !== key) : [key, ...favorites];
									setFavorites(next); localStorage.setItem(favoritesKey, JSON.stringify(next));
								}}><Star className={cn("size-3.5", star && "fill-current")} /></button>
						</div>;
					}} />
			</div>
		</div>
		{focus && <div className="flex min-w-0 flex-col gap-5 p-5 text-sm md:gap-8 md:p-6">
			<div className="flex min-w-0 items-center gap-3 border-b pb-4">
				<ModelBrandIcon plain providerId={focus.provider} modelId={focus.id} name={focus.name} />
				<div className="min-w-0"><div className="truncate text-base font-semibold">{formatModelDisplayName(focus)}</div>
					<div className="mt-0.5 truncate text-xs text-muted-foreground">{focus.provider}</div></div>
			</div>
			{focus.reasoning && levels.length > 0 && <div>
				<div className="flex justify-between font-medium">思考强度<span className="text-foreground">{current && levels[index] ? levelName(levels[index]) : null}</span></div>
				{levels.length > 1 && <input type="range" aria-label="思考强度" aria-valuetext={levelName(levels[index] ?? levels[0]!)} disabled={!current || pending}
					min={0} max={levels.length - 1} step="any" value={position} className="model-thinking-range mt-4 w-full"
					style={{ background: `linear-gradient(to right, transparent ${position * 100 / (levels.length - 1)}%, var(--muted) 0), linear-gradient(to right, #93c5fd, #609bfa 35%, #8b5cf6 80%, #a855f7)` }}
					onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
					onChange={(event) => setDraft(event.currentTarget.valueAsNumber)}
					onPointerCancel={() => setDraft(undefined)}
					onPointerUp={(event) => commitLevel(event.currentTarget.valueAsNumber)}
					onKeyDown={(event) => {
						const last = levels.length - 1;
						const keys: Record<string, number> = { ArrowLeft: index - 1, ArrowDown: index - 1, PageDown: index - 1,
							ArrowRight: index + 1, ArrowUp: index + 1, PageUp: index + 1, Home: 0, End: last };
						const next = keys[event.key];
						if (next === undefined) return;
						event.preventDefault();
						setDraft(Math.min(last, Math.max(0, next)));
					}}
					onKeyUp={() => { if (draft !== undefined) commitLevel(draft); }} />}
				<div className="mt-2 flex justify-between text-xs text-muted-foreground">{levels.map((level, i) =>
					<button type="button" disabled={!current || pending} key={level} className={cn("py-1", current && i === index && "font-semibold text-foreground")} onClick={() => void apply(() => onSelectThinking(level))}>{levelName(level)}</button>)}</div>
			</div>}
			<div>
				<div className="mb-3 flex justify-between font-medium">上下文窗口<span className="text-xs font-normal text-muted-foreground">上限 {formatContextTokens(focus.contextWindow)}</span></div>
				<div className="flex flex-nowrap gap-1 overflow-x-auto rounded-xl bg-muted/60 p-1">
					{windows.map((size) => <button type="button" key={size} aria-pressed={size === activeWindow} disabled={!current || pending}
						className="min-h-8 min-w-max flex-1 whitespace-nowrap rounded-lg px-1 text-muted-foreground aria-pressed:bg-foreground/10 aria-pressed:font-medium aria-pressed:text-foreground"
						onClick={() => {
							if (size === activeWindow || (size < usedTokens && !window.confirm("已用上下文超过新窗口，下次请求可能触发压缩。继续切换？"))) return;
							void apply(() => onSelectModel(focus.provider, focus.id, size));
						}}>{formatContextTokens(size)}</button>)}
				</div>
			</div>
		</div>}
	</>;
}
