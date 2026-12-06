import type { KimiTool } from "../../infrastructure/ai/kimi.client.js";
import { UNIT_TYPES } from "../sales/leads/leads.dto.js";
/** Read-only CRM lookups the assistant can call. Every one is scoped to the
 * asking admin's own company -- see AiChatToolsService. */
const DEFS: {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}[] = [
  {
    name: "list_team_members",
    description:
      "List every active team member in the company: name, role, team, and whether the role counts as a sales/agent role. Use this to answer 'who are my salespeople/agents' or to look up who is on which team.",
    input_schema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "agent_performance",
    description:
      "Leads, signed sales, tasks and cold-call activity for one named agent over a trailing number of days, or for every agent at once when no name is given. Use this for performance questions and for 'who sold the most' style questions.",
    input_schema: {
      type: "object",
      properties: {
        agentName: {
          type: "string",
          description:
            "The agent's name (fuzzy match). Omit to get every agent.",
        },
        days: {
          type: "integer",
          minimum: 1,
          maximum: 366,
          description:
            "Trailing window in days. 7=week, 30=month (default), 90=quarter.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cold_calls_by_agent",
    description:
      "How many cold calls one agent (or every agent) logged on one specific Cairo calendar day, with the outcome breakdown. Use this for 'how many cold calls did X make today/on a date' questions.",
    input_schema: {
      type: "object",
      properties: {
        agentName: {
          type: "string",
          description: "The agent's name (fuzzy match). Omit for every agent.",
        },
        date: {
          type: "string",
          description: "YYYY-MM-DD, Cairo time. Omit for today.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "last_sold_deal",
    description:
      "The single most recently signed sale contract: owner (agent), value and date. Use this for 'who made the last sale/deal' questions.",
    input_schema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "team_sales_leaderboard",
    description:
      "Signed-sale totals per team over a trailing number of days, sorted highest first, each with its own top agent by value. Use this for 'which team sold the most this quarter/month' questions.",
    input_schema: {
      type: "object",
      properties: {
        days: {
          type: "integer",
          minimum: 1,
          maximum: 366,
          description:
            "Trailing window in days. 90 (default) is roughly a quarter.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "propose_action",
    description:
      "Prepare a CRM action for the person to review and confirm: create a lead, assign (or reassign) an existing lead to an agent, or create a task. This does NOT save anything -- it shows the person a form prefilled with whatever you pass, where they fill the rest and press confirm. Call it whenever they ask you to add/create a lead, assign/move a lead to someone, or add a task/reminder. Pass only details they actually gave you; never invent a phone number, name or amount. Call it at most once per answer.",
    input_schema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create_lead", "assign_lead", "create_task"],
        },
        name: {
          type: "string",
          description: "create_lead: the client's name.",
        },
        phone: { type: "string", description: "create_lead: phone number." },
        email: { type: "string", description: "create_lead: email." },
        want: {
          type: "string",
          enum: [...UNIT_TYPES],
          description:
            "create_lead (optional): the unit type the client wants. Put any other wishes (bedrooms, area, compound) in comment.",
        },
        budgetEgp: {
          type: "number",
          description: "create_lead: budget in EGP (whole pounds).",
        },
        source: {
          type: "string",
          enum: [
            "manual",
            "referral",
            "website",
            "phone",
            "walk_in",
            "social",
            "other",
          ],
          description: "create_lead: where the lead came from.",
        },
        segment: {
          type: "string",
          enum: ["res", "com"],
          description: "create_lead: residential or commercial.",
        },
        comment: {
          type: "string",
          description:
            "create_lead: a first comment, e.g. what they are looking for in their own words (bedrooms, area, compound).",
        },
        agentName: {
          type: "string",
          description:
            "The agent to own the new lead, receive the assigned lead, or be assigned the task.",
        },
        leadQuery: {
          type: "string",
          description:
            "assign_lead (required) or create_task (optional): the existing lead's name or phone.",
        },
        title: { type: "string", description: "create_task: the task title." },
        description: {
          type: "string",
          description: "create_task: details.",
        },
        dueDate: {
          type: "string",
          description: "create_task: due date as YYYY-MM-DD (Cairo).",
        },
        priority: { type: "string", enum: ["high", "med", "low"] },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "render_visual",
    description:
      "Attach one chart or table to your answer so the admin sees the numbers at a glance, in addition to your written text. Call this at most once, only when a table or chart genuinely clarifies the answer (a ranking, a breakdown, a comparison) -- skip it for a single fact or a short list.",
    input_schema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["table", "bar"] },
        title: { type: "string" },
        columns: {
          type: "array",
          items: { type: "string" },
          description: "Table only: column headers.",
        },
        rows: {
          type: "array",
          items: { type: "array", items: { type: "string" } },
          description: "Table only: one array of cell strings per row.",
        },
        bars: {
          type: "array",
          description: "Bar chart only: one entry per bar.",
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              value: { type: "number" },
            },
            required: ["label", "value"],
            additionalProperties: false,
          },
        },
        unit: {
          type: "string",
          description:
            "Bar chart only: a short unit/suffix shown after each value, e.g. 'EGP'.",
        },
      },
      required: ["type", "title"],
      additionalProperties: false,
    },
  },
];
export const CRM_TOOLS: KimiTool[] = DEFS.map((d) => ({
  type: "function",
  function: {
    name: d.name,
    description: d.description,
    parameters: d.input_schema,
  },
}));
