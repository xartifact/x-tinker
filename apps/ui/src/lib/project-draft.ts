export function readRepository(value: string) {
  const text = value.trim();
  if (!text || /\s/.test(text)) return null;
  const scp = /^git@([\w.-]+):([^?#]+)$/.exec(text);
  try {
    const url = new URL(scp ? `ssh://git@${scp[1]}/${scp[2]}` : text);
    if (
      !["http:", "https:", "ssh:"].includes(url.protocol) ||
      url.password ||
      (url.username && !(url.protocol === "ssh:" && url.username === "git")) ||
      url.hash ||
      url.search
    )
      return null;
    const path = url.pathname
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .slice(1);
    const parts = path.split("/");
    if (
      parts.length < 2 ||
      parts.some((part) => !part || part === "-") ||
      (url.hostname === "github.com" && parts.length !== 2)
    )
      return null;
    return { remote: text, name: decodeURIComponent(parts.at(-1)!), host: url.host, path };
  } catch {
    return null;
  }
}

export function projectDraft(input: string, ids: string[]) {
  const text = input.trim();
  const repo = readRepository(text);
  if (!text || (!repo && (text.includes("://") || text.includes("/") || text.startsWith("git@")))) return null;
  const name = repo?.name ?? text;
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-.]+$/g, "")
    .slice(0, 80);
  // Names written entirely in non-Latin scripts still need a stable SDK identifier.
  const code = Array.from(name).reduce((n, c) => (Math.imul(n, 31) + c.codePointAt(0)!) >>> 0, 0);
  const base = slug || "project-" + code.toString(36);
  return { name, id: availableProjectId(base, ids), repo: { remote: repo?.remote ?? "", projectPath: "" } };
}

export function availableProjectId(base: string, ids: string[]) {
  const used = new Set(ids);
  let id = base;
  for (let n = 2; used.has(id); n++) {
    const suffix = "-" + n;
    id = base.slice(0, 80 - suffix.length) + suffix;
  }
  return id;
}
