import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { KIMI_CHAT_CLIENT } from "../dist/infrastructure/ai/kimi-chat-client.js";
import { AiChatToolsService } from "../dist/modules/ai-chat/ai-chat-tools.service.js";
let h, p, other, agent, realChat;
const req = (b = {}) => ({ requestId: randomUUID(), ...b });
const text = (s) => [{ type: "text", text: s }];
const toolUse = (id, name, input) => [{ type: "tool_use", id, name, input }];
/** Turns scripted text/tool_use blocks into the Kimi assistant message. */
function toKimi(blocks) {
  const content = blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  const calls = blocks
    .filter((b) => b.type === "tool_use")
    .map((b) => ({
      id: b.id,
      type: "function",
      function: { name: b.name, arguments: JSON.stringify(b.input) },
    }));
  return {
    finishReason: calls.length ? "tool_calls" : "stop",
    message: {
      role: "assistant",
      content,
      reasoning_content: "thinking",
      ...(calls.length ? { tool_calls: calls } : {}),
    },
  };
}
/** Replaces the injected Kimi client with a scripted one: each call to
 * .chat() returns the next entry, recording every request body. */
function script(responses) {
  const calls = [];
  const queue = [...responses];
  h.app.get(KIMI_CHAT_CLIENT).chat = async (params) => {
    calls.push(structuredClone(params));
    const next = queue.shift();
    if (!next) throw new Error("script exhausted");
    return toKimi(next);
  };
  return calls;
}
before(async () => {
  h = await tenantHarness();
  realChat = h.app.get(KIMI_CHAT_CLIENT).chat;
  [p, other] = h.principals;
  p.permissions.push("team.read", "team.manage");
  const invite = (
    await h.post("team/invite", {
      name: "Agent One",
      email: "agent-one@example.test",
      role: "agent",
    })
  ).body;
  await h.post(
    "team/activate",
    { token: invite.token, password: "ai-chat-fixture-password-A1" },
    200,
  );
  agent = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [invite.accountId],
    )
  ).rows[0];
});
after(async () => h?.close());
afterEach(() => {
  h.state.principal = p;
});
test("only the company owner can use AI chat, and only when the AI module is on", async () => {
  await h.api().get("/api/v1/ai-chat/conversations").expect(401);
  await h.db.query(
    "UPDATE platform.companies SET ai_enabled=false WHERE id=$1",
    [p.companyId],
  );
  const res = await h.post(
    "ai-chat/conversations",
    req({ message: "hi" }),
    403,
  );
  assert.equal(res.body.code, "ai_module_disabled");
  await h.db.query(
    "UPDATE platform.companies SET ai_enabled=true WHERE id=$1",
    [p.companyId],
  );
  const { SessionService } =
    await import("../dist/common/auth/session.service.js");
  const agentPrincipal = await new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(agent);
  h.state.principal = agentPrincipal;
  await h.get("ai-chat/conversations", 403);
});
test("a question that needs a tool gets a real answer and an attached table, persisted in the conversation", async () => {
  script([
    toolUse("t1", "list_team_members", {}),
    [
      ...text("Your team has one active member: Agent One."),
      ...toolUse("t2", "render_visual", {
        type: "table",
        title: "Team",
        columns: ["Name", "Role"],
        rows: [["Agent One", "agent"]],
      }),
    ],
    text(""),
  ]);
  const r = (
    await h.post(
      "ai-chat/conversations",
      req({ message: "Who are my salespeople?" }),
    )
  ).body;
  assert.ok(r.conversationId);
  assert.equal(
    r.message.content,
    "Your team has one active member: Agent One.",
  );
  assert.deepEqual(r.message.visual, {
    type: "table",
    title: "Team",
    columns: ["Name", "Role"],
    rows: [["Agent One", "agent"]],
  });
  const detail = (await h.get("ai-chat/conversations/" + r.conversationId))
    .body;
  assert.equal(detail.messages.length, 2);
  assert.equal(detail.messages[0].role, "user");
  assert.equal(detail.messages[0].content, "Who are my salespeople?");
  assert.equal(detail.messages[1].role, "assistant");
  assert.equal(detail.messages[1].id, r.message.id);
  const convos = (await h.get("ai-chat/conversations")).body;
  assert.ok(convos.some((c) => c.id === r.conversationId));
});
test("a bare question needs no tool and gets no visual", async () => {
  script([text("Hello! Ask me about your sales team.")]);
  const r = (await h.post("ai-chat/conversations", req({ message: "hi" })))
    .body;
  assert.equal(r.message.content, "Hello! Ask me about your sales team.");
  assert.equal(r.message.visual, null);
});
test("malformed render_visual input is dropped, not stored", async () => {
  script([
    [
      ...text("Here you go."),
      ...toolUse("t1", "render_visual", { type: "table" }),
    ],
    text(""),
  ]);
  const r = (await h.post("ai-chat/conversations", req({ message: "hi" })))
    .body;
  assert.equal(r.message.content, "Here you go.");
  assert.equal(r.message.visual, null);
});
test("an unresolved agent name fails the tool call instead of making one up", async () => {
  const calls = script([
    toolUse("t1", "agent_performance", { agentName: "Nobody Real" }),
    text("I couldn't find a team member named Nobody Real."),
  ]);
  const r = (
    await h.post(
      "ai-chat/conversations",
      req({ message: "How is Nobody Real doing?" }),
    )
  ).body;
  assert.equal(
    r.message.content,
    "I couldn't find a team member named Nobody Real.",
  );
  const sent = calls[1].messages;
  assert.equal(sent.at(-2).reasoning_content, "thinking");
  const toolResult = sent.at(-1);
  assert.equal(toolResult.role, "tool");
  assert.equal(toolResult.tool_call_id, "t1");
  assert.match(toolResult.content, /^Error: No team member matches/);
});
test("a retried send with the same requestId replays the stored reply without asking the model again", async () => {
  const calls = script([text("Welcome."), text("Only answered once.")]);
  const { conversationId } = (
    await h.post("ai-chat/conversations", req({ message: "start" }))
  ).body;
  const body = req({ message: "one-shot question" });
  const first = (
    await h.post("ai-chat/conversations/" + conversationId + "/messages", body)
  ).body;
  const second = (
    await h.post("ai-chat/conversations/" + conversationId + "/messages", body)
  ).body;
  assert.equal(second.message.id, first.message.id);
  assert.equal(second.message.content, "Only answered once.");
  assert.equal(calls.length, 2);
});
test("continuing a conversation sends its prior turns as history", async () => {
  const calls = script([text("First answer."), text("Second answer.")]);
  const { conversationId } = (
    await h.post("ai-chat/conversations", req({ message: "First question" }))
  ).body;
  const r = (
    await h.post(
      "ai-chat/conversations/" + conversationId + "/messages",
      req({ message: "Second question" }),
    )
  ).body;
  assert.equal(r.message.content, "Second answer.");
  const sentMessages = calls[1].messages;
  assert.equal(sentMessages[0].role, "system");
  assert.equal(sentMessages[1].content, "First question");
  assert.equal(sentMessages[2].content, "First answer.");
  assert.equal(sentMessages[3].content, "Second question");
});
test("company isolation: another company's owner cannot read or continue this conversation", async () => {
  script([text("Private answer.")]);
  const { conversationId } = (
    await h.post("ai-chat/conversations", req({ message: "secret question" }))
  ).body;
  h.state.principal = other;
  await h.get("ai-chat/conversations/" + conversationId, 404);
  await h.post(
    "ai-chat/conversations/" + conversationId + "/messages",
    req({ message: "nosy" }),
    404,
  );
});
test("hourly and daily AI chat usage limits are enforced per owner", async () => {
  script([text("ok")]);
  const convo = (
    await h.db.query(
      "INSERT INTO tenant.ai_chat_conversations(company_id,user_id,title) VALUES($1,$2,'Flood test') RETURNING id",
      [p.companyId, p.id],
    )
  ).rows[0];
  for (let i = 0; i < 30; i++)
    await h.db.query(
      "INSERT INTO tenant.ai_chat_messages(company_id,conversation_id,role,content,request_id) VALUES($1,$2,'user','filler',$3)",
      [p.companyId, convo.id, randomUUID()],
    );
  const res = await h.post(
    "ai-chat/conversations/" + convo.id + "/messages",
    req({ message: "one too many" }),
    429,
  );
  assert.equal(res.body.code, "ai_usage_limit");
});
test("tool handlers compute real numbers from seeded CRM data", async () => {
  const tools = h.app.get(AiChatToolsService);
  const members = await tools.listTeamMembers(p.companyId);
  assert.ok(members.some((m) => m.name === "Agent One" && m.isSalesRole));
  const agentId = (
    await h.db.query(
      "SELECT id FROM tenant.users WHERE company_id=$1 AND name='Agent One'",
      [p.companyId],
    )
  ).rows[0].id;
  const coldCall = (
    await h.db.query(
      "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by) VALUES($1,'Test Contact','+12025550199',$2,$2) RETURNING id",
      [p.companyId, agentId],
    )
  ).rows[0];
  await h.db.query(
    "INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,outcome,created_at) VALUES($1,$2,$3,'call','interested',now())",
    [p.companyId, coldCall.id, agentId],
  );
  const today = await tools.coldCallsByAgent(
    p.companyId,
    "Agent One",
    undefined,
  );
  assert.equal(today.agents.find((a) => a.name === "Agent One").calls, 1);
  assert.equal(
    today.agents.find((a) => a.name === "Agent One").outcomes.interested,
    1,
  );
  const perf = await tools.agentPerformance(p.companyId, "Agent One", 30);
  assert.equal(perf.agents[0].calls, 1);
  const last = await tools.lastSoldDeal(p.companyId);
  assert.equal(last, null);
  const board = await tools.teamSalesLeaderboard(p.companyId, 90);
  assert.ok(Array.isArray(board.teams));
  await assert.rejects(
    () => tools.agentPerformance(p.companyId, "Someone Who Does Not Exist", 30),
    /No team member matches/,
  );
});
test("without a Kimi key the chat answers 503 'not configured' and the app keeps running", async () => {
  await h.db.query("DELETE FROM tenant.ai_chat_messages WHERE company_id=$1", [
    p.companyId,
  ]);
  h.app.get(KIMI_CHAT_CLIENT).chat = realChat;
  const saved = process.env.KIMI_API_KEY;
  delete process.env.KIMI_API_KEY;
  try {
    const res = await h.post(
      "ai-chat/conversations",
      req({ message: "hi" }),
      503,
    );
    assert.equal(res.body.code, "ai_not_configured");
  } finally {
    if (saved !== undefined) process.env.KIMI_API_KEY = saved;
  }
});
test("history list shows pinned, first question, question count and the data areas each chat used", async () => {
  script([toolUse("t1", "list_team_members", {}), text("One member.")]);
  const { conversationId } = (
    await h.post(
      "ai-chat/conversations",
      req({ message: "Who is on my team?" }),
    )
  ).body;
  const pinned = (
    await h.post(
      "ai-chat/conversations/" + conversationId,
      { pinned: true, title: "My team" },
      201,
    )
  ).body;
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.title, "My team");
  const row = (await h.get("ai-chat/conversations")).body.find(
    (c) => c.id === conversationId,
  );
  assert.equal(row.pinned, true);
  assert.equal(row.firstQuestion, "Who is on my team?");
  assert.equal(row.questionCount, 1);
  assert.deepEqual(row.areas, ["team"]);
  const detail = (await h.get("ai-chat/conversations/" + conversationId)).body;
  assert.equal(detail.pinned, true);
  assert.ok(detail.createdAt);
  assert.deepEqual(detail.messages[1].areas, ["team"]);
});
test("a person can delete one or several of their own chats, never someone else's", async () => {
  script([text("a"), text("b"), text("c")]);
  const ids = [];
  for (const m of ["one", "two", "three"])
    ids.push(
      (await h.post("ai-chat/conversations", req({ message: m }))).body
        .conversationId,
    );
  h.state.principal = other;
  const nosy = (await h.post("ai-chat/conversations/delete", { ids }, 201))
    .body;
  assert.equal(nosy.deleted, 0);
  h.state.principal = p;
  await h.post("ai-chat/conversations/delete", { ids: [ids[0]] }, 201);
  await h.get("ai-chat/conversations/" + ids[0], 404);
  const bulk = (
    await h.post("ai-chat/conversations/delete", { ids: ids.slice(1) }, 201)
  ).body;
  assert.equal(bulk.deleted, 2);
  const left = (await h.get("ai-chat/conversations")).body.map((c) => c.id);
  assert.ok(ids.every((id) => !left.includes(id)));
});
test("usage reports questions asked against the limits", async () => {
  const u = (await h.get("ai-chat/usage")).body;
  assert.equal(u.dailyLimit, 150);
  assert.equal(u.hourlyLimit, 30);
  assert.ok(Number.isInteger(u.daily));
});
test("a company admin (sales_admin) can use the chat and only sees their own chats", async () => {
  const invite = (
    await h.post("team/invite", {
      name: "Sales Admin",
      email: "sales-admin@example.test",
      role: "sales_admin",
    })
  ).body;
  await h.post(
    "team/activate",
    { token: invite.token, password: "ai-chat-admin-password-A1" },
    200,
  );
  const account = (
    await h.db.query(
      "SELECT * FROM platform.company_employee_accounts WHERE id=$1",
      [invite.accountId],
    )
  ).rows[0];
  const { SessionService } =
    await import("../dist/common/auth/session.service.js");
  const admin = await new SessionService(h.database, {
    consume: async () => true,
  }).employeeProfile(account);
  h.state.principal = admin;
  assert.deepEqual((await h.get("ai-chat/conversations")).body, []);
  script([text("Hello admin.")]);
  const r = (await h.post("ai-chat/conversations", req({ message: "hi" })))
    .body;
  assert.equal(r.message.content, "Hello admin.");
  h.state.principal = p;
  await h.get("ai-chat/conversations/" + r.conversationId, 404);
});
test("AI actions: the model prepares a prefilled form, matches agents and leads, and never writes CRM data itself", async () => {
  await h.db.query("DELETE FROM tenant.ai_chat_messages WHERE company_id=$1", [
    p.companyId,
  ]);
  const countLeads = async () =>
    (
      await h.db.query(
        "SELECT count(*)::int n FROM tenant.leads WHERE company_id=$1",
        [p.companyId],
      )
    ).rows[0].n;
  const before = await countLeads();
  script([
    toolUse("t1", "propose_action", {
      action: "create_lead",
      name: "Ahmed Samir",
      phone: "+201011223344",
      want: "2BR in New Cairo",
      budgetEgp: 5000000,
      source: "social",
      agentName: "agent one",
    }),
    text("The lead form is ready below. Check the details and confirm."),
  ]);
  const r = (
    await h.post(
      "ai-chat/conversations",
      req({
        message:
          "Add a lead Ahmed Samir +201011223344, wants 2BR New Cairo, 5M, and assign to Agent One",
      }),
    )
  ).body;
  const a = r.message.action;
  assert.equal(a.kind, "create_lead");
  assert.equal(a.status, "pending");
  assert.equal(a.values.name, "Ahmed Samir");
  assert.equal(a.values.budgetEgp, 5000000);
  assert.equal(a.values.source, "social");
  // Free text is not a unit type: it is kept as the first comment instead.
  assert.equal(a.values.want, undefined);
  assert.equal(a.values.comment, "Looking for: 2BR in New Cairo");
  assert.equal(a.agentMatched, "Agent One");
  const agentId = (
    await h.db.query(
      "SELECT id FROM tenant.users WHERE company_id=$1 AND name='Agent One'",
      [p.companyId],
    )
  ).rows[0].id;
  assert.equal(a.values.ownerId, agentId);
  assert.equal(await countLeads(), before);
  // The dashboard saves through the normal endpoint, then marks the form done.
  const lead = (
    await h.post("leads", {
      requestId: randomUUID(),
      name: a.values.name,
      phone: a.values.phone,
      want: a.values.want ?? "",
      source: a.values.source,
      ownerId: a.values.ownerId,
    })
  ).body;
  const done = (
    await h.post("ai-chat/messages/" + r.message.id + "/action", {
      status: "done",
      resultId: lead.id,
      resultLabel: "Ahmed Samir",
    })
  ).body;
  assert.equal(done.action.status, "done");
  const detail = (await h.get("ai-chat/conversations/" + r.conversationId))
    .body;
  assert.equal(detail.messages[1].action.status, "done");
  assert.equal(detail.messages[1].action.resultId, lead.id);
  // Another company's owner cannot touch this action.
  h.state.principal = other;
  await h.post(
    "ai-chat/messages/" + r.message.id + "/action",
    { status: "dismissed" },
    404,
  );
  h.state.principal = p;
  // Assign: the lead is found by phone, an unknown agent is left for the form.
  script([
    toolUse("t2", "propose_action", {
      action: "assign_lead",
      leadQuery: "01011223344",
      agentName: "Nobody Real",
    }),
    text("Pick the agent in the form below."),
  ]);
  const assign = (
    await h.post(
      "ai-chat/conversations/" + r.conversationId + "/messages",
      req({ message: "Move Ahmed Samir to Nobody Real" }),
    )
  ).body.message.action;
  assert.equal(assign.kind, "assign_lead");
  assert.equal(assign.values.leadId, lead.id);
  assert.equal(assign.leadMatches[0].version >= 0, true);
  assert.equal(assign.values.ownerId, undefined);
  assert.equal(assign.agentMatched, null);
});
