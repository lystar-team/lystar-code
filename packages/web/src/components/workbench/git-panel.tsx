import type { GitFileStatus, GitRepositoryStatus } from "@lystar/code-web-protocol";
import {
	ArrowDown,
	ArrowUp,
	Check,
	ChevronDown,
	ChevronRight,
	File,
	Folder,
	FolderTree,
	GitBranch,
	GitCommitHorizontal,
	History,
	List,
	LoaderCircle,
	Minus,
	Plus,
	RefreshCw,
	RotateCcw,
	X,
} from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import { gitFileStatsKey, type WorkbenchState } from "../../state/use-workbench";
import { BranchMenu } from "./branch-menu";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent } from "../ui/card";
import { VirtualList } from "../ui/virtual-list";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Input } from "../ui/input";

import { Tabs, TabsContent } from "../ui/tabs";
import { Textarea } from "../ui/textarea";
import type { WorkbenchActions } from "./types";
import { WorkbenchTabBar, type WorkbenchTabOption } from "./workbench-tab-bar";

const GIT_PANEL_TABS: readonly WorkbenchTabOption<"changes" | "history">[] = [
	{ icon: GitCommitHorizontal, label: "变更", value: "changes" },
	{ icon: History, label: "历史", value: "history" },
];

const GIT_VIEW_TABS: readonly WorkbenchTabOption<"tree" | "list">[] = [
	{ icon: FolderTree, label: "树形", value: "tree" },
	{ icon: List, label: "列表", value: "list" },
];

// 每次轮询都会在 Runtime 里启动 git 子进程，面板打开时每 15 秒兜底一次即可。
const GIT_PANEL_POLL_MS = 15_000;

type GitDirectoryNode = {
	name: string;
	path: string;
	directories: Map<string, GitDirectoryNode>;
	files: GitFileStatus[];
};

function repositoriesForStatus(status: WorkbenchState["gitStatus"]): GitRepositoryStatus[] {
	if (!status) return [];
	if (status.repositories?.length) return status.repositories;
	return [
		{
			root: status.root,
			path: "",
			kind: "root",
			...(status.branch ? { branch: status.branch } : {}),
			...(status.upstream ? { upstream: status.upstream } : {}),
			...(status.detached ? { detached: true } : {}),
			...(status.merging ? { merging: true } : {}),
			ahead: status.ahead,
			behind: status.behind,
			files: status.files,
		},
	];
}

function buildGitTree(files: GitFileStatus[]): GitDirectoryNode {
	const root: GitDirectoryNode = { name: "", path: "", directories: new Map(), files: [] };
	for (const file of files) {
		const segments = file.path.replaceAll("\\", "/").split("/").filter(Boolean);
		const fileName = segments.pop();
		if (!fileName) continue;
		let directory = root;
		for (const segment of segments) {
			const path = directory.path ? `${directory.path}/${segment}` : segment;
			let child = directory.directories.get(segment);
			if (!child) {
				child = { name: segment, path, directories: new Map(), files: [] };
				directory.directories.set(segment, child);
			}
			directory = child;
		}
		directory.files.push(file);
	}
	return root;
}

function repositoryLabel(repository: GitRepositoryStatus): string {
	return repository.path || "项目根仓库";
}

function formattedCommitDate(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return date.toLocaleString("zh-CN", {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	});
}

export function GitPanel({ state, actions }: { state: WorkbenchState; actions: WorkbenchActions }) {
	const status = state.gitStatus;
	const repositories = useMemo(() => repositoriesForStatus(status), [status]);
	const [selectedRepositoryPath, setSelectedRepositoryPath] = useState("");
	const [panelTab, setPanelTab] = useState<"changes" | "history">("changes");
	const [viewMode, setViewMode] = useState<"tree" | "list">("tree");
	const [commitMessage, setCommitMessage] = useState("");
	const [createBranchOpen, setCreateBranchOpen] = useState(false);
	const [newBranchName, setNewBranchName] = useState("");
	const [discardPath, setDiscardPath] = useState<string>();
	const [deleteBranch, setDeleteBranch] = useState<string>();
	const selectedRepository =
		repositories.find((repository) => repository.path === selectedRepositoryPath) ?? repositories[0];
	const repositoryPath = selectedRepository?.path ?? "";
	const branches = state.gitBranches?.repositoryPath === repositoryPath ? state.gitBranches : undefined;
	const history = state.gitHistory?.repositoryPath === repositoryPath ? state.gitHistory : undefined;
	const commit = state.gitCommit?.repositoryPath === repositoryPath ? state.gitCommit : undefined;
	const busy = Boolean(state.gitOperation);

	useEffect(() => {
		if (selectedRepository && selectedRepository.path !== selectedRepositoryPath) {
			setSelectedRepositoryPath(selectedRepository.path);
		}
	}, [selectedRepository, selectedRepositoryPath]);

	useEffect(() => {
		if (!status || !selectedRepository) return;
		actions.closeGitCommit();
		void actions.loadGitRepositoryStats(selectedRepository.path);
	}, [actions.closeGitCommit, actions.loadGitRepositoryStats, selectedRepository?.path, status]);

	useEffect(() => {
		if (!selectedRepository) return;
		void actions.loadGitBranches(selectedRepository.path);
	}, [actions.loadGitBranches, selectedRepository?.path, state.currentProjectId]);

	useEffect(() => {
		if (panelTab !== "history" || !selectedRepository) return;
		if (state.gitHistory?.repositoryPath === selectedRepository.path) return;
		void actions.loadGitHistory(selectedRepository.path);
	}, [actions.loadGitHistory, panelTab, selectedRepository?.path, state.gitHistory?.repositoryPath]);

	useEffect(() => {
		if (!state.currentProjectId || !state.inspectorOpen || state.inspectorMode !== "git") return;
		// 面板轮询只负责兜底：慢请求不叠加下一轮，页签重新可见时立即补一次。
		let polling = false;
		const poll = () => {
			if (polling || document.visibilityState === "hidden") return;
			polling = true;
			void actions.loadGitStatus(true)
				.then(() => Promise.allSettled([
					actions.loadGitBranches(repositoryPath),
					...(panelTab === "history" && (history?.commits.length ?? 0) <= 50
						? [actions.loadGitHistory(repositoryPath)]
						: []),
				]))
				.catch(() => {})
				.finally(() => { polling = false; });
		};
		const handleVisibilityChange = () => { if (document.visibilityState === "visible") poll(); };
		const timer = window.setInterval(poll, GIT_PANEL_POLL_MS);
		document.addEventListener("visibilitychange", handleVisibilityChange);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", handleVisibilityChange);
		};
	}, [actions.loadGitBranches, actions.loadGitHistory, actions.loadGitStatus, history?.commits.length, panelTab, repositoryPath, state.currentProjectId, state.inspectorMode, state.inspectorOpen]);

	const changesRef = useRef<HTMLDivElement>(null);
	const { stagedFiles, unstagedFiles, untrackedCount } = useMemo(() => {
		const stagedFiles: GitFileStatus[] = [];
		const unstagedFiles: GitFileStatus[] = [];
		let untrackedCount = 0;
		for (const file of selectedRepository?.files ?? []) {
			if (file.staged) stagedFiles.push(file);
			if (file.unstaged) unstagedFiles.push(file);
			if (file.untracked) untrackedCount++;
		}
		return { stagedFiles, unstagedFiles, untrackedCount };
	}, [selectedRepository?.files]);
	const localBranches = branches?.branches.filter((branch) => !branch.remote) ?? [];
	const mergeBranches = localBranches.filter((branch) => !branch.current);

	const refresh = async () => {
		await actions.loadGitStatus();
		if (!selectedRepository) return;
		await Promise.allSettled([
			actions.loadGitRepositoryStats(repositoryPath),
			actions.loadGitBranches(repositoryPath),
			...(panelTab === "history" ? [actions.loadGitHistory(repositoryPath)] : []),
		]);
	};

	const createBranch = async () => {
		const name = newBranchName.trim();
		if (!name) return;
		if (await actions.mutateGit({ type: "create_branch", name }, repositoryPath)) {
			setCreateBranchOpen(false);
			setNewBranchName("");
		}
	};

	const commitChanges = async () => {
		const message = commitMessage.trim();
		if (!message) return;
		if (await actions.mutateGit({ type: "commit", message }, repositoryPath)) setCommitMessage("");
	};

	return (
		<div className="flex h-full min-h-0 flex-col gap-2 p-4 text-xs">
			<div className="flex shrink-0 items-start justify-between gap-3">
				<div className="min-w-0 flex-1">
					<div className="flex min-w-0 items-center gap-1.5">
						<BranchMenu
							repository={selectedRepository}
							branches={localBranches}
							mergeBranches={mergeBranches}
							loading={state.gitBranchesLoading}
							busy={busy}
							onCreate={() => setCreateBranchOpen(true)}
							onSwitch={(name) => void actions.mutateGit({ type: "switch_branch", name }, repositoryPath)}
							onMerge={(source) => void actions.mutateGit({ type: "merge", source }, repositoryPath)}
							onDelete={setDeleteBranch}
						/>
						{repositories.length > 1 ? (
							<RepositoryMenu
								repositories={repositories}
								selected={selectedRepository}
								onSelect={setSelectedRepositoryPath}
							/>
						) : null}
					</div>
					<p className="mt-1 truncate text-xs text-muted-foreground">
						{selectedRepository
							? `${selectedRepository.files.length} 个文件 · ${stagedFiles.length} 暂存 · ${unstagedFiles.length} 未暂存${untrackedCount > 0 ? ` · ${untrackedCount} 未跟踪` : ""}${repositories.length > 1 ? ` · ${repositoryLabel(selectedRepository)}` : ""}`
							: "查看、提交和同步当前项目的 Git 仓库。"}
					</p>
				</div>
				<Button size="icon" variant="ghost" onClick={() => void refresh()} aria-label="刷新 Git 数据">
					<RefreshCw
						className={cn(
							"size-4",
							(state.gitLoading || state.gitBranchesLoading || state.gitHistoryLoading) && "animate-spin",
						)}
					/>
				</Button>
			</div>

			{status && selectedRepository ? (
				<>
					<div className="flex shrink-0 items-center gap-1.5">
						<Button
							size="xs"
							variant="outline"
							disabled={busy || (branches?.remotes.length ?? 0) === 0}
							onClick={() => void actions.mutateGit({ type: "fetch" }, repositoryPath)}
						>
							<RefreshCw className={cn("size-3.5", state.gitOperation === "fetch" && "animate-spin")} />
							获取(Fetch)
						</Button>
						<Button
							size="xs"
							variant="outline"
							disabled={busy || selectedRepository.detached || !selectedRepository.upstream}
							onClick={() => void actions.mutateGit({ type: "pull" }, repositoryPath)}
						>
							<ArrowDown className="size-3.5" />
							拉取(Pull)
							{selectedRepository.behind > 0 ? <Badge variant="secondary">{selectedRepository.behind}</Badge> : null}
						</Button>
						<Button
							size="xs"
							variant="outline"
							disabled={busy || selectedRepository.detached || (branches?.remotes.length ?? 0) === 0}
							onClick={() => void actions.mutateGit({ type: "push" }, repositoryPath)}
						>
							<ArrowUp className="size-3.5" />
							推送(Push)
							{selectedRepository.ahead > 0 ? <Badge variant="secondary">{selectedRepository.ahead}</Badge> : null}
						</Button>
						{selectedRepository.merging ? (
							<Button
								className="ml-auto"
								size="xs"
								variant="destructive"
								disabled={busy}
								onClick={() => void actions.mutateGit({ type: "abort_merge" }, repositoryPath)}
							>
								<X className="size-3.5" />
								中止合并
							</Button>
						) : null}
					</div>

					<Tabs
						value={panelTab}
						onValueChange={(value) => setPanelTab(value as "changes" | "history")}
						className="min-h-0 flex-1 gap-2"
					>
						<WorkbenchTabBar activeId={panelTab} tabs={GIT_PANEL_TABS} label="Git 视图" />
						<TabsContent value="changes" className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
							<Tabs value={viewMode} onValueChange={(value) => setViewMode(value as "tree" | "list")} className="shrink-0 gap-0">
								<WorkbenchTabBar activeId={viewMode} tabs={GIT_VIEW_TABS} label="Git 文件排列" className="!w-44 !self-start" compact />
							</Tabs>
							<div className="min-h-0 flex-1 overflow-hidden rounded-lg border bg-background">
								<div ref={changesRef} key={repositoryPath} className="h-full w-full overflow-auto">
									<div className="grid gap-3 p-2">
										{stagedFiles.length > 0 ? (
											<GitFileSection
												scrollRef={changesRef}
												label="暂存的更改"
												files={stagedFiles}
												mode="staged"
												viewMode={viewMode}
												repositoryPath={repositoryPath}
												stats={state.gitFileStats}
												busy={busy}
												onOpen={(path) => void actions.loadGitDiff(path, true, repositoryPath || undefined)}
												onPrimary={(paths) =>
													void actions.mutateGit({ type: "unstage", paths }, repositoryPath)
												}
											/>
										) : null}
										{unstagedFiles.length > 0 ? (
											<GitFileSection
												scrollRef={changesRef}
												label="更改"
												files={unstagedFiles}
												mode="unstaged"
												viewMode={viewMode}
												repositoryPath={repositoryPath}
												stats={state.gitFileStats}
												busy={busy}
												onOpen={(path) => void actions.loadGitDiff(path, false, repositoryPath || undefined)}
												onPrimary={(paths) =>
													void actions.mutateGit({ type: "stage", paths }, repositoryPath)
												}
												onDiscard={setDiscardPath}
											/>
										) : null}
										{stagedFiles.length === 0 && unstagedFiles.length === 0 ? (
											<p className="py-8 text-center text-muted-foreground">工作区没有改动</p>
										) : null}
									</div>
								</div>
							</div>
							<div className="shrink-0 rounded-lg border bg-muted/20 p-2">
								<Textarea
									value={commitMessage}
									onChange={(event) => setCommitMessage(event.target.value)}
									placeholder={selectedRepository.merging ? "说明本次合并" : "填写提交说明"}
									maxLength={65_536}
									className="min-h-12 resize-none text-xs"
								/>
								<Button
									className="mt-1.5 h-8 w-full !text-xs"
									disabled={busy || stagedFiles.length === 0 || !commitMessage.trim()}
									onClick={() => void commitChanges()}
								>
									{state.gitOperation === "commit" ? (
										<LoaderCircle className="size-3.5 animate-spin" />
									) : (
										<Check className="size-3.5" />
									)}
									提交 {stagedFiles.length > 0 ? `(${stagedFiles.length})` : ""}
								</Button>
							</div>
						</TabsContent>
						<TabsContent value="history" className="min-h-0 flex-1 overflow-hidden">
							<GitHistoryPanel
								state={state}
								actions={actions}
								repositoryPath={repositoryPath}
								history={history}
								commit={commit}
							/>
						</TabsContent>
					</Tabs>
				</>
			) : (
				<Card>
					<CardContent className="py-8 text-center">
						<Button className="!text-xs" variant="outline" onClick={() => void actions.loadGitStatus()}>
							<GitBranch className="size-4" />
							加载 Git 状态
						</Button>
					</CardContent>
				</Card>
			)}

			<Dialog open={createBranchOpen} onOpenChange={setCreateBranchOpen}>
				<DialogContent className="sm:max-w-md">
					<DialogHeader>
						<DialogTitle>新建分支</DialogTitle>
						<DialogDescription>新分支从当前 HEAD 创建，创建后切换到该分支。</DialogDescription>
					</DialogHeader>
					<Input
						autoFocus
						value={newBranchName}
						onChange={(event) => setNewBranchName(event.target.value)}
						placeholder="feature/example"
						onKeyDown={(event) => {
							if (event.key === "Enter") void createBranch();
						}}
					/>
					<DialogFooter>
						<Button variant="outline" onClick={() => setCreateBranchOpen(false)}>
							取消
						</Button>
						<Button disabled={busy || !newBranchName.trim()} onClick={() => void createBranch()}>
							创建并切换
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<ConfirmDialog
				open={Boolean(discardPath)}
				title="恢复文件改动"
				description={discardPath ? `将永久丢弃 ${discardPath} 的未暂存改动。` : ""}
				confirmLabel="恢复文件"
				destructive
				busy={busy}
				onOpenChange={(open) => {
					if (!open) setDiscardPath(undefined);
				}}
				onConfirm={async () => {
					if (!discardPath) return;
					if (await actions.mutateGit({ type: "discard", paths: [discardPath] }, repositoryPath)) {
						setDiscardPath(undefined);
					}
				}}
			/>
			<ConfirmDialog
				open={Boolean(deleteBranch)}
				title="删除本地分支"
				description={deleteBranch ? `安全删除本地分支 ${deleteBranch}。未合并分支不会被删除。` : ""}
				confirmLabel="删除分支"
				destructive
				busy={busy}
				onOpenChange={(open) => {
					if (!open) setDeleteBranch(undefined);
				}}
				onConfirm={async () => {
					if (!deleteBranch) return;
					if (await actions.mutateGit({ type: "delete_branch", name: deleteBranch }, repositoryPath)) {
						setDeleteBranch(undefined);
					}
				}}
			/>
		</div>
	);
}

function RepositoryMenu({
	repositories,
	selected,
	onSelect,
}: {
	repositories: GitRepositoryStatus[];
	selected?: GitRepositoryStatus;
	onSelect: (path: string) => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button className="h-8 min-w-0 px-2" variant="ghost" aria-label="选择 Git 仓库">
					<Folder className="size-3.5" />
					<span className="max-w-32 truncate font-mono text-xs">{selected ? repositoryLabel(selected) : "仓库"}</span>
					<ChevronDown className="size-3.5" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className="w-64">
				<DropdownMenuLabel className="text-xs">项目仓库</DropdownMenuLabel>
				{repositories.map((repository) => (
					<DropdownMenuItem key={repository.root} onSelect={() => onSelect(repository.path)}>
						{repository.path === selected?.path ? <Check className="size-3.5" /> : <GitBranch className="size-3.5" />}
						<span className="min-w-0 flex-1 truncate font-mono text-xs">{repositoryLabel(repository)}</span>
						<span className="text-[10px] text-muted-foreground">{repository.files.length}</span>
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

type GitChangeRow =
	| { kind: "directory"; directory: GitDirectoryNode; depth: number }
	| { kind: "file"; file: GitFileStatus; depth: number };

function gitRowKey(row: GitChangeRow): string {
	return row.kind === "directory" ? row.directory.path + "/" : row.file.path;
}

function GitFileSection({
	scrollRef,
	label,
	files,
	mode,
	viewMode,
	repositoryPath,
	stats,
	busy,
	onOpen,
	onPrimary,
	onDiscard,
}: {
	scrollRef: RefObject<HTMLDivElement | null>;
	label: string;
	files: GitFileStatus[];
	mode: "staged" | "unstaged";
	viewMode: "tree" | "list";
	repositoryPath: string;
	stats: WorkbenchState["gitFileStats"];
	busy: boolean;
	onOpen: (path: string) => void;
	onPrimary: (paths: string[]) => void;
	onDiscard?: (path: string) => void;
}) {
	const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
	const tree = useMemo(() => viewMode === "tree" ? buildGitTree(files) : undefined, [files, viewMode]);
	const rows = useMemo(() => {
		const result: GitChangeRow[] = [];
		const visit = (directory: GitDirectoryNode | undefined, depth: number) => {
			if (directory) {
				const children = [...directory.directories.values()].sort((a, b) => a.name.localeCompare(b.name));
				for (const child of children) {
					result.push({ kind: "directory", directory: child, depth });
					if (!collapsed.has(child.path)) visit(child, depth + 1);
				}
			}
			for (const file of (directory?.files ?? files).slice().sort((a, b) => a.path.localeCompare(b.path)))
				result.push({ kind: "file", file, depth });
		};
		visit(tree, 0);
		return result;
	}, [collapsed, files, tree]);
	return (
		<section className="grid gap-1">
			<div className="flex h-7 items-center justify-between gap-2 px-1">
				<span className="font-medium">
					{label} <span className="text-muted-foreground">{files.length}</span>
				</span>
				{files.length > 0 ? (
					<Button
						size="icon-xs"
						variant="ghost"
						disabled={busy}
						title={mode === "staged" ? "全部取消暂存" : "全部暂存"}
						aria-label={mode === "staged" ? "全部取消暂存" : "全部暂存"}
						onClick={() => onPrimary(files.map((file) => file.path))}
					>
						{mode === "staged" ? <Minus className="size-3.5" /> : <Plus className="size-3.5" />}
					</Button>
				) : null}
			</div>
			<VirtualList items={rows} scrollRef={scrollRef} getKey={gitRowKey} estimateSize={() => 28} gap={2}
				renderItem={(row) => {
					const style = { paddingLeft: row.depth * 12 };
					if (row.kind === "directory") {
						const { path, name } = row.directory;
						return <div style={style}>
							<Button variant="ghost" aria-expanded={!collapsed.has(path)}
								className="group h-7 w-full min-w-0 justify-start gap-1.5 px-2 text-left !text-xs !leading-4"
								onClick={() => setCollapsed((current) => {
									const next = new Set(current);
									if (!next.delete(path)) next.add(path);
									return next;
								})}>
								<ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90" />
								<Folder className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="min-w-0 truncate font-mono">{name}</span>
							</Button>
						</div>;
					}
					const { file } = row;
					return <div style={style}>
						<GitFileRow file={file} mode={mode} showPath={viewMode === "list"}
							stats={stats[gitFileStatsKey(repositoryPath, file.path)]} busy={busy}
							onOpen={() => onOpen(file.path)} onPrimary={() => onPrimary([file.path])}
							onDiscard={onDiscard ? () => onDiscard(file.path) : undefined} />
					</div>;
				}}
			/>
		</section>
	);
}

function GitFileRow({
	file,
	mode,
	showPath = false,
	stats,
	busy,
	onOpen,
	onPrimary,
	onDiscard,
}: {
	file: GitFileStatus;
	mode: "staged" | "unstaged";
	showPath?: boolean;
	stats?: { additions: number; deletions: number };
	busy: boolean;
	onOpen: () => void;
	onPrimary: () => void;
	onDiscard?: () => void;
}) {
	const statusCode = mode === "staged" ? file.indexStatus : file.untracked ? "?" : file.worktreeStatus;
	return (
		<div className="group flex h-7 min-w-0 items-center rounded-md hover:bg-accent">
			<button
				type="button"
				className="flex h-full min-w-0 flex-1 items-center gap-1.5 px-2 font-mono text-xs"
				title={file.path}
				onClick={onOpen}
			>
				<Badge
					className="size-5 shrink-0 px-0 text-xs font-medium leading-none"
					variant={file.conflicted ? "destructive" : "outline"}
					aria-label={file.conflicted ? "冲突" : mode === "staged" ? "已暂存" : file.untracked ? "未跟踪" : "未暂存"}
				>
					{file.conflicted ? "!" : statusCode === "." ? "M" : statusCode}
				</Badge>
				<File className="size-3.5 shrink-0 text-muted-foreground" />
				<span className="min-w-0 flex-1 truncate text-left">
					{showPath ? file.path : (file.path.split("/").at(-1) ?? file.path)}
				</span>
				{stats ? (
					<span className="flex shrink-0 items-center gap-1 tabular-nums text-xs">
						<span className="text-emerald-600 dark:text-emerald-400">+{stats.additions}</span>
						<span className="text-red-600 dark:text-red-400">-{stats.deletions}</span>
					</span>
				) : null}
			</button>
			<div className="mobile-hover-action pointer-events-none flex shrink-0 items-center pr-1 opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
				{onDiscard ? (
					<Button
						size="icon-xs"
						variant="ghost"
						disabled={busy}
						title="恢复文件"
						aria-label={`恢复 ${file.path}`}
						onClick={onDiscard}
					>
						<RotateCcw className="size-3.5" />
					</Button>
				) : null}
				<Button
					size="icon-xs"
					variant="ghost"
					disabled={busy}
					title={mode === "staged" ? "取消暂存" : "暂存文件"}
					aria-label={`${mode === "staged" ? "取消暂存" : "暂存"} ${file.path}`}
					onClick={onPrimary}
				>
					{mode === "staged" ? <Minus className="size-3.5" /> : <Plus className="size-3.5" />}
				</Button>
			</div>
		</div>
	);
}

function GitHistoryPanel({
	state,
	actions,
	repositoryPath,
	history,
	commit,
}: {
	state: WorkbenchState;
	actions: WorkbenchActions;
	repositoryPath: string;
	history: WorkbenchState["gitHistory"];
	commit: WorkbenchState["gitCommit"];
}) {
	const scrollRef = useRef<HTMLDivElement>(null);
	return (
		<div className="h-full min-h-0 overflow-hidden rounded-lg border bg-background">
			<div ref={scrollRef} className="h-full w-full overflow-auto">
				<div className="grid gap-2 p-2">
					{commit ? (
						<Card className="gap-0 py-0 shadow-none">
							<CardContent className="grid gap-2 p-3">
								<div className="flex min-w-0 items-start justify-between gap-2">
									<div className="min-w-0">
										<p className="font-medium leading-5">{commit.subject || "无标题提交"}</p>
										<p className="mt-1 truncate font-mono text-[10px] text-muted-foreground">{commit.hash}</p>
									</div>
									<Button size="icon-xs" variant="ghost" onClick={actions.closeGitCommit} aria-label="关闭提交详情">
										<X className="size-3.5" />
									</Button>
								</div>
								<p className="text-xs text-muted-foreground">
									{commit.authorName} · {formattedCommitDate(commit.authoredAt)}
								</p>
								{commit.body.trim() && commit.body.trim() !== commit.subject ? (
									<p className="whitespace-pre-wrap text-xs leading-5">{commit.body.trim()}</p>
								) : null}
								<div className="grid gap-0.5 border-t pt-2">
									<VirtualList items={commit.files} getKey={(file) => file.path} scrollRef={scrollRef}
										estimateSize={() => 28} gap={2} renderItem={(file) => (
										<Button
											key={`${commit.hash}:${file.path}`}
											className="h-7 w-full min-w-0 justify-start gap-2 px-2 font-mono !text-xs"
											variant="ghost"
											onClick={() => void actions.loadGitCommit(commit.hash, repositoryPath, file.path)}
										>
											<File className="size-3.5 shrink-0" />
											<span className="min-w-0 flex-1 truncate text-left">{file.path}</span>
											{file.binary ? (
												<span className="text-muted-foreground">二进制</span>
											) : (
												<span className="flex gap-1 tabular-nums">
													<span className="text-emerald-600 dark:text-emerald-400">+{file.additions}</span>
													<span className="text-red-600 dark:text-red-400">-{file.deletions}</span>
												</span>
											)}
										</Button>
									)} />
								</div>
							</CardContent>
						</Card>
					) : state.gitCommitLoading ? (
						<div className="flex items-center justify-center gap-2 py-6 text-muted-foreground">
							<LoaderCircle className="size-3.5 animate-spin" />
							正在读取提交
						</div>
					) : null}
					{history && <VirtualList items={history.commits} getKey={(item) => item.hash} scrollRef={scrollRef}
						estimateSize={() => 54} gap={8} renderItem={(item) => (
						<Button
							key={item.hash}
							className={cn(
								"h-auto w-full min-w-0 items-start justify-start gap-2 px-2 py-2 text-left",
								commit?.hash === item.hash && "bg-accent",
							)}
							variant="ghost"
							onClick={() => void actions.loadGitCommit(item.hash, repositoryPath)}
						>
							<GitCommitHorizontal className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
							<span className="min-w-0 flex-1">
								<span className="block truncate text-xs font-medium">{item.subject || "无标题提交"}</span>
								<span className="mt-1 flex min-w-0 items-center gap-1.5 text-[10px] text-muted-foreground">
									<span className="shrink-0 font-mono">{item.shortHash}</span>
									<span className="truncate">{item.authorName}</span>
									<span className="ml-auto shrink-0">{formattedCommitDate(item.authoredAt)}</span>
								</span>
							</span>
						</Button>
					)} />}
					{state.gitHistoryLoading ? (
						<div className="flex items-center justify-center gap-2 py-5 text-muted-foreground">
							<LoaderCircle className="size-3.5 animate-spin" />
							正在读取历史
						</div>
					) : history?.commits.length === 0 ? (
						<p className="py-8 text-center text-muted-foreground">当前仓库没有提交</p>
					) : null}
					{history?.hasMore && history.nextOffset !== undefined ? (
						<Button
							variant="outline"
							disabled={state.gitHistoryLoading}
							onClick={() => void actions.loadGitHistory(repositoryPath, history.nextOffset, true)}
						>
							加载更多
						</Button>
					) : null}
				</div>
			</div>
		</div>
	);
}

function ConfirmDialog({
	open,
	title,
	description,
	confirmLabel,
	destructive = false,
	busy,
	onOpenChange,
	onConfirm,
}: {
	open: boolean;
	title: string;
	description: string;
	confirmLabel: string;
	destructive?: boolean;
	busy: boolean;
	onOpenChange: (open: boolean) => void;
	onConfirm: () => Promise<void>;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						取消
					</Button>
					<Button variant={destructive ? "destructive" : "default"} disabled={busy} onClick={() => void onConfirm()}>
						{confirmLabel}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
