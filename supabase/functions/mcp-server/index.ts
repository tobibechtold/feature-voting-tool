import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { McpServer } from "npm:@modelcontextprotocol/sdk@^1.12.0/server/mcp.js";
import { StreamableHTTPServerTransport } from "npm:@modelcontextprotocol/sdk@^1.12.0/server/streamableHttp.js";
import { toFetchResponse, toReqRes } from "npm:fetch-to-node@^2.1.0";
import { z } from "npm:zod@^3.24.0";
import { extractBearerToken, sha256Hex } from "./auth.ts";
import {
  addAttachment,
  addComment,
  createFeedback,
  createRelease,
  getFeedback,
  getVersionPlan,
  listApps,
  listFeedback,
  setVersion,
  updateStatus,
  type SupabaseWithStorage,
  type ToolOutcome,
} from "./tools.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, mcp-session-id, mcp-protocol-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const FEEDBACK_STATUSES = ["open", "planned", "progress", "completed", "wont_do"] as const;
const FEEDBACK_TYPES = ["feature", "bug"] as const;
const IMAGE_CONTENT_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

const attachmentSchema = z.object({
  data: z.string().describe("Base64 image bytes (a 'data:image/...;base64,' prefix is accepted); max 5 MB decoded"),
  content_type: z.enum(IMAGE_CONTENT_TYPES).describe("Image type: image/png, image/jpeg, image/webp or image/gif"),
});

async function sendNotificationPayload(payload: unknown): Promise<void> {
  const response = await fetch(`${SUPABASE_URL}/functions/v1/send-notification`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`send-notification failed: ${response.status}`);
  }
}

function toToolResult(outcome: ToolOutcome) {
  if (!outcome.ok) {
    return { content: [{ type: "text" as const, text: outcome.error }], isError: true };
  }
  return { content: [{ type: "text" as const, text: JSON.stringify(outcome.data, null, 2) }] };
}

function buildServer(
  dataClient: ReturnType<typeof createClient>,
  serviceClient: ReturnType<typeof createClient>
): McpServer {
  const server = new McpServer({ name: "feature-voting-tool", version: "1.0.0" });

  server.registerTool(
    "list_apps",
    {
      description: "List all apps in the feedback tool with their slugs, item_key and platforms. Use the slug as the 'app' argument for other tools; feedback items are keyed '<item_key>-<number>' (e.g. 'INTAKE-42').",
      inputSchema: {},
    },
    async () => toToolResult(await listApps(dataClient))
  );

  server.registerTool(
    "get_version_plan",
    {
      description: "Get everything planned or released for one version of an app: release title/notes, per-platform release status, and every bug/feature assigned to the version with full descriptions.",
      inputSchema: {
        app: z.string().describe("App slug (see list_apps)"),
        version: z.string().describe("Semver of the release, e.g. '1.3.0'"),
      },
    },
    async ({ app, version }: { app: string; version: string }) =>
      toToolResult(await getVersionPlan(dataClient, app, version))
  );

  server.registerTool(
    "list_feedback",
    {
      description: "List feedback items (bugs and feature requests) for an app with full descriptions, newest first. Useful for scanning for duplicates or already-fixed bugs.",
      inputSchema: {
        app: z.string().describe("App slug (see list_apps)"),
        status: z.enum(FEEDBACK_STATUSES).optional().describe("Filter by status"),
        type: z.enum(FEEDBACK_TYPES).optional().describe("Filter by type"),
      },
    },
    async ({ app, status, type }: { app: string; status?: string; type?: string }) =>
      toToolResult(await listFeedback(dataClient, app, { status, type }))
  );

  server.registerTool(
    "get_feedback",
    {
      description: "Get one feedback item by key (e.g. 'INTAKE-42') or UUID, including its comments and attachment image URLs.",
      inputSchema: {
        id: z.string().describe("Feedback item key (e.g. 'INTAKE-42') or UUID"),
      },
    },
    async ({ id }: { id: string }) => toToolResult(await getFeedback(dataClient, id))
  );

  server.registerTool(
    "create_feedback",
    {
      description: "File a new bug or feature request as the admin (e.g. from a support e-mail). Records no vote and no submitter e-mail and sends no e-mail. A bug needs one of the app's platforms (defaults to the only one for a single-platform app); a feature has none. Optional 'attachments' (max 5 images, 5 MB each) are stored like web-form screenshots. Check list_feedback for duplicates first. Returns the new item with its key (and attachment URLs).",
      inputSchema: {
        app: z.string().describe("App slug (see list_apps)"),
        type: z.enum(FEEDBACK_TYPES).describe("'bug' or 'feature'"),
        title: z.string().describe("Short title (max 200 characters)"),
        description: z.string().describe("Full description (max 10000 characters)"),
        platform: z.string().optional().describe("Platform for a bug, e.g. 'ios'; ignored for a feature"),
        status: z.enum(FEEDBACK_STATUSES).optional().describe("Initial status, default 'open'"),
        attachments: z.array(attachmentSchema).max(5).optional().describe("Screenshots to attach (max 5)"),
      },
    },
    async (input: {
      app: string;
      type: string;
      title: string;
      description: string;
      platform?: string;
      status?: string;
      attachments?: Array<{ data: string; content_type: string }>;
    }) => toToolResult(await createFeedback(serviceClient as unknown as SupabaseWithStorage, input))
  );

  server.registerTool(
    "add_attachment",
    {
      description: "Attach an image (screenshot) to an existing feedback item, stored exactly like a web-form screenshot (bucket feedback-attachments, public URL). PNG, JPEG, WebP or GIF, max 5 MB decoded. Sends no e-mail. Returns the public URL; get_feedback lists it afterwards.",
      inputSchema: {
        id: z.string().describe("Feedback item key (e.g. 'INTAKE-42') or UUID"),
        data: attachmentSchema.shape.data,
        content_type: attachmentSchema.shape.content_type,
      },
    },
    async ({ id, data, content_type }: { id: string; data: string; content_type: string }) =>
      toToolResult(await addAttachment(serviceClient as unknown as SupabaseWithStorage, id, { data, content_type }))
  );

  server.registerTool(
    "update_status",
    {
      description: "Change the status of a feedback item. Sends the same status-change email to opted-in submitters as the admin UI. Returns the updated item and whether a notification was sent.",
      inputSchema: {
        id: z.string().describe("Feedback item key (e.g. 'INTAKE-42') or UUID"),
        status: z.enum(FEEDBACK_STATUSES).describe("New status"),
      },
    },
    async ({ id, status }: { id: string; status: string }) =>
      toToolResult(await updateStatus(serviceClient, id, status, sendNotificationPayload))
  );

  server.registerTool(
    "create_release",
    {
      description: "Create a new planned release (version) for an app, as the admin UI does when a version is first entered: a release with no title/notes and a planned platform row ('all' for a multi-platform app, the only platform otherwise). Pass 'platforms' to also add planned rows for specific platforms. Never marks anything released and sends no e-mail. Refused if the version already exists. Then use set_version to assign items to it.",
      inputSchema: {
        app: z.string().describe("App slug (see list_apps)"),
        version: z.string().describe("Semver MAJOR.MINOR.PATCH of the new release, e.g. '2.8.3'"),
        platforms: z.array(z.string()).optional().describe("Extra planned platform rows, e.g. ['ios']; omit for the default"),
      },
    },
    async (input: { app: string; version: string; platforms?: string[] }) =>
      toToolResult(await createRelease(serviceClient, input))
  );

  server.registerTool(
    "set_version",
    {
      description: "Assign a feedback item to a release version, as the admin UI's release picker does. The release must already exist for the item's app (see get_version_plan; create it with create_release). Platforms default to every platform of the app for a feature and to the item's own platform for a bug; pass 'platforms' to override (app platform names or 'all'). Does not change the status and sends no e-mail.",
      inputSchema: {
        id: z.string().describe("Feedback item key (e.g. 'INTAKE-42') or UUID"),
        version: z.string().describe("Semver of an existing release, e.g. '1.3.0'"),
        platforms: z.array(z.string()).optional().describe("Target platforms, e.g. ['android'] or ['all']; omit for the default"),
      },
    },
    async ({ id, version, platforms }: { id: string; version: string; platforms?: string[] }) =>
      toToolResult(await setVersion(serviceClient, id, version, platforms))
  );

  server.registerTool(
    "add_comment",
    {
      description: "Post an admin comment on a feedback item (e.g. explain a fix or ask the reporter a question). Sends the same emails to opted-in submitters/commenters as admin comments from the UI.",
      inputSchema: {
        id: z.string().describe("Feedback item key (e.g. 'INTAKE-42') or UUID"),
        content: z.string().describe("Comment text (max 5000 characters)"),
      },
    },
    async ({ id, content }: { id: string; content: string }) =>
      toToolResult(await addComment(serviceClient, id, content, sendNotificationPayload))
  );

  return server;
}

function unauthorized(): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized: provide a valid API token as 'Authorization: Bearer fvt_...'" },
      id: null,
    }),
    { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } }
  );
}

const handler = async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }),
      { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } }
    );
  }

  try {
    const token = extractBearerToken(req.headers.get("Authorization"));
    if (!token || !token.startsWith("fvt_")) return unauthorized();

    const service = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const tokenHash = await sha256Hex(token);
    const { data: tokenRow, error: tokenError } = await service
      .from("api_tokens")
      .select("id")
      .eq("token_hash", tokenHash)
      .is("revoked_at", null)
      .maybeSingle();
    if (tokenError || !tokenRow) return unauthorized();

    try {
      await service
        .from("api_tokens")
        .update({ last_used_at: new Date().toISOString() })
        .eq("id", tokenRow.id);
    } catch (_err) {
      // Best effort only; auth already succeeded.
    }

    // Parse the body BEFORE toReqRes so the request stream is not consumed
    // twice; handleRequest accepts the pre-parsed body as its third argument.
    const body = await req.json();
    const { req: nodeReq, res: nodeRes } = toReqRes(req);

    const dataClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    const server = buildServer(dataClient, service);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    await transport.handleRequest(nodeReq, nodeRes, body);

    const response = await toFetchResponse(nodeRes);
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(corsHeaders)) headers.set(key, value);
    return new Response(response.body, { status: response.status, headers });
  } catch (error) {
    console.error("Error in mcp-server function:", error);
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }),
      { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } }
    );
  }
};

serve(handler);
