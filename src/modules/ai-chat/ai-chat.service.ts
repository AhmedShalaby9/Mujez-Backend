import {
  Injectable,
  Inject,
  ForbiddenException,
  NotFoundException,
  HttpException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import { DatabaseService } from "../../infrastructure/database/database.service.js";
import { SalesService } from "../sales/leads/sales.service.js";
import { requireAiModule } from "../../common/auth/company-modules.js";
import type { Principal } from "../../common/auth/access.js";
import {
  KIMI_CHAT_CLIENT,
  type KimiChatClient,
} from "../../infrastructure/ai/kimi-chat-client.js";
import {
  KimiError,
  type KimiAssistantMessage,
  type KimiChatMessage,
} from "../../infrastructure/ai/kimi.client.js";
import { AiChatToolsService } from "./ai-chat-tools.service.js";
import { CRM_TOOLS } from "./ai-chat-tool-defs.js";
import { GeminiTranscriptionClient } from "../../infrastructure/ai/gemini-transcription.client.js";
import type {
  AiChatActionStatus,
  AiChatSend,
  AiChatUpdate,
  AiChatTranscribe,
} from "./ai-chat.dto.js";
const MAX_TOOL_ITERATIONS = 6;
const HOURLY_LIMIT = 30;
const DAILY_LIMIT = 150;
/** The CRM areas each tool reads, shown as "data used" on every chat. */
const TOOL_AREAS: Record<string, string[]> = {
  list_team_members: ["team"],
  agent_performance: ["team", "leads"],
  propose_action: ["leads"],
  cold_calls_by_agent: ["cold_calls"],
  last_sold_deal: ["sales"],
  team_sales_leaderboard: ["team", "sales"],
};
const SYSTEM_PROMPT = `You are the AI assistant built into this real-estate CRM, answering the company owner's questions about their own sales team, agents, cold calls and deals.
Use the provided tools to look up real numbers before answering -- never guess or invent a name, count or amount. If a tool returns no match (e.g. an unknown agent name), say so plainly instead of making one up.
Answer in the same language the owner asked in (Arabic or English), in clear prose.
When a ranking, breakdown or comparison would be clearer as a table or chart, call render_visual once with it, in addition to your written answer -- skip it for a single fact or a short list.
You can also prepare CRM actions: when asked to create a lead, assign or move a lead to an agent, or create a task, call propose_action with the details you were given. The person then sees a form, fills in anything missing and confirms it themselves, and the CRM checks their own permissions when it saves. So never say you cannot do it, never tell them to go do it elsewhere, and never claim it is already done -- say the form is ready below and mention any required detail that is still missing (for a new lead: name, phone and source; the unit type and everything else are optional).`;
export interface AiChatVisual {
  type: "table" | "bar";
  title: string;
  columns?: string[];
  rows?: string[][];
  bars?: { label: string; value: number }[];
  unit?: string;
}
@Injectable()
export class AiChatService {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
    private readonly tools: AiChatToolsService,
    @Inject(KIMI_CHAT_CLIENT) private readonly client: KimiChatClient,
    private readonly transcription: GeminiTranscriptionClient,
  ) {}
  async transcribe(p: Principal, input: AiChatTranscribe) {
    await this.access(p);
    if (!/^audio\/(webm|ogg|mp4|mpeg|wav|x-m4a)(?:;.*)?$/i.test(input.mimeType))
      throw new HttpException("Unsupported audio format", 415);
    return {
      text: await this.transcription.transcribe(
        input.mimeType,
        input.audioBase64,
      ),
    };
  }
  /** The company owner, and company admins (sales_admin), may use the chat;
   * each person only ever sees their own chats. */
  private async access(p: Principal) {
    const owner = p.pool === "company_admin" && p.role === "company_owner";
    const admin =
      p.pool === "company_user" &&
      (p.roles ?? [p.role]).includes("sales_admin");
    if ((!owner && !admin) || p.scope !== "company" || p.workspace)
      throw new ForbiddenException("Company owner or admin access required");
    // sales_admin has broad company access by role, without reports.read.
    if (owner) await this.sales.access(p, "reports.read");
    await requireAiModule(this.db, p.companyId);
  }
  async listConversations(p: Principal) {
    await this.access(p);
    return this.db.tenant(
      p.companyId!,
      async (c) =>
        (
          await c.query(
            `SELECT cv.id,cv.title,cv.pinned,cv.created_at AS "createdAt",cv.updated_at AS "updatedAt",
               (SELECT m.content FROM tenant.ai_chat_messages m WHERE m.company_id=cv.company_id AND m.conversation_id=cv.id AND m.role='user' ORDER BY m.created_at,m.id LIMIT 1) AS "firstQuestion",
               (SELECT count(*)::int FROM tenant.ai_chat_messages m WHERE m.company_id=cv.company_id AND m.conversation_id=cv.id AND m.role='user') AS "questionCount",
               ARRAY(SELECT DISTINCT a FROM tenant.ai_chat_messages m CROSS JOIN LATERAL unnest(m.areas) a WHERE m.company_id=cv.company_id AND m.conversation_id=cv.id ORDER BY a) AS areas
             FROM tenant.ai_chat_conversations cv WHERE cv.company_id=$1 AND cv.user_id=$2 ORDER BY cv.updated_at DESC LIMIT 500`,
            [p.companyId, p.id],
          )
        ).rows,
    );
  }
  async getConversation(p: Principal, id: string) {
    await this.access(p);
    return this.db.tenant(p.companyId!, async (c) => {
      const convo = await this.conversation(c, p, id);
      const messages = (
        await c.query(
          `SELECT id,role,content,visual,areas,action,created_at AS "createdAt" FROM tenant.ai_chat_messages WHERE company_id=$1 AND conversation_id=$2 ORDER BY created_at,id`,
          [p.companyId, id],
        )
      ).rows;
      return {
        id: convo.id,
        title: convo.title,
        pinned: convo.pinned,
        createdAt: convo.created_at,
        updatedAt: convo.updated_at,
        messages,
      };
    });
  }
  async update(p: Principal, id: string, b: AiChatUpdate) {
    await this.access(p);
    return this.db.tenant(p.companyId!, async (c) => {
      await this.conversation(c, p, id);
      const row = (
        await c.query(
          `UPDATE tenant.ai_chat_conversations SET title=COALESCE($3,title),pinned=COALESCE($4,pinned),version=version+1 WHERE company_id=$1 AND id=$2 RETURNING id,title,pinned`,
          [p.companyId, id, b.title?.trim() || null, b.pinned ?? null],
        )
      ).rows[0];
      return row;
    });
  }
  /** Deletes one or several of the caller's own chats; ids that are not
   * theirs are ignored, so another person's chat can never be removed. */
  async remove(p: Principal, ids: string[]) {
    await this.access(p);
    return this.db.tenant(p.companyId!, async (c) => {
      const own = (
        await c.query(
          "SELECT id FROM tenant.ai_chat_conversations WHERE company_id=$1 AND user_id=$2 AND id=ANY($3::uuid[])",
          [p.companyId, p.id, ids],
        )
      ).rows.map((r) => r.id);
      if (own.length) {
        await c.query(
          "DELETE FROM tenant.ai_chat_messages WHERE company_id=$1 AND conversation_id=ANY($2::uuid[])",
          [p.companyId, own],
        );
        await c.query(
          "DELETE FROM tenant.ai_chat_conversations WHERE company_id=$1 AND id=ANY($2::uuid[])",
          [p.companyId, own],
        );
      }
      return { deleted: own.length };
    });
  }
  /** Records what happened to an answer's prepared action. The CRM write
   * itself already happened (or not) through the normal endpoint, with the
   * person's own permissions; this only marks the form done or dismissed. */
  async actionStatus(p: Principal, messageId: string, b: AiChatActionStatus) {
    await this.access(p);
    return this.db.tenant(p.companyId!, async (c) => {
      const row = (
        await c.query(
          `SELECT m.id,m.action FROM tenant.ai_chat_messages m JOIN tenant.ai_chat_conversations cv ON cv.company_id=m.company_id AND cv.id=m.conversation_id
           WHERE m.company_id=$1 AND m.id=$2 AND cv.user_id=$3 AND m.role='assistant'`,
          [p.companyId, messageId, p.id],
        )
      ).rows[0];
      if (!row?.action) throw new NotFoundException("Action not found");
      const action = {
        ...row.action,
        status: b.status,
        ...(b.resultId ? { resultId: b.resultId } : {}),
        ...(b.resultLabel ? { resultLabel: b.resultLabel } : {}),
        completedAt: new Date().toISOString(),
      };
      await c.query(
        "UPDATE tenant.ai_chat_messages SET action=$3 WHERE company_id=$1 AND id=$2",
        [p.companyId, messageId, action],
      );
      return { id: messageId, action };
    });
  }
  /** Questions asked today and this hour against the per-person limits. */
  async usage(p: Principal) {
    await this.access(p);
    return this.db.tenant(p.companyId!, async (c) => {
      const r = (
        await c.query(
          `SELECT count(*) FILTER(WHERE m.created_at>now()-interval '1 hour')::int hourly,count(*)::int daily
           FROM tenant.ai_chat_messages m JOIN tenant.ai_chat_conversations cv ON cv.company_id=m.company_id AND cv.id=m.conversation_id
           WHERE m.company_id=$1 AND cv.user_id=$2 AND m.role='user' AND m.created_at>now()-interval '1 day'`,
          [p.companyId, p.id],
        )
      ).rows[0];
      return {
        daily: r.daily,
        dailyLimit: DAILY_LIMIT,
        hourly: r.hourly,
        hourlyLimit: HOURLY_LIMIT,
      };
    });
  }
  private async conversation(c: PoolClient, p: Principal, id: string) {
    const row = (
      await c.query(
        "SELECT * FROM tenant.ai_chat_conversations WHERE company_id=$1 AND id=$2 AND user_id=$3",
        [p.companyId, id, p.id],
      )
    ).rows[0];
    if (!row) throw new NotFoundException("Conversation not found");
    return row;
  }
  private async checkRateLimit(c: PoolClient, p: Principal) {
    const limits = (
      await c.query(
        `SELECT count(*) FILTER(WHERE m.created_at>now()-interval '1 hour')::int hourly,count(*)::int daily
         FROM tenant.ai_chat_messages m JOIN tenant.ai_chat_conversations cv ON cv.company_id=m.company_id AND cv.id=m.conversation_id
         WHERE m.company_id=$1 AND cv.user_id=$2 AND m.role='user' AND m.created_at>now()-interval '1 day'`,
        [p.companyId, p.id],
      )
    ).rows[0];
    if (limits.hourly >= HOURLY_LIMIT || limits.daily >= DAILY_LIMIT)
      throw new HttpException(
        {
          code: "ai_usage_limit",
          message: "AI chat usage limit reached. Try again later.",
        },
        429,
      );
  }
  async createConversation(p: Principal, b: AiChatSend) {
    await this.access(p);
    const { id: conversationId } = await this.db.tenant(
      p.companyId!,
      async (c) => {
        await this.checkRateLimit(c, p);
        return (
          await c.query(
            "INSERT INTO tenant.ai_chat_conversations(company_id,user_id,title) VALUES($1,$2,$3) RETURNING id",
            [p.companyId, p.id, b.message.slice(0, 80)],
          )
        ).rows[0];
      },
    );
    const message = await this.turn(p, conversationId, b);
    return { conversationId, message };
  }
  async send(p: Principal, conversationId: string, b: AiChatSend) {
    await this.access(p);
    await this.db.tenant(p.companyId!, async (c) => {
      await this.conversation(c, p, conversationId);
      await this.checkRateLimit(c, p);
    });
    return { message: await this.turn(p, conversationId, b) };
  }
  /** Persists (or reuses) the user's turn, runs the Kimi tool loop with no
   * open DB transaction -- it can take several seconds -- then persists the
   * reply. A retried requestId replays the stored reply if one exists, or
   * re-runs the turn (never double-inserts the user message) otherwise. */
  private async turn(p: Principal, conversationId: string, b: AiChatSend) {
    const prepared = await this.db.tenant(p.companyId!, async (c) => {
      const existingUser = (
        await c.query(
          "SELECT id,created_at FROM tenant.ai_chat_messages WHERE company_id=$1 AND conversation_id=$2 AND request_id=$3",
          [p.companyId, conversationId, b.requestId],
        )
      ).rows[0];
      if (existingUser) {
        const reply = (
          await c.query(
            `SELECT id,content,visual,areas,action,created_at AS "createdAt" FROM tenant.ai_chat_messages WHERE company_id=$1 AND conversation_id=$2 AND role='assistant' AND created_at>$3 ORDER BY created_at LIMIT 1`,
            [p.companyId, conversationId, existingUser.created_at],
          )
        ).rows[0];
        if (reply) return { replay: reply };
      }
      const history = (
        await c.query(
          "SELECT role,content FROM tenant.ai_chat_messages WHERE company_id=$1 AND conversation_id=$2 AND (request_id IS NULL OR request_id<>$3) ORDER BY created_at,id",
          [p.companyId, conversationId, b.requestId],
        )
      ).rows as { role: "user" | "assistant"; content: string }[];
      if (!existingUser)
        await c.query(
          "INSERT INTO tenant.ai_chat_messages(company_id,conversation_id,role,content,request_id) VALUES($1,$2,'user',$3,$4)",
          [p.companyId, conversationId, b.message, b.requestId],
        );
      return { history };
    });
    if ("replay" in prepared) return prepared.replay;
    const { content, visual, areas, action } = await this.converse(
      p.companyId!,
      prepared.history,
      b.message,
    );
    return this.db.tenant(p.companyId!, async (c) => {
      const row = (
        await c.query(
          `INSERT INTO tenant.ai_chat_messages(company_id,conversation_id,role,content,visual,areas,action) VALUES($1,$2,'assistant',$3,$4,$5,$6) RETURNING id,content,visual,areas,action,created_at AS "createdAt"`,
          [p.companyId, conversationId, content, visual ?? null, areas, action],
        )
      ).rows[0];
      await c.query(
        "UPDATE tenant.ai_chat_conversations SET updated_at=now(),version=version+1 WHERE company_id=$1 AND id=$2",
        [p.companyId, conversationId],
      );
      return row;
    });
  }
  private async converse(
    companyId: string,
    history: { role: "user" | "assistant"; content: string }[],
    userMessage: string,
  ): Promise<{
    content: string;
    visual: AiChatVisual | null;
    areas: string[];
    action: Record<string, unknown> | null;
  }> {
    const messages: KimiChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      ...history.map((m) => ({ role: m.role, content: m.content })),
      { role: "user", content: userMessage },
    ];
    let visual: AiChatVisual | null = null;
    const used = new Set<string>();
    let action: Record<string, unknown> | null = null;
    // A turn that also calls a tool (e.g. render_visual alongside its
    // explanation) still has text worth keeping -- collect it from every
    // turn, not just the final one with no more tool calls.
    const textParts: string[] = [];
    for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
      let response: KimiAssistantMessage;
      try {
        response = (
          await this.client.chat({
            messages,
            tools: CRM_TOOLS,
            maxTokens: 4096,
          })
        ).message;
      } catch (e) {
        throw new ServiceUnavailableException(
          e instanceof KimiError && e.kind === "configuration"
            ? {
                code: "ai_not_configured",
                message: "The AI assistant is not configured",
              }
            : "The AI assistant is temporarily unavailable",
        );
      }
      const text = response.content.trim();
      if (text) textParts.push(text);
      const toolCalls = response.tool_calls ?? [];
      if (!toolCalls.length) {
        return {
          content:
            textParts.join("\n\n") ||
            "I wasn't able to put together an answer for that -- try rephrasing the question.",
          visual,
          areas: [...used].sort(),
          action,
        };
      }
      messages.push(response);
      for (const call of toolCalls) {
        let input: Record<string, any> = {};
        try {
          const parsed = JSON.parse(call.function.arguments || "{}");
          if (parsed && typeof parsed === "object") input = parsed;
        } catch {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: "Error: tool arguments were not valid JSON.",
          });
          continue;
        }
        if (call.function.name === "propose_action") {
          try {
            action = await this.tools.prepareAction(companyId, input);
            const a = action as any;
            const notes = [
              a.agentName && !a.agentMatched
                ? `No active agent matches "${a.agentName}"; the person must pick one in the form.`
                : a.agentMatched
                  ? `Agent matched: ${a.agentMatched}.`
                  : "",
              a.leadQuery
                ? a.leadMatches.length
                  ? `Lead matches: ${a.leadMatches.map((l: any) => l.name).join(", ")}.`
                  : `No lead matches "${a.leadQuery}".`
                : "",
            ].filter(Boolean);
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content:
                "The action form is shown below your answer, prefilled. Nothing is saved until the person confirms it. " +
                notes.join(" "),
            });
          } catch (e) {
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content:
                "Error: " + (e instanceof Error ? e.message : "Invalid action"),
            });
          }
          continue;
        }
        if (call.function.name === "render_visual") {
          visual = parseVisual(input);
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: visual
              ? "Visual attached."
              : "Invalid visual input; skipped.",
          });
          continue;
        }
        for (const a of TOOL_AREAS[call.function.name] ?? []) used.add(a);
        try {
          const result = await this.tools.execute(
            companyId,
            call.function.name,
            input,
          );
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify(result),
          });
        } catch (e) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content:
              "Error: " + (e instanceof Error ? e.message : "Tool failed"),
          });
        }
      }
    }
    return {
      content:
        "I couldn't finish answering that in time -- try asking again, perhaps more narrowly.",
      visual,
      areas: [...used].sort(),
      action,
    };
  }
}
/** Defensive parse: the model's input matches the schema most of the time,
 * but it's still untrusted output -- cap sizes and drop anything malformed. */
function parseVisual(input: unknown): AiChatVisual | null {
  if (!input || typeof input !== "object") return null;
  const v = input as Record<string, any>;
  if (typeof v.title !== "string" || !v.title.trim()) return null;
  const title = v.title.trim().slice(0, 160);
  if (v.type === "table") {
    if (!Array.isArray(v.columns) || !Array.isArray(v.rows)) return null;
    const columns = v.columns
      .filter((x: unknown) => typeof x === "string")
      .slice(0, 10)
      .map((x: string) => x.slice(0, 60));
    const rows = v.rows
      .filter((r: unknown) => Array.isArray(r))
      .slice(0, 25)
      .map((r: unknown[]) =>
        r
          .map((cell) =>
            cell === null || cell === undefined ? "" : String(cell),
          )
          .slice(0, columns.length || 10)
          .map((cell) => cell.slice(0, 200)),
      );
    if (!columns.length || !rows.length) return null;
    return { type: "table", title, columns, rows };
  }
  if (v.type === "bar") {
    if (!Array.isArray(v.bars)) return null;
    const bars = v.bars
      .filter(
        (b: unknown) =>
          b &&
          typeof b === "object" &&
          typeof (b as any).label === "string" &&
          Number.isFinite((b as any).value),
      )
      .slice(0, 20)
      .map((b: any) => ({
        label: String(b.label).slice(0, 60),
        value: Number(b.value),
      }));
    if (!bars.length) return null;
    return {
      type: "bar",
      title,
      bars,
      ...(typeof v.unit === "string" ? { unit: v.unit.slice(0, 20) } : {}),
    };
  }
  return null;
}
