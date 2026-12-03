import type { SkillMetadata } from '@cwatch/core/types';
import { z } from 'zod';

export const loadSkillTool = 'session__load_skill';
export const SkillBodyReceipt = z.object({
  kind: z.literal('skill_body'), name: z.string(), version: z.string(), body: z.string().min(1),
});

export const skillVisibilityKey = (toolCallId: string, name: string, version: string): string => JSON.stringify([toolCallId, name, version]);

/** Only native results from the load tool count. A placeholder does not contain a skill body. */
export function readSkillBodyMessage(message: unknown) {
  if (!message || typeof message !== 'object') return undefined;
  const { role, toolName, toolCallId, content } = message as Record<string, unknown>;
  if (role !== 'toolResult' || toolName !== loadSkillTool || typeof toolCallId !== 'string' || !Array.isArray(content)) return undefined;
  const text = content[0];
  if (text?.type !== 'text' || typeof text.text !== 'string') return undefined;
  try {
    const result = SkillBodyReceipt.safeParse(JSON.parse(text.text));
    if (result.success) return { ...result.data, toolCallId };
  } catch { /* Archived views are usually plain text. */ }
  return undefined;
}

export function visibleSkillLoads(messages: readonly unknown[]): string[] {
  return messages.flatMap(message => {
    const body = readSkillBodyMessage(message);
    return body ? [skillVisibilityKey(body.toolCallId, body.name, body.version)] : [];
  });
}

export function skillMetadataMessage(skills: readonly SkillMetadata[], visible: readonly string[]): string | undefined {
  if (!skills.length) return undefined;
  const catalog = skills.map(({ loadedRef, ...skill }) => ({
    ...skill,
    status: loadedRef && visible.includes(skillVisibilityKey(loadedRef.toolCallId, skill.name, skill.version)) ? 'loaded' : 'available',
    ...(loadedRef ? { loadedRef } : {}),
  }));
  return [
    '<system-reminder>',
    'SKILL_META (host data). Use session__load_skill with the exact name when a listed skill is needed. Load required skills before the applicable action or answer. Reuse a loaded body from History. Read its declared reference files with session__read_skill_resource.',
    JSON.stringify(catalog),
    '</system-reminder>',
  ].join('\n');
}

/** Recognize an explicit request using an installed name, without treating incidental mentions as selection. */
export function requestsSkill(message: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const request = new RegExp('(?:\\b(?:use|load|activate)\\s+(?:the\\s+)?|(?:使用|加载|调用|启用|用)\\s*|^\\s*/)[`"“]?' +
    escaped + '(?![a-z0-9_-])', 'giu');
  return [...message.matchAll(request)].some(match =>
    !/(?:不要|别|禁止|无需|不用|不|\b(?:don't|do not|never|no need to))\s*$/iu.test(message.slice(0, match.index)));
}
