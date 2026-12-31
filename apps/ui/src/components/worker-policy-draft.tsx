import { Copy, Download } from "lucide-react";
import { useRef, useState } from "react";
import type { ProjectConfig } from "@xartifact/x-tinker-shared";
import { useLocale } from "../i18n/locale";
import { readRepository } from "../lib/project-draft";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export function WorkerPolicyDraft({ project, agents }: { project: ProjectConfig; agents: string[] }) {
  const { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "zh-CN" ? zh : en;
  const [selected, setSelected] = useState("");
  const [platform, setPlatform] = useState("");
  const [alias, setAlias] = useState("");
  const [command, setCommand] = useState("");
  const remote = project.repo.remote;
  const repo = readRepository(remote);
  if (!repo || !/^(https:\/\/|ssh:\/\/|git@)/.test(remote) || !/^[\w.-]+(?:\/[\w.-]+)+$/.test(repo.path)) {
    return <p className="text-xs text-muted-foreground">{text("请先在「仓库地址」保存有效的 HTTPS 或 SSH 地址。", "Save a valid HTTPS or SSH repository URL first.")}</p>;
  }
  const provider = project.repo.selectedRepository?.provider ?? (repo.host === "github.com" ? "github" : platform);
  const agent = agents.includes(selected) ? selected : agents[0];
  const verify = project.verifyCommand || command.trim();
  const needsAlias = provider !== "github";
  const aliasValid = /^[A-Z][A-Z0-9_]{0,63}$/.test(alias);
  const valid = agent && provider && verify && (!needsAlias || aliasValid) &&
    (provider === "gitlab" || repo.path.split("/").length === 2);

  const json = JSON.stringify({ [project.id]: {
    remote, provider, agents: [agent], verify, publish: false, credential: needsAlias ? alias : undefined,
  } }, null, 2);
  return (
    <details className="rounded-lg border px-3 text-sm"
      onKeyDown={event => { if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault(); }}>
      <summary className="cursor-pointer py-3 font-medium">
        {text("生成本机授权草稿", "Prepare a local policy")}
      </summary>
      <div className="space-y-3 pb-3">
        <p className="text-xs leading-relaxed text-muted-foreground">
          {text("仅新增一个项目，关闭发布。下载不会更改节点。已有授权请直接在节点核对 projects.json。",
            "Adds one project with publishing disabled. Downloading changes nothing on the node. Review existing entries in projects.json.")}
        </p>
        <p className="font-mono text-xs">{repo.host}/{repo.path} · {agent}</p>
        {agents.length > 1 && <label className="block">Agent
          <select className="block min-h-11 w-full rounded border bg-card p-2" value={agent} onChange={e => setSelected(e.target.value)}>
            {agents.map(name => <option key={name}>{name}</option>)}
          </select>
        </label>}
        {needsAlias && !project.repo.selectedRepository && <label className="block">
          {text("托管平台", "Git provider")}
          <select className="block min-h-11 w-full rounded border bg-card p-2" value={platform} onChange={e => setPlatform(e.target.value)}>
            <option value="">{text("选择平台", "Choose provider")}</option>
            <option value="gitlab">GitLab</option>
            {repo.path.split("/").length === 2 && <option value="gitea">Gitea</option>}
          </select>
        </label>}
        {needsAlias && <label className="block">
          {text("节点凭据别名（不要填写令牌）", "Node credential alias (never enter a token)")}
          <Input autoComplete="off" value={alias} maxLength={64} placeholder="TEAM" aria-invalid={!!alias && !aliasValid}
            onChange={e => setAlias(e.target.value)} />
          <span className="text-xs text-muted-foreground">{text("大写字母开头，仅用大写字母、数字和下划线。", "Start with A–Z. Use uppercase letters, digits and underscores.")}</span>
        </label>}
        {!project.verifyCommand && <label className="block">
          {text("节点验证命令", "Node verification command")}
          <Input value={command} autoComplete="off" placeholder="pnpm test" onChange={e => setCommand(e.target.value)} />
        </label>}
        {valid && <>
          <p className="text-xs">{text("应用前请核对仓库和验证命令。Worker 会在执行任务时运行此命令。", "Review the repository and verification command before applying. The Worker runs this command during a task.")}</p>
          <pre className="max-h-52 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs [overflow-wrap:anywhere]" tabIndex={0}>{json}</pre>
          <DraftDownload key={json} id={project.id} json={json} />
        </>}
      </div>
    </details>
  );
}

function DraftDownload({ id, json }: { id: string; json: string }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const [file, setFile] = useState("");
  return <>
    <Button asChild size="sm" variant="outline" className="min-h-11 w-full">
      <a download href={"data:application/json;charset=utf-8," + encodeURIComponent(json)}
        onClick={event => {
          // Browsers may silently rename repeated downloads, leaving the old file in place.
          const suffix = crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, "0");
          const name = `worker-${id}-${suffix}.json`;
          event.currentTarget.download = name;
          setFile(name);
        }}>
        <Download aria-hidden />{zh ? "下载授权草稿" : "Download policy draft"}
      </a>
    </Button>
    {file && <div key={file} className="space-y-3">
      <p role="status" className="text-xs">{zh ? "请在节点的下载目录核对实际文件名，再运行预览命令。" : "Check the saved filename in the node’s download directory before previewing."}</p>
      <PolicyCommand title={zh ? "1. 预览授权" : "1. Preview policy"} command={`x-tinker worker add-policy ${file}`} />
      <p className="text-xs">{zh ? "已有项目请根据 differences 核对 projects.json。仅当 canAppend 为 true 且内容无误时追加。" : "For existing projects, review differences in projects.json. Append only if canAppend is true and the draft is correct."}</p>
      <PolicyCommand title={zh ? "2. 追加新项目" : "2. Append new project"} command={`x-tinker worker add-policy ${file} --apply`} />
      <p className="text-xs text-muted-foreground">{zh ? "应用后等待下一次心跳，授权匹配后再选择 Agent。" : "After the next heartbeat, select the agent when the policy matches."}</p>
    </div>}
  </>;
}

function PolicyCommand({ title, command }: { title: string; command: string }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const code = useRef<HTMLElement>(null);
  const [feedback, setFeedback] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setFeedback(zh ? "已复制" : "Copied");
    } catch {
      if (!code.current) return;
      const range = document.createRange();
      range.selectNodeContents(code.current);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setFeedback(zh ? "请手动复制下方命令" : "Copy the command below manually");
    }
  }
  return <div className="rounded bg-muted px-2 pb-2 text-xs">
    <div className="flex flex-wrap items-center justify-between">
      <strong>{title}</strong>
      <Button type="button" variant="ghost" size="sm" className="min-h-11" onClick={copy}
        aria-label={(zh ? "复制命令 " : "Copy command ") + title}>
        <Copy aria-hidden />{zh ? "复制" : "Copy"}
      </Button>
    </div>
    <p role="status" className="mb-1">{feedback}</p>
    <code ref={code} className="block select-all [overflow-wrap:anywhere]">
      {command.split(" ").map((part, index) => <span key={index}>{index > 0 && " "}
        <span className={part.endsWith(".json") ? "inline-block max-w-full align-top" : "whitespace-nowrap"}>{part}</span>
      </span>)}
    </code>
  </div>;
}
