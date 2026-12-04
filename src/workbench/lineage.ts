import type { Document } from '../editor/session.js';
import { compareRevisions, commonOrigin, nodeKey, parentStatus, registryWarnings, revisionId } from '../editor/lineage.js';
import type { LineageWarning, RevisionEntry, RevisionRegistry } from '../editor/lineage.js';
import { localRegistry, mergeIntoRegistry, persistRegistry, registerSnapshot, registryLimit } from './lineage-store.js';
import { readSnapshot, writeSvg } from '../release/package.js';
import { writeRegistry } from '../editor/lineage.js';
import { artwork, projection, width } from '../scene/profile.js';
import { button, choose, download, facts, guarded, input, labelled, message, node, panel, row, table } from './widgets.js';

function short(revision: string): string {
  return revision.slice(0, 8);
}

function stamp(lineage: RevisionEntry['lineage']): string {
  return lineage.created.replace('T', ' ').replace('Z', ' UTC');
}

/** 按共同起点分组、父稿在前的浅层级排序，便于直观看出分支结构。 */
function treeOrder(entries: RevisionEntry[]): RevisionEntry[] {
  return [...entries].sort((a, b) => {
    if (a.lineage.origin !== b.lineage.origin) return a.lineage.origin.localeCompare(b.lineage.origin);
    if (a.lineage.branch !== b.lineage.branch) return a.lineage.branch.localeCompare(b.lineage.branch);
    return a.lineage.created.localeCompare(b.lineage.created);
  });
}

export function lineageView(open: (document: Document) => void): HTMLElement {
  const status = message();
  let registry: RevisionRegistry;
  try {
    registry = localRegistry();
  } catch (error) {
    registry = { format: 'stratasketch/lineage/1', entries: [] };
    status.textContent = '本机稿系登记表无法读取：' + (error instanceof Error ? error.message : String(error));
  }
  const snapshots = input('', 'file');
  snapshots.accept = '.json,application/json';
  snapshots.multiple = true;
  const registryFile = input('', 'file');
  registryFile.accept = '.json,application/json';
  const listing = node('div');
  const warningArea = node('div');
  const treeArea = node('div');
  const detail = node('div');
  const compareArea = node('div');
  const pickA = choose([]);
  const pickB = choose([]);
  let sequence = 0;

  function warnings(): LineageWarning[] {
    return registryWarnings(registry.entries);
  }

  function optionLabel(entry: RevisionEntry): string {
    return entry.title + ' · ' + short(entry.lineage.revision) + ' · ' + short(entry.lineage.branch);
  }

  function refreshPicks(): void {
    const entries = treeOrder(registry.entries);
    const options: Array<[string, string]> = entries.map(entry => [nodeKey(entry), optionLabel(entry)]);
    const previousA = pickA.value;
    const previousB = pickB.value;
    pickA.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    pickB.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    if (options.some(([value]) => value === previousA)) pickA.value = previousA;
    if (options.some(([value]) => value === previousB)) pickB.value = previousB;
  }

  function renderWarnings(): void {
    const list = warnings();
    if (!list.length) {
      warningArea.replaceChildren(node('p', '脉络完整：所有父稿均已交到，未发现矛盾或仅标题相同的撞车稿。', 'muted'));
      return;
    }
    const badge: Record<LineageWarning['kind'], string> = {
      'missing-parent': '父稿缺失',
      cycle: '脉络成环',
      'title-collision': '同标题独立稿',
      'origin-conflict': '起点矛盾',
    };
    warningArea.replaceChildren(node('p', '发现 ' + list.length + ' 处需要人工确认的脉络问题：', 'muted'),
      table(['版本', '问题', '说明'], list.map(item => [short(item.revision), badge[item.kind], item.message])));
  }

  function renderTree(): void {
    const groups = new Map<string, RevisionEntry[]>();
    for (const entry of treeOrder(registry.entries)) {
      const list = groups.get(entry.lineage.origin) ?? [];
      list.push(entry);
      groups.set(entry.lineage.origin, list);
    }
    const blocks: HTMLElement[] = [];
    for (const [origin, list] of groups) {
      const branches = new Map<string, RevisionEntry[]>();
      for (const entry of list) {
        const chain = branches.get(entry.lineage.branch) ?? [];
        chain.push(entry);
        branches.set(entry.lineage.branch, chain);
      }
      const lines: string[] = [];
      lines.push('共同起点 ' + short(origin));
      for (const [branch, chain] of branches) {
        lines.push('  └ 分支 ' + short(branch));
        for (const entry of chain) {
          const status = parentStatus(entry, registry.entries);
          const glyph = status === 'missing' ? '◌ ' : status === 'conflict' ? '⚠ ' : '● ';
          lines.push('      ' + glyph + short(entry.lineage.revision) + '  ' + entry.title +
            (entry.lineage.parent ? '  ← 父 ' + short(entry.lineage.parent) : '  （独立起稿）'));
        }
      }
      const pre = node('pre', lines.join('\n'), 'lineage-tree');
      blocks.push(pre);
    }
    treeArea.replaceChildren(node('h4', '分支树（● 脉络完整，◌ 父稿暂缺，⚠ 父稿矛盾或成环）'),
      ...(blocks.length ? blocks : [node('p', '还没有登记任何版本。', 'muted')]));
  }

  function renderTable(): void {
    const statusText: Record<string, string> = {
      root: '独立起稿', missing: '父稿缺失', conflict: '父稿矛盾', ok: '完整',
    };
    const rows = treeOrder(registry.entries).map(entry => {
      return [
        entry.title,
        short(entry.lineage.revision),
        short(entry.lineage.branch),
        entry.lineage.parent ? short(entry.lineage.parent) : '—',
        stamp(entry.lineage),
        statusText[parentStatus(entry, registry.entries)],
        row(button('打开', () => show(entry)), button('载入编辑区', guarded(status, () => {
          open(readSnapshot(entry.snapshot));
          status.textContent = '版本 ' + short(entry.lineage.revision) + ' 已在主编辑区打开，可用撤销回到原草稿。';
        }))),
      ];
    });
    listing.replaceChildren(node('p', '已登记 ' + registry.entries.length + ' / ' + registryLimit + ' 个版本。同标题版本按各自版本号分别列出、分别打开。', 'muted'),
      table(['剖面标题', '版本', '分支', '父稿', '成稿时间', '脉络状态', '操作'], rows));
  }

  function figure(entry: RevisionEntry): HTMLElement {
    const document = readSnapshot(entry.snapshot);
    const box = node('div', '', 'lineage-figure');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const { height } = projection(document.section, document.exaggeration);
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', entry.title);
    svg.innerHTML = artwork(document.section, document.exaggeration);
    box.append(svg);
    return box;
  }

  function show(entry: RevisionEntry): void {
    const document = readSnapshot(entry.snapshot);
    detail.replaceChildren(node('h4', entry.title), facts([
      ['版本哈希', entry.lineage.revision],
      ['分支编号', entry.lineage.branch],
      ['分支树编号（共同起点）', entry.lineage.origin],
      ['父稿版本', entry.lineage.parent ?? '独立起稿，无父稿'],
      ['成稿时间', stamp(entry.lineage)],
      ['本稿内容哈希', revisionId(document)],
    ]), figure(entry), row(
      button('下载此版本快照', () => download('section-' + short(entry.lineage.revision) + '.json',
        entry.snapshot, 'application/json')),
      button('下载此版本 SVG', () => download('section-' + short(entry.lineage.revision) + '.svg',
        writeSvg(document), 'image/svg+xml'))));
  }

  function renderCompare(): void {
    if (!pickA.options.length || !pickB.options.length) {
      compareArea.replaceChildren(node('p', '登记两个或更多版本后可查询共同起点与各自分支。', 'muted'));
      return;
    }
    const a = pickA.value;
    const b = pickB.value;
    const entryA = registry.entries.find(item => nodeKey(item) === a);
    const entryB = registry.entries.find(item => nodeKey(item) === b);
    if (!entryA || !entryB) return;
    const result = compareRevisions(a, b, registry.entries);
    const labelOf = (key: string): string => {
      const entry = registry.entries.find(item => nodeKey(item) === key);
      return entry ? short(entry.lineage.revision) : short(key);
    };
    const path = (nodes: string[]): string => nodes.map(labelOf).join(' → ');
    if (!result.sameTree) {
      const originNote = '两份稿不在同一分支树：各自的共同起点分别是 ' + short(entryA.lineage.origin) +
        ' 与 ' + short(entryB.lineage.origin) + '。即使标题相同也不会连线。';
      compareArea.replaceChildren(facts([
        ['版本 A', optionLabel(entryA)], ['版本 B', optionLabel(entryB)], ['共同起点', '无（独立起稿）'],
        ['A 的脉络', path(result.pathA)], ['B 的脉络', path(result.pathB)],
      ]), node('p', originNote, 'muted'));
      return;
    }
    const fork = commonOrigin(a, b, registry.entries);
    const forkEntry = fork ? registry.entries.find(item => nodeKey(item) === fork) : undefined;
    compareArea.replaceChildren(facts([
      ['版本 A', optionLabel(entryA)], ['版本 B', optionLabel(entryB)],
      ['共同起点 / 分叉点', (forkEntry ? forkEntry.title + ' · ' : '') + (forkEntry ? short(forkEntry.lineage.revision) : '—')],
      ['A 到共同起点', path(result.pathA)],
      ['B 到共同起点', path(result.pathB)],
      ['分支关系', entryA.lineage.branch === entryB.lineage.branch ? '同一分支的先后稿' : '共同起点后的不同分支'],
    ]));
  }

  function render(): void {
    refreshPicks();
    renderWarnings();
    renderTree();
    renderTable();
    renderCompare();
  }

  snapshots.addEventListener('change', guarded(status, async () => {
    const active = ++sequence;
    const files = Array.from(snapshots.files ?? []);
    if (!files.length) return;
    if (files.length > 100) throw new Error('一次最多并入 100 份交稿。');
    const payload = [];
    for (const file of files) {
      if (file.size > 10 * 1024 * 1024) throw new Error('交稿文件不能超过 10 MiB：' + file.name);
      payload.push({ label: file.name, text: await file.text() });
    }
    if (active !== sequence) return;
    let outcome;
    try {
      outcome = mergeIntoRegistry(registry, payload);
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : String(error);
      snapshots.value = '';
      return;
    }
    registry = outcome.registry;
    try {
      persistRegistry(registry);
    } catch {
      status.textContent = '浏览器存储不可用，本次脉络仅在当前页面有效；请下载登记表 JSON 留底。';
    }
    snapshots.value = '';
    render();
    status.textContent = '并入 ' + outcome.added.length + ' 份新稿，重复发布跳过 ' + outcome.duplicate.length +
      ' 份，拒绝 ' + outcome.rejected.length + ' 份，脉络提示 ' + outcome.warnings.length + ' 条。主编辑区的草稿未受影响。' +
      (outcome.rejected.length ? ' 被拒文件：' + outcome.rejected.join('、') : '');
  }));

  registryFile.addEventListener('change', guarded(status, async () => {
    const file = registryFile.files?.[0];
    registryFile.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) throw new Error('登记表文件不能超过 10 MiB。');
    const incoming = JSON.parse(await file.text());
    const merged = mergeIntoRegistry(registry,
      (incoming.entries as RevisionEntry[]).map(entry => ({ label: entry.title, text: entry.snapshot })));
    registry = merged.registry;
    persistRegistry(registry);
    render();
    status.textContent = '登记表并入完成：新增 ' + merged.added.length + ' 份，重复 ' + merged.duplicate.length + ' 份。';
  }));

  pickA.addEventListener('change', renderCompare);
  pickB.addEventListener('change', renderCompare);

  /** 发布区在下载快照后派发事件，登记表实时收录刚发布的版本。 */
  window.addEventListener('stratasketch:publish', event => {
    const detail = (event as CustomEvent<{ snapshot: string }>).detail;
    if (!detail?.snapshot) return;
    try {
      const outcome = registerSnapshot(registry, detail.snapshot);
      registry = outcome.registry;
      render();
    } catch (error) {
      status.textContent = '发布稿未能登记进稿系：' + (error instanceof Error ? error.message : String(error));
    }
  });

  render();
  return panel('稿系脉络',
    row(labelled('并入交稿快照（可多份混选）', snapshots),
      labelled('并入登记表 JSON', registryFile),
      button('下载登记表 JSON', () =>
        download('stratasketch-lineage.json', writeRegistry(registry), 'application/json'))),
    warningArea, treeArea, listing,
    panel('共同起点查询', row(labelled('版本 A', pickA), labelled('版本 B', pickB)), compareArea),
    detail, status);
}
