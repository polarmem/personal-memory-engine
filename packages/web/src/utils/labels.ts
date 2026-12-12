import type { MemoryCategory } from '@pme/shared';
import { tx } from './i18n';

const domains: Record<MemoryCategory, [string, string]> = {
  preference: ['偏好与习惯', 'Preferences'],
  personality_pattern: ['性格与思维', 'Personality'],
  skill_knowledge: ['技能与知识', 'Skills & knowledge'],
  long_term_goal: ['长期目标', 'Goals'],
  project: ['项目', 'Projects'],
  relationship: ['人际关系', 'Relationships'],
  life_experience: ['人生经历', 'Experiences'],
  explicit_fact: ['明确事实', 'Facts'],
};
export const categories = Object.keys(domains) as MemoryCategory[];
export function category(value: MemoryCategory) {
  return domains[value] ? tx(...domains[value]) : value;
}
const states: Record<string, [string, string]> = {
  objective_fact: ['客观事实','Fact'], user_statement: ['本人陈述','Statement'], model_inference: ['模型推断','Inference'],
  active: ['生效中', 'Active'], superseded: ['已替代', 'Superseded'], outdated: ['已过时','Outdated'],
  pending_confirmation: ['待确认','Pending'], confirmed: ['已确认','Confirmed'], unreviewed: ['未审核','Unreviewed'],
  rejected: ['已拒绝','Rejected'], deleted: ['已删除','Deleted'],
};
export function statusLabel(key: string) {
  const pair = Object.hasOwn(states, key) ? states[key] : null;
  return pair ? tx(...pair) : key;
}
