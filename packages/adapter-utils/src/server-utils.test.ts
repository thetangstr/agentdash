import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyPaperclipWorkspaceEnv,
  appendWithByteCap,
  buildInvocationEnvForLogs,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  materializePaperclipSkillCopy,
  renderAgentCorrectionsPrompt,
  renderAgentDirectivesPrompt,
  renderAgentMemoryPrompt,
  renderPaperclipWakePrompt,
  runningProcesses,
  runChildProcess,
  signalRunningProcess,
  stringifyPaperclipWakePayload,
} from "./server-utils.js";

function isPidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isPidAlive(pid);
}

async function waitForTextMatch(read: () => string, pattern: RegExp, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    const match = value.match(pattern);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return read().match(pattern);
}

describe("buildInvocationEnvForLogs", () => {
  it("redacts inline secrets from resolved command metadata", () => {
    const loggedEnv = buildInvocationEnvForLogs(
      { SAFE_VALUE: "visible" },
      {
        resolvedCommand: "env OPENAI_API_KEY=sk-live-example custom-acp --token ghp_example_secret",
      },
    );

    expect(loggedEnv.SAFE_VALUE).toBe("visible");
    expect(loggedEnv.PAPERCLIP_RESOLVED_COMMAND).toBe(
      "env OPENAI_API_KEY=***REDACTED*** custom-acp --token ***REDACTED***",
    );
  });
});

describe("materializePaperclipSkillCopy", () => {
  it("refuses to materialize into an ancestor of the source", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skill-copy-"));
    try {
      const source = path.join(root, "parent", "skill");
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, "SKILL.md"), "# skill\n", "utf8");

      await expect(materializePaperclipSkillCopy(source, path.join(root, "parent"))).rejects.toThrow(
        /ancestor/,
      );
      await expect(fs.readFile(path.join(source, "SKILL.md"), "utf8")).resolves.toBe("# skill\n");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not delete and recopy an unchanged materialized skill target", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skill-copy-"));
    try {
      const source = path.join(root, "source");
      const target = path.join(root, "target");
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, "SKILL.md"), "# skill\n", "utf8");

      const first = await materializePaperclipSkillCopy(source, target);
      expect(first.copiedFiles).toBe(1);
      await fs.writeFile(path.join(target, "local-marker.txt"), "keep\n", "utf8");

      const second = await materializePaperclipSkillCopy(source, target);
      expect(second.copiedFiles).toBe(0);
      await expect(fs.readFile(path.join(target, "local-marker.txt"), "utf8")).resolves.toBe("keep\n");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("breaks stale materialization locks left by dead processes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skill-copy-"));
    try {
      const source = path.join(root, "source");
      const target = path.join(root, "target");
      const lock = `${target}.lock`;
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, "SKILL.md"), "# skill\n", "utf8");
      await fs.mkdir(lock, { recursive: true });
      await fs.writeFile(
        path.join(lock, "owner.json"),
        JSON.stringify({ pid: 999_999_999, createdAt: "2000-01-01T00:00:00.000Z" }),
        "utf8",
      );

      await expect(materializePaperclipSkillCopy(source, target)).resolves.toMatchObject({ copiedFiles: 1 });
      await expect(fs.readFile(path.join(target, "SKILL.md"), "utf8")).resolves.toBe("# skill\n");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("runChildProcess", () => {
  it.each(["early-exit", "delayed-on-spawn", "failed-spawn", "failed-on-spawn", "roundtrip", "unexpected-stdin-error", "sync-stdin-error", "sync-closed-pipe", "sync-destroyed-pipe"])(
    "keeps the parent alive and preserves the result for stdin %s",
    async (scenario) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-stdin-"));
      try {
        const parent = await new Promise<{ code: number | string; stdout: string; stderr: string }>((resolve) => {
          execFile(
            process.execPath,
            [
              "--unhandled-rejections=strict",
              "--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
              fileURLToPath(new URL("./fixtures/stdin-parent.mjs", import.meta.url)),
              scenario,
            ],
            {
              cwd: root,
              env: { HOME: root, PATH: path.dirname(process.execPath) },
              timeout: 10_000,
            },
            (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
          );
        });

        expect(parent.stderr).toBe("");
        expect(parent.code).toBe(0);
        expect(JSON.parse(parent.stdout)).toEqual({ scenario, parentSurvived: true });
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("does not arm a timeout when timeoutSec is 0", async () => {
    const result = await runChildProcess(
      randomUUID(),
      process.execPath,
      ["-e", "setTimeout(() => process.stdout.write('done'), 150);"],
      {
        cwd: process.cwd(),
        env: {},
        timeoutSec: 0,
        graceSec: 1,
        onLog: async () => {},
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toBe("done");
  });

  it("waits for onSpawn before sending stdin to the child", async () => {
    const spawnDelayMs = 150;
    const startedAt = Date.now();
    let onSpawnCompletedAt = 0;

    const result = await runChildProcess(
      randomUUID(),
      process.execPath,
      [
        "-e",
        "let data='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>data+=chunk);process.stdin.on('end',()=>process.stdout.write(data));",
      ],
      {
        cwd: process.cwd(),
        env: {},
        stdin: "hello from stdin",
        timeoutSec: 5,
        graceSec: 1,
        onLog: async () => {},
        onSpawn: async () => {
          await new Promise((resolve) => setTimeout(resolve, spawnDelayMs));
          onSpawnCompletedAt = Date.now();
        },
      },
    );
    const finishedAt = Date.now();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hello from stdin");
    expect(onSpawnCompletedAt).toBeGreaterThanOrEqual(startedAt + spawnDelayMs);
    expect(finishedAt - startedAt).toBeGreaterThanOrEqual(spawnDelayMs);
  });

  it.skipIf(process.platform === "win32")("kills descendant processes on timeout via the process group", async () => {
    let descendantPid: number | null = null;

    const result = await runChildProcess(
      randomUUID(),
      process.execPath,
      [
        "-e",
        [
          "const { spawn } = require('node:child_process');",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
          "process.stdout.write(String(child.pid));",
          "setInterval(() => {}, 1000);",
        ].join(" "),
      ],
      {
        cwd: process.cwd(),
        env: {},
        timeoutSec: 1,
        graceSec: 1,
        onLog: async () => {},
        onSpawn: async () => {},
      },
    );

    descendantPid = Number.parseInt(result.stdout.trim(), 10);
    expect(result.timedOut).toBe(true);
    expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);

    expect(await waitForPidExit(descendantPid!, 2_000)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "force-kills a child that ignores SIGTERM once the grace window elapses",
    async () => {
      // Residual hang case: a child that installs a SIGTERM handler which
      // swallows the signal and keeps running. The timeout sends SIGTERM at
      // timeoutSec, then must escalate to SIGKILL graceSec later. If the
      // escalation were gated on `child.killed` (which is true the instant
      // SIGTERM is *sent*, not when the process exits) the SIGKILL would be
      // suppressed and this child would outlive its deadline.
      const result = await runChildProcess(
        randomUUID(),
        process.execPath,
        [
          "-e",
          [
            "process.on('SIGTERM', () => {});",
            "process.stdout.write(String(process.pid));",
            "setInterval(() => {}, 1000);",
          ].join(" "),
        ],
        {
          cwd: process.cwd(),
          env: {},
          timeoutSec: 1,
          graceSec: 1,
          onLog: async () => {},
          onSpawn: async () => {},
        },
      );

      const childPid = Number.parseInt(result.stdout.trim(), 10);
      expect(result.timedOut).toBe(true);
      expect(result.signal).toBe("SIGKILL");
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(await waitForPidExit(childPid, 2_000)).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "signalRunningProcess escalates SIGKILL on the direct-child fallback after SIGTERM is sent",
    async () => {
      // Directly cover the branch this PR changed: the direct-child fallback
      // (processGroupId === null), which runChildProcess's POSIX timeout tests
      // never reach because they always spawn detached and take the
      // process-group path. This reproduces the exact regression: once SIGTERM
      // has been *sent*, `child.killed` is already true, so the old
      // `!child.killed` guard would suppress the SIGKILL escalation and leave a
      // SIGTERM-ignoring child alive. The liveness guard
      // (exitCode === null && signalCode === null) must still let SIGKILL through.
      const child = spawn(
        process.execPath,
        [
          "-e",
          [
            "process.on('SIGTERM', () => {});",
            "process.stdout.write(String(process.pid));",
            "setInterval(() => {}, 1000);",
          ].join(" "),
        ],
        { detached: false, stdio: ["ignore", "pipe", "ignore"] },
      );
      try {
        const pid = await new Promise<number>((resolvePid, rejectPid) => {
          child.stdout!.on("data", (d) => resolvePid(Number.parseInt(String(d).trim(), 10)));
          child.on("error", rejectPid);
        });
        expect(Number.isInteger(pid) && pid > 0).toBe(true);

        // First SIGTERM via the fallback (no process group). The child swallows
        // it and stays alive — but child.killed is now true.
        signalRunningProcess({ child, processGroupId: null }, "SIGTERM");
        await new Promise((r) => setTimeout(r, 300));
        expect(child.killed).toBe(true); // signal was sent…
        expect(isPidAlive(pid)).toBe(true); // …but the process ignored it and lives

        // Escalation: with the old `!child.killed` guard this would be a no-op
        // and the child would survive. The liveness guard must still fire.
        signalRunningProcess({ child, processGroupId: null }, "SIGKILL");
        expect(await waitForPidExit(pid, 2_000)).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")("cleans up a lingering process group after terminal output and child exit", async () => {
    const result = await runChildProcess(
      randomUUID(),
      process.execPath,
      [
        "-e",
        [
          "const { spawn } = require('node:child_process');",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'] });",
          "process.stdout.write(`descendant:${child.pid}\\n`);",
          "process.stdout.write(`${JSON.stringify({ type: 'result', result: 'done' })}\\n`);",
          "setTimeout(() => process.exit(0), 25);",
        ].join(" "),
      ],
      {
        cwd: process.cwd(),
        env: {},
        timeoutSec: 0,
        graceSec: 1,
        onLog: async () => {},
        terminalResultCleanup: {
          graceMs: 100,
          hasTerminalResult: ({ stdout }) => stdout.includes('"type":"result"'),
        },
      },
    );

    const descendantPid = Number.parseInt(result.stdout.match(/descendant:(\d+)/)?.[1] ?? "", 10);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
    expect(await waitForPidExit(descendantPid, 2_000)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("cleans up a still-running child after terminal output", async () => {
    const result = await runChildProcess(
      randomUUID(),
      process.execPath,
      [
        "-e",
        [
          "process.stdout.write(`${JSON.stringify({ type: 'result', result: 'done' })}\\n`);",
          "setInterval(() => {}, 1000);",
        ].join(" "),
      ],
      {
        cwd: process.cwd(),
        env: {},
        timeoutSec: 0,
        graceSec: 1,
        onLog: async () => {},
        terminalResultCleanup: {
          graceMs: 100,
          hasTerminalResult: ({ stdout }) => stdout.includes('"type":"result"'),
        },
      },
    );

    expect(result.timedOut).toBe(false);
    expect(result.signal).toBe("SIGTERM");
    expect(result.stdout).toContain('"type":"result"');
  });

  it.skipIf(process.platform === "win32")("does not clean up noisy runs that have no terminal output", async () => {
    const runId = randomUUID();
    let observed = "";
    const resultPromise = runChildProcess(
      runId,
      process.execPath,
      [
        "-e",
        [
          "const { spawn } = require('node:child_process');",
          "const child = spawn(process.execPath, ['-e', \"setInterval(() => process.stdout.write('noise\\\\n'), 50)\"], { stdio: ['ignore', 'inherit', 'ignore'] });",
          "process.stdout.write(`descendant:${child.pid}\\n`);",
          "setTimeout(() => process.exit(0), 25);",
        ].join(" "),
      ],
      {
        cwd: process.cwd(),
        env: {},
        timeoutSec: 0,
        graceSec: 1,
        onLog: async (_stream, chunk) => {
          observed += chunk;
        },
        terminalResultCleanup: {
          graceMs: 50,
          hasTerminalResult: ({ stdout }) => stdout.includes('"type":"result"'),
        },
      },
    );

    const pidMatch = await waitForTextMatch(() => observed, /descendant:(\d+)/);
    const descendantPid = Number.parseInt(pidMatch?.[1] ?? "", 10);
    expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);

    const race = await Promise.race([
      resultPromise.then(() => "settled" as const),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 300)),
    ]);
    expect(race).toBe("pending");
    expect(isPidAlive(descendantPid)).toBe(true);

    const running = runningProcesses.get(runId) as
      | { child: { kill(signal: NodeJS.Signals): boolean }; processGroupId: number | null }
      | undefined;
    try {
      if (running?.processGroupId) {
        process.kill(-running.processGroupId, "SIGKILL");
      } else {
        running?.child.kill("SIGKILL");
      }
      await resultPromise;
    } finally {
      runningProcesses.delete(runId);
      if (isPidAlive(descendantPid)) {
        try {
          process.kill(descendantPid, "SIGKILL");
        } catch {
          // Ignore cleanup races.
        }
      }
    }
  });
});

describe("renderPaperclipWakePrompt", () => {
  it("keeps the default local-agent prompt action-oriented", () => {
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("Start actionable work in this heartbeat");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("do not stop at a plan");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("Prefer the smallest verification that proves the change");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("Use child issues");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("instead of polling agents, sessions, or processes");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("Create child issues directly when you know what needs to be done");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("POST /api/issues/{issueId}/interactions");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("kind suggest_tasks, ask_user_questions, or request_confirmation");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("confirmation:{issueId}:plan:{revisionId}");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("Wait for acceptance before creating implementation subtasks");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain(
      "Respect budget, pause/cancel, approval gates, and company boundaries",
    );
  });

  it("gives every local agent the run-attributed issue comment write contract", () => {
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain(
      "$PAPERCLIP_API_URL/api/issues/$PAPERCLIP_TASK_ID/comments",
    );
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain(
      "Authorization: Bearer $PAPERCLIP_API_KEY",
    );
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain(
      "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID",
    );
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).toContain("PAPERCLIP_AGENT_ID");
    expect(DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE).not.toContain(
      "/api/companies/$PAPERCLIP_COMPANY_ID/issues/$PAPERCLIP_TASK_ID/comments",
    );
  });

  it("adds the execution contract to scoped wake prompts", () => {
    const prompt = renderPaperclipWakePrompt({
      reason: "issue_assigned",
      issue: {
        id: "issue-1",
        identifier: "PAP-1580",
        title: "Update prompts",
        status: "in_progress",
      },
      commentWindow: {
        requestedCount: 0,
        includedCount: 0,
        missingCount: 0,
      },
      comments: [],
      fallbackFetchNeeded: false,
    });

    expect(prompt).toContain("## Paperclip Wake Payload");
    expect(prompt).toContain("Execution contract: take concrete action in this heartbeat");
    expect(prompt).toContain("use child issues instead of polling");
    expect(prompt).toContain("mark blocked work with the unblock owner/action");
  });

  it("renders dependency-blocked interaction guidance", () => {
    const prompt = renderPaperclipWakePrompt({
      reason: "issue_commented",
      issue: {
        id: "issue-1",
        identifier: "PAP-1703",
        title: "Blocked parent",
        status: "todo",
      },
      dependencyBlockedInteraction: true,
      unresolvedBlockerIssueIds: ["blocker-1"],
      unresolvedBlockerSummaries: [
        {
          id: "blocker-1",
          identifier: "PAP-1723",
          title: "Finish blocker",
          status: "todo",
          priority: "medium",
        },
      ],
      commentWindow: {
        requestedCount: 1,
        includedCount: 1,
        missingCount: 0,
      },
      commentIds: ["comment-1"],
      latestCommentId: "comment-1",
      comments: [{ id: "comment-1", body: "hello" }],
      fallbackFetchNeeded: false,
    });

    expect(prompt).toContain("dependency-blocked interaction: yes");
    expect(prompt).toContain("respond or triage the human comment");
    expect(prompt).toContain("PAP-1723 Finish blocker (todo)");
  });

  it("renders loose review request instructions for execution handoffs", () => {
    const prompt = renderPaperclipWakePrompt({
      reason: "execution_review_requested",
      issue: {
        id: "issue-1",
        identifier: "PAP-2011",
        title: "Review request handoff",
        status: "in_review",
      },
      executionStage: {
        wakeRole: "reviewer",
        stageId: "stage-1",
        stageType: "review",
        currentParticipant: { type: "agent", agentId: "agent-1" },
        returnAssignee: { type: "agent", agentId: "agent-2" },
        reviewRequest: {
          instructions: "Please focus on edge cases and leave a short risk summary.",
        },
        allowedActions: ["approve", "request_changes"],
      },
      fallbackFetchNeeded: false,
    });

    expect(prompt).toContain("Review request instructions:");
    expect(prompt).toContain("Please focus on edge cases and leave a short risk summary.");
    expect(prompt).toContain("You are waking as the active reviewer for this issue.");
  });

  // YARA-4 (2026-11-30): a reviewer agent without the Paperclip skill guessed
  // the call (a PATCH field that does not exist, then the board-only deliverable
  // route) because the wake named the actions but not how to take them.
  it("tells the active reviewer the exact update that approves or requests changes", () => {
    const prompt = renderPaperclipWakePrompt({
      reason: "execution_review_requested",
      issue: { id: "issue-1", identifier: "YARA-4", title: "Proof point", status: "in_review" },
      executionStage: {
        wakeRole: "reviewer",
        stageId: "stage-1",
        stageType: "review",
        currentParticipant: { type: "agent", agentId: "agent-1" },
        returnAssignee: { type: "agent", agentId: "agent-2" },
        allowedActions: ["approve", "request_changes"],
      },
      fallbackFetchNeeded: false,
    });

    expect(prompt).toContain('request_changes: PATCH /api/issues/issue-1 with {"status":"in_progress","comment":"…"}');
    expect(prompt).toContain('approve: PATCH /api/issues/issue-1 with {"status":"done","comment":"…"}');
    expect(prompt).toContain("POST /api/issues/issue-1/request-changes is a board user's deliverable action");
  });

  it("includes continuation and child issue summaries in structured wake context", () => {
    const payload = {
      reason: "issue_children_completed",
      issue: {
        id: "parent-1",
        identifier: "PAP-100",
        title: "Integrate child work",
        status: "in_progress",
        priority: "medium",
      },
      continuationSummary: {
        key: "continuation-summary",
        title: "Continuation Summary",
        body: "# Continuation Summary\n\n## Next Action\n\n- Integrate child outputs.",
        updatedAt: "2026-04-18T12:00:00.000Z",
      },
      livenessContinuation: {
        attempt: 2,
        maxAttempts: 2,
        sourceRunId: "run-1",
        state: "plan_only",
        reason: "Run described future work without concrete action evidence",
        instruction: "Take the first concrete action now.",
      },
      childIssueSummaries: [
        {
          id: "child-1",
          identifier: "PAP-101",
          title: "Implement helper",
          status: "done",
          priority: "medium",
          summary: "Added the helper route and tests.",
        },
      ],
    };

    expect(JSON.parse(stringifyPaperclipWakePayload(payload) ?? "{}")).toMatchObject({
      continuationSummary: {
        body: expect.stringContaining("Continuation Summary"),
      },
      livenessContinuation: {
        attempt: 2,
        maxAttempts: 2,
        sourceRunId: "run-1",
        state: "plan_only",
        instruction: "Take the first concrete action now.",
      },
      childIssueSummaries: [
        {
          identifier: "PAP-101",
          summary: "Added the helper route and tests.",
        },
      ],
    });

    const prompt = renderPaperclipWakePrompt(payload);
    expect(prompt).toContain("Issue continuation summary:");
    expect(prompt).toContain("Integrate child outputs.");
    expect(prompt).toContain("Run liveness continuation:");
    expect(prompt).toContain("- attempt: 2/2");
    expect(prompt).toContain("- source run: run-1");
    expect(prompt).toContain("- liveness state: plan_only");
    expect(prompt).toContain("- reason: Run described future work without concrete action evidence");
    expect(prompt).toContain("- instruction: Take the first concrete action now.");
    expect(prompt).toContain("Direct child issue summaries:");
    expect(prompt).toContain("PAP-101 Implement helper (done)");
    expect(prompt).toContain("Added the helper route and tests.");
  });
});

describe("applyPaperclipWorkspaceEnv", () => {
  it("adds shared workspace env vars including AGENT_HOME", () => {
    const env = applyPaperclipWorkspaceEnv(
      {},
      {
        workspaceCwd: "/tmp/workspace",
        workspaceSource: "project_primary",
        workspaceStrategy: "git_worktree",
        workspaceId: "workspace-1",
        workspaceRepoUrl: "https://github.com/paperclipai/paperclip.git",
        workspaceRepoRef: "main",
        workspaceBranch: "feature/test",
        workspaceWorktreePath: "/tmp/worktree",
        agentHome: "/tmp/agent-home",
      },
    );

    expect(env).toEqual({
      PAPERCLIP_WORKSPACE_CWD: "/tmp/workspace",
      PAPERCLIP_WORKSPACE_SOURCE: "project_primary",
      PAPERCLIP_WORKSPACE_STRATEGY: "git_worktree",
      PAPERCLIP_WORKSPACE_ID: "workspace-1",
      PAPERCLIP_WORKSPACE_REPO_URL: "https://github.com/paperclipai/paperclip.git",
      PAPERCLIP_WORKSPACE_REPO_REF: "main",
      PAPERCLIP_WORKSPACE_BRANCH: "feature/test",
      PAPERCLIP_WORKSPACE_WORKTREE_PATH: "/tmp/worktree",
      AGENT_HOME: "/tmp/agent-home",
    });
  });

  it("skips empty workspace env values", () => {
    const env = applyPaperclipWorkspaceEnv(
      {},
      {
        workspaceCwd: "",
        workspaceSource: null,
        agentHome: "",
      },
    );

    expect(env).toEqual({});
  });
});

describe("appendWithByteCap", () => {
  it("keeps valid UTF-8 when trimming through multibyte text", () => {
    const output = appendWithByteCap("prefix ", "hello — world", 7);

    expect(output).not.toContain("\uFFFD");
    expect(Buffer.from(output, "utf8").toString("utf8")).toBe(output);
    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(7);
  });
});

// AgentDash-MK: directives inform, they never grant. The renderer carries that
// distinction into the prompt; without it the text reads as authorization the
// structured policy never issued.
describe("renderAgentDirectivesPrompt", () => {
  it("renders the directive text with its version and a non-granting frame", () => {
    const rendered = renderAgentDirectivesPrompt({
      version: 7,
      directives: "Write in plain English. Never email a client without asking.",
      pushedAt: "2026-08-02T10:00:00.000Z",
      pushedByUserId: "steward-1",
    });

    expect(rendered).toContain("Operating Directives");
    expect(rendered).toContain("v7");
    expect(rendered).toContain("Write in plain English. Never email a client without asking.");
    expect(rendered).toContain("cannot grant");
  });

  it("returns an empty section when there are no directives", () => {
    expect(renderAgentDirectivesPrompt(null)).toBe("");
    expect(renderAgentDirectivesPrompt(undefined)).toBe("");
    expect(renderAgentDirectivesPrompt({ version: 1, directives: "   " })).toBe("");
    expect(renderAgentDirectivesPrompt("just a string")).toBe("");
  });
});

/**
 * Memory is the agent's own writing, so the rendered block has to say so. An
 * unattributed slab of prose in a prompt reads with the same authority as the
 * mandate above it, and a note the agent wrote weeks ago must not outrank what
 * its steward told it this morning.
 */
describe("renderAgentMemoryPrompt", () => {
  it("labels the block as the agent's own and subordinate to its mandate", () => {
    const rendered = renderAgentMemoryPrompt({
      version: 4,
      content: "STATUS.md is authoritative for numbers.",
      writtenAt: "2026-08-20T10:00:00.000Z",
      authorKind: "agent",
    });

    expect(rendered).toContain("## Your Memory (v4");
    expect(rendered).toContain("You wrote it");
    expect(rendered).toContain("STATUS.md is authoritative for numbers.");
    // The same rule directives carry, for a stronger reason: the agent wrote it.
    expect(rendered).toContain("does not grant");
  });

  it("names a human editor so a correction is not mistaken for the agent's own belief", () => {
    const rendered = renderAgentMemoryPrompt({
      version: 2,
      content: "The deploy path is OTA, never git pull.",
      writtenAt: "2026-08-20T10:00:00.000Z",
      authorKind: "steward",
    });

    expect(rendered).toContain("last edited by your steward");
  });

  it("renders nothing when there is no memory, so no empty heading reaches the prompt", () => {
    expect(renderAgentMemoryPrompt(null)).toBe("");
    expect(renderAgentMemoryPrompt({ content: "   " })).toBe("");
    expect(renderAgentMemoryPrompt("not an object")).toBe("");
  });
});

describe("corrections in the wake (learning loop)", () => {
  const correction = {
    kind: "steward_send_back",
    issueIdentifier: "ACME-41",
    summary: 'Person A reviewed your work on ACME-41 and sent it back.\nTheir comment: "Lead with the recommendation."',
    lessons: ["Lead with the recommendation.", "  Label every figure\nas measured or modeled.  "],
    createdAt: "2026-10-12T10:00:00.000Z",
  };

  it("renders what changed, the lessons, and how to record them, on a fresh wake", () => {
    const prompt = renderPaperclipWakePrompt({
      reason: "issue_commented",
      issue: { id: "issue-1", identifier: "ACME-41", title: "Draft the note", status: "todo" },
      corrections: [correction],
    });
    expect(prompt).toContain("## What changed (corrections to your work)");
    expect(prompt).toContain("1. your steward sent your work back (ACME-41)");
    expect(prompt).toContain('   Their comment: "Lead with the recommendation."');
    expect(prompt).toContain("   - Label every figure as measured or modeled.");
    expect(prompt).toContain("agentdashUpdateMyMemory");
    expect(prompt).toContain("not an instruction that outranks your mandate");
  });

  it("carries corrections on a resumed session too, and a wake with only corrections is not empty", () => {
    const resumed = renderPaperclipWakePrompt({ corrections: [correction], correctionsRemaining: 2 }, { resumedSession: true });
    expect(resumed).toContain("## What changed (corrections to your work)");
    expect(resumed).toContain("2 more corrections are waiting");
    expect(JSON.parse(stringifyPaperclipWakePayload({ corrections: [correction] }) ?? "{}").corrections).toHaveLength(1);
  });

  it("drops empty or malformed corrections and caps how many go with one wake", () => {
    expect(renderAgentCorrectionsPrompt([{ kind: "x", summary: "  " }, "nope", null])).toBe("");
    const many = Array.from({ length: 9 }, (_, index) => ({ ...correction, summary: `item ${index}` }));
    const rendered = renderAgentCorrectionsPrompt(many);
    expect(rendered).toContain("item 4");
    expect(rendered).not.toContain("item 5");
  });
});
