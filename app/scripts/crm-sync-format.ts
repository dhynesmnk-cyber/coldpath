import type { SyncPlan } from '../src/lib/gates/crm-sync.js';

/** The preview as lines of text, shared by the CLI and the local run. */
export function formatPlan(plan: SyncPlan): string[] {
  const lines: string[] = [];
  if (plan.rows.length === 0) lines.push('No changes. HubSpot already matches every agreed field on every eligible company.');
  for (const r of plan.rows) {
    const note = r.kind === 'conflict' ? `CONFLICT, held unless you pass --override ${r.key}` : r.kind;
    lines.push(`  ${r.name} [${r.crmId}]  ${r.property}: "${r.from}" -> "${r.to}"  (${note})`);
  }
  if (plan.skipped.length > 0) lines.push('', 'Skipped:');
  for (const s of plan.skipped) lines.push(`  ${s.name}: ${s.detail}`);
  lines.push('', `plan ${plan.planHash}`);
  return lines;
}
