import type * as Monaco from "monaco-editor/editor/editor.api.js";
import { GitCompare, LoaderCircle } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { monacoLanguageForPath } from "./file-language";
import { ensureMonacoLanguage, loadMonacoRuntime, setMonacoTheme } from "./monaco-runtime";
import { CodeBlockCopyButton, CodeBlockDownloadButton, shouldHighlightDiffCode } from "../ai-elements/code-block";
import { VirtualList } from "../ui/virtual-list";
import { CodeBlockView } from "./code-block-view";
import type { WorkbenchState } from "../../state/use-workbench";
import { Badge } from "../ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import type { WorkbenchActions } from "./types";

let sharedDiffEditor: Monaco.editor.IStandaloneDiffEditor | undefined;
let sharedOriginalModel: Monaco.editor.ITextModel | undefined;
let sharedModifiedModel: Monaco.editor.ITextModel | undefined;
let modelSequence = 0;

function disposeSharedDiffEditor(): void {
	sharedDiffEditor?.setModel(null);
	sharedDiffEditor?.dispose();
	sharedOriginalModel?.dispose();
	sharedModifiedModel?.dispose();
	sharedDiffEditor = undefined;
	sharedOriginalModel = undefined;
	sharedModifiedModel = undefined;
}

function MonacoDiffViewer({
	path,
	original,
	modified,
	dark,
}: {
	path: string;
	original: string;
	modified: string;
	dark: boolean;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const [diffReady, setDiffReady] = useState(false);
	const [languageReady, setLanguageReady] = useState(false);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		let disposed = false;
		setDiffReady(false);
		setLanguageReady(false);
		disposeSharedDiffEditor();
		const language = monacoLanguageForPath(path);
		const modelId = ++modelSequence;

		void (async () => {
			const monaco = await loadMonacoRuntime();
			const resolvedLanguage = await ensureMonacoLanguage(monaco, language);
			if (disposed) return;
			const originalModel = monaco.editor.createModel(
				original,
				resolvedLanguage,
				monaco.Uri.parse(`inmemory://lystar-git-diff/${modelId}/original/${encodeURIComponent(path)}`),
			);
			const modifiedModel = monaco.editor.createModel(
				modified,
				resolvedLanguage,
				monaco.Uri.parse(`inmemory://lystar-git-diff/${modelId}/modified/${encodeURIComponent(path)}`),
			);
			const editor = monaco.editor.createDiffEditor(container, {
				automaticLayout: true,
				diffAlgorithm: "legacy",
				enableSplitViewResizing: true,
				fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
				fontSize: 13,
				ignoreTrimWhitespace: false,
				maxComputationTime: 2000,
				minimap: { enabled: false },
				originalEditable: false,
				renderGutterMenu: false,
				renderIndicators: true,
				renderMarginRevertIcon: false,
				renderOverviewRuler: true,
				renderSideBySide: true,
				scrollBeyondLastLine: false,
				useInlineViewWhenSpaceIsLimited: false,
				wordWrap: "off",
			});
			const diffListener = editor.onDidUpdateDiff(() => {
				if (!disposed) setDiffReady(true);
			});
			editor.setModel({ original: originalModel, modified: modifiedModel });
			// DiffEditor disables both minimaps when constructing its child editors.
			editor.getModifiedEditor().updateOptions({
				minimap: { enabled: true, side: "right", maxColumn: 100, renderCharacters: false, showSlider: "mouseover" },
			});
			setMonacoTheme(monaco, dark);
			setLanguageReady(true);
			sharedDiffEditor = editor;
			sharedOriginalModel = originalModel;
			sharedModifiedModel = modifiedModel;

			if (disposed) {
				diffListener.dispose();
				editor.setModel(null);
				editor.dispose();
				originalModel.dispose();
				modifiedModel.dispose();
			}
		})();

		return () => {
			disposed = true;
			disposeSharedDiffEditor();
		};
	}, [dark, modified, original, path]);


	return (
		<div className="relative h-full min-h-0 w-full overflow-hidden rounded-lg border border-border/60">
			<div ref={containerRef} className={`h-full min-h-0 w-full overflow-hidden ${diffReady && languageReady ? "opacity-100" : "opacity-0"}`} />
			{!(diffReady && languageReady) ? (
				<div className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-muted-foreground">
					<LoaderCircle className="size-4 animate-spin" />
					{languageReady ? "正在计算文件差异" : "正在加载代码高亮"}
				</div>
			) : null}
		</div>
	);
}

function TextDiff({ code }: { code: string }) {
	const lines = useMemo(() => shouldHighlightDiffCode(code) ? undefined : code.split("\n"), [code]);
	const [jump, setJump] = useState<{ key: string; request: number }>();
	const overview = useRef<HTMLCanvasElement>(null);
	useEffect(() => {
		const canvas = overview.current;
		const context = canvas?.getContext("2d");
		if (!lines || !canvas || !context) return;
		context.clearRect(0, 0, canvas.width, canvas.height);
		const scale = canvas.height / lines.length;
		lines.forEach((line, index) => {
			if (line[0] !== "+" && line[0] !== "-") return;
			context.fillStyle = line[0] === "+" ? "#16a34a99" : "#dc262699";
			context.fillRect(line[0] === "+" ? 4 : 0, Math.floor(index * scale), 4, Math.ceil(scale));
		});
	}, [lines]);
	if (!lines) return <div className="h-full overflow-auto p-3 sm:p-4">
		<CodeBlockView code={code} language="diff" embedded wrap />
	</div>;
	return <div className="flex h-full min-h-0 flex-col">
		<div className="flex shrink-0 justify-end gap-1 border-b px-3 py-1">
			<CodeBlockDownloadButton code={code} aria-label="下载差异" filename="changes.diff" />
			<CodeBlockCopyButton code={code} aria-label="复制差异" />
		</div>
		<div className="flex min-h-0 flex-1">
		<VirtualList className="min-h-0 flex-1 font-mono text-[13px] leading-5" items={lines} scrollToKey={jump?.key} scrollRequestId={jump?.request}
			getKey={(_, index) => String(index)} estimateSize={() => 20}
			renderItem={(line) => {
				const color = line.startsWith("@@") || line.startsWith("+++ ") || line.startsWith("--- ")
					? "bg-muted text-muted-foreground" : line.startsWith("+") ? "bg-emerald-500/10"
						: line.startsWith("-") ? "bg-red-500/10" : "";
				return <div className={"min-h-5 whitespace-pre-wrap px-3 [overflow-wrap:anywhere] " + color}>{line}</div>;
			}} />
		<canvas ref={overview} width={8} height={1024} aria-hidden="true" title="点击跳转到差异位置" className="h-full w-3 cursor-pointer bg-muted/40"
			onClick={(event) => {
				const bounds = event.currentTarget.getBoundingClientRect();
				const index = Math.min(lines.length - 1, Math.floor((event.clientY - bounds.top) / bounds.height * lines.length));
				setJump((previous) => ({ key: String(index), request: (previous?.request ?? 0) + 1 }));
			}} />
		</div>
	</div>;
}

export function GitDiffDialog({ state, actions }: { state: WorkbenchState; actions: WorkbenchActions }) {
	const diff = state.gitDiff;
	const open = state.gitDiffLoading || Boolean(diff);
	const dark =
		state.theme === "dark" ||
		(state.theme === "system" && typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches);
	const hasEditorContent = Boolean(diff && diff.original !== undefined && diff.modified !== undefined && !diff.contentTruncated);

	return (
		<Dialog
			open={open}
			onOpenChange={(nextOpen) => {
				if (!nextOpen) actions.closeGitDiff();
			}}
		>
			<DialogContent className="flex h-[min(88vh,900px)] w-[min(96vw,1400px)] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(96vw,1400px)]">
				<DialogHeader className="shrink-0 border-b border-border/60 px-5 py-4 text-left">
					<DialogTitle className="flex min-w-0 items-center gap-2 pr-8 text-sm">
						<GitCompare className="size-4 shrink-0 text-muted-foreground" />
						<span className="min-w-0 truncate font-mono">
							{diff?.repositoryPath ? `${diff.repositoryPath}/` : ""}
							{diff?.path || "工作区差异"}
						</span>
						{diff ? (
							<Badge variant="outline">
								{diff.revision ? `提交 ${diff.revision.slice(0, 7)}` : diff.staged ? "暂存区" : "工作区"}
							</Badge>
						) : null}
					</DialogTitle>
					<DialogDescription>
						{state.gitDiffLoading
							? "正在读取文件差异…"
							: diff?.contentTruncated
								? "文件过大或不是文本文件，已切换为受限 Diff 文本展示。"
								: diff
									? `新增 ${diff.additions} 行，删除 ${diff.deletions} 行`
									: "文件差异"}
					</DialogDescription>
				</DialogHeader>
				<div className="min-h-0 flex-1 overflow-hidden bg-muted/20 p-3 sm:p-4">
					{state.gitDiffLoading ? (
						<div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
							<LoaderCircle className="size-4 animate-spin" />
							正在读取文件差异
						</div>
					) : diff && hasEditorContent ? (
						<MonacoDiffViewer
							path={diff.path ?? "workspace.diff"}
							original={diff.original ?? ""}
							modified={diff.modified ?? ""}
							dark={dark}
						/>
					) : diff ? (
						<div className="h-full overflow-hidden rounded-lg border border-border/60 bg-background">
							<TextDiff key={diff.path} code={diff.diff || "没有差异"} />
						</div>
					) : null}
				</div>
			</DialogContent>
		</Dialog>
	);
}
