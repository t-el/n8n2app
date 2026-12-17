import { z } from "zod";

export const NodeSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().min(1, "node name is required"),
    type: z.string().min(1, "node type is required"),
    typeVersion: z.number().optional().default(1),
    position: z.array(z.number()).optional(),
    parameters: z.record(z.any()).optional().default({}),
    credentials: z.record(z.any()).optional(),
    disabled: z.boolean().optional(),
    webhookId: z.string().optional(),
    continueOnFail: z.boolean().optional(),
    onError: z.string().optional(),
    alwaysOutputData: z.boolean().optional(),
  })
  .passthrough();

const TargetSchema = z.object({
  node: z.string(),
  type: z.string().optional().default("main"),
  index: z.number().optional().default(0),
});

export const WorkflowSchema = z
  .object({
    name: z.string().optional().default("n8n workflow"),
    nodes: z.array(NodeSchema).min(1, "workflow has no nodes"),
    connections: z.record(z.record(z.array(z.array(TargetSchema).nullable()))).optional().default({}),
    settings: z.record(z.any()).optional(),
  })
  .passthrough();

export type N8nNode = z.infer<typeof NodeSchema>;
export type N8nWorkflow = z.infer<typeof WorkflowSchema>;

export class WorkflowParseError extends Error {}

/** Accepts a raw n8n export, a clipboard copy, an n8n.io template API response, or a { data } wrapper. */
export function unwrap(input: any): any {
  let cur = input;
  for (let i = 0; i < 4 && cur && typeof cur === "object" && !Array.isArray(cur.nodes); i++) {
    cur = cur.workflow ?? cur.data ?? (Array.isArray(cur) ? cur[0] : undefined);
  }
  if (Array.isArray(input) && !cur) cur = input[0];
  if (cur && typeof cur === "object" && !cur.name && input?.name) cur = { ...cur, name: input.name };
  return cur ?? input;
}

export function parseWorkflow(input: string | object): N8nWorkflow {
  let data: unknown = input;
  if (typeof input === "string") {
    try {
      data = JSON.parse(input);
    } catch (e) {
      throw new WorkflowParseError("Not valid JSON: " + (e as Error).message);
    }
  }
  const res = WorkflowSchema.safeParse(unwrap(data));
  if (!res.success) {
    const issues = res.error.issues.slice(0, 8).map((i) => "  - " + (i.path.join(".") || "(root)") + ": " + i.message);
    throw new WorkflowParseError("This doesn't look like an n8n workflow export:\n" + issues.join("\n"));
  }
  const wf = res.data;
  const names = new Set<string>();
  for (const n of wf.nodes) {
    if (names.has(n.name)) throw new WorkflowParseError('Duplicate node name "' + n.name + '"');
    names.add(n.name);
  }
  return wf;
}
