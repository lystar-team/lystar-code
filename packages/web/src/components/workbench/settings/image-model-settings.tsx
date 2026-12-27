import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import type { WorkbenchState } from "../../../state/use-workbench";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import type { WorkbenchActions } from "../types";
import { SettingSection } from "./shared";

const profiles = [
	["fast", "快速"],
	["standard", "标准"],
	["precision", "精确"],
] as const;
const builtins = ["gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "gpt-image-2", "gpt-image-1"];
const follow = "__follow_current_image_provider__";

export function ImageModelSettings({ state, actions }: { state: WorkbenchState; actions: WorkbenchActions }) {
	const [providers, setProviders] = useState(() => ({ ...state.imageModelProviders }));
	const [orders, setOrders] = useState(() => ({ ...state.imageModelProfiles }));
	const [draft, setDraft] = useState("");
	const [saving, setSaving] = useState(false);
	const [changed, setChanged] = useState(false);
	const models = [...new Set([...Object.keys(providers), ...Object.values(orders).flat(), ...builtins])];
	const connected = state.providers.filter((item) => item.authenticated);
	const available = [...new Set([...connected.map((item) => item.id), ...Object.values(providers)])];
	const shared = providers[models[0]!] ?? follow;
	const mixed = models.some((id) => (providers[id] ?? follow) !== shared);
	const selectProvider = (id?: string) => <Select value={id ? providers[id] ?? follow : mixed ? undefined : shared}
		onValueChange={(value) => {
			const next = { ...providers };
			for (const model of id ? [id] : models) {
				if (value === follow && builtins.includes(model)) delete next[model];
				else next[model] = value;
			}
			setProviders(next); setChanged(true);
		}}>
		<SelectTrigger aria-label={id ? `${id} 的供应商` : "统一设置供应商"} className="h-8 w-full min-w-0"><SelectValue placeholder="分别配置" /></SelectTrigger>
		<SelectContent>
			<SelectItem value={follow}>跟随当前会话</SelectItem>
			{available.filter((key) => key !== follow).map((key) => <SelectItem key={key} value={key}>{connected.find((item) => item.id === key)?.name ?? key}</SelectItem>)}
		</SelectContent>
	</Select>;
	const save = async () => {
		setSaving(true);
		try {
			await actions.saveImageModelProviders(providers, orders);
			setChanged(false);
		} catch (error) {
			actions.showToast(error instanceof Error ? error.message : String(error), "error");
		} finally { setSaving(false); }
	};
	return <fieldset disabled={saving} className="col-span-full grid min-w-0 gap-6">
		<SettingSection title="生图模型">
			<form className="flex gap-2" onSubmit={(event) => {
				event.preventDefault();
				const id = draft.trim();
				if (!id || id === "auto" || models.includes(id)) return;
				setProviders({ ...providers, [id]: mixed ? follow : shared }); setDraft(""); setChanged(true);
			}}>
				<Input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="输入供应商提供的模型 ID" aria-label="生图模型 ID" />
				<Button type="submit" variant="outline" disabled={!draft.trim() || draft.trim() === "auto" || models.includes(draft.trim())}><Plus />添加模型</Button>
			</form>
			<div className="divide-y divide-border overflow-hidden rounded-xl border">
				<div className="grid grid-cols-[1fr_44%_32px] items-center gap-2 bg-muted/50 px-3 py-2 text-muted-foreground">
					<span>模型 ID</span><div className="flex items-center gap-2"><span className="hidden shrink-0 sm:block">统一设置</span>{selectProvider()}</div>
				</div>
				{models.map((id) => <div key={id} className="grid grid-cols-[minmax(0,1fr)_44%_32px] items-center gap-2 px-3 py-2">
					<span className="truncate font-mono text-xs" title={id}>{id}</span>{selectProvider(id)}
					{!builtins.includes(id) && <Button size="icon-sm" variant="ghost" aria-label={`移除 ${id}`} onClick={() => {
						const next = { ...providers }; delete next[id]; setProviders(next);
						const updated = { ...orders };
						for (const [key] of profiles) {
							const remaining = orders[key]?.filter((item) => item !== id);
							if (remaining?.length) updated[key] = remaining; else delete updated[key];
						}
						setOrders(updated); setChanged(true);
					}}><Trash2 /></Button>}
				</div>)}
			</div>
		</SettingSection>
		<SettingSection title="自动选择顺序">
			<p className="text-sm text-muted-foreground">从左到右依次尝试。只选一个模型即不回退；指定模型时不使用自动策略。</p>
			{profiles.map(([key, label]) => {
				const order = orders[key] ?? [];
				return <div key={key} className="flex flex-wrap items-center gap-2">
					<span className="w-12 font-medium">{label}</span>
					{[...order, ""].map((id, index) => <Select key={index} value={id} onValueChange={(value) => {
						const next = [...order];
						if (value === "auto") next.splice(index, 1); else next[index] = value;
						const updated = { ...orders };
						if (next.length) updated[key] = next; else delete updated[key];
						setOrders(updated); setChanged(true);
					}}>
						<SelectTrigger className="max-w-full" aria-label={`${label}第 ${index + 1} 个模型`}><SelectValue placeholder={index ? "添加备用" : "内置策略"} /></SelectTrigger>
						<SelectContent>
							{id && <SelectItem value="auto">{order.length === 1 ? "恢复内置策略" : "移除此项"}</SelectItem>}
							{models.filter((item) => item === id || !order.includes(item)).map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}
						</SelectContent>
					</Select>)}
				</div>;
			})}
		</SettingSection>
		<Button className="justify-self-end" disabled={!changed || saving} onClick={() => void save()}>保存生图配置</Button>
	</fieldset>;
}
