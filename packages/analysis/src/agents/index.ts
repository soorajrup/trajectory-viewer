/**
 * Registry of agent profiles.
 *
 * A profile holds an agent's tool table and its named status rules. Exit
 * status and tool-result error flags for ATIF v1.x come only from these rules;
 * an agent without a profile, or with a profile whose `rules` list is empty,
 * has none read.
 */

import { claudeCode } from './claude-code';
import { codex } from './codex';
import { generic, genericTool } from './generic';
import { terminus2 } from './terminus-2';
import type { AgentProfile, StatusRule, ToolClass } from './types';

export type { AgentProfile, StatusInput, StatusReading, StatusRule, ToolClass } from './types';

const PROFILES: readonly AgentProfile[] = [codex, claudeCode, terminus2];

export function normalizeAgentName(name: string): string {
  return name.trim().toLowerCase().replace(/[_\s]+/g, '-');
}

/** The profile for an agent name, or the generic fallback (which has no status rule). */
export function profileForAgent(...names: (string | undefined)[]): AgentProfile {
  for (const name of names) {
    if (!name) continue;
    const key = normalizeAgentName(name);
    const found = PROFILES.find((profile) => profile.agentNames.includes(key));
    if (found) return found;
  }
  return generic;
}

/** What a tool call is, by the agent's own tool table first and the generic names second. */
export function classifyTool(profile: AgentProfile, name: string, args: unknown): ToolClass {
  const own = Object.prototype.hasOwnProperty.call(profile.tools, name) ? profile.tools[name] : undefined;
  return (own ?? genericTool(name))(args);
}

/** Every status rule the library knows, by agent. For showing which rule a trial's failure data came from. */
export function listStatusRules(): { agent: string; agentNames: readonly string[]; rules: readonly StatusRule[] }[] {
  return PROFILES.map((profile) => ({ agent: profile.id, agentNames: profile.agentNames, rules: profile.rules }));
}

export function statusRuleLabel(ruleId: string): string {
  for (const profile of PROFILES) {
    const rule = profile.rules.find((r) => r.id === ruleId);
    if (rule) return rule.label;
  }
  return `rule: ${ruleId}`;
}
