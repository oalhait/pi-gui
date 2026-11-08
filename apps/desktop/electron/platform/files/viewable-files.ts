import { realpath } from "node:fs/promises";
import path from "node:path";

/**
 * Which files the side pane may show. Files inside the chat's workspace open as before. Any other
 * path the user can read opens too, read-only, unless it is in a sensitive location (keys,
 * credentials, keychains, browser profiles, `.env` files): those are always refused, for the
 * agent and the user alike. There is no confirmation path.
 */
export interface ViewableFilePolicy {
  readonly home: string;
  /** pi-gui's own profile (cookies, saved state). Only its chats folder may be shown. */
  readonly userData?: string;
  readonly chatsDir?: string;
  readonly platform?: NodeJS.Platform;
}

export interface ViewableFile {
  /** What a file tab stores: workspace-relative with `/` inside the workspace, else absolute. */
  readonly path: string;
  /** The file's canonical location, for reads. */
  readonly realPath: string;
  /** The file is outside the workspace and shown read-only. */
  readonly outside: boolean;
}

/** Home-relative locations that hold secrets. Compared case-insensitively on macOS/Windows. */
const SENSITIVE_HOME_PATHS: readonly (readonly [string, string])[] = [
  [".ssh", "SSH keys"],
  [".gnupg", "GnuPG keys"],
  [".aws", "AWS credentials"],
  [".azure", "Azure credentials"],
  [".kube", "Kubernetes credentials"],
  [".docker", "Docker credentials"],
  [".config/gcloud", "Google Cloud credentials"],
  [".config/gh", "GitHub CLI credentials"],
  [".password-store", "a password store"],
  [".pi/agent/auth.json", "pi's provider credentials"],
  [".netrc", "login credentials"],
  [".pgpass", "database passwords"],
  [".git-credentials", "Git credentials"],
  [".npmrc", "npm tokens"],
  [".pypirc", "PyPI tokens"],
  [".vault-token", "a Vault token"],
  ["Library/Keychains", "keychains"],
  ["Library/Cookies", "cookies"],
  ["Library/Safari", "a browser profile"],
  ["Library/Containers/com.apple.Safari", "a browser profile"],
  ["Library/Mail", "mail"],
  ["Library/Messages", "messages"],
  ["Library/Application Support/Google/Chrome", "a browser profile"],
  ["Library/Application Support/Chromium", "a browser profile"],
  ["Library/Application Support/BraveSoftware", "a browser profile"],
  ["Library/Application Support/Microsoft Edge", "a browser profile"],
  ["Library/Application Support/Arc", "a browser profile"],
  ["Library/Application Support/Firefox", "a browser profile"],
  ["Library/Application Support/Ardia", "a browser profile"],
  ["Library/Application Support/1Password", "a password manager"],
  [".mozilla", "a browser profile"],
  [".config/google-chrome", "a browser profile"],
  [".config/chromium", "a browser profile"],
  [".config/BraveSoftware", "a browser profile"],
  ["AppData/Local/Google/Chrome/User Data", "a browser profile"],
  ["AppData/Local/Microsoft/Edge/User Data", "a browser profile"],
  ["AppData/Roaming/Mozilla", "a browser profile"],
];
const SENSITIVE_SYSTEM_PATHS: readonly (readonly [string, string])[] = [
  ["/etc/shadow", "system passwords"],
  ["/etc/gshadow", "system passwords"],
  ["/etc/master.passwd", "system passwords"],
  ["/etc/sudoers", "sudo configuration"],
  ["/etc/sudoers.d", "sudo configuration"],
  ["/etc/ssh", "SSH host keys"],
  ["/var/db/sudo", "sudo state"],
  ["/Library/Keychains", "keychains"],
  ["/System/Library/Keychains", "keychains"],
];
const PRIVATE_KEY_NAMES = new Set(["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ecdsa_sk"]);
const SECRET_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".keychain",
  ".keychain-db",
  ".kdbx",
]);
const ENV_TEMPLATES = new Set(["example", "sample", "template", "dist", "defaults"]);

function caseInsensitive(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32";
}

function within(parent: string, candidate: string, folded: boolean): boolean {
  const [a, b] = folded ? [parent.toLowerCase(), candidate.toLowerCase()] : [parent, candidate];
  const relative = path.relative(a, b);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Why `absolute` (a file outside the workspace) is refused, or undefined when it may be shown. */
export function sensitivePathReason(
  absolute: string,
  policy: ViewableFilePolicy,
): string | undefined {
  const platform = policy.platform ?? process.platform;
  const folded = caseInsensitive(platform);
  const candidate = path.resolve(absolute);
  for (const [relative, reason] of SENSITIVE_HOME_PATHS)
    if (within(path.join(policy.home, ...relative.split("/")), candidate, folded)) return reason;
  // macOS resolves /etc and /var through /private.
  const system = candidate.replace(/^\/private(?=\/(etc|var)\/)/, "");
  for (const [location, reason] of SENSITIVE_SYSTEM_PATHS)
    if (within(location, system, folded)) return reason;
  if (
    policy.userData &&
    within(policy.userData, candidate, folded) &&
    !(policy.chatsDir && within(policy.chatsDir, candidate, folded))
  )
    return "pi-gui's own profile data";
  const name = folded ? path.basename(candidate).toLowerCase() : path.basename(candidate);
  if (PRIVATE_KEY_NAMES.has(name)) return "a private key";
  if (SECRET_EXTENSIONS.has(path.extname(name).toLowerCase())) return "a key or certificate";
  if (name === ".env" || (name.startsWith(".env.") && !ENV_TEMPLATES.has(name.slice(5))))
    return "an environment file with secrets";
  return undefined;
}

export class SensitivePathError extends Error {}

function refuse(absolute: string, reason: string): never {
  throw new SensitivePathError(
    `pi-gui doesn't show ${reason} outside the project in the side pane (${absolute}). ` +
      "This location is always refused; open it in Finder or an editor yourself if you need it.",
  );
}

/** `~` and `~/…` name the user's home folder. */
export function expandHome(filePath: string, home: string): string {
  if (filePath === "~") return home;
  if (filePath.startsWith("~/") || filePath.startsWith("~\\"))
    return path.join(home, filePath.slice(2));
  return filePath;
}

function relativeInside(root: string, candidate: string): string | undefined {
  const relative = path.relative(root, candidate);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join("/");
}

/**
 * Where a tab path or user/agent path points, without touching the disk: workspace-relative when
 * it is inside the workspace, else absolute. `base` resolves relative paths (the workspace, or a
 * session's working directory). Throws for sensitive locations outside the workspace.
 */
export function resolveViewablePath(
  workspacePath: string,
  filePath: string,
  policy: ViewableFilePolicy,
  base: string = workspacePath,
): { readonly path: string; readonly absolute: string; readonly outside: boolean } {
  const root = path.resolve(workspacePath);
  const absolute = path.resolve(base, expandHome(filePath, policy.home));
  const inside = relativeInside(root, absolute);
  if (inside !== undefined) return { path: inside, absolute, outside: false };
  const reason = sensitivePathReason(absolute, policy);
  if (reason) refuse(absolute, reason);
  return { path: absolute, absolute, outside: true };
}

async function canonicalPolicy(policy: ViewableFilePolicy): Promise<ViewableFilePolicy> {
  const canonical = (value: string | undefined) =>
    value === undefined ? Promise.resolve(undefined) : realpath(value).catch(() => value);
  const [home, userData, chatsDir] = await Promise.all([
    canonical(policy.home),
    canonical(policy.userData),
    canonical(policy.chatsDir),
  ]);
  return { ...policy, home: home ?? policy.home, userData, chatsDir };
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Resolves an existing file for reading. Follows symlinks: the canonical location must also pass
 * the sensitive-path rule when it leaves the workspace. Errors name the folder a relative path was
 * resolved against, so a caller can tell a wrong base from a missing file.
 */
export async function resolveViewableFile(
  workspacePath: string,
  filePath: string,
  policy: ViewableFilePolicy,
  base: string = workspacePath,
): Promise<ViewableFile> {
  const logical = resolveViewablePath(workspacePath, filePath, policy, base);
  const realRoot = await realpath(path.resolve(workspacePath)).catch(() =>
    path.resolve(workspacePath),
  );
  let realPath: string;
  try {
    realPath = await realpath(logical.absolute);
  } catch (error) {
    if (!isMissing(error)) throw error;
    const relative = !path.isAbsolute(expandHome(filePath, policy.home));
    throw new Error(
      `ENOENT: no file at ${logical.absolute}` +
        (relative
          ? ` (the relative path "${filePath}" was resolved against ${path.resolve(base)})`
          : "") +
        ". Check the path, or pass an absolute path. If the file is being written by another tool call, wait for it to finish first.",
    );
  }
  // A path that is inside the workspace only through the canonical folder (e.g. /private/var).
  const viaRealRoot = logical.outside ? relativeInside(realRoot, realPath) : undefined;
  if (viaRealRoot !== undefined) return { path: viaRealRoot, realPath, outside: false };
  // Symlinks may lead anywhere readable, but never into a sensitive location. The canonical path
  // is compared with the canonical home and profile too (e.g. /var vs /private/var).
  if (!relativeInside(realRoot, realPath) && realPath !== realRoot) {
    const reason =
      sensitivePathReason(realPath, policy) ??
      sensitivePathReason(realPath, await canonicalPolicy(policy));
    if (reason) refuse(logical.absolute, reason);
  }
  return { path: logical.path, realPath, outside: logical.outside };
}
