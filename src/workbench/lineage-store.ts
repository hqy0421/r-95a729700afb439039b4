import { mergeSnapshots, readRegistry, registryFormat, registryLimit, writeRegistry } from '../editor/lineage.js';
import type { Lineage, MergeOutcome, RevisionEntry, RevisionRegistry } from '../editor/lineage.js';
import { readSnapshot } from '../release/package.js';
import type { Document } from '../editor/session.js';

const storageKey = 'stratasketch/lineage-registry/1';
const branchKey = 'stratasketch/lineage-branch/1';

export function emptyRegistry(): RevisionRegistry {
  return { format: registryFormat, entries: [] };
}

/** 从浏览器读取登记表；存储损坏时抛出，由调用方向用户说明，绝不动正在编辑的草稿。 */
export function localRegistry(): RevisionRegistry {
  const raw = localStorage.getItem(storageKey);
  return raw ? readRegistry(raw, readSnapshot) : emptyRegistry();
}

export function persistRegistry(registry: RevisionRegistry): void {
  localStorage.setItem(storageKey, writeRegistry(registry));
}

export function mergeIntoRegistry(
  registry: RevisionRegistry,
  files: Array<{ label: string; text: string }>,
): MergeOutcome {
  return mergeSnapshots(registry, files, (text): Document & { lineage?: Lineage } => readSnapshot(text));
}

/** 发布时把当前稿登记进本机稿系；失败不阻断下载，由界面另行提示。 */
export function registerSnapshot(registry: RevisionRegistry, snapshot: string): MergeOutcome {
  const outcome = mergeIntoRegistry(registry, [{ label: '当前发布稿', text: snapshot }]);
  persistRegistry(outcome.registry);
  return outcome;
}

export function rememberBranch(branch: string): void {
  localStorage.setItem(branchKey, branch);
}

export function recalledBranch(): string {
  return localStorage.getItem(branchKey) ?? '';
}

export function findEntry(registry: RevisionRegistry, revision: string): RevisionEntry | undefined {
  return registry.entries.find(entry => entry.lineage.revision === revision);
}

export { registryLimit };
