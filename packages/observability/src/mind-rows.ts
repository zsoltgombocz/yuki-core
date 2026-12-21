import { visibilitySchema, type Visibility } from '@yuki/events';
import { z } from 'zod';
import type { MindGraph, ThoughtItem } from './contracts.js';

/** Rows of the mind tables and their mapping to the API shapes (shared by the mind queries and the mind export). */

export type NodeRow = {
  id: string;
  type: MindGraph['nodes'][number]['type'];
  title: string;
  body: string;
  status: string;
  score: number | null;
  data_json: string;
  visibility_json: string;
  origin: string;
  person_id: string | null;
  created_at: string;
  updated_at: string;
  last_touched_at: string;
};
export type EdgeRow = {
  id: string;
  from_id: string;
  to_id: string;
  kind: MindGraph['edges'][number]['kind'];
  uses: number;
  visibility_json: string;
  created_at: string;
  last_used_at: string;
};
export type EventRow = {
  id: number;
  ts: string;
  node_id: string | null;
  type: string;
  data_json: string;
  run_id: string | null;
  visibility_json: string;
};
export type ThoughtRow = {
  id: string;
  ts: string;
  text: string;
  mood: string | null;
  node_ids_json: string;
  run_id: string | null;
  visibility_json: string;
  facing?: string | null;
};

export const record = z.record(z.string(), z.unknown());
export const ids = z.array(z.string());

export const parse = <T>(schema: z.ZodType<T>, text: string, fallback: T): T => {
  try {
    const r = schema.safeParse(JSON.parse(text));
    return r.success ? r.data : fallback;
  } catch {
    return fallback;
  }
};
export const label = (text: string): Visibility =>
  parse(visibilitySchema, text, { kind: 'private', audience: [] });

export const toNode = (r: NodeRow): MindGraph['nodes'][number] => ({
  id: r.id,
  type: r.type,
  title: r.title,
  body: r.body,
  status: r.status,
  score: r.score,
  data: parse(record, r.data_json, {}),
  visibility: label(r.visibility_json),
  origin: r.origin,
  personId: r.person_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastTouchedAt: r.last_touched_at,
});
export const toEdge = (r: EdgeRow): MindGraph['edges'][number] => ({
  id: r.id,
  from: r.from_id,
  to: r.to_id,
  kind: r.kind,
  uses: r.uses,
  visibility: label(r.visibility_json),
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
});
export const toThought = (r: ThoughtRow): ThoughtItem => ({
  id: r.id,
  ts: r.ts,
  text: r.text,
  mood: r.mood,
  nodeIds: parse(ids, r.node_ids_json, []),
  runId: r.run_id,
  visibility: label(r.visibility_json),
  facing: r.facing === 'inward' || r.facing === 'outward' ? r.facing : null,
});
