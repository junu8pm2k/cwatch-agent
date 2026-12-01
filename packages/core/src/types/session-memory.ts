import { z } from 'zod';
import { ContinuationSummarySchema, TranscriptReferenceSchema } from './compaction.ts';
import type { ContinuationSummary } from './compaction.ts';
import { createHash } from 'node:crypto';

const count = z.number().int().safe().nonnegative();
const id = z.string().min(1).max(512);
const note = z.string().trim().min(1).max(600);
export const SessionMemoryScopeSchema = z.object({ userId: id, projectId: id.nullable(), sessionId: id }).strict();
export type SessionMemoryScope = z.infer<typeof SessionMemoryScopeSchema>;

const item = z.object({ id: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/), sourceEntryId: id.optional() });
const workingMemoryShape = z.object({
  goal: note,
  constraints: z.array(item.extend({ text: note, status: z.enum(['active', 'superseded']) }).strict()).max(24),
  slots: z.array(item.extend({ label: note, value: note.nullable(), status: z.enum(['unfilled', 'candidate', 'confirmed', 'conflict']) }).strict()
    .refine(slot => slot.status !== 'confirmed' || (slot.value !== null && slot.sourceEntryId !== undefined), 'confirmed slots require a value and sourceEntryId')).max(24),
  openItems: z.array(item.extend({ question: note, status: z.enum(['open', 'resolved']), nextStep: note.optional() }).strict()).max(24),
  decisions: z.array(item.extend({ text: note, status: z.enum(['active', 'superseded']) }).strict()).max(24),
}).strict();
export const WorkingMemoryStateSchema = workingMemoryShape.refine(value => JSON.stringify(value).length <= 12_000, 'memory state exceeds 12000 characters');
export const WorkingMemoryPatchSchema = workingMemoryShape.partial().refine(value => Object.keys(value).length > 0, 'return at least one changed field');
export type WorkingMemoryState = z.infer<typeof WorkingMemoryStateSchema>;
export type WorkingMemoryPatch = z.infer<typeof WorkingMemoryPatchSchema>;

export function workingStateFromSummary(content: ContinuationSummary): WorkingMemoryState {
  const legacyId = (text: string) => 'legacy-' + createHash('sha256').update(text).digest('hex').slice(0, 20);
  return {
    goal: content.userGoal.slice(0, 600),
    constraints: [],
    slots: [],
    openItems: [...new Set([...content.nextSteps, ...content.unfinishedTasks, ...content.sourceGaps])].slice(0, 8)
      .map(question => ({ id: legacyId(question), question: question.slice(0, 240), status: 'open' })),
    decisions: [...new Set(content.completedWork)].slice(0, 8)
      .map(text => ({ id: legacyId(text), text: text.slice(0, 240), status: 'active' })),
  };
}
export const SessionMemoryPolicySchema = z.object({
  initializeTokens: count.min(1).default(12_000), growthTokens: count.min(1).default(4000),
  toolCalls: count.min(1).default(6), maxInputChars: count.min(1024).max(150_000).default(48_000),
  maxRounds: count.min(1).max(64).default(6),
}).strict();
export type SessionMemoryPolicy = z.infer<typeof SessionMemoryPolicySchema>;
export const SessionMemoryContentSchema = ContinuationSummarySchema.refine(value => JSON.stringify(value).length <= 12_000, 'memory content exceeds 12000 characters');
export const SessionMemoryUpdateSchema = z.object({
  expectedRevision: count, lastMessageId: z.string().min(1).max(512), windowTokens: count,
  windowGrowthTokens: count, pendingMessages: z.boolean(), content: SessionMemoryContentSchema,
  state: WorkingMemoryStateSchema.optional(),
}).strict();
export const SessionMemoryStateSchema = SessionMemoryUpdateSchema.omit({ expectedRevision: true }).extend({
  version: z.union([z.literal(1), z.literal(2)]), scope: SessionMemoryScopeSchema.optional(),
  stateMode: z.enum(['structured', 'legacy']).optional(),
  sessionId: id, taskId: z.string().min(1), revision: count.min(1),
  policy: SessionMemoryPolicySchema, messageCount: count.min(1), toolCallCount: count, toolCallsSinceUpdate: count,
  transcript: TranscriptReferenceSchema, updatedAt: z.string().datetime(),
}).strict().refine(value => value.version === 1
  ? value.scope === undefined && value.state === undefined
  : value.scope?.sessionId === value.sessionId && value.state !== undefined && value.stateMode !== undefined, 'invalid checkpoint ownership or version');
export type SessionMemoryState = z.infer<typeof SessionMemoryStateSchema>;
export const SessionMemoryRequestSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('load') }).strict(),
  z.object({ operation: z.literal('commit'), update: SessionMemoryUpdateSchema }).strict(),
]);
export type SessionMemoryRequest = z.infer<typeof SessionMemoryRequestSchema>;
