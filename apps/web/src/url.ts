// Every remote URL that becomes a link goes through here: only http(s) is allowed, so a hostile `javascript:` or
// `data:` value from a forge or feed can never be rendered as an href.
export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

// In-app links from the hub must be same-origin paths ("/dev"), never "//host" or a scheme.
export const safeAppPath = (p: string | null | undefined): string | null =>
  p && /^\/(?!\/)[^\s]*$/.test(p) ? p : null;

// A git remote ("ssh://git@host:2222/o/r.git", "git@host:o/r.git" or "https://host/o/r.git") as its web page,
// assuming the forge serves the repository at the same host and path. Credentials, query and fragment are dropped;
// an http(s) remote keeps its scheme and port, an ssh remote maps to https on the default port.
export function remoteWebUrl(remote: string): string | null {
  const scp = /^[\w.-]+@([\w.-]+):(?!\/)([^?#]+)/.exec(remote);
  let origin: string;
  let path: string;
  if (scp) {
    origin = `https://${scp[1] ?? ""}`;
    path = scp[2] ?? "";
  } else {
    try {
      const u = new URL(remote);
      if (!u.hostname) return null;
      if (u.protocol === "https:" || u.protocol === "http:") origin = `${u.protocol}//${u.host}`;
      else if (u.protocol === "ssh:" || u.protocol === "git:") origin = `https://${u.hostname}`;
      else return null;
      path = u.pathname;
    } catch {
      return null;
    }
  }
  const clean = path.replace(/^\/+/, "").replace(/\.git\/?$/, "");
  return clean ? safeHref(`${origin}/${clean}`) : null;
}
