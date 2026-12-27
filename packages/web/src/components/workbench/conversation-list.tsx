import { defaultRangeExtractor, elementScroll, observeElementOffset, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { Fragment, memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefCallback } from "react";
import type { ConversationGroupEntry, ConversationListContent, ConversationListModel, ConversationListNode } from "./conversation-list-model";
import type { ConversationScrollSnapshot } from "./conversation-scroll-cache";
import type { ConversationListHandle } from "./use-conversation-scroll";
import { HISTORY_LOAD_THRESHOLD } from "./use-conversation-history";
import { useConversationScrollIntent } from "./use-conversation-scroll-intent";

// 同级节点按行号排列且互不重叠，直接跳过视口前的历史。
function firstNodeAtRow(nodes: ConversationListNode[], row: number): number {
	let low = 0;
	let high = nodes.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (nodes[mid]!.end < row) low = mid + 1;
		else high = mid;
	}
	return low;
}

const EDGE_PADDING = 48;
const BOTTOM_THRESHOLD = 2;

export type ConversationGroupLayout = {
	entry: ConversationGroupEntry;
	open: boolean;
	headerRef: RefCallback<HTMLElement>;
	headerIndex: number;
	padding: ReactNode;
	children: ReactNode;
};

type ConversationListProps = {
	model: ConversationListModel;
	sessionKey: string;
	following: boolean;
	initialSnapshot?: ConversationScrollSnapshot;
	header: ReactNode;
	footer: ReactNode;
	renderContent: (entry: ConversationListContent) => ReactNode;
	isItemEqual: (previous: ConversationListContent, next: ConversationListContent) => boolean;
	renderGroup: (layout: ConversationGroupLayout) => ReactNode;
	onListRef: (handle: ConversationListHandle | null) => void;
	onSnapshot: (key: string, snapshot: ConversationScrollSnapshot) => void;
	onAtBottom: (key: string, atBottom: boolean) => void;
	onAtTop: (atTop: boolean) => void;
	onPause: () => void;
	onResume: () => void;
	onUp: () => void;
	onDown: () => void;
};

const ConversationRowContent = memo(function ConversationRowContent({ entry, renderContent }: {
	entry: ConversationListContent;
	renderContent: ConversationListProps["renderContent"];
	isItemEqual: ConversationListProps["isItemEqual"];
}) {
	return renderContent(entry);
}, (previous, next) => previous.renderContent === next.renderContent && previous.isItemEqual === next.isItemEqual && next.isItemEqual(previous.entry, next.entry));

/** 单一滚动引擎；分组只保留 DOM 层级和样式，不再自行补偿位置。 */
export function ConversationList({
	model, sessionKey, following, initialSnapshot, header, footer, renderContent, renderGroup, isItemEqual,
	onListRef, onSnapshot, onAtBottom, onAtTop, onPause, onResume, onUp, onDown,
}: ConversationListProps) {
	const scroller = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const followingRef = useRef(following);
	useLayoutEffect(() => { followingRef.current = following; }, [following]);
	const lastOffset = useRef(0);
	const [viewport, setViewport] = useState<{ width: number; height: number }>();
	useLayoutEffect(() => {
		const element = scroller.current;
		if (element) setViewport({ width: element.clientWidth, height: element.clientHeight });
	}, []);
	const initial = useRef(initialSnapshot).current;
	const offsetObserver = useRef<((offset: number, isScrolling: boolean) => void)>(undefined);
	const offsetReadFrame = useRef<number>(undefined);
	const expansionFrame = useRef<number>(undefined);
	// 虚拟列表回调保持稳定引用：流式增量只改尾部内容时，每帧重算整份测量的代价不再出现。
	// 补页由引擎按行 key 重建位置，保留已经量过的行高。
	const rowsRef = useRef(model.rows);
	rowsRef.current = model.rows;
	const nodesRef = useRef(model.nodes);
	nodesRef.current = model.nodes;
	const getItemKey = useCallback((index: number) => rowsRef.current[index]!.key, []);
	const rangeExtractor = useCallback((range: Range) => {
		const indexes = new Set(defaultRangeExtractor(range));
		const includeHeaders = (nodes: ConversationListNode[]) => {
			for (let i = firstNodeAtRow(nodes, range.startIndex); i < nodes.length; i++) {
				const node = nodes[i]!;
				if (node.start > range.endIndex) break;
				if (!node.children) continue;
				indexes.add(node.start);
				includeHeaders(node.children);
			}
		};
		includeHeaders(nodesRef.current);
		return [...indexes].sort((a, b) => a - b);
	}, []);
	// 初始定位只需要锚点和总高度，不为每行再造一份 VirtualItem。
	const restoredOffset = useMemo(() => {
		const sizes = new Map(initial?.measurements.map((item) => [String(item.key), item.size]));
		let offset = EDGE_PADDING;
		for (const row of model.rows) {
			if (initial?.anchor && !initial.atBottom && row.key === initial.anchor.key)
				return Math.max(0, offset - initial.anchor.offset);
			offset += sizes.get(row.key) ?? row.height;
		}
		return initial && !initial.atBottom ? initial.offset : offset + EDGE_PADDING;
	}, []);
	const virtualizer = useVirtualizer<HTMLDivElement, HTMLElement>({
		enabled: viewport !== undefined,
		initialRect: viewport,
		count: model.rows.length,
		getScrollElement: () => scroller.current,
		getItemKey,
		estimateSize: (index) => model.rows[index]!.height,
		initialMeasurementsCache: initial?.measurements ?? [],
		observeElementOffset: (instance, onOffset) => {
			offsetObserver.current = onOffset;
			const cleanup = observeElementOffset(instance, onOffset);
			return () => {
				if (offsetReadFrame.current !== undefined) window.cancelAnimationFrame(offsetReadFrame.current);
				offsetReadFrame.current = undefined;
				offsetObserver.current = undefined;
				cleanup?.();
			};
		},
		scrollToFn: (offset, options, instance) => {
			const element = instance.scrollElement;
			const previousOffset = element?.scrollTop;
			elementScroll(offset, options, instance);
			if (element) lastOffset.current = element.scrollTop;
			if (!element || options.behavior === "smooth" || element.scrollTop !== previousOffset) return;
			// 未移动的定位不会触发 scroll；提交布局后读回浏览器实际接受的位置。
			if (offsetReadFrame.current !== undefined) window.cancelAnimationFrame(offsetReadFrame.current);
			offsetReadFrame.current = window.requestAnimationFrame(() => {
				offsetReadFrame.current = undefined;
				offsetObserver.current?.(element.scrollTop, instance.isScrolling);
			});
		},
		initialOffset: () => initial && !initial.atBottom ? restoredOffset : Math.max(0, restoredOffset - (viewport?.height ?? 0)),
		paddingStart: EDGE_PADDING,
		paddingEnd: EDGE_PADDING,
		anchorTo: "end",
		// 只保留补页锚定。底部跟随由实际内容高度驱动，不同时追逐估算行高和 DOM 高度。
		scrollEndThreshold: -1,
		overscan: 6,
		useAnimationFrameWithResizeObserver: false,
		rangeExtractor,
	});

	const windowKey = `${sessionKey}\u0000${model.rows[0]?.key ?? ""}`;

	const active = useRef({ model, onSnapshot, onAtBottom, onAtTop });
	active.current = { model, onSnapshot, onAtBottom, onAtTop };
	const lastBottom = useRef<boolean>(undefined);
	const lastTop = useRef<boolean>(undefined);
	const publishPosition = useCallback(() => {
		const atBottom = virtualizer.isAtEnd(BOTTOM_THRESHOLD);
		const atTop = (virtualizer.scrollOffset ?? 0) <= HISTORY_LOAD_THRESHOLD;
		if (lastBottom.current !== atBottom) {
			lastBottom.current = atBottom;
			active.current.onAtBottom(sessionKey, atBottom);
		}
		if (lastTop.current !== atTop) {
			lastTop.current = atTop;
			active.current.onAtTop(atTop);
		}
	}, [sessionKey, virtualizer]);
	const savePosition = useCallback(() => {
		const offset = virtualizer.scrollOffset ?? 0;
		const item = virtualizer.getVirtualItemForOffset(offset);
		active.current.onSnapshot(sessionKey, {
			atBottom: followingRef.current && (lastBottom.current ?? false), offset,
			anchor: item ? { key: String(item.key), offset: item.start - offset } : undefined,
			measurements: virtualizer.takeSnapshot(),
		});
	}, [sessionKey, virtualizer]);
	const cancelScroll = useCallback(() => {
		if (expansionFrame.current !== undefined) window.cancelAnimationFrame(expansionFrame.current);
		expansionFrame.current = undefined;
		virtualizer.cancelScroll();
	}, [virtualizer]);
	const revealExpansion = (trigger: HTMLElement) => {
		if (following) return;
		cancelScroll();
		const element = scroller.current;
		if (!element || trigger.getAttribute("aria-expanded") !== "false") return;
		const viewport = element.getBoundingClientRect();
		if (viewport.bottom - trigger.getBoundingClientRect().bottom > Math.min(200, viewport.height / 3)) return;
		const container = trigger.closest<HTMLElement>('[data-slot="collapsible"], [data-json-output]');
		if (!container) return;
		const reveal = () => {
			expansionFrame.current = undefined;
			if (!trigger.isConnected || trigger.getAttribute("aria-expanded") !== "true") return;
			const content = container.querySelector<HTMLElement>(':scope > [data-slot="collapsible-content"]');
			const bounds = element.getBoundingClientRect();
			const delta = Math.max(0, Math.min(
				container.getBoundingClientRect().bottom - bounds.bottom + 16,
				trigger.getBoundingClientRect().top - bounds.top - 16,
			));
			if (delta > 1) virtualizer.scrollBy(delta);
			// 跟随本次展开动画；动画结束后交回用户滚动意图。
			if (content?.style.height) expansionFrame.current = window.requestAnimationFrame(reveal);
		};
		expansionFrame.current = window.requestAnimationFrame(reveal);
	};
	useLayoutEffect(() => cancelScroll, [cancelScroll]);
	useLayoutEffect(() => {
		if (!viewport) return;
		onListRef({
			cancelScroll,
			scrollToLatest: () => { followingRef.current = true; virtualizer.scrollToEnd(); },
		});
		if (followingRef.current && (!initial || initial.atBottom)) virtualizer.scrollToEnd();
		return () => { savePosition(); onListRef(null); };
	}, [cancelScroll, initial, onListRef, savePosition, viewport, virtualizer]);
	useLayoutEffect(() => {
		const element = contentRef.current;
		const container = scroller.current;
		if (!viewport || !element || !container) return;
		// 输出、分组动画和输入框都会改变可视范围。只补实际差值，不启动跨帧追尾。
		const observer = new ResizeObserver(() => {
			if (followingRef.current) {
				const end = container.scrollHeight - container.clientHeight;
				if (end - container.scrollTop > BOTTOM_THRESHOLD) container.scrollTop = end;
				lastOffset.current = container.scrollTop;
			}
			publishPosition();
		});
		observer.observe(element);
		observer.observe(container);
		return () => observer.disconnect();
	}, [publishPosition, viewport]);
	const scrolling = virtualizer.isScrolling;
	const offset = virtualizer.scrollOffset;
	useLayoutEffect(() => {
		if (viewport) publishPosition();
	}, [viewport, offset, model.rows.length, publishPosition]);
	// 卸载时始终保存最终位置；流式尾行变化不需要复制全部测量缓存。
	useLayoutEffect(() => {
		if (viewport && !scrolling) savePosition();
	}, [viewport, scrolling, windowKey, savePosition]);
	const intent = useConversationScrollIntent({
		onPause: () => { followingRef.current = false; onPause(); },
		onUp, onDown, onCancel: cancelScroll, onExpansion: revealExpansion,
		onUserPosition: (element, endOffset) => {
			const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_THRESHOLD;
			// 历史补页和工具输出会让旧的底部坐标变成正文，不能用它恢复跟随。
			if (!followingRef.current && endOffset !== undefined && atBottom) {
				followingRef.current = true;
				onResume();
			}
			publishPosition();
		},
	}, scroller);
	const virtualItems = virtualizer.getVirtualItems();
	const measurements = virtualizer.measurementsCache;
	const firstItem = virtualItems[0];
	// iOS 手势暂缓位置补偿时，公开的行坐标已扣除这段偏移。
	const contentShift = firstItem ? firstItem.start - measurements[firstItem.index]!.start : 0;
	const renderNode = (node: ConversationListNode): ReactNode => {
		if (node.children && node.entry) {
			const padding = node.children[0];
			const showPadding = padding && virtualItems.some((item) => item.index === padding.start);
			return <Fragment key={node.key}>{renderGroup({
				entry: node.entry, open: node.open ?? false,
				headerRef: virtualizer.measureElement, headerIndex: node.start,
				padding: padding ? (showPadding ? renderNode(padding) : spacer(padding)) : null,
				children: renderNodes(node.children, 1),
			})}</Fragment>;
		}
		const row = model.rows[node.start]!;
		return <div key={row.key} data-index={node.start} data-conversation-row={row.key}
			ref={virtualizer.measureElement}
			className={row.stepChild && row.entry?.kind === "message" ? "flow-root min-w-0 py-2" : "flow-root min-w-0"}
			style={row.kind === "space" ? { height: row.height } : undefined}>
			{row.entry ? <ConversationRowContent entry={row.entry} renderContent={renderContent} isItemEqual={isItemEqual} /> : null}
		</div>;
	};
	const spacer = (node: ConversationListNode, end = node.end) => <div key={"spacer:" + node.key} aria-hidden="true"
		style={{ height: (measurements[end]?.end ?? 0) - (measurements[node.start]?.start ?? 0) }} />;
	const renderNodes = (nodes: ConversationListNode[], start = 0): ReactNode => {
		const rendered: ReactNode[] = [];
		// 分组标题可能远离正文。只遍历虚拟行，将每段未挂载的兄弟节点合成一个占位。
		let next = start;
		for (const { index } of virtualItems) {
			if (next >= nodes.length) break;
			const first = nodes[next]!;
			if (index < first.start) continue;
			const position = index === first.start ? next : firstNodeAtRow(nodes, index);
			const node = nodes[position];
			if (!node || node.start !== index) continue;
			if (position > next) rendered.push(spacer(first, nodes[position - 1]!.end));
			rendered.push(renderNode(node));
			next = position + 1;
		}
		if (next < nodes.length) rendered.push(spacer(nodes[next]!, nodes[nodes.length - 1]!.end));
		return rendered;
	};
	return <div {...intent} ref={scroller} tabIndex={0}
		onScrollCapture={(event) => {
			if (event.target !== event.currentTarget) return;
			const element = event.currentTarget;
			const previous = lastOffset.current;
			lastOffset.current = element.scrollTop;
			intent.onScrollCapture?.(event);
			// 拖动原生滚动条时浏览器可能不派发 pointerdown。引擎写入的位置已在 scrollToFn 记录。
			const atEnd = element.scrollHeight - element.clientHeight - element.scrollTop <= BOTTOM_THRESHOLD;
			if (followingRef.current && element.scrollTop < previous && !atEnd) {
				followingRef.current = false;
				onPause();
				onUp();
			} else if (!followingRef.current && element.scrollTop > previous && atEnd) {
				followingRef.current = true;
				onResume();
			}
		}}
		className="conversation-scroll min-w-0 max-w-full overflow-auto overscroll-y-contain"
		style={{ height: "100%", width: "100%", overflowAnchor: "none" }}>
		{header ? <div className="pointer-events-none absolute top-0 right-0 left-0 z-10 mx-auto min-w-0 w-full max-w-[var(--conversation-width)] px-5 pt-2 sm:px-10"><div className="pointer-events-auto">{header}</div></div> : null}
		<div aria-hidden="true" style={{ height: EDGE_PADDING }} />
		<div ref={contentRef} className="conversation-content mx-auto min-w-0 w-full max-w-[var(--conversation-width)] px-5 sm:px-10" style={{ marginTop: contentShift }}>
			{renderNodes(model.nodes)}
		</div>
		<div style={{ height: EDGE_PADDING }}>
			<div className="conversation-content mx-auto min-w-0 w-full max-w-[var(--conversation-width)] px-5 sm:px-10">{footer}</div>
		</div>
	</div>;
}
