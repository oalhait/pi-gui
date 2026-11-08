import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  resolveViewableFile,
  resolveViewablePath,
  sensitivePathReason,
} from "../../electron/platform/files/viewable-files";

async function sandbox() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-gui-viewable-")));
  const home = join(root, "home");
  const userData = join(home, "Library", "Application Support", "pi");
  const chats = join(userData, "chats");
  const project = join(home, "code", "project");
  const outside = join(home, "notes");
  await mkdir(chats, { recursive: true });
  await mkdir(join(project, "docs"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(project, "docs", "plan.md"), "# Plan\n");
  await writeFile(join(outside, "ideas.md"), "# Ideas\n");
  await writeFile(join(home, ".ssh", "config"), "Host *\n");
  return {
    home,
    chats,
    project,
    outside,
    policy: { home, userData, chatsDir: chats, platform: "darwin" as const },
  };
}

test("relative paths resolve against the base; absolute paths inside the workspace become relative", async () => {
  const { project, outside, policy } = await sandbox();
  expect(await resolveViewableFile(project, "docs/plan.md", policy)).toMatchObject({
    path: "docs/plan.md",
    outside: false,
  });
  expect(
    await resolveViewableFile(project, join(project, "docs", "plan.md"), policy),
  ).toMatchObject({ path: "docs/plan.md", outside: false });
  // A session working in docs/ resolves "plan.md" there, as its bash would.
  expect(
    await resolveViewableFile(project, "plan.md", policy, join(project, "docs")),
  ).toMatchObject({ path: "docs/plan.md", outside: false });
  // Outside the workspace: absolute, read-only.
  const ideas = join(outside, "ideas.md");
  expect(await resolveViewableFile(project, ideas, policy)).toMatchObject({
    path: ideas,
    outside: true,
    realPath: ideas,
  });
  expect(await resolveViewableFile(project, "../../notes/ideas.md", policy)).toMatchObject({
    path: ideas,
    outside: true,
  });
  expect(await resolveViewableFile(project, "~/notes/ideas.md", policy)).toMatchObject({
    path: ideas,
    outside: true,
  });
});

test("the chats workspace under Application Support resolves relative and absolute paths alike", async () => {
  const { chats, project, policy } = await sandbox();
  expect(chats).toContain("Application Support");
  await writeFile(join(chats, "harness-engineering.md"), "# Harness\n");
  expect(await resolveViewableFile(chats, "harness-engineering.md", policy)).toMatchObject({
    path: "harness-engineering.md",
    outside: false,
  });
  expect(
    await resolveViewableFile(chats, join(chats, "harness-engineering.md"), policy),
  ).toMatchObject({ path: "harness-engineering.md", outside: false });
  // A project chat may show a top-level chat's file; the rest of pi-gui's profile is refused.
  expect(
    await resolveViewableFile(project, join(chats, "harness-engineering.md"), policy),
  ).toMatchObject({ outside: true });
  expect(() => resolveViewablePath(project, join(chats, "..", "Cookies"), policy)).toThrow(
    "pi-gui's own profile data",
  );
});

test("missing files name the folder a relative path was resolved against", async () => {
  const { chats, policy } = await sandbox();
  const missing = resolveViewableFile(chats, "later.md", policy);
  await expect(missing).rejects.toThrow(/^ENOENT: no file at .*later\.md/);
  await expect(missing).rejects.toThrow(`resolved against ${chats}`);
  await expect(missing).rejects.toThrow("pass an absolute path");
  await expect(resolveViewableFile(chats, join(chats, "gone.md"), policy)).rejects.toThrow(
    /^ENOENT: no file at [^(]*gone\.md\. Check the path/,
  );
});

test("symlinks may lead outside the workspace but never into a sensitive location", async () => {
  const { home, project, outside, policy } = await sandbox();
  await symlink(join(outside, "ideas.md"), join(project, "ideas-link.md"));
  await symlink(join(home, ".ssh", "config"), join(project, "ssh-config"));
  await symlink(join(home, ".ssh"), join(outside, "keys"));
  expect(await resolveViewableFile(project, "ideas-link.md", policy)).toMatchObject({
    path: "ideas-link.md",
    outside: false,
    realPath: join(outside, "ideas.md"),
  });
  await expect(resolveViewableFile(project, "ssh-config", policy)).rejects.toThrow("SSH keys");
  await expect(
    resolveViewableFile(project, join(outside, "keys", "config"), policy),
  ).rejects.toThrow("SSH keys");
  // A workspace opened through a symlinked folder still sees its own files as inside.
  const linkedRoot = join(outside, "project-link");
  await symlink(project, linkedRoot);
  expect(
    await resolveViewableFile(linkedRoot, join(project, "docs", "plan.md"), policy),
  ).toMatchObject({ path: "docs/plan.md", outside: false });
});

test("sensitive locations outside the workspace are always refused", async () => {
  const { home, project, policy } = await sandbox();
  const refused: [string, string][] = [
    [join(home, ".ssh", "id_ed25519"), "SSH keys"],
    [join(home, ".SSH", "config"), "SSH keys"],
    [join(home, ".aws", "credentials"), "AWS credentials"],
    [join(home, ".gnupg", "pubring.kbx"), "GnuPG keys"],
    [join(home, ".pi", "agent", "auth.json"), "pi's provider credentials"],
    [join(home, "Library", "Keychains", "login.keychain-db"), "keychains"],
    [
      join(home, "Library", "Application Support", "Google", "Chrome", "Default", "Cookies"),
      "a browser profile",
    ],
    [join(home, "other", ".env"), "an environment file with secrets"],
    [join(home, "other", ".env.production"), "an environment file with secrets"],
    [join(home, "other", "server.pem"), "a key or certificate"],
    [join(home, "backup", "id_rsa"), "a private key"],
    ["/etc/shadow", "system passwords"],
    ["/private/etc/master.passwd", "system passwords"],
    ["/Library/Keychains/System.keychain", "keychains"],
  ];
  for (const [path, reason] of refused) {
    expect(sensitivePathReason(path, policy), path).toBe(reason);
    expect(() => resolveViewablePath(project, path, policy), path).toThrow(reason);
    expect(() => resolveViewablePath(project, path, policy), path).toThrow("always refused");
  }
  for (const path of [
    join(home, "other", ".env.example"),
    join(home, "notes", "ideas.md"),
    join(home, ".pi", "agent", "settings.json"),
    "/etc/hosts",
  ])
    expect(sensitivePathReason(path, policy), path).toBeUndefined();
  // Inside the project, its own .env stays viewable as before.
  await writeFile(join(project, ".env"), "TOKEN=1\n");
  expect(await resolveViewableFile(project, ".env", policy)).toMatchObject({ path: ".env" });
});
