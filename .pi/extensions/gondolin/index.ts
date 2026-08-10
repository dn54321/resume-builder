/**
 * ⚠️ Gondolin Sandbox Extension (repo-scoped)
 *
 * Runs pi's built-in read/write/edit/bash tools (and user `!` commands) inside
 * a Gondolin micro-VM instead of directly on the host. Loaded from
 * `.pi/extensions/gondolin/` — auto-discovered for THIS repository only, so it
 * applies to every pi session here, including the Atlas worker/boss sessions.
 *
 * WHAT IT PROTECTS
 * ----------------
 * - The host filesystem OUTSIDE this project is unreachable from the sandbox.
 *   The guest only sees the repo mounted read-write at /workspace. It cannot
 *   touch ~/.ssh, ~/.aws, /etc, other projects, session files, etc. — the
 *   "no accidental deletes of important files" guarantee.
 * - Processes are contained in the VM: no host process listing/killing, no
 *   host sockets, no host tmux session.
 *
 * WHAT IT DOES NOT PROTECT
 * ------------------------
 * - Files INSIDE the repo are mounted read-write: `rm -rf` under /workspace
 *   still deletes host files in the project. Gondolin is containment, not a
 *   delete-guard for in-workspace files.
 *
 * NETWORK ("full internet")
 * -------------------------
 * Egress is OPEN by default (no hostname allowlist). The host terminates all
 * traffic in a userspace stack: plain HTTP is bridged, HTTPS is TLS-MITM'd
 * with a host CA that the guest trusts (curl/node/git all verify it). Full
 * internet works — with these caveats:
 *   - HTTP/1.x only (no HTTP/2/3, no QUIC/UDP beyond DNS)
 *   - No generic TCP tunnels; only HTTP/TLS flows are forwarded
 *   - HOST-LOCAL services are unreachable from the guest: loopback/RFC1918
 *     destinations are blocked (localhost DB servers, ngrok, dev servers)
 *
 * GIT (Atlas workers commit/push)
 * -------------------------------
 * The repo's origin is SSH (git@github.com:...). Gondolin SSH egress is
 * configured for github.com; upstream auth happens on the HOST using
 * ~/.ssh/id_ed25519 (the private key NEVER enters the guest). Host key
 * verification uses ~/.ssh/known_hosts. git push/pull over SSH work.
 *
 * GUEST PROVISIONING (on VM boot, ~15s)
 * -------------------------------------
 *   apk add --no-cache git jq sqlite
 *   /root/.ssh/config → StrictHostKeyChecking accept-new (proxy host key)
 *   git config --global safe.directory '*'          (host-owned workspace)
 *   git config --global user.name/email             (from host git config)
 * The guest already ships bash, curl, node, npm, python3, openssh. There is
 * NO `gh` (Alpine 3.23 lacks it — create-pr skill falls back to the GitHub
 * API via curl) and NO tmux/pnpm.
 *
 * KNOWN LIMITATIONS FOR ATLAS
 * ---------------------------
 * - `tmux capture-pane` for the atlas dashboard does NOT work in the guest
 *   (no tmux binary, and the host tmux socket is unreachable). Read
 *   `atlas/state/dashboard.txt` from /workspace instead.
 * - `orchestrator-control` (pkill/pgrep) sees only GUEST processes — host
 *   orchestrator processes are invisible. Restart the orchestrator from a
 *   host shell (or GONDOLIN_DISABLE=1 for that session).
 * - Directory listings in the guest (`ls`) are cached: files created on the
 *   host mid-session don't appear until the guest writes to that dir. Direct
 *   path reads (read tool, cat, git) are always live.
 * - sql-query works (SQLite DB is a file inside /workspace; sqlite3 is
 *   provisioned). Skills that hit host localhost services won't.
 *
 * ESCAPE HATCH (emergency only)
 * -----------------------------
 * Set GONDOLIN_DISABLE=1 in the environment to run pi with host tools and no
 * VM. Nothing in atlas sets this — workers/boss are contained by default.
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  type BashOperations,
  type EditOperations,
  type ReadOperations,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";

import { RealFSProvider, VM } from "@earendil-works/gondolin";

const GUEST_WORKSPACE = "/workspace";

/** Escape hatch: GONDOLIN_DISABLE=1 → no VM, host tools run as usual. */
const DISABLED = process.env.GONDOLIN_DISABLE === "1";

/** Packages provisioned into the guest on boot (git for pushes, jq + sqlite for skills). */
const PROVISION_PACKAGES = ["git", "jq", "sqlite"];

/** SSH egress target — the repo's origin is git@github.com:dn54321/resume-v3.git */
const SSH_ALLOWED_HOST = "github.com";

// ---------------------------------------------------------------------------
// Host-side facts (read once at load)
// ---------------------------------------------------------------------------

function hostGitConfig(key: string, fallback: string): string {
  try {
    const v = execSync(`git config --get ${key}`, { encoding: "utf8" }).trim();
    return v || fallback;
  } catch {
    return fallback;
  }
}

const GIT_USER_NAME = hostGitConfig("user.name", "Daniel Pham");
const GIT_USER_EMAIL = hostGitConfig("user.email", "daniel_m_pham@hotmail.com");

const SSH_PRIVATE_KEY_PATH = path.join(homedir(), ".ssh", "id_ed25519");
const SSH_KNOWN_HOSTS_PATH = path.join(homedir(), ".ssh", "known_hosts");

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function shQuote(value: string): string {
  // POSIX shell quoting: wrap in single quotes, escape embedded quotes
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function toGuestPath(localCwd: string, localPath: string): string {
  // pi tools pass absolute local paths; map them into /workspace.
  const rel = path.relative(localCwd, localPath);
  if (rel === "") return GUEST_WORKSPACE;
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`path escapes workspace: ${localPath}`);
  }
  // Convert platform separators to POSIX for the Linux guest
  const posixRel = rel.split(path.sep).join(path.posix.sep);
  return path.posix.join(GUEST_WORKSPACE, posixRel);
}

// ---------------------------------------------------------------------------
// Operations backed by a live Gondolin VM
// ---------------------------------------------------------------------------

function createGondolinReadOps(vm: VM, localCwd: string): ReadOperations {
  return {
    readFile: async (p) => {
      const guestPath = toGuestPath(localCwd, p);
      const r = await vm.exec(["/bin/cat", guestPath]);
      if (!r.ok) {
        throw new Error(`cat failed (${r.exitCode}): ${r.stderr}`);
      }
      return r.stdoutBuffer;
    },

    access: async (p) => {
      const guestPath = toGuestPath(localCwd, p);
      const r = await vm.exec(["/bin/sh", "-lc", `test -r ${shQuote(guestPath)}`]);
      if (!r.ok) {
        throw new Error(`not readable: ${p}`);
      }
    },

    detectImageMimeType: async (p) => {
      const guestPath = toGuestPath(localCwd, p);
      try {
        // Run through the shell because `file` might live in /usr/bin depending on the image
        const r = await vm.exec(["/bin/sh", "-lc", `file --mime-type -b ${shQuote(guestPath)}`]);
        if (!r.ok) return null;
        const m = r.stdout.trim();
        return ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(m) ? m : null;
      } catch {
        return null;
      }
    },
  };
}

function createGondolinWriteOps(vm: VM, localCwd: string): WriteOperations {
  return {
    writeFile: async (p, content) => {
      const guestPath = toGuestPath(localCwd, p);
      const dir = path.posix.dirname(guestPath);

      // Base64 roundtrip to avoid shell quoting issues with arbitrary content
      const b64 = Buffer.from(content, "utf8").toString("base64");
      const script = [
        `set -eu`,
        `mkdir -p ${shQuote(dir)}`,
        `echo ${shQuote(b64)} | base64 -d > ${shQuote(guestPath)}`,
      ].join("\n");

      const r = await vm.exec(["/bin/sh", "-lc", script]);
      if (!r.ok) {
        throw new Error(`write failed (${r.exitCode}): ${r.stderr}`);
      }
    },

    mkdir: async (dir) => {
      const guestDir = toGuestPath(localCwd, dir);
      const r = await vm.exec(["/bin/mkdir", "-p", guestDir]);
      if (!r.ok) {
        throw new Error(`mkdir failed (${r.exitCode}): ${r.stderr}`);
      }
    },
  };
}

function createGondolinEditOps(vm: VM, localCwd: string): EditOperations {
  const r = createGondolinReadOps(vm, localCwd);
  const w = createGondolinWriteOps(vm, localCwd);
  return { readFile: r.readFile, access: r.access, writeFile: w.writeFile };
}

function sanitizeEnv(env?: NodeJS.ProcessEnv): Record<string, string> | undefined {
  if (!env) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function createGondolinBashOps(vm: VM, localCwd: string): BashOperations {
  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      const guestCwd = toGuestPath(localCwd, cwd);

      // Mirror the abort/timeout plumbing of pi's local bash backend
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      signal?.addEventListener("abort", onAbort, { once: true });

      let timedOut = false;
      const timer =
        timeout && timeout > 0
          ? setTimeout(() => {
              timedOut = true;
              ac.abort();
            }, timeout * 1000)
          : undefined;

      try {
        // /bin/bash -lc for a familiar environment (pipelines, expansions, etc.)
        const proc = vm.exec(["/bin/bash", "-lc", command], {
          cwd: guestCwd,
          signal: ac.signal,
          env: sanitizeEnv(env),
          stdout: "pipe",
          stderr: "pipe",
        });

        for await (const chunk of proc.output()) {
          onData(chunk.data);
        }

        const r = await proc;
        return { exitCode: r.exitCode };
      } catch (err) {
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${timeout}`);
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  const localCwd = process.cwd();

  // Baseline local tools (definitions + renderers reused; execution overridden)
  const localRead = createReadTool(localCwd);
  const localWrite = createWriteTool(localCwd);
  const localEdit = createEditTool(localCwd);
  const localBash = createBashTool(localCwd);

  let vm: VM | null = null;
  let vmStarting: Promise<VM> | null = null;

  async function ensureVm(ctx?: ExtensionContext): Promise<VM> {
    if (vm) return vm;
    if (vmStarting) return vmStarting;

    vmStarting = (async () => {
      if (ctx?.hasUI) {
        ctx.ui.setStatus(
          "gondolin",
          ctx.ui.theme.fg("accent", `Gondolin: starting (mount ${GUEST_WORKSPACE})`),
        );
      }

      const created = await VM.create({
        vfs: {
          mounts: {
            [GUEST_WORKSPACE]: new RealFSProvider(localCwd),
          },
        },
        // SSH egress so `git push` (origin is git@github.com:...) works from
        // the guest. Upstream auth happens on the HOST — the private key
        // never enters the guest VM.
        ...(existsSync(SSH_PRIVATE_KEY_PATH)
          ? {
              ssh: {
                allowedHosts: [SSH_ALLOWED_HOST],
                credentials: {
                  [SSH_ALLOWED_HOST]: {
                    privateKey: readFileSync(SSH_PRIVATE_KEY_PATH, "utf8"),
                  },
                },
                ...(existsSync(SSH_KNOWN_HOSTS_PATH)
                  ? { knownHostsFile: SSH_KNOWN_HOSTS_PATH }
                  : {}),
              },
            }
          : {}),
      });

      vm = created;

      // Provision the guest with the tools the repo workflow needs (git for
      // commits/pushes, jq + sqlite3 for the query skills). Best-effort: if
      // this fails (offline, repo hiccup) the VM still works for fs ops.
      try {
        if (ctx?.hasUI) {
          ctx.ui.setStatus(
            "gondolin",
            ctx.ui.theme.fg("accent", `Gondolin: provisioning ${PROVISION_PACKAGES.join(" ")}…`),
          );
        }
        const script = [
          `set -eu`,
          `apk add --no-cache ${PROVISION_PACKAGES.join(" ")}`,
          // accept the proxy's ephemeral host key on first SSH connect
          // (the real upstream key is verified host-side via known_hosts)
          `mkdir -p /root/.ssh`,
          `printf 'Host *\\n  StrictHostKeyChecking accept-new\\n' > /root/.ssh/config`,
          // host-owned workspace files are "dubious ownership" for guest git
          `git config --global --add safe.directory '*'`,
          `git config --global user.name ${shQuote(GIT_USER_NAME)}`,
          `git config --global user.email ${shQuote(GIT_USER_EMAIL)}`,
        ].join("\n");
        const r = await created.exec(["/bin/sh", "-lc", script]);
        if (!r.ok) {
          console.error(`[gondolin] provisioning failed (${r.exitCode}): ${r.stderr}`);
        }
      } catch (err) {
        console.error(`[gondolin] provisioning error: ${(err as Error).message}`);
      }

      if (ctx?.hasUI) {
        ctx.ui.setStatus(
          "gondolin",
          ctx.ui.theme.fg("accent", `Gondolin: running (${localCwd} → ${GUEST_WORKSPACE})`),
        );
        ctx.ui.notify(
          `Gondolin VM ready — host ${localCwd} mounted at ${GUEST_WORKSPACE}. ` +
            `Sandboxed: git/ssh egress for github.com, open internet, host files ` +
            `outside this project unreachable.`,
          "info",
        );
      }

      return created;
    })();

    return vmStarting;
  }

  // Escape hatch: run pi with host tools, no VM. Nothing in atlas sets this —
  // it exists only for emergency debugging outside the sandbox.
  if (DISABLED) {
    pi.on("session_start", async (_event, ctx) => {
      if (ctx?.hasUI) {
        ctx.ui.setStatus("gondolin", ctx.ui.theme.fg("warning", "Gondolin: disabled (GONDOLIN_DISABLE=1)"));
      }
    });
    return;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode === "tui") {
      // Start eagerly in interactive mode so users see errors early (missing
      // QEMU, unsupported arch, provisioning issues). Non-TUI modes
      // (print/json/rpc) boot lazily on the first tool call instead, so quick
      // one-shot queries that never touch tools don't pay the VM cost.
      try {
        await ensureVm(ctx);
      } catch (err) {
        // Don't brick the session if gondolin fails to start — surface the
        // error and fall back to lazy boot (which will surface per tool call).
        if (ctx?.hasUI) {
          ctx.ui.notify(`Gondolin failed to start: ${(err as Error).message}`, "error");
        }
        console.error(`[gondolin] VM start failed: ${(err as Error).message}`);
        vmStarting = null;
      }
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (!vm) return;
    if (ctx?.hasUI) {
      ctx.ui.setStatus("gondolin", ctx.ui.theme.fg("muted", "Gondolin: stopping"));
    }
    try {
      await vm.close();
    } finally {
      vm = null;
      vmStarting = null;
    }
  });

  // -------------------------------------------------------------------------
  // Tool overrides — delegate read/write/edit/bash into the VM
  // -------------------------------------------------------------------------

  pi.registerTool({
    ...localRead,
    async execute(id, params, signal, onUpdate, ctx) {
      const activeVm = await ensureVm(ctx);
      return createReadTool(localCwd, {
        operations: createGondolinReadOps(activeVm, localCwd),
      }).execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localWrite,
    async execute(id, params, signal, onUpdate, ctx) {
      const activeVm = await ensureVm(ctx);
      return createWriteTool(localCwd, {
        operations: createGondolinWriteOps(activeVm, localCwd),
      }).execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localEdit,
    async execute(id, params, signal, onUpdate, ctx) {
      const activeVm = await ensureVm(ctx);
      return createEditTool(localCwd, {
        operations: createGondolinEditOps(activeVm, localCwd),
      }).execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localBash,
    async execute(id, params, signal, onUpdate, ctx) {
      const activeVm = await ensureVm(ctx);
      return createBashTool(localCwd, {
        operations: createGondolinBashOps(activeVm, localCwd),
      }).execute(id, params, signal, onUpdate);
    },
  });

  // -------------------------------------------------------------------------
  // User `!` commands also run inside the VM
  // -------------------------------------------------------------------------

  pi.on("user_bash", (_event) => {
    if (!vm) return; // VM not up yet, fall back to local
    return { operations: createGondolinBashOps(vm, localCwd) };
  });

  // -------------------------------------------------------------------------
  // System prompt — tell the LLM it is operating on /workspace
  // -------------------------------------------------------------------------

  pi.on("before_agent_start", async (event) => {
    if (!vm) return; // don't force a boot just to rewrite the prompt
    const cwdLine = `Current working directory: ${localCwd}`;
    let systemPrompt = event.systemPrompt;
    if (systemPrompt.includes(cwdLine)) {
      systemPrompt = systemPrompt.replace(
        cwdLine,
        `Current working directory: ${GUEST_WORKSPACE} (Gondolin VM, mounted from host: ${localCwd})`,
      );
    } else {
      systemPrompt +=
        `\n\nNOTE: You are running inside a Gondolin VM sandbox. Your working directory is ` +
        `${GUEST_WORKSPACE} (a live mount of host ${localCwd}). Host files outside this ` +
        `project are unreachable. Network egress is open; git push works via SSH ` +
        `(github.com). Host processes, tmux, and host-local services are NOT reachable.`;
    }
    return { systemPrompt };
  });
}
