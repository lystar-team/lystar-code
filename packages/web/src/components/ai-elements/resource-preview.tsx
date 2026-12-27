"use client";

import {
	ChevronLeftIcon,
	ChevronRightIcon,
	CopyIcon,
	DownloadIcon,
	ImageIcon,
	LoaderCircleIcon,
	MinusIcon,
	PlusIcon,
	XIcon,
	ZoomInIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type PointerEvent, type WheelEvent } from "react";
import { cn } from "@/lib/utils";
import { isAbsoluteResourcePath } from "@/lib/resource-path";
import { webApi } from "../../adapters/host-protocol/api.ts";
import type { FileResponse } from "../../types.ts";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { Button } from "../ui/button";

export interface ResourceImageGenerationMetadata {
	model?: string;
	prompt?: string;
}

export interface ResourceImageItem {
	id: string;
	src?: string;
	path?: string;
	pathLabel?: string;
	projectId?: string;
	sessionId?: string;
	contentRef?: string;
	mimeType?: string;
	alt?: string;
	generation?: ResourceImageGenerationMetadata;
}

export interface ResourceImageProps {
	src?: string;
	path?: string;
	pathLabel?: string;
	projectId?: string;
	sessionId?: string;
	contentRef?: string;
	alt?: string;
	generation?: ResourceImageGenerationMetadata;
	className?: string;
	imageClassName?: string;
	buttonClassName?: string;
	onOpenPath?: (path: string) => void;
	onPreview?: () => void;
}

interface ResourceImageViewerProps {
	items: readonly ResourceImageItem[];
	open: boolean;
	initialIndex?: number;
	onOpenChange: (open: boolean) => void;
}

function imageDataUrl(result: FileResponse): string | undefined {
	if (result.kind !== "image" || !result.data) return undefined;
	return `data:${result.mimeType};base64,${result.data}`;
}

// 按 JS 字符串的最保守大小计费；会话详情缓存另有独立的 24 MiB 上限。
const MAX_RESOURCE_IMAGE_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_RESOURCE_IMAGE_CACHE_ENTRIES = 64;
const RESOURCE_PATH_CACHE_TTL_MS = 60_000;

type ResourceImageCacheEntry = {
	promise: Promise<string | undefined>;
	source?: string;
	dimensions?: { width: number; height: number };
	bytes: number;
	expiresAt: number;
};

const resourceImageCache = new Map<string, ResourceImageCacheEntry>();
let resourceImageCacheBytes = 0;

function resourceImageCacheKey(item: ResourceImageItem): string | undefined {
	if (item.src) return undefined;
	if (item.path) return `path\u0000${item.projectId ?? ""}\u0000${item.path}`;
	return item.sessionId && item.contentRef ? `content\u0000${item.sessionId}\u0000${item.contentRef}` : undefined;
}

function removeResourceImageCacheEntry(key: string): void {
	const entry = resourceImageCache.get(key);
	if (!entry) return;
	resourceImageCache.delete(key);
	resourceImageCacheBytes -= entry.bytes;
}

function trimResourceImageCache(): void {
	while (resourceImageCacheBytes > MAX_RESOURCE_IMAGE_CACHE_BYTES || resourceImageCache.size > MAX_RESOURCE_IMAGE_CACHE_ENTRIES) {
		const oldest = resourceImageCache.keys().next().value;
		if (typeof oldest !== "string") break;
		removeResourceImageCacheEntry(oldest);
	}
}

function cachedResourceImageEntry(key: string): ResourceImageCacheEntry | undefined {
	const entry = resourceImageCache.get(key);
	if (!entry) return undefined;
	if (entry.expiresAt <= Date.now()) {
		removeResourceImageCacheEntry(key);
		return undefined;
	}
	resourceImageCache.delete(key);
	resourceImageCache.set(key, entry);
	return entry;
}

function cachedResourceImageSource(item: ResourceImageItem): string | undefined {
	const key = resourceImageCacheKey(item);
	return key ? cachedResourceImageEntry(key)?.source : undefined;
}

function requestResourceImage(item: ResourceImageItem): Promise<string | undefined> {
	if (item.src) return Promise.resolve(item.src);
	if (item.path) {
		const request = item.projectId && !isAbsoluteResourcePath(item.path)
			? webApi.projectFile(item.projectId, item.path)
			: webApi.externalFile(item.path);
		return request.then(imageDataUrl);
	}
	if (item.sessionId && item.contentRef) {
		return webApi.readImageContent(item.sessionId, item.contentRef).then((result) => {
			if (!result.data) return undefined;
			return `data:${result.mimeType};base64,${result.data}`;
		});
	}
	return Promise.resolve(undefined);
}

export function loadResourceImage(item: ResourceImageItem): Promise<string | undefined> {
	const key = resourceImageCacheKey(item);
	if (!key) return requestResourceImage(item);
	const cached = cachedResourceImageEntry(key);
	if (cached) return cached.promise;
	const entry: ResourceImageCacheEntry = { promise: Promise.resolve(undefined), bytes: 0, expiresAt: Infinity };
	entry.promise = requestResourceImage(item).then(
		(source) => {
			if (resourceImageCache.get(key) === entry) {
				const bytes = source ? source.length * 2 : 0;
				if (!source || bytes > MAX_RESOURCE_IMAGE_CACHE_BYTES) removeResourceImageCacheEntry(key);
				else {
					entry.source = source;
					entry.bytes = bytes;
					entry.expiresAt = item.path ? Date.now() + RESOURCE_PATH_CACHE_TTL_MS : Infinity;
					resourceImageCacheBytes += bytes;
					trimResourceImageCache();
				}
			}
			return source;
		},
		(error: unknown) => {
			if (resourceImageCache.get(key) === entry) removeResourceImageCacheEntry(key);
			throw error;
		},
	);
	resourceImageCache.set(key, entry);
	trimResourceImageCache();
	return entry.promise;
}

export function useResourceImageSource(item: ResourceImageItem) {
	const identity = item.src ?? resourceImageCacheKey(item);
	const [loaded, setLoaded] = useState<{ identity?: string; source?: string; failed: boolean; settled: boolean }>();
	const source = item.src ?? cachedResourceImageSource(item) ?? (loaded && loaded.identity === identity ? loaded.source : undefined);
	const failed = Boolean(loaded && loaded.identity === identity && loaded.failed);
	const loading = !source && !(loaded && loaded.identity === identity && loaded.settled) && Boolean(item.path || (item.sessionId && item.contentRef));

	useEffect(() => {
		if (item.src || (!item.path && !(item.sessionId && item.contentRef))) return;
		if (cachedResourceImageSource(item)) return;
		let cancelled = false;
		void loadResourceImage(item).then(
			(result) => {
				if (!cancelled) setLoaded({ identity, source: result, failed: false, settled: true });
			},
			() => {
				if (!cancelled) setLoaded({ identity, failed: true, settled: true });
			},
		);
		return () => {
			cancelled = true;
		};
	}, [identity, item.contentRef, item.path, item.projectId, item.sessionId, item.src]);

	return { source, loading, failed };
}

function resourceFileName(item: ResourceImageItem, index: number): string {
	const candidate = item.pathLabel ?? item.path ?? item.alt ?? `image-${index + 1}`;
	const name = candidate.split(/[\\/]/u).filter(Boolean).at(-1) || `image-${index + 1}`;
	return name.includes(".") ? name : `${name}.png`;
}

type ImagePoint = { x: number; y: number };
type ImageTransform = { zoom: number; pan: ImagePoint };
type ImageGesture =
	| { kind: "pan"; start: ImagePoint; pan: ImagePoint }
	| { kind: "pinch"; distance: number; center: ImagePoint; transform: ImageTransform };

export function ResourceImageViewer({ items, open, initialIndex = 0, onOpenChange }: ResourceImageViewerProps) {
	const [index, setIndex] = useState(initialIndex);
	const [transform, setTransform] = useState<ImageTransform>({ zoom: 1, pan: { x: 0, y: 0 } });
	const { zoom, pan } = transform;
	const [dragging, setDragging] = useState(false);
	const [source, setSource] = useState<string | undefined>();
	const [loading, setLoading] = useState(false);
	const [failed, setFailed] = useState(false);
	const [copiedPrompt, setCopiedPrompt] = useState(false);
	const transformRef = useRef(transform);
	const pointersRef = useRef(new Map<number, ImagePoint>());
	const gestureRef = useRef<ImageGesture>(undefined);
	const current = items[index];
	const resetView = useCallback(() => {
		const nextTransform = { zoom: 1, pan: { x: 0, y: 0 } };
		transformRef.current = nextTransform;
		setTransform(nextTransform);
		pointersRef.current.clear();
		gestureRef.current = undefined;
		setDragging(false);
	}, []);

	useEffect(() => {
		if (open && items.length) setIndex(Math.min(Math.max(initialIndex, 0), items.length - 1));
		resetView();
	}, [initialIndex, items.length, open, resetView]);

	useEffect(() => {
		resetView();
	}, [current?.id, current?.src, resetView]);

	useEffect(() => {
		if (!open || !current) return;
		let cancelled = false;
		setSource(current.src ?? cachedResourceImageSource(current));
		setFailed(false);
		setCopiedPrompt(false);
		if (current.src || cachedResourceImageSource(current) || (!current.path && !(current.sessionId && current.contentRef))) {
			setLoading(false);
			return;
		}
		setLoading(true);
		void loadResourceImage(current)
			.then((result) => {
				if (!cancelled) setSource(result);
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [current?.contentRef, current?.path, current?.projectId, current?.sessionId, current?.src, open]);

	useEffect(() => {
		if (!open || items.length < 2) return;
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "ArrowLeft") {
				event.preventDefault();
				setIndex((value) => (value - 1 + items.length) % items.length);
				resetView();
			} else if (event.key === "ArrowRight") {
				event.preventDefault();
				setIndex((value) => (value + 1) % items.length);
				resetView();
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [items.length, open, resetView]);

	if (!current) return null;

	const updateTransform = (nextTransform: ImageTransform) => {
		transformRef.current = nextTransform;
		setTransform(nextTransform);
	};
	const changeZoom = (delta: number) => {
		const nextZoom = Math.min(3, Math.max(0.5, transformRef.current.zoom + delta));
		updateTransform({ zoom: nextZoom, pan: nextZoom <= 1 ? { x: 0, y: 0 } : transformRef.current.pan });
	};
	const move = (delta: number) => {
		setIndex((value) => (value + delta + items.length) % items.length);
		resetView();
	};
	const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
		changeZoom(event.deltaY < 0 ? 0.1 : -0.1);
	};
	const beginGesture = (viewport: HTMLDivElement) => {
		const [first, second] = pointersRef.current.values();
		if (!first) {
			gestureRef.current = undefined;
			setDragging(false);
			return;
		}
		if (second) {
			const bounds = viewport.getBoundingClientRect();
			gestureRef.current = {
				kind: "pinch",
				distance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
				center: {
					x: (first.x + second.x) / 2 - bounds.left - bounds.width / 2,
					y: (first.y + second.y) / 2 - bounds.top - bounds.height / 2,
				},
				transform: transformRef.current,
			};
		} else {
			gestureRef.current = { kind: "pan", start: first, pan: transformRef.current.pan };
		}
		setDragging(true);
	};
	const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (!source || (event.pointerType !== "touch" && event.button !== 0)) return;
		if (event.target instanceof Element && event.target.closest("button")) return;
		event.preventDefault();
		pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
		event.currentTarget.setPointerCapture(event.pointerId);
		beginGesture(event.currentTarget);
	};
	const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
		const gesture = gestureRef.current;
		if (!gesture || !pointersRef.current.has(event.pointerId)) return;
		pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
		const [first, second] = pointersRef.current.values();
		if (gesture.kind === "pan") {
			updateTransform({
				zoom: transformRef.current.zoom,
				pan: { x: gesture.pan.x + first.x - gesture.start.x, y: gesture.pan.y + first.y - gesture.start.y },
			});
		} else if (second) {
			const nextZoom = Math.min(
				3,
				Math.max(0.5, (gesture.transform.zoom * Math.hypot(second.x - first.x, second.y - first.y)) / gesture.distance),
			);
			const ratio = nextZoom / gesture.transform.zoom;
			const bounds = event.currentTarget.getBoundingClientRect();
			const center = {
				x: (first.x + second.x) / 2 - bounds.left - bounds.width / 2,
				y: (first.y + second.y) / 2 - bounds.top - bounds.height / 2,
			};
			// 以两指中心缩放；两指一起移动时，同步平移图片。
			updateTransform({
				zoom: nextZoom,
				pan: nextZoom <= 1 ? { x: 0, y: 0 } : {
					x: center.x - (gesture.center.x - gesture.transform.pan.x) * ratio,
					y: center.y - (gesture.center.y - gesture.transform.pan.y) * ratio,
				},
			});
		}
	};
	const handlePointerEnd = (event: PointerEvent<HTMLDivElement>) => {
		if (!pointersRef.current.delete(event.pointerId)) return;
		// 双指变单指时，从当前位置继续拖拽，不沿用捏合前的起点。
		beginGesture(event.currentTarget);
		if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
	};
	const download = () => {
		if (!source) return;
		const link = document.createElement("a");
		link.href = source;
		link.download = resourceFileName(current, index);
		link.rel = "noreferrer";
		document.body.appendChild(link);
		link.click();
		link.remove();
	};
	const copyPrompt = async () => {
		const prompt = current.generation?.prompt;
		if (!prompt || !navigator.clipboard?.writeText) return;
		await navigator.clipboard.writeText(prompt);
		setCopiedPrompt(true);
	};

	if (current.generation) {
		return (
			<Dialog open={open} onOpenChange={onOpenChange}>
				<DialogContent
					showCloseButton={false}
					overlayClassName="z-[100] bg-black/35"
					className="fixed inset-0 z-[100] flex h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 bg-background p-0 text-foreground shadow-none sm:max-w-none"
				>
					<header className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-4">
						<DialogTitle className="min-w-0 flex-1 truncate text-sm font-medium">
							{resourceFileName(current, index)}
						</DialogTitle>
						<Button
							className="h-8 gap-1.5 px-2.5"
							disabled={!source}
							onClick={download}
							size="sm"
							type="button"
							variant="outline"
						>
							<DownloadIcon className="size-4" />
							下载
						</Button>
						<Button
							aria-label="关闭图片预览"
							className="size-8"
							onClick={() => onOpenChange(false)}
							size="icon-sm"
							type="button"
							variant="ghost"
						>
							<XIcon className="size-5" />
						</Button>
					</header>

					<div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_minmax(12rem,42vh)] lg:grid-cols-[minmax(0,1fr)_22rem] lg:grid-rows-1">
						<div
							className={cn(
								"relative flex min-h-0 touch-none items-center justify-center overflow-hidden bg-muted/30 p-6 cursor-grab",
								dragging && "cursor-grabbing",
							)}
							onWheel={handleWheel}
							onPointerDown={handlePointerDown}
							onPointerMove={handlePointerMove}
							onPointerUp={handlePointerEnd}
							onPointerCancel={handlePointerEnd}
							onLostPointerCapture={handlePointerEnd}
						>
							{items.length > 1 ? (
								<Button
									aria-label="上一张图片"
									className="absolute left-4 z-10 rounded-full bg-background/90 shadow-sm"
									onClick={() => move(-1)}
									size="icon"
									type="button"
									variant="outline"
								>
									<ChevronLeftIcon className="size-5" />
								</Button>
							) : null}
							{source ? (
								<img
									className={cn(
										"max-h-full max-w-full select-none object-contain",
										!dragging && "transition-transform duration-100 ease-out",
									)}
									src={source}
									alt={current.alt ?? "图片"}
									draggable={false}
									style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})` }}
								/>
							) : loading ? (
								<LoaderCircleIcon className="size-8 animate-spin text-muted-foreground" />
							) : (
								<span className="text-sm text-muted-foreground">
									{failed ? "图片暂时无法预览" : "没有图片内容"}
								</span>
							)}
							{items.length > 1 ? (
								<Button
									aria-label="下一张图片"
									className="absolute right-4 z-10 rounded-full bg-background/90 shadow-sm"
									onClick={() => move(1)}
									size="icon"
									type="button"
									variant="outline"
								>
									<ChevronRightIcon className="size-5" />
								</Button>
							) : null}
							<div className="absolute inset-x-0 bottom-5 flex justify-center px-4">
								<div className="flex items-center gap-1 rounded-lg border border-border bg-background p-1 shadow-sm">
									<Button aria-label="缩小图片" onClick={() => changeZoom(-0.1)} size="icon-sm" type="button" variant="ghost">
										<MinusIcon className="size-4" />
									</Button>
									<span className="min-w-12 px-1 text-center text-xs tabular-nums text-muted-foreground">
										{Math.round(zoom * 100)}%
									</span>
									<Button aria-label="放大图片" onClick={() => changeZoom(0.1)} size="icon-sm" type="button" variant="ghost">
										<PlusIcon className="size-4" />
									</Button>
								</div>
							</div>
						</div>

						<aside className="min-h-0 overflow-y-auto border-t border-border bg-background p-6 lg:border-t-0 lg:border-l">
							<div className="flex items-center gap-2">
								<ImageIcon className="size-5" />
								<h2 className="text-base font-medium">图片详情</h2>
							</div>
							{current.generation.model ? (
								<div className="mt-6 grid gap-2">
									<div className="text-xs text-muted-foreground">生成模型</div>
									<div className="break-all font-mono text-[13px] leading-5">{current.generation.model}</div>
								</div>
							) : null}
							{current.generation.prompt ? (
								<div className="mt-6 border-t border-border pt-6">
									<div className="flex items-center justify-between gap-3">
										<div className="text-xs text-muted-foreground">提示词</div>
										<Button
											className="h-8 gap-1.5 px-2 text-muted-foreground"
											onClick={() => void copyPrompt()}
											size="sm"
											type="button"
											variant="ghost"
										>
											<CopyIcon className="size-4" />
											{copiedPrompt ? "已复制" : "复制"}
										</Button>
									</div>
									<p className="mt-3 whitespace-pre-wrap break-words text-sm leading-6">{current.generation.prompt}</p>
								</div>
							) : null}
						</aside>
					</div>
				</DialogContent>
			</Dialog>
		);
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				showCloseButton={false}
				overlayClassName="z-[100] bg-black/80"
				className="fixed inset-0 z-[100] flex h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 bg-black p-0 text-white shadow-none sm:max-w-none"
			>
				<DialogTitle className="sr-only">{current.alt ?? "图片预览"}</DialogTitle>
				<div className="absolute top-4 right-4 z-20 flex items-center gap-1 rounded-xl border border-white/10 bg-white/10 p-1 shadow-2xl backdrop-blur-md">
					<button
						className="flex size-9 items-center justify-center rounded-lg text-white/75 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:pointer-events-none disabled:opacity-40"
						type="button"
						disabled={!source}
						onClick={download}
						aria-label="下载图片"
					>
						<DownloadIcon className="size-4" />
					</button>
					<button
						className="flex size-9 items-center justify-center rounded-lg text-white/75 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
						type="button"
						onClick={() => onOpenChange(false)}
						aria-label="关闭图片预览"
					>
						<XIcon className="size-5" />
					</button>
				</div>

				<div
					className={cn(
						"relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden px-16 py-16 cursor-grab sm:px-24",
						dragging && "cursor-grabbing",
					)}
					onWheel={handleWheel}
					onPointerDown={handlePointerDown}
					onPointerMove={handlePointerMove}
					onPointerUp={handlePointerEnd}
					onPointerCancel={handlePointerEnd}
					onLostPointerCapture={handlePointerEnd}
				>
					{items.length > 1 ? (
						<button
							className="absolute left-4 z-10 flex size-11 items-center justify-center rounded-full border border-white/10 bg-white/10 text-white/80 shadow-xl backdrop-blur-md transition-colors hover:bg-white/20 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 sm:left-8"
							type="button"
							onClick={() => move(-1)}
							aria-label="上一张图片"
						>
							<ChevronLeftIcon className="size-6" />
						</button>
					) : null}
					{source ? (
						<img
							className={cn(
								"max-h-[calc(100dvh-8rem)] max-w-[calc(100vw-8rem)] select-none object-contain",
								!dragging && "transition-transform duration-100 ease-out",
							)}
							src={source}
							alt={current.alt ?? "图片"}
							draggable={false}
							style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})` }}
						/>
					) : loading ? (
						<LoaderCircleIcon className="size-8 animate-spin text-white/60" />
					) : (
						<span className="text-sm text-white/60">{failed ? "图片暂时无法预览" : "没有图片内容"}</span>
					)}
					{items.length > 1 ? (
						<button
							className="absolute right-4 z-10 flex size-11 items-center justify-center rounded-full border border-white/10 bg-white/10 text-white/80 shadow-xl backdrop-blur-md transition-colors hover:bg-white/20 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 sm:right-8"
							type="button"
							onClick={() => move(1)}
							aria-label="下一张图片"
						>
							<ChevronRightIcon className="size-6" />
						</button>
					) : null}
				</div>

				<div className="absolute inset-x-0 bottom-5 z-20 flex justify-center px-4">
					<div className="flex items-center gap-1 rounded-xl border border-white/10 bg-white/10 p-1 shadow-2xl backdrop-blur-md">
						<button
							className="flex size-8 items-center justify-center rounded-lg text-white/75 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
							type="button"
							onClick={() => changeZoom(-0.1)}
							aria-label="缩小图片"
						>
							<MinusIcon className="size-4" />
						</button>
						<span className="min-w-12 px-1 text-center text-xs tabular-nums text-white/75">{Math.round(zoom * 100)}%</span>
						<button
							className="flex size-8 items-center justify-center rounded-lg text-white/75 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
							type="button"
							onClick={() => changeZoom(0.1)}
							aria-label="放大图片"
						>
							<PlusIcon className="size-4" />
						</button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}

export function ResourceImage({
	src,
	path,
	pathLabel,
	projectId,
	sessionId,
	contentRef,
	alt = "图片",
	generation,
	className,
	imageClassName,
	buttonClassName,
	onOpenPath,
	onPreview,
}: ResourceImageProps) {
	const item: ResourceImageItem = {
		id: contentRef ?? path ?? src ?? alt,
		src,
		path,
		pathLabel,
		projectId,
		sessionId,
		contentRef,
		alt,
		generation,
	};
	const { source, loading, failed } = useResourceImageSource(item);
	const [open, setOpen] = useState(false);
	const displayPath = pathLabel ?? path;
	const cacheKey = resourceImageCacheKey(item);
	const dimensions = cacheKey ? cachedResourceImageEntry(cacheKey)?.dimensions : undefined;

	return (
		<>
			<div className={cn("grid min-w-0 gap-1.5", className)}>
				<button
					className={cn("group relative flex min-h-24 w-fit max-w-full items-center justify-center overflow-hidden rounded-xl border border-border bg-muted/30 text-left transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", buttonClassName)}
					disabled={!source}
					onClick={() => (onPreview ? onPreview() : setOpen(true))}
					type="button"
					aria-label={`放大${alt}`}
				>
					{source ? (
						<img
							className={cn("max-h-72 max-w-full object-contain", imageClassName)}
							src={source}
							alt={alt}
							width={dimensions?.width}
							height={dimensions?.height}
							loading="lazy"
							decoding="async"
							onLoad={(event) => {
								const entry = cacheKey ? resourceImageCache.get(cacheKey) : undefined;
								const image = event.currentTarget;
								// 复用图片缓存的生命周期；重新挂载时先保留固有尺寸，避免整条消息先缩小再撑开。
								if (entry?.source === source && image.naturalWidth && image.naturalHeight) {
									entry.dimensions = { width: image.naturalWidth, height: image.naturalHeight };
								}
							}}
						/>
					) : loading ? (
						<LoaderCircleIcon className="m-8 size-5 animate-spin text-muted-foreground" />
					) : (
						<span className="px-4 py-6 text-sm text-muted-foreground">
							{failed ? "图片暂时无法预览" : "没有图片内容"}
						</span>
					)}
					{source ? (
						<span className="mobile-hover-indicator pointer-events-none absolute right-2 bottom-2 rounded-full bg-background/85 p-1.5 opacity-0 shadow-sm transition-opacity group-hover:opacity-100">
							<ZoomInIcon className="size-4 text-foreground" />
						</span>
					) : null}
				</button>
				{displayPath ? (
					onOpenPath ? (
						<button
							className="max-w-full truncate text-left font-mono text-xs text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
							onClick={() => onOpenPath(displayPath)}
							type="button"
						>
							{displayPath}
						</button>
					) : (
						<span className="max-w-full truncate font-mono text-xs text-muted-foreground">{displayPath}</span>
					)
				) : null}
			</div>
			{onPreview ? null : (
				<ResourceImageViewer items={[item]} open={open} onOpenChange={setOpen} />
			)}
		</>
	);
}

export function ResourceImageGallery({
	items,
	itemClassName,
	onOpenPath,
}: {
	items: readonly ResourceImageItem[];
	itemClassName?: string;
	onOpenPath?: (path: string) => void;
}) {
	const [openIndex, setOpenIndex] = useState<number>();
	if (!items.length) return null;

	return (
		<>
			<div className="flex min-w-0 flex-wrap items-start gap-2">
				{items.map((item, index) => (
					<ResourceImage
						key={item.id}
						src={item.src}
						path={item.path}
						pathLabel={item.pathLabel}
						projectId={item.projectId}
						sessionId={item.sessionId}
						contentRef={item.contentRef}
						alt={item.alt}
						className={itemClassName}
						onOpenPath={onOpenPath}
						onPreview={() => setOpenIndex(index)}
					/>
				))}
			</div>
			<ResourceImageViewer
				items={items}
				open={openIndex !== undefined}
				initialIndex={openIndex ?? 0}
				onOpenChange={(open) => {
					if (!open) setOpenIndex(undefined);
				}}
			/>
		</>
	);
}
