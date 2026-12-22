import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTextFile, resolveInWorkspace, SandboxError } from "../src/agent/sandbox.js";

let root: string;
let outside: string;

beforeEach(async () => {
  const base = await mkdtemp(path.join(tmpdir(), "ra-sandbox-"));
  root = path.join(base, "repo");
  outside = path.join(base, "outside");
  await mkdir(path.join(root, "src", "deep"), { recursive: true });
  await mkdir(path.join(root, ".git"));
  await mkdir(outside);
  await writeFile(path.join(root, "src", "deep", "a.ts"), "x");
  await writeFile(path.join(root, ".git", "config"), "x");
  await writeFile(path.join(outside, "secret.txt"), "s");
});

afterEach(async () => {
  await rm(path.dirname(root), { recursive: true, force: true });
});

describe("resolveInWorkspace", () => {
  it("accepts nested paths and non-existent children", async () => {
    const real = await resolveInWorkspace(root, "src/deep/a.ts");
    expect(real.endsWith(path.join("src", "deep", "a.ts"))).toBe(true);
    await expect(resolveInWorkspace(root, "src/new/file.ts")).resolves.toContain("new");
    await expect(resolveInWorkspace(root, ".")).resolves.toBeTruthy();
  });

  it.each([
    ["../outside/secret.txt"],
    ["src/../../outside/secret.txt"],
    ["/etc/passwd"],
    [".git/config"],
    ["src/../.git/config"],
    [".env"],
    ["src/.env.local"],
    ["certs/server.pem"],
    ["keys/a.key"],
    ["home/id_rsa.pub"],
    [".npmrc"],
    [".netrc"],
    ["a\0b"],
    [".envrc"],
    ["id_ed25519"],
    ["credentials.json"],
    [".aws/credentials"],
    [".docker/config.json"],
    [".ssh/known_hosts"],
    ["certs/server.p12"],
    [".pypirc"],
  ])("rejects %j", async (p) => {
    await expect(resolveInWorkspace(root, p)).rejects.toBeInstanceOf(SandboxError);
  });

  it.each([["src/credentials.ts"], [".docker/Dockerfile"], [".aws/task-definition.json"]])(
    "accepts %j, which only looks like a secret",
    async (p) => {
      await expect(resolveInWorkspace(root, p)).resolves.toBeTruthy();
    },
  );

  it("rejects a symlink pointing outside the root", async () => {
    await symlink(outside, path.join(root, "link"));
    await expect(resolveInWorkspace(root, "link/secret.txt")).rejects.toBeInstanceOf(SandboxError);
    await symlink(path.join(outside, "secret.txt"), path.join(root, "file-link"));
    await expect(resolveInWorkspace(root, "file-link")).rejects.toBeInstanceOf(SandboxError);
  });

  it("allows a symlink that stays inside the root", async () => {
    await symlink(path.join(root, "src"), path.join(root, "alias"));
    await expect(resolveInWorkspace(root, "alias/deep/a.ts")).resolves.toBeTruthy();
  });
});

describe("readTextFile", () => {
  it("reads text", async () => {
    const f = path.join(root, "t.txt");
    await writeFile(f, "hello\nworld");
    expect(await readTextFile(f)).toBe("hello\nworld");
  });

  it("rejects binary and oversize files", async () => {
    const bin = path.join(root, "b.bin");
    await writeFile(bin, Buffer.from([1, 2, 0, 3]));
    await expect(readTextFile(bin)).rejects.toThrow(/binary/i);
    const big = path.join(root, "big.txt");
    await writeFile(big, "a".repeat(200));
    await expect(readTextFile(big, 100)).rejects.toThrow(/too large/i);
  });

  it("rejects directories", async () => {
    await expect(readTextFile(root)).rejects.toBeInstanceOf(SandboxError);
  });
});
