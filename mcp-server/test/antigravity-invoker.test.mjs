import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";

import { JobBroker } from "../dist/job-broker.js";
import { AntigravityInvoker } from "../dist/antigravity-invoker.js";

function makeConfig(overrides = {}) {
  return {
    defaultModel: "flash",
    autoLaunch: true,
    launchTimeoutMs: 250,
    maxDepth: 1,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("primary path (wait: true): posts CreateConversation with exact headers/body and resolves on submit_result", async () => {
  const broker = new JobBroker({ claimTimeoutMs: 5000, resultTimeoutMs: 5000 });
  const csrfToken = "csrf-secret-primary-12345";
  const lsAddress = "127.0.0.1:49152";
  const appDataDir = "/tmp/test-agy-app-data";

  broker.registerAntigravitySession({
    sessionId: "ag-1",
    workspaceRoot: "/workspace/demo",
    projectId: "proj-42",
    lsAddress,
    csrfToken,
  });

  const requests = [];
  let createdJobId;

  const fetchFn = async (url, init) => {
    const parsedBody = JSON.parse(String(init?.body ?? "{}"));
    requests.push({
      url: String(url),
      method: init?.method,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: parsedBody,
    });

    if (String(url).endsWith("/CreateConversation")) {
      const promptText = parsedBody.prompt?.[0]?.text ?? "";
      const match = promptText.match(/job_id="([^"]+)"/);
      createdJobId = match?.[1];
      // Simulate immediate completion callback via MCP submit_result shortly after create.
      setTimeout(() => {
        broker.submitResult(createdJobId, {
          status: "completed",
          markdown: "done",
        });
      }, 20);
      return jsonResponse({
        conversation: { id: "conv-abc-123" },
      });
    }

    return jsonResponse({
      id: "conv-abc-123",
      state: { runState: "RUN_STATE_RUNNING", summary: "Working..." },
    });
  };

  const invoker = new AntigravityInvoker(broker, makeConfig(), {
    fetchFn,
    pollIntervalMs: 500,
    gracePeriodMs: 80,
    appDataDir,
  });

  const res = await invoker.invoke({
    prompt: "Run the build and report status.",
    workspaceRoot: "/workspace/demo",
    projectId: "proj-42",
    model: "pro",
    title: "Build check",
    wait: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "completed");
  assert.equal(res.conversationId, "conv-abc-123");
  assert.equal(res.jobId, createdJobId);
  assert.equal(res.text, "done");
  assert.equal(
    res.transcriptPath,
    path.join(
      appDataDir,
      "brain",
      "conv-abc-123",
      ".system_generated",
      "logs",
      "transcript.jsonl"
    )
  );

  assert.ok(requests.length >= 1);
  const createReq = requests[0];
  assert.equal(
    createReq.url,
    `http://${lsAddress}/product.v1.ConversationService/CreateConversation`
  );
  assert.equal(createReq.method, "POST");
  assert.equal(createReq.headers["content-type"], "application/json");
  assert.equal(createReq.headers["connect-protocol-version"], "1");
  assert.equal(createReq.headers["x-antigravity-csrf-token"], csrfToken);
  assert.deepEqual(createReq.body.tags, ["agy-mcp-hub"]);
  assert.equal(createReq.body.model, "pro");
  assert.equal(createReq.body.projectId, "proj-42");
  assert.equal(createReq.body.title, "Build check");
  assert.ok(
    createReq.body.prompt[0].text.includes(
      `web_ai_job(action="submit_result", job_id="${createdJobId}"`
    )
  );
});

test("primary path (wait: false): returns running immediately with jobId, conversationId, and transcriptPath", async () => {
  const broker = new JobBroker();
  broker.registerAntigravitySession({
    sessionId: "ag-async",
    lsAddress: "127.0.0.1:49153",
    csrfToken: "csrf-async-token",
  });

  const calledUrls = [];
  const fetchFn = async (url) => {
    calledUrls.push(String(url));
    return jsonResponse({ conversation: { id: "conv-async-1" } });
  };

  const invoker = new AntigravityInvoker(broker, makeConfig(), {
    fetchFn,
    pollIntervalMs: 10,
    gracePeriodMs: 30,
    appDataDir: "/tmp/agy-async",
  });

  const res = await invoker.invoke({
    prompt: "Background task",
    wait: false,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "running");
  assert.ok(res.jobId);
  assert.equal(res.conversationId, "conv-async-1");
  assert.equal(
    res.transcriptPath,
    path.join(
      "/tmp/agy-async",
      "brain",
      "conv-async-1",
      ".system_generated",
      "logs",
      "transcript.jsonl"
    )
  );
  assert.equal(calledUrls.length, 1);
  assert.match(calledUrls[0], /\/CreateConversation$/);
  assert.equal(broker.getJob(res.jobId)?.status, "claimed");
  assert.equal(broker.getJob(res.jobId)?.conversationId, "conv-async-1");
  assert.equal(broker.claimIncomingAntigravityJob(), null);
});

test("primary path marks job claimed after CreateConversation so concurrent claim_incoming cannot steal it", async () => {
  const broker = new JobBroker();
  broker.registerAntigravitySession({
    sessionId: "ag-no-steal",
    lsAddress: "127.0.0.1:49154",
    csrfToken: "csrf-no-steal",
  });

  let createdJobId;
  let midFlightClaim;
  let midFlightStatus;

  const fetchFn = async (url, init) => {
    if (String(url).endsWith("/CreateConversation")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      createdJobId = body.prompt[0].text.match(/job_id="([^"]+)"/)?.[1];
      return jsonResponse({ conversation: { id: "conv-no-steal-1" } });
    }
    // Check mid-flight while wait: true is active after CreateConversation succeeded.
    midFlightStatus = broker.getJob(createdJobId)?.status;
    midFlightClaim = broker.claimIncomingAntigravityJob();
    broker.submitResult(createdJobId, {
      status: "completed",
      markdown: "single-execution",
    });
    return jsonResponse({
      id: "conv-no-steal-1",
      state: { runState: "RUN_STATE_RUNNING" },
    });
  };

  const invoker = new AntigravityInvoker(broker, makeConfig(), {
    fetchFn,
    pollIntervalMs: 10,
    gracePeriodMs: 50,
  });

  const res = await invoker.invoke({
    prompt: "Must not be double-claimed",
    wait: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "completed");
  assert.equal(res.text, "single-execution");
  assert.equal(midFlightStatus, "claimed");
  assert.equal(midFlightClaim, null);
  assert.equal(broker.claimIncomingAntigravityJob(), null);
});

test("offline auto-launch: calls launchApp, waits for registration, and dispatches cleanly", async () => {
  const broker = new JobBroker();
  let launched = 0;

  const launchApp = async () => {
    launched += 1;
    setTimeout(() => {
      broker.registerAntigravitySession({
        sessionId: "ag-launched",
        workspaceRoot: "/workspace/launched",
        lsAddress: "127.0.0.1:49200",
        csrfToken: "csrf-launched",
      });
    }, 25);
  };

  const fetchFn = async (url, init) => {
    if (String(url).endsWith("/CreateConversation")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const jobId = body.prompt[0].text.match(/job_id="([^"]+)"/)?.[1];
      setTimeout(() => {
        broker.submitResult(jobId, {
          status: "completed",
          markdown: "launched-ok",
        });
      }, 15);
      return jsonResponse({ conversation: { id: "conv-launched" } });
    }
    return jsonResponse({
      id: "conv-launched",
      state: { runState: "RUN_STATE_RUNNING" },
    });
  };

  const invoker = new AntigravityInvoker(
    broker,
    makeConfig({ autoLaunch: true, launchTimeoutMs: 500 }),
    { fetchFn, launchApp, pollIntervalMs: 500, gracePeriodMs: 50 }
  );

  const res = await invoker.invoke({
    prompt: "Wake Antigravity",
    workspaceRoot: "/workspace/launched",
    wait: true,
  });

  assert.equal(launched, 1);
  assert.equal(res.ok, true);
  assert.equal(res.status, "completed");
  assert.equal(res.text, "launched-ok");
});

test("offline auto-launch: returns antigravity_offline when launchTimeoutMs elapses without session", async () => {
  const broker = new JobBroker();
  let launched = 0;

  const invoker = new AntigravityInvoker(
    broker,
    makeConfig({ autoLaunch: true, launchTimeoutMs: 60 }),
    {
      launchApp: async () => {
        launched += 1;
      },
      fetchFn: async () => {
        throw new Error("fetchFn should not be called when offline");
      },
    }
  );

  const res = await invoker.invoke({ prompt: "Nobody home" });
  assert.equal(launched, 1);
  assert.equal(res.ok, false);
  assert.equal(res.status, "antigravity_offline");
  assert.ok(res.reason);
});

test("offline with autoLaunch disabled returns antigravity_offline without launching", async () => {
  const broker = new JobBroker();
  let launched = 0;

  const invoker = new AntigravityInvoker(
    broker,
    makeConfig({ autoLaunch: false }),
    {
      launchApp: async () => {
        launched += 1;
      },
    }
  );

  const res = await invoker.invoke({ prompt: "Do not launch" });
  assert.equal(launched, 0);
  assert.equal(res.ok, false);
  assert.equal(res.status, "antigravity_offline");
});

test("fallback path: session without lsAddress/csrfToken enqueues queued_manual immediately even when wait: true", async () => {
  const broker = new JobBroker();
  broker.registerAntigravitySession({
    sessionId: "ag-no-ls",
    workspaceRoot: "/workspace/manual",
  });

  let fetchCalled = false;
  const invoker = new AntigravityInvoker(broker, makeConfig(), {
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error("should not call ConversationService");
    },
  });

  const res = await invoker.invoke({
    prompt: "Manual pickup task",
    workspaceRoot: "/workspace/manual",
    wait: true,
  });

  assert.equal(fetchCalled, false);
  assert.equal(res.ok, true);
  assert.equal(res.status, "queued_manual");
  assert.ok(res.jobId);
  assert.ok(res.reason);

  const stored = broker.getJob(res.jobId);
  assert.equal(stored?.direction, "to_antigravity");
  assert.equal(stored?.status, "queued_manual");
});

test("RUN_STATE_IDLE safety net: top-level GetConversation shape resolves with state.summary and transcriptPath after grace period", async () => {
  const broker = new JobBroker();
  broker.registerAntigravitySession({
    sessionId: "ag-idle",
    lsAddress: "127.0.0.1:49300",
    csrfToken: "csrf-idle-secret",
  });

  const appDataDir = "/tmp/agy-idle-test";
  let getCount = 0;
  const fetchFn = async (url, init) => {
    if (String(url).endsWith("/CreateConversation")) {
      return jsonResponse({ conversation: { id: "conv-idle-1" } });
    }
    assert.equal(
      String(url),
      "http://127.0.0.1:49300/product.v1.ConversationService/GetConversation"
    );
    const body = JSON.parse(String(init?.body ?? "{}"));
    assert.equal(body.conversationId, "conv-idle-1");

    getCount += 1;
    if (getCount === 1) {
      // Top-level GetConversation payload verified in Phase 0 Spike 3.
      return jsonResponse({
        id: "conv-idle-1",
        state: { runState: "RUN_STATE_RUNNING", summary: "In progress" },
      });
    }
    return jsonResponse({
      id: "conv-idle-1",
      state: { runState: "RUN_STATE_IDLE", summary: "Finished via summary" },
    });
  };

  const invoker = new AntigravityInvoker(broker, makeConfig(), {
    fetchFn,
    pollIntervalMs: 15,
    gracePeriodMs: 60,
    appDataDir,
  });

  const start = Date.now();
  const res = await invoker.invoke({
    prompt: "Forget to call submit_result",
    wait: true,
  });
  const elapsedMs = Date.now() - start;

  assert.equal(res.ok, true);
  assert.equal(res.status, "completed");
  assert.equal(res.conversationId, "conv-idle-1");
  assert.equal(res.text, "Finished via summary");
  assert.equal(
    res.transcriptPath,
    path.join(
      appDataDir,
      "brain",
      "conv-idle-1",
      ".system_generated",
      "logs",
      "transcript.jsonl"
    )
  );
  assert.ok(getCount >= 2);
  assert.ok(
    elapsedMs >= 50,
    `Expected grace period before IDLE fallback, got ${elapsedMs}ms`
  );
});

test("RUN_STATE_IDLE safety net: wrapped conversation.state shape and empty summary fallback work cleanly", async () => {
  const broker = new JobBroker();
  broker.registerAntigravitySession({
    sessionId: "ag-idle-wrapped",
    lsAddress: "127.0.0.1:49301",
    csrfToken: "csrf-idle-wrapped",
  });

  const appDataDir = "/tmp/agy-idle-wrapped";
  const fetchFn = async (url) => {
    if (String(url).endsWith("/CreateConversation")) {
      return jsonResponse({ conversation: { id: "conv-wrapped-1" } });
    }
    return jsonResponse({
      conversation: {
        id: "conv-wrapped-1",
        state: { runState: "RUN_STATE_IDLE", summary: "" },
      },
    });
  };

  const invoker = new AntigravityInvoker(broker, makeConfig(), {
    fetchFn,
    pollIntervalMs: 10,
    gracePeriodMs: 40,
    appDataDir,
  });

  const res = await invoker.invoke({
    prompt: "No summary provided",
    wait: true,
  });

  const expectedTranscript = path.join(
    appDataDir,
    "brain",
    "conv-wrapped-1",
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, "completed");
  assert.equal(res.transcriptPath, expectedTranscript);
  assert.ok(res.text?.includes("conv-wrapped-1"));
  assert.ok(res.text?.includes(expectedTranscript));
});

test("RUN_STATE_IDLE safety net: in-flight submit_result during grace period wins over state.summary", async () => {
  const broker = new JobBroker();
  broker.registerAntigravitySession({
    sessionId: "ag-grace-win",
    lsAddress: "127.0.0.1:49302",
    csrfToken: "csrf-grace-win",
  });

  let jobId;
  const fetchFn = async (url, init) => {
    if (String(url).endsWith("/CreateConversation")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      jobId = body.prompt[0].text.match(/job_id="([^"]+)"/)?.[1];
      return jsonResponse({ conversation: { id: "conv-grace-1" } });
    }
    // Schedule submit_result inside the 120ms grace window after RUN_STATE_IDLE is observed.
    setTimeout(() => {
      broker.submitResult(jobId, {
        status: "completed",
        markdown: "exact-submit-result",
      });
    }, 25);
    return jsonResponse({
      id: "conv-grace-1",
      state: { runState: "RUN_STATE_IDLE", summary: "stale-summary" },
    });
  };

  const invoker = new AntigravityInvoker(broker, makeConfig(), {
    fetchFn,
    pollIntervalMs: 10,
    gracePeriodMs: 120,
  });

  const res = await invoker.invoke({
    prompt: "Race grace period",
    wait: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "completed");
  assert.equal(res.text, "exact-submit-result");
});

test("token redaction: fetchFn rejection never leaks csrfToken", async () => {
  const broker = new JobBroker();
  const secretToken = "SUPER_SECRET_CSRF_TOKEN_987654/+=";
  broker.registerAntigravitySession({
    sessionId: "ag-reject",
    lsAddress: "127.0.0.1:49400",
    csrfToken: secretToken,
  });

  const invoker = new AntigravityInvoker(broker, makeConfig(), {
    fetchFn: async () => {
      throw new Error(
        `Connection failed with header x-antigravity-csrf-token: ${secretToken} (${encodeURIComponent(secretToken)})`
      );
    },
  });

  const res = await invoker.invoke({ prompt: "Should redact rejection" });
  assert.equal(res.ok, false);
  assert.equal(res.status, "error");
  assert.ok(res.reason);
  assert.equal(res.reason.includes(secretToken), false);
  assert.equal(res.reason.includes(encodeURIComponent(secretToken)), false);
  assert.match(res.reason, /\[REDACTED\]/);

  const stored = res.jobId ? broker.getJob(res.jobId) : null;
  assert.equal(stored?.status, "error");
  assert.equal(stored?.reason?.includes(secretToken) ?? false, false);
});

test("token redaction: HTTP 500 echoing csrfToken header never leaks csrfToken", async () => {
  const broker = new JobBroker();
  const secretToken = "ECHOED_CSRF_TOKEN_ABC_555";
  broker.registerAntigravitySession({
    sessionId: "ag-500",
    lsAddress: "127.0.0.1:49401",
    csrfToken: secretToken,
  });

  const invoker = new AntigravityInvoker(broker, makeConfig(), {
    fetchFn: async () =>
      new Response(
        `Internal Server Error; echoed x-antigravity-csrf-token=${secretToken}`,
        { status: 500 }
      ),
  });

  const res = await invoker.invoke({ prompt: "Should redact HTTP 500 body" });
  assert.equal(res.ok, false);
  assert.equal(res.status, "error");
  assert.ok(res.reason);
  assert.equal(res.reason.includes(secretToken), false);
  assert.match(res.reason, /500/);
  assert.match(res.reason, /\[REDACTED\]/);

  const stored = res.jobId ? broker.getJob(res.jobId) : null;
  assert.equal(stored?.status, "error");
  assert.equal(stored?.reason?.includes(secretToken) ?? false, false);
});

test("recursion guard: parentJobId with depth >= maxDepth returns recursion_blocked", async () => {
  const broker = new JobBroker();
  broker.registerAntigravitySession({
    sessionId: "ag-rec",
    lsAddress: "127.0.0.1:49500",
    csrfToken: "csrf-rec",
  });

  const { job: parentJob } = broker.enqueueGeminiAppJob(
    { prompt: "Originating Gemini.app job", depth: 1 },
    async () => ({ ok: true, status: "triggered" })
  );

  let fetchCalled = false;
  let launched = false;
  const invoker = new AntigravityInvoker(broker, makeConfig({ maxDepth: 1 }), {
    fetchFn: async () => {
      fetchCalled = true;
      return jsonResponse({ conversation: { id: "should-not-create" } });
    },
    launchApp: async () => {
      launched = true;
    },
  });

  const res = await invoker.invoke({
    prompt: "Nested re-invocation",
    parentJobId: parentJob.jobId,
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, "recursion_blocked");
  assert.ok(res.reason);
  assert.equal(fetchCalled, false);
  assert.equal(launched, false);

  // Cancel the test parent job so timers are cleaned up cleanly.
  broker.cancelJob(parentJob.jobId);
});
