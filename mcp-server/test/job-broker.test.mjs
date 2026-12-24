import test from "node:test";
import assert from "node:assert/strict";

import { JobBroker } from "../dist/job-broker.js";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("Flow A happy path: enqueue -> claim -> submitResult resolves completion with markdown", async () => {
  const broker = new JobBroker({ claimTimeoutMs: 500, resultTimeoutMs: 5000 });
  const triggered = createDeferred();

  const { job, completion } = broker.enqueueGeminiAppJob(
    {
      prompt: "Summarize architecture",
      workspaceRoot: "/tmp/ws-alpha",
      newChat: true,
      extractFormat: "markdown",
      attachments: [
        {
          name: "notes.md",
          mimeType: "text/markdown",
          base64: Buffer.from("hello").toString("base64"),
          bytes: 5,
        },
      ],
    },
    async (record) => {
      triggered.resolve(record);
      return { ok: true, status: "triggered" };
    }
  );

  assert.equal(job.direction, "to_gemini_app");
  assert.equal(job.status, "queued");
  assert.equal(job.newChat, true);
  assert.equal(job.extractFormat, "markdown");
  assert.equal(job.attachments.length, 1);

  const triggeredRecord = await triggered.promise;
  assert.equal(triggeredRecord.jobId, job.jobId);
  assert.equal(triggeredRecord.status, "triggering");
  assert.ok(triggeredRecord.triggeredAt);

  assert.equal(broker.listPending("to_gemini_app").length, 1);

  const claimed = broker.claimGeminiAppJob(job.jobId);
  assert.ok(claimed);
  assert.equal(claimed.status, "claimed");
  assert.ok(claimed.claimedAt);

  const submit = broker.submitResult(job.jobId, {
    status: "completed",
    markdown: "# Summary\nAll good.",
  });
  assert.deepEqual(submit, { accepted: true });

  const done = await completion;
  assert.equal(done.status, "completed");
  assert.equal(done.result?.markdown, "# Summary\nAll good.");
  assert.ok(done.completedAt);
  assert.equal(broker.listPending("to_gemini_app").length, 0);
  assert.equal(broker.getJob(job.jobId)?.status, "completed");
});

test("Flow A concurrency & claim timer: FIFO mutex serializes triggers and claimTimeoutMs starts after trigger", async () => {
  const broker = new JobBroker({ claimTimeoutMs: 120, resultTimeoutMs: 5000 });
  const events = [];
  const job1TriggeredAt = createDeferred();
  const job2TriggeredAt = createDeferred();

  const j1 = broker.enqueueGeminiAppJob(
    { prompt: "Job 1", extractFormat: "markdown" },
    async (record) => {
      const ts = Date.now();
      events.push({ event: "trigger_1", ts });
      job1TriggeredAt.resolve(ts);
      assert.equal(record.status, "triggering");
      return { ok: true, status: "triggered" };
    }
  );

  const j2 = broker.enqueueGeminiAppJob(
    { prompt: "Job 2", extractFormat: "markdown" },
    async (record) => {
      const ts = Date.now();
      events.push({ event: "trigger_2", ts });
      job2TriggeredAt.resolve(ts);
      assert.equal(record.status, "triggering");
      return { ok: true, status: "triggered" };
    }
  );

  const t1 = await job1TriggeredAt.promise;
  // Wait 80ms while holding Job 1 unclaimed: Job 2 MUST NOT trigger yet.
  await delay(80);
  assert.equal(
    events.some((e) => e.event === "trigger_2"),
    false,
    "Job 2 trigger must wait until Job 1 is claimed"
  );

  const claimed1 = broker.claimGeminiAppJob(j1.job.jobId);
  assert.ok(claimed1);
  assert.equal(claimed1.status, "claimed");
  events.push({ event: "claim_1", ts: Date.now() });

  const t2 = await job2TriggeredAt.promise;
  assert.ok(t2 >= t1 + 70, `Expected Job 2 trigger after Job 1 claim, delta=${t2 - t1}ms`);

  // Hold Job 2 for 80ms after its own trigger: total elapsed from t0 is ~160ms (> 120ms),
  // but since Job 2's claimTimeoutMs (120ms) starts ONLY after Job 2 triggers, claim succeeds!
  await delay(80);
  const claimed2 = broker.claimGeminiAppJob();
  assert.ok(claimed2, "Job 2 should still be claimable 80ms after its own trigger");
  assert.equal(claimed2.jobId, j2.job.jobId);
  assert.equal(claimed2.status, "claimed");

  assert.equal(
    broker.submitResult(j1.job.jobId, { status: "completed", markdown: "r1" }).accepted,
    true
  );
  assert.equal(
    broker.submitResult(j2.job.jobId, { status: "completed", markdown: "r2" }).accepted,
    true
  );

  const [r1, r2] = await Promise.all([j1.completion, j2.completion]);
  assert.equal(r1.status, "completed");
  assert.equal(r1.result?.markdown, "r1");
  assert.equal(r2.status, "completed");
  assert.equal(r2.result?.markdown, "r2");
});

test("Flow A claim timeout marks job needs_user_action and releases mutex for next queued job", async () => {
  const broker = new JobBroker({ claimTimeoutMs: 60, resultTimeoutMs: 5000 });
  const job2Triggered = createDeferred();

  const j1 = broker.enqueueGeminiAppJob({ prompt: "Stuck job" }, async () => ({
    ok: true,
    status: "triggered",
  }));

  const j2 = broker.enqueueGeminiAppJob({ prompt: "Next job" }, async () => {
    job2Triggered.resolve(true);
    return { ok: true, status: "triggered" };
  });

  const done1 = await j1.completion;
  assert.equal(done1.status, "needs_user_action");
  assert.match(done1.reason ?? "", /timed out/i);

  await job2Triggered.promise;
  const claimed2 = broker.claimGeminiAppJob(j2.job.jobId);
  assert.ok(claimed2);
  broker.submitResult(j2.job.jobId, { status: "completed", markdown: "ok" });
  const done2 = await j2.completion;
  assert.equal(done2.status, "completed");
});

test("Flow A dispatchTrigger failure or throw settles job cleanly and releases mutex", async () => {
  const broker = new JobBroker({ claimTimeoutMs: 500, resultTimeoutMs: 5000 });

  const j1 = broker.enqueueGeminiAppJob({ prompt: "Denied trigger" }, async () => ({
    ok: false,
    status: "needs_user_action",
    reason: "Accessibility permission required",
  }));

  const j2 = broker.enqueueGeminiAppJob({ prompt: "Throwing trigger" }, async () => {
    throw new Error("osascript crashed");
  });

  const j3 = broker.enqueueGeminiAppJob({ prompt: "Mode disabled" }, async () => ({
    ok: false,
    status: "mode_disabled",
    reason: "Manual mode active",
  }));

  const j4 = broker.enqueueGeminiAppJob({ prompt: "Healthy after failures" }, async () => ({
    ok: true,
    status: "triggered",
  }));

  const [r1, r2, r3] = await Promise.all([j1.completion, j2.completion, j3.completion]);
  assert.equal(r1.status, "needs_user_action");
  assert.equal(r1.reason, "Accessibility permission required");
  assert.equal(r2.status, "error");
  assert.equal(r2.reason, "osascript crashed");
  assert.equal(r3.status, "error");
  assert.equal(r3.reason, "Manual mode active");

  // Wait until j4 triggers, then claim and finish it
  await delay(10);
  const claimed4 = broker.claimGeminiAppJob(j4.job.jobId);
  assert.ok(claimed4);
  broker.submitResult(j4.job.jobId, { status: "completed", markdown: "recovered" });
  const r4 = await j4.completion;
  assert.equal(r4.status, "completed");
  assert.equal(r4.result?.markdown, "recovered");
});

test("Flow A waits for in-flight dispatchTrigger cleanup before triggering next job even if claimed early", async () => {
  const broker = new JobBroker({ claimTimeoutMs: 500, resultTimeoutMs: 5000 });
  const trigger1Finish = createDeferred();
  const events = [];

  const j1 = broker.enqueueGeminiAppJob({ prompt: "Slow restore" }, async (record) => {
    events.push("trigger_1_start");
    // Simulate Gemini.app claiming right after paste while restoreFocusDelayMs is still running
    const claimed = broker.claimGeminiAppJob(record.jobId);
    assert.ok(claimed);
    events.push("claim_1_during_trigger");
    await trigger1Finish.promise;
    events.push("trigger_1_end");
    return { ok: true, status: "triggered" };
  });

  const j2Triggered = createDeferred();
  const j2 = broker.enqueueGeminiAppJob({ prompt: "Second" }, async () => {
    events.push("trigger_2_start");
    j2Triggered.resolve(true);
    return { ok: true, status: "triggered" };
  });

  await delay(30);
  assert.deepEqual(events, ["trigger_1_start", "claim_1_during_trigger"]);
  trigger1Finish.resolve();

  await j2Triggered.promise;
  assert.deepEqual(events, [
    "trigger_1_start",
    "claim_1_during_trigger",
    "trigger_1_end",
    "trigger_2_start",
  ]);

  broker.submitResult(j1.job.jobId, { status: "completed", markdown: "1" });
  broker.claimGeminiAppJob(j2.job.jobId);
  broker.submitResult(j2.job.jobId, { status: "completed", markdown: "2" });
  await Promise.all([j1.completion, j2.completion]);
});

test("cancelJob resolves waitForJob with cancelled, releases mutex, and ignores late submitResult", async () => {
  const broker = new JobBroker({ claimTimeoutMs: 500, resultTimeoutMs: 5000 });
  const j1Triggered = createDeferred();
  const j2Triggered = createDeferred();

  const j1 = broker.enqueueGeminiAppJob({ prompt: "To cancel" }, async () => {
    j1Triggered.resolve(true);
    return { ok: true, status: "triggered" };
  });
  const j2 = broker.enqueueGeminiAppJob({ prompt: "Queued behind cancelled" }, async () => {
    j2Triggered.resolve(true);
    return { ok: true, status: "triggered" };
  });

  await j1Triggered.promise;
  const waiter = broker.waitForJob(j1.job.jobId, 5000);

  const cancelRes = broker.cancelJob(j1.job.jobId);
  assert.deepEqual(cancelRes, { ok: true, status: "cancelled" });

  const waited = await waiter;
  const completed = await j1.completion;
  assert.equal(waited.status, "cancelled");
  assert.equal(completed.status, "cancelled");

  // Cancelling an already terminal job returns ok: false
  assert.deepEqual(broker.cancelJob(j1.job.jobId), { ok: false, status: "cancelled" });

  // Late submitResult MUST be ignored without mutating status
  const late = broker.submitResult(j1.job.jobId, {
    status: "completed",
    markdown: "too late",
  });
  assert.equal(late.accepted, false);
  assert.equal(late.ignored, true);
  assert.equal(broker.getJob(j1.job.jobId)?.status, "cancelled");
  assert.equal(broker.getJob(j1.job.jobId)?.result, undefined);

  // Mutex MUST have been released so Job 2 triggers immediately
  await j2Triggered.promise;
  assert.ok(broker.claimGeminiAppJob(j2.job.jobId));
  broker.submitResult(j2.job.jobId, { status: "completed", markdown: "ok" });
  assert.equal((await j2.completion).status, "completed");
});

test("Flow B createAntigravityJob, claimIncomingAntigravityJob, and waitForJob timeout", async () => {
  const broker = new JobBroker();
  const job = broker.createAntigravityJob({
    prompt: "Run unit tests",
    workspaceRoot: "/tmp/repo",
    depth: 1,
    conversationId: "conv-123",
  });

  assert.equal(job.direction, "to_antigravity");
  assert.equal(job.status, "queued");
  assert.equal(job.depth, 1);
  assert.equal(job.conversationId, "conv-123");
  assert.equal(broker.listPending("to_antigravity").length, 1);

  // Short waitForJob times out cleanly without permanently killing the live job
  const timedOut = await broker.waitForJob(job.jobId, 30);
  assert.equal(timedOut.status, "timeout");
  assert.equal(broker.getJob(job.jobId)?.status, "queued");

  const claimed = broker.claimIncomingAntigravityJob();
  assert.ok(claimed);
  assert.equal(claimed.jobId, job.jobId);
  assert.equal(claimed.status, "claimed");

  const waiter = broker.waitForJob(job.jobId, 1000);
  broker.submitResult(job.jobId, { status: "completed", edits: "diff" });
  const done = await waiter;
  assert.equal(done.status, "completed");
  assert.equal(done.result?.edits, "diff");
  assert.equal(broker.listPending().length, 0);
});

test("checkRecursionDepth blocks jobs at or above maxDepth", () => {
  const broker = new JobBroker();

  assert.deepEqual(broker.checkRecursionDepth(undefined, 1), {
    allowed: true,
    nextDepth: 0,
  });

  const depth0 = broker.createAntigravityJob({ prompt: "root", depth: 0 });
  assert.deepEqual(broker.checkRecursionDepth(depth0.jobId, 1), {
    allowed: true,
    nextDepth: 1,
  });

  const depth1 = broker.createAntigravityJob({ prompt: "child", depth: 1 });
  const blocked = broker.checkRecursionDepth(depth1.jobId, 1);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.nextDepth, 2);
  assert.ok(blocked.reason);

  const blockedAtZero = broker.checkRecursionDepth(depth0.jobId, 0);
  assert.equal(blockedAtZero.allowed, false);
  assert.equal(blockedAtZero.nextDepth, 1);
});

test("AntigravitySessionRegistry prefers exact workspaceRoot, falls back to most recent, and wakes waiters", async () => {
  const broker = new JobBroker();
  assert.equal(broker.selectAntigravitySession("/tmp/ws-a"), null);

  // Start waiting before any session registers
  const waitPromise = broker.waitForAntigravitySession(1000, "/tmp/ws-b");
  const timeoutPromise = broker.waitForAntigravitySession(30, "/tmp/ws-never");

  broker.registerAntigravitySession({
    sessionId: "sess-a",
    workspaceRoot: "/tmp/ws-a",
    projectId: "proj-a",
    lsAddress: "127.0.0.1:1001",
    csrfToken: "tok-a",
  });

  const woken = await waitPromise;
  assert.ok(woken);
  assert.equal(woken.sessionId, "sess-a");

  // Register newer session in another workspace
  broker.registerAntigravitySession({
    sessionId: "sess-other",
    workspaceRoot: "/tmp/ws-other",
    projectId: "proj-other",
    lsAddress: "127.0.0.1:1002",
    csrfToken: "tok-other",
  });

  // Exact workspaceRoot match wins over newer session in another workspace
  const exact = broker.selectAntigravitySession("/tmp/ws-a");
  assert.ok(exact);
  assert.equal(exact.sessionId, "sess-a");

  // Fallback picks most recently active session when no workspace matches
  const fallback = broker.selectAntigravitySession("/tmp/ws-unknown");
  assert.ok(fallback);
  assert.equal(fallback.sessionId, "sess-other");

  // Unregistering sess-other falls back to sess-a
  broker.unregisterAntigravitySession("sess-other");
  assert.equal(broker.selectAntigravitySession("/tmp/ws-unknown")?.sessionId, "sess-a");

  // timeoutPromise resolves to session once sess-a registered? Yes, fallback matches!
  assert.equal((await timeoutPromise)?.sessionId, "sess-a");

  // After unregistering all sessions, waitForAntigravitySession times out with null
  broker.unregisterAntigravitySession("sess-a");
  assert.equal(await broker.waitForAntigravitySession(30, "/tmp/ws-a"), null);
});

test("JobBroker clears attachments on terminal transition, prunes oldest settled jobs past maxSettledJobs, and persists setConversationId", async () => {
  const broker = new JobBroker({
    claimTimeoutMs: 500,
    resultTimeoutMs: 5000,
    maxSettledJobs: 3,
  });

  // Keep one non-terminal job to confirm pruning only evicts settled jobs.
  const pendingJob = broker.createAntigravityJob({
    prompt: "Still running",
    attachments: [
      {
        name: "pending.txt",
        mimeType: "text/plain",
        base64: Buffer.from("keep-while-pending").toString("base64"),
        bytes: 18,
      },
    ],
  });
  broker.setConversationId(pendingJob.jobId, "conv-pending-1");
  assert.equal(broker.getJob(pendingJob.jobId)?.conversationId, "conv-pending-1");

  const settledIds = [];
  for (let i = 0; i < 5; i += 1) {
    const job = broker.createAntigravityJob({
      prompt: `Job ${i}`,
      attachments: [
        {
          name: `file-${i}.bin`,
          mimeType: "application/octet-stream",
          base64: Buffer.from(`heavy-payload-${i}`).toString("base64"),
          bytes: 15,
        },
      ],
    });
    settledIds.push(job.jobId);
    broker.submitResult(job.jobId, {
      status: "completed",
      markdown: `result-${i}`,
    });
    const after = broker.getJob(job.jobId);
    assert.ok(after);
    assert.deepEqual(after.attachments, []);
    assert.equal(after.result?.markdown, `result-${i}`);
  }

  // Oldest 2 settled jobs pruned; newest 3 settled jobs + pending job retained.
  assert.equal(broker.getJob(settledIds[0]), null);
  assert.equal(broker.getJob(settledIds[1]), null);
  assert.equal(broker.getJob(settledIds[2])?.result?.markdown, "result-2");
  assert.equal(broker.getJob(settledIds[3])?.result?.markdown, "result-3");
  assert.equal(broker.getJob(settledIds[4])?.result?.markdown, "result-4");
  assert.equal(broker.getJob(pendingJob.jobId)?.attachments.length, 1);
  assert.equal(broker.getJob(pendingJob.jobId)?.conversationId, "conv-pending-1");
});
