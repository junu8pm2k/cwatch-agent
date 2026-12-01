import { hash, now } from '@cwatch/core/types';
import { SessionMemoryRequestSchema, SessionMemoryStateSchema, workingStateFromSummary, type SessionMemoryPolicy, type SessionMemoryRequest, type SessionMemoryScope, type SessionMemoryState } from '@cwatch/core/types/session-memory';
import { FileStore } from './storage.ts';
import { Redactor } from './trace.ts';
import { SessionTranscript } from './transcript.ts';

/** A separate host-owned checkpoint, never a replacement for the append-only transcript. */
export class SessionMemoryStore {
  readonly key: string;
  private expectedHash?: string;
  constructor(private store: FileStore, private transcript: SessionTranscript, private taskId: string, private policy: SessionMemoryPolicy, private redactor: Redactor) {
    this.key = 'session-memory/' + transcript.sessionId + '.json';
  }
  load(scope: Readonly<SessionMemoryScope> = this.transcript.scope): SessionMemoryState | null {
    this.transcript.assertScope(scope);
    const saved = this.store.read<{ memory: unknown; contentHash: string } | null>(this.key, null);
    if (!saved) { if (this.expectedHash) throw new Error('session_memory_missing'); return null; }
    const memory = SessionMemoryStateSchema.parse(saved.memory), digest = hash(memory);
    if (memory.sessionId !== this.transcript.sessionId || memory.taskId !== this.taskId || digest !== saved.contentHash || this.expectedHash && digest !== this.expectedHash || hash(memory.policy) !== hash(this.policy)) throw new Error('session_memory_snapshot_mismatch');
    // A legacy file cannot establish ownership. Its original transcript remains available to its host.
    if (memory.version !== 2 || hash(memory.scope) !== hash(this.transcript.scope)) throw new Error('session_memory_scope_mismatch');
    const checkpoint = this.transcript.messageCheckpoint(memory.lastMessageId);
    if (checkpoint.messageCount !== memory.messageCount || checkpoint.toolCallCount !== memory.toolCallCount) throw new Error('session_memory_cursor_mismatch');
    this.expectedHash = digest;
    return memory;
  }
  handle(raw: SessionMemoryRequest): SessionMemoryState | null {
    const request = SessionMemoryRequestSchema.parse(raw), previous = this.load();
    if (request.operation === 'load') return previous;
    const update = request.update;
    if (update.expectedRevision !== (previous?.revision ?? 0)) throw new Error('session_memory_revision_conflict');
    const checkpoint = this.transcript.messageCheckpoint(update.lastMessageId);
    if (checkpoint.messageCount <= (previous?.messageCount ?? 0)) throw new Error('session_memory_cursor_not_advanced');
    const { expectedRevision, ...content } = update;
    const state = content.state ?? workingStateFromSummary(content.content);
    for (const item of [...state.constraints, ...state.slots, ...state.openItems, ...state.decisions]) {
      if (item.sourceEntryId) this.transcript.assertMessageReference(item.sourceEntryId, update.lastMessageId);
    }
    const memory = SessionMemoryStateSchema.parse(this.redactor.clean({ ...content, state, stateMode: content.state ? 'structured' : 'legacy', version: 2, scope: this.transcript.scope,
      sessionId: this.transcript.sessionId, taskId: this.taskId, revision: update.expectedRevision + 1, policy: this.policy,
      ...checkpoint, toolCallsSinceUpdate: checkpoint.toolCallCount - (previous?.toolCallCount ?? 0), transcript: this.transcript.reference(), updatedAt: now() }));
    const contentHash = hash(memory);
    this.store.write(this.key, { memory, contentHash });
    const saved = this.store.read<{ memory: unknown; contentHash: string }>(this.key, null!);
    if (!saved || saved.contentHash !== contentHash || hash(saved.memory) !== contentHash) throw new Error('session_memory_writeback_mismatch');
    this.expectedHash = contentHash;
    return memory;
  }
}
