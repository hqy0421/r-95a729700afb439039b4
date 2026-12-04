import type { Section } from '../model/section.js';

/**
 * 可携带脉络的文档结构。这里以结构类型描述，避免与 session 模块形成运行时环依赖；
 * 与 session.Document 在结构上兼容。
 */
export type LineageDocument = { section: Section; exaggeration: number; lineage?: Lineage };

/**
 * 稿系脉络。每一份发布出去的快照都携带这段元数据，使接手人能够在内容哈希的
 * 基础上重建共同起点与分支，而不依赖文件名或剖面标题。
 */
export type Lineage = {
  /** 本稿内容（不含脉络）的确定性哈希，作为版本身份。 */
  revision: string;
  /** 本稿所接续的父稿哈希；独立起稿时为 null。 */
  parent: string | null;
  /** 分支身份。同一支解释线共用一个 UUID，与剖面标题解耦。 */
  branch: string;
  /**
   * 分支树身份（共同起点）。建根时生成的专用 UUID，沿父链向下传递；
   * 与内容哈希在结构上分开，因此内容恰好相同的两条独立起稿也不会被误连。
   */
  origin: string;
  /** 首次形成本稿的时间，ISO 字符串，仅用于展示。 */
  created: string;
  /** 可选的交接备注，不参与身份计算。 */
  note?: string;
};

/** 登记表里的一条版本记录。 */
export type RevisionEntry = {
  lineage: Lineage;
  title: string;
  snapshot: string;
};

/** 脉络解析中发现的、需要在界面上明确标出的问题。 */
export type LineageWarning = {
  revision: string;
  /** 撞车或矛盾时的对端版本哈希，便于区分同版本的不同节点。 */
  target?: string;
  kind: 'missing-parent' | 'cycle' | 'title-collision' | 'origin-conflict';
  message: string;
};

/** 一次合并的结果。 */
export type MergeOutcome = {
  registry: RevisionRegistry;
  added: RevisionEntry[];
  duplicate: RevisionEntry[];
  warnings: LineageWarning[];
  rejected: string[];
};

export type RevisionRegistry = {
  format: typeof registryFormat;
  entries: RevisionEntry[];
};

export const registryFormat = 'stratasketch/lineage/1';
export const registryLimit = 200;
const idPattern = /^[0-9a-f]{32}$/;
const treePattern = /^[a-zA-Z0-9_-]{8,64}$/;
const branchPattern = /^[a-zA-Z0-9_-]{8,64}$/;
const stampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 递归按键排序的规范化 JSON，保证同内容无论键序如何都得到同一串。数组保持次序。 */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (record(value)) {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/** cyrb128 的 128 位哈希，纯本地确定性计算，输出 32 位十六进制。 */
export function contentHash(value: unknown): string {
  const text = canonical(value);
  let h0 = 0xdeadbeef;
  let h1 = 0x41c6ce57;
  let h2 = 0x3c6ef372;
  let h3 = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h0 = Math.imul(h0 ^ code, 2654435761);
    h1 = Math.imul(h1 ^ code, 1597334677);
    h2 = Math.imul(h2 ^ code, 2246822519);
    h3 = Math.imul(h3 ^ code, 3266489917);
  }
  const mix = (state: number): number => {
    let next = state;
    next = Math.imul(next ^ (next >>> 16), 2246822507);
    next = Math.imul(next ^ (next >>> 13), 3266489909);
    return (next ^= next >>> 16) >>> 0;
  };
  return [mix(h0), mix(h1), mix(h2), mix(h3)].map(part => part.toString(16).padStart(8, '0')).join('');
}

/** 计算一份文档（排除脉络元数据本身）的版本身份。 */
export function revisionId(document: LineageDocument): string {
  return contentHash({ section: document.section, exaggeration: document.exaggeration });
}

function validStamp(value: unknown): value is string {
  return typeof value === 'string' && stampPattern.test(value) && !Number.isNaN(Date.parse(value));
}

/** 校验一段脉络元数据的形状，身份字段的格式错误直接拒绝。 */
export function readLineage(value: unknown): Lineage {
  if (!record(value)) throw new Error('脉络元数据缺失或格式无效。');
  const { revision, parent, branch, origin, created } = value;
  if (typeof revision !== 'string' || !idPattern.test(revision)) throw new Error('版本哈希格式无效。');
  if (!(parent === null || typeof parent === 'string' && idPattern.test(parent))) {
    throw new Error('父稿哈希格式无效。');
  }
  if (typeof branch !== 'string' || !branchPattern.test(branch)) throw new Error('分支编号格式无效。');
  if (typeof origin !== 'string' || !treePattern.test(origin)) throw new Error('共同起点（分支树）编号格式无效。');
  if (!validStamp(created)) throw new Error('脉络时间戳无效。');
  if (value.note !== undefined && (typeof value.note !== 'string' || value.note.length > 450)) {
    throw new Error('脉络备注长度无效。');
  }
  return parent === null
    ? { revision, parent: null, branch, origin, created, ...(value.note !== undefined ? { note: value.note as string } : {}) }
    : { revision, parent, branch, origin, created, ...(value.note !== undefined ? { note: value.note as string } : {}) };
}

/**
 * 为即将发布的文档生成脉络。
 *
 * - 沿当前稿继续（不指定 branch）：保持分支与共同起点，父稿为当前版本；
 * - 内容没有变化（同稿重发）：返回完全相同的脉络，天然去重；
 * - 当前稿有脉络且指定 branch：从共同起点分叉出一条新分支，
 *   保留原分支树编号、换新分支编号、父稿仍指向当前稿——用于两人各续一支；
 * - 当前稿没有脉络，或显式 independent：建立独立起稿，生成专用树 UUID，
 *   与同标题或同内容的其他稿互不相连。
 */
export function continueLineage(
  document: LineageDocument,
  options: { branch?: string; independent?: boolean; note?: string; now?: string } = {},
): Lineage {
  const revision = revisionId(document);
  const stamp = options.now ?? new Date().toISOString();
  const existing = document.lineage;
  if (existing && existing.revision === revision && options.branch === undefined) {
    return existing;
  }
  if (existing && !options.independent && options.branch === undefined) {
    return { revision, parent: existing.revision, branch: existing.branch, origin: existing.origin, created: stamp,
      ...(options.note !== undefined ? { note: options.note } : {}) };
  }
  if (existing && !options.independent && options.branch !== undefined) {
    // 从共同起点分叉：共享 origin 与父指针，但换上独立分支编号。
    const branch = options.branch;
    if (!branchPattern.test(branch)) throw new Error('分支编号格式无效。');
    return { revision, parent: existing.revision, branch, origin: existing.origin, created: stamp,
      ...(options.note !== undefined ? { note: options.note } : {}) };
  }
  const branch = options.branch ?? crypto.randomUUID();
  if (!branchPattern.test(branch)) throw new Error('分支编号格式无效。');
  // 独立起稿：生成专用的树 UUID，与任何内容哈希都不同源，从根上杜绝误连。
  const tree = crypto.randomUUID();
  return { revision, parent: null, branch, origin: tree, created: stamp,
    ...(options.note !== undefined ? { note: options.note } : {}) };
}

/** 从已通过快照校验的发布 JSON 中提取脉络；老式无脉络快照返回 null。 */
export function extractLineage(snapshot: Record<string, unknown>): Lineage | null {
  if (snapshot.lineage === undefined) return null;
  return readLineage(snapshot.lineage);
}

/**
 * 沿父指针找父稿条目：必须同时匹配父版本哈希与分支树（共同起点）ID，并排除自身。
 * 内容恰好相同但属于不同独立起稿的版本，其树 ID 不同，因此绝不会被当成父稿。
 * 自指父（revision === parent）返回 undefined，交由环检测按成环报告。
 */
function resolveParent(entry: RevisionEntry, entries: RevisionEntry[]): RevisionEntry | undefined {
  const { parent, origin } = entry.lineage;
  if (parent === null) return undefined;
  return entries.find(item => item !== entry &&
    item.lineage.revision === parent && item.lineage.origin === origin);
}

/**
 * 图节点键。版本哈希只代表内容；同一份内容可以被两条独立起稿各自使用。
 * 因此节点身份必须再加上共同起点与分支，才能把同内容的独立稿区分成两个节点。
 */
export function nodeKey(entry: RevisionEntry): string {
  return entry.lineage.revision + '|' + entry.lineage.origin + '|' + entry.lineage.branch;
}

function findEntry(node: string, entries: RevisionEntry[]): RevisionEntry | undefined {
  return entries.find(entry => nodeKey(entry) === node);
}

/** 解析登记表 JSON 的形状，并校验每条快照与其声明的版本哈希一致（防篡改）。 */
export function readRegistry(raw: string, verify: (snapshot: string) => LineageDocument): RevisionRegistry {
  const parsed: unknown = JSON.parse(raw);
  if (!record(parsed) || parsed.format !== registryFormat || !Array.isArray(parsed.entries) ||
      parsed.entries.length > registryLimit) {
    throw new Error('稿系登记表的格式或数量无效。');
  }
  const seenSnapshots = new Set<string>();
  const entries = parsed.entries.map((row: unknown): RevisionEntry => {
    if (!record(row) || !record(row.lineage) || typeof row.title !== 'string' || typeof row.snapshot !== 'string') {
      throw new Error('登记表条目缺少标题、快照或脉络。');
    }
    if (seenSnapshots.has(row.snapshot)) throw new Error('登记表内出现完全重复的快照。');
    seenSnapshots.add(row.snapshot);
    const lineage = readLineage(row.lineage);
    const document = verify(row.snapshot);
    if (revisionId(document) !== lineage.revision) throw new Error('快照内容与版本哈希不符，登记表可能被改动。');
    if (document.section.title !== row.title) throw new Error('登记表标题与快照内标题不一致。');
    return { lineage, title: row.title, snapshot: row.snapshot };
  });
  return { format: registryFormat, entries };
}

export function writeRegistry(registry: RevisionRegistry): string {
  return JSON.stringify(registry, null, 2);
}

/** 沿 parent 指针向上的祖先节点链（含自身），成环或缺父稿时停在当前可达处。 */
export function ancestors(node: string, entries: RevisionEntry[]): string[] {
  const start = findEntry(node, entries);
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: RevisionEntry | undefined = start;
  while (current && !seen.has(nodeKey(current))) {
    seen.add(nodeKey(current));
    chain.push(nodeKey(current));
    current = resolveParent(current, entries);
  }
  return chain;
}

/** 两份版本是否在同一条分支树里（可沿父指针到达同一节点）。 */
export function related(a: string, b: string, entries: RevisionEntry[]): boolean {
  const chain = new Set(ancestors(a, entries));
  return ancestors(b, entries).some(node => chain.has(node));
}

/** 共同起点：两稿祖先节点链上最近的交汇节点；分属不同树时返回 null。 */
export function commonOrigin(a: string, b: string, entries: RevisionEntry[]): string | null {
  const chain = ancestors(a, entries);
  const chainSet = new Set(chain);
  return ancestors(b, entries).find(node => chainSet.has(node)) ?? null;
}

function detectCycles(entries: RevisionEntry[]): LineageWarning[] {
  const warnings: LineageWarning[] = [];
  for (const entry of entries) {
    const seen = new Set<string>();
    let current: RevisionEntry | undefined = entry;
    while (current) {
      const key = nodeKey(current);
      if (seen.has(key)) {
        warnings.push({ revision: entry.lineage.revision, kind: 'cycle',
          message: '版本 ' + shortId(entry.lineage.revision) + ' 的父稿链出现回环，脉络无法继续上溯。' });
        break;
      }
      seen.add(key);
      // 自指父：resolveParent 排除自身后走不通，按成环单独报告。
      if (current.lineage.parent !== null && current.lineage.parent === current.lineage.revision &&
          resolveParent(current, entries) === undefined) {
        warnings.push({ revision: entry.lineage.revision, kind: 'cycle',
          message: '版本 ' + shortId(entry.lineage.revision) + ' 把自己声明为父稿，脉络成环。' });
        break;
      }
      current = resolveParent(current, entries);
    }
  }
  return warnings;
}

function shortId(revision: string): string {
  return revision.slice(0, 8);
}

/** 一个条目的父稿解析状态，供界面标记与告警共用同一判定。 */
export type ParentStatus = 'root' | 'missing' | 'conflict' | 'ok';

export function parentStatus(entry: RevisionEntry, entries: RevisionEntry[]): ParentStatus {
  const { revision, parent, origin } = entry.lineage;
  if (parent === null) return 'root';
  if (parent === revision) return 'conflict'; // 自指父，成环
  const father = resolveParent(entry, entries);
  if (father) return father.lineage.origin === origin ? 'ok' : 'conflict';
  // 同树找不到父稿：若存在跨树的同哈希版本，说明错指向了独立起稿，按矛盾而非缺父报告。
  const foreign = entries.find(item => item !== entry && item.lineage.revision === parent);
  return foreign ? 'conflict' : 'missing';
}

/**
 * 对整份登记表做一致性体检：缺父稿、父身份矛盾、共同起点矛盾、同标题撞车。
 * 标题相同但脉络不相通的独立起稿只提示、不连线。
 */
export function registryWarnings(entries: RevisionEntry[]): LineageWarning[] {
  const warnings: LineageWarning[] = [];
  for (const entry of entries) {
    const { revision, parent } = entry.lineage;
    const status = parentStatus(entry, entries);
    if (status === 'root' || (status === 'conflict' && parent === revision)) continue; // 自指父归环检测
    if (status === 'missing') {
      warnings.push({ revision, kind: 'missing-parent',
        message: '版本 ' + shortId(revision) + ' 的父稿 ' + shortId(parent!) + ' 尚未交到，暂挂在缺失位置。' });
    } else if (status === 'conflict') {
      warnings.push({ revision, kind: 'origin-conflict',
        message: '版本 ' + shortId(revision) + ' 与其父稿 ' + shortId(parent!) +
          ' 的共同起点不一致，可能错接到了同号的独立起稿。' });
    }
  }
  const byTitle = new Map<string, RevisionEntry[]>();
  for (const entry of entries) {
    const list = byTitle.get(entry.title) ?? [];
    list.push(entry);
    byTitle.set(entry.title, list);
  }
  for (const [title, list] of byTitle) {
    if (list.length < 2) continue;
    const reported = new Set<string>();
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (related(nodeKey(list[i]), nodeKey(list[j]), entries)) continue;
        const pairKey = [nodeKey(list[i]), nodeKey(list[j])].sort().join('|');
        if (reported.has(pairKey)) continue;
        reported.add(pairKey);
        warnings.push({ revision: list[i].lineage.revision, target: list[j].lineage.revision,
          kind: 'title-collision',
          message: '标题“' + title + '”被不相通的独立起稿使用：' + shortId(list[i].lineage.revision) +
            ' 与 ' + shortId(list[j].lineage.revision) + '，仅标题相同不会连线。' });
      }
    }
  }
  warnings.push(...detectCycles(entries));
  // 撞车类已在上面按节点对去重，直接保留；其余问题按 类型+版本+消息 去重，
  // 避免成环等在多个入口被重复报告，同时不误并同版本不同节点的撞车。
  const seen = new Set<string>();
  return warnings.filter(item => {
    if (item.kind === 'title-collision') return true;
    const key = item.kind + '|' + item.revision + '|' + item.message;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 把若干发布快照并入登记表。
 *
 * - 去重按快照全文判定：同一份发布稿重复交稿只保留一份；
 * - 内容哈希相同但脉络不同（同标题的独立起稿）允许并存，绝不互相覆盖或连线；
 * - 父稿按“版本哈希 + 共同起点”解析，因此父稿晚到也会在并入时自动接回，绝不按标题连线；
 * - 无法通过快照校验或哈希对不上的文件拒绝并入并返回其标签；
 * - 本函数只操作登记表，不触碰调用方正在编辑的草稿。
 */
export function mergeSnapshots(
  registry: RevisionRegistry,
  files: Array<{ label: string; text: string }>,
  verify: (snapshot: string) => LineageDocument,
): MergeOutcome {
  const known = new Set(registry.entries.map(entry => entry.snapshot));
  const entries = [...registry.entries];
  const added: RevisionEntry[] = [];
  const duplicate: RevisionEntry[] = [];
  const rejected: string[] = [];

  for (const file of files) {
    let document: LineageDocument;
    try {
      document = verify(file.text);
    } catch {
      rejected.push(file.label);
      continue;
    }
    const parsed: unknown = JSON.parse(file.text);
    let lineage: Lineage | null = null;
    try {
      lineage = record(parsed) ? extractLineage(parsed) : null;
    } catch (error) {
      rejected.push(file.label + '（' + (error instanceof Error ? error.message : String(error)) + '）');
      continue;
    }
    const revision = revisionId(document);
    if (lineage && lineage.revision !== revision) {
      rejected.push(file.label + '（快照内容与其脉络哈希不符）');
      continue;
    }
    if (!lineage) {
      // 老式无脉络快照：作为独立起稿收编。树 ID 用确定性派生（带前缀，
      // 不会与新建稿的随机树 UUID 撞车），保证重复导入仍按同一份去重。
      lineage = { revision, parent: null, branch: 'legacy-' + revision,
        origin: 'tree-legacy-' + revision, created: new Date(0).toISOString() };
    }
    if (known.has(file.text)) {
      duplicate.push(entries.find(entry => entry.snapshot === file.text)!);
      continue;
    }
    const entry: RevisionEntry = { lineage, title: document.section.title, snapshot: file.text };
    known.add(file.text);
    entries.push(entry);
    added.push(entry);
  }

  if (entries.length > registryLimit) {
    throw new Error('本机稿系登记表最多保留 ' + registryLimit + ' 个版本。');
  }
  const next: RevisionRegistry = { format: registryFormat, entries };
  return { registry: next, added, duplicate, warnings: registryWarnings(next.entries), rejected };
}

/** 两稿对比结果：共同起点，以及从共同起点分别到两稿的分支路径。节点以 nodeKey 表示。 */
export function compareRevisions(a: string, b: string, entries: RevisionEntry[]):
  { fork: string | null; pathA: string[]; pathB: string[]; sameTree: boolean } {
  const chainA = ancestors(a, entries);
  const chainB = ancestors(b, entries);
  const setB = new Set(chainB);
  const fork = chainA.find(node => setB.has(node)) ?? null;
  if (!fork) return { fork: null, pathA: chainA, pathB: chainB, sameTree: false };
  return {
    fork,
    pathA: chainA.slice(0, chainA.indexOf(fork) + 1),
    pathB: chainB.slice(0, chainB.indexOf(fork) + 1),
    sameTree: true,
  };
}
