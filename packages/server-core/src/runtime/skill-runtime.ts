import type { SkillMetadata } from '@cwatch/core/types';
import { SkillBodyReceipt, loadSkillTool, readSkillBodyMessage, requestsSkill, skillVisibilityKey } from '@cwatch/shared/skills/context';
import type { SkillDocument } from '@cwatch/shared/skills/storage';

/** Selection and version are frozen per run. Visibility is measured on the actual model request. */
export class SkillRuntime {
  private readonly documents: SkillDocument[];
  private readonly loaded = new Map<string, NonNullable<SkillMetadata['loadedRef']>>();
  private active: Set<string>;
  private required: Set<string>;
  private visible = new Set<string>();
  stage?: () => string;

  constructor(documents: readonly SkillDocument[], required: readonly string[], instruction: string, private readonly hasTranscript: boolean) {
    this.documents = structuredClone([...documents]);
    this.active = new Set(documents.map(skill => skill.name));
    const unselected = required.find(name => !this.active.has(name));
    if (unselected) throw Error('skill_not_selected:' + unselected);
    this.required = new Set([...required, ...documents.filter(skill => requestsSkill(instruction, skill.name)).map(skill => skill.name)]);
  }

  private available(name: string): boolean {
    return this.active.has(name) && (!this.stage || name !== 'competitor-review' || this.stage() === 'review');
  }

  private bodyVisible(name: string): boolean {
    const ref = this.loaded.get(name);
    const document = this.documents.find(skill => skill.name === name);
    return Boolean(ref && document && this.visible.has(skillVisibilityKey(ref.toolCallId, name, document.hash)));
  }

  metadata(): SkillMetadata[] {
    return this.documents.filter(skill => this.available(skill.name)).map(skill => ({
      name: skill.name, description: skill.description.slice(0, 240), version: skill.hash,
      phase: this.stage?.() ?? 'task',
      required: this.required.has(skill.name), loadedRef: this.loaded.get(skill.name),
    }));
  }

  visibleLoads(): string[] { return [...this.visible]; }

  requiresReviewSkill(): boolean {
    const name = 'competitor-review';
    return Boolean(this.stage && this.available(name) && this.required.has(name));
  }

  requireReviewSkill(): void {
    const name = 'competitor-review';
    if (this.requiresReviewSkill() && !this.bodyVisible(name)) {
      throw Error('skill_load_required: call session__load_skill for competitor-review before review');
    }
  }

  requireTaskSkills(): void {
    const missing = [...this.required].find(name => this.available(name) && !this.bodyVisible(name));
    if (missing) throw Error('skill_load_required: call session__load_skill for ' + missing + ' before finishing');
  }

  load(name: string) {
    const skill = this.documents.find(document => document.name === name);
    if (!skill) throw Error('skill_not_selected:' + name);
    if (!this.available(name)) throw Error('skill_not_available:' + name);
    if (this.bodyVisible(name)) return { kind: 'skill_already_loaded', name, version: skill.hash, loadedRef: this.loaded.get(name) };
    return { kind: 'skill_body', name, version: skill.hash, body: skill.body, resources: skill.resources };
  }

  onTranscript(entry: Record<string, unknown>): void {
    if (!this.documents.length) return;
    const data = entry.data as { visibleSkillLoads?: string[] } | undefined;
    if (entry.type === 'custom' && entry.customType === 'cwatch.model_request') {
      this.visible = new Set(data?.visibleSkillLoads ?? []);
    }
    if (entry.type !== 'message' || typeof entry.id !== 'string') return;
    const body = readSkillBodyMessage(entry.message);
    if (body) this.recordBody(body, { entryId: entry.id, toolCallId: body.toolCallId });
  }

  onObservation(tool: string, result: unknown, observation: number): void {
    if (this.hasTranscript || tool !== loadSkillTool) return;
    const id = 'observation:' + observation;
    const receipt = this.recordBody(result, { entryId: id, toolCallId: id });
    if (receipt) this.visible.add(skillVisibilityKey(id, receipt.name, receipt.version));
  }

  private recordBody(value: unknown, ref: NonNullable<SkillMetadata['loadedRef']>) {
    const parsed = SkillBodyReceipt.safeParse(value);
    if (!parsed.success || !this.documents.some(skill => skill.name === parsed.data.name && skill.hash === parsed.data.version)) return undefined;
    this.loaded.set(parsed.data.name, ref);
    return parsed.data;
  }

  finishTask(): void { this.active.clear(); }

  nextTask(message: string): void {
    const requested = this.documents.filter(skill => requestsSkill(message, skill.name)).map(skill => skill.name);
    this.active = new Set(requested);
    this.required = new Set(requested);
  }
}
