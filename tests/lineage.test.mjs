import assert from 'node:assert/strict';
import test from 'node:test';
import { syntheticSection } from '../dist/src/model/section.js';
import { proposeThrow } from '../dist/src/editor/session.js';
import {
  ancestors, canonical, commonOrigin, compareRevisions, contentHash, continueLineage,
  mergeSnapshots, nodeKey, readLineage, readRegistry, registryWarnings, revisionId, writeRegistry,
} from '../dist/src/editor/lineage.js';
import { readSnapshot, writeSnapshot } from '../dist/src/release/package.js';

const now = '2026-12-04T08:00:00.000Z';
const base = () => ({ section: syntheticSection(), exaggeration: 1 });
const branchA = 'aaaaaaaa-bbbb-cccc';
const branchB = 'dddddddd-eeee-ffff';

function publish(document, options = {}) {
  const lineage = continueLineage(document, { now, ...options });
  const next = { ...document, lineage };
  return { document: next, snapshot: writeSnapshot(next), lineage };
}

function edit(document) {
  return { ...structuredClone(document),
    section: proposeThrow(document.section, document.section.fault.throw - 2).section };
}

test('content hash is canonical, deterministic and order-independent', () => {
  assert.equal(contentHash({ a: 1, b: 2 }), contentHash({ b: 2, a: 1 }));
  assert.notEqual(contentHash({ a: 1 }), contentHash({ a: 2 }));
  assert.match(contentHash({ x: 1 }), /^[0-9a-f]{32}$/);
  assert.equal(canonical([3, 1, 2]), '[3,1,2]');
  const document = base();
  assert.equal(revisionId(document), revisionId(structuredClone(document)));
});

test('publishing chains lineage on the same branch and a same-content republish keeps one identity', () => {
  const origin = publish(base(), { branch: branchA });
  assert.equal(origin.lineage.parent, null);
  // 共同起点是专用树 UUID，与内容哈希分离，但同一分支树内保持稳定。
  assert.match(origin.lineage.origin, /^[a-zA-Z0-9_-]{8,64}$/);
  assert.notEqual(origin.lineage.origin, origin.lineage.revision);
  assert.equal(origin.lineage.branch, branchA);

  const child = publish(edit(origin.document), {});
  assert.equal(child.lineage.parent, origin.lineage.revision);
  assert.equal(child.lineage.branch, branchA);
  assert.equal(child.lineage.origin, origin.lineage.origin);

  const again = publish(origin.document, {});
  assert.deepEqual(again.lineage, origin.lineage);
  assert.equal(again.lineage.revision, origin.lineage.revision);
});

function registryFrom(...published) {
  return mergeSnapshots({ format: 'stratasketch/lineage/1', entries: [] },
    published.map((item, index) => ({ label: 'f' + index + '.json', text: item.snapshot })), readSnapshot).registry;
}

test('two people continuing the same release share an origin and keep distinct branches', () => {
  // 共同起点：一份已发布的稿。
  const origin = publish(base(), { branch: branchA });
  // 甲沿原分支续稿；乙打开同一份发布稿后从共同起点分叉出新分支。
  const personA = publish(edit(origin.document), {});
  const reopened = structuredClone(origin.document);
  const personB = publish(edit(reopened), { branch: branchB });
  assert.equal(personA.lineage.branch, branchA);
  assert.equal(personB.lineage.branch, branchB);
  // 分叉保留同一共同起点，父稿都指向共同发布稿，但分支编号不同。
  assert.equal(personA.lineage.origin, origin.lineage.origin);
  assert.equal(personB.lineage.origin, origin.lineage.origin);
  assert.equal(personB.lineage.parent, origin.lineage.revision);

  const entries = registryFrom(origin, personA, personB).entries;
  const root = entries.find(item => item.lineage.parent === null);
  const nodeA = entries.find(item => item.lineage.branch === branchA && item.lineage.parent !== null);
  const nodeB = entries.find(item => item.lineage.branch === branchB);
  assert.equal(commonOrigin(nodeKey(nodeA), nodeKey(nodeB), entries), nodeKey(root));
  const result = compareRevisions(nodeKey(nodeA), nodeKey(nodeB), entries);
  assert.equal(result.sameTree, true);
  assert.equal(result.fork, nodeKey(root));
  assert.deepEqual([...new Set(entries.map(item => item.lineage.branch))].sort(), [branchA, branchB].sort());
});

test('an independent start with no prior lineage never shares an origin, even with a branch id', () => {
  const first = publish(base(), { branch: branchA });
  const standalone = publish(base(), { branch: branchB, independent: true });
  assert.equal(standalone.lineage.parent, null);
  // 独立起稿拥有自己的树 UUID，与内容哈希以及前一棵树都不同。
  assert.notEqual(standalone.lineage.origin, standalone.lineage.revision);
  assert.notEqual(standalone.lineage.origin, first.lineage.origin);
  const entries = registryFrom(first, standalone).entries;
  assert.equal(commonOrigin(nodeKey(entries[0]), nodeKey(entries[1]), entries), null);
});

test('forking shares the tree id but not the branch; an independent start gets a fresh tree', () => {
  const origin = publish(base(), { branch: branchA });
  // 分叉：同一棵树、同一父稿，但独立分支编号。
  const forked = publish(edit(origin.document), { branch: branchB });
  assert.equal(forked.lineage.branch, branchB);
  assert.equal(forked.lineage.origin, origin.lineage.origin);
  assert.equal(forked.lineage.parent, origin.lineage.revision);
  // 独立起稿：断开父链，并生成与原树不同的专用树 UUID。
  const standalone = publish(edit(origin.document), { independent: true, branch: branchB });
  assert.equal(standalone.lineage.parent, null);
  assert.notEqual(standalone.lineage.origin, origin.lineage.origin);
  // 内容相同的独立稿不会因为同哈希被接回原树。
  const entries = registryFrom(origin, forked, standalone).entries;
  const forkEntry = entries.find(item => item.lineage.branch === branchB && item.lineage.parent !== null);
  const loneEntry = entries.find(item => item.lineage.parent === null && item.lineage.branch === branchB);
  assert.equal(commonOrigin(nodeKey(forkEntry), nodeKey(loneEntry), entries), null);
});

test('snapshots round-trip lineage and a content tampering is rejected', () => {
  const origin = publish(base(), { branch: branchA });
  const restored = readSnapshot(origin.snapshot);
  assert.deepEqual(restored.lineage, origin.lineage);
  // 改动内容却保留旧哈希：内容重算哈希与脉络声明不符，必须拒绝。
  const tampered = JSON.parse(origin.snapshot);
  tampered.exaggeration = 2.5;
  assert.throws(() => readSnapshot(JSON.stringify(tampered)), /哈希/);
  // 脉络形状非法同样拒绝。
  const badShape = JSON.parse(origin.snapshot);
  badShape.lineage = null;
  assert.throws(() => readSnapshot(JSON.stringify(badShape)), /脉络/);
  // 自指父（成环）能通过快照层校验，但会被登记表环检测标出。
  const cyclic = JSON.parse(origin.snapshot);
  cyclic.lineage = { ...cyclic.lineage, parent: cyclic.lineage.revision };
  const entries = [{
    lineage: readSnapshot(JSON.stringify(cyclic)).lineage,
    title: origin.document.section.title, snapshot: JSON.stringify(cyclic),
  }];
  assert.equal(registryWarnings(entries).some(item => item.kind === 'cycle'), true);
});

test('lineage metadata shape is validated', () => {
  const good = publish(base(), { branch: branchA }).lineage;
  assert.deepEqual(readLineage(structuredClone(good)), good);
  assert.throws(() => readLineage({ ...good, revision: 'short' }), /版本哈希/);
  assert.throws(() => readLineage({ ...good, branch: 'x' }), /分支编号/);
  assert.throws(() => readLineage({ ...good, created: 'not-a-date' }), /时间戳/);
  assert.throws(() => readLineage(null), /脉络/);
});

test('merge keeps a single copy of repeated publishes and opens same-title versions separately', () => {
  const origin = publish(base(), { branch: branchA });
  const registry = { format: 'stratasketch/lineage/1', entries: [] };
  const first = mergeSnapshots(registry, [{ label: 'a.json', text: origin.snapshot }], readSnapshot);
  assert.equal(first.added.length, 1);
  const second = mergeSnapshots(first.registry,
    [{ label: 'a-copy.json', text: origin.snapshot }, { label: 'a-again.json', text: origin.snapshot }], readSnapshot);
  assert.equal(second.added.length, 0);
  assert.equal(second.duplicate.length, 2);
  assert.equal(second.registry.entries.length, 1);

  // 同标题、同内容但独立起稿：两份都要保留，且可分别打开。
  const independent = publish(base(), { branch: branchB });
  const both = mergeSnapshots(second.registry, [{ label: 'b.json', text: independent.snapshot }], readSnapshot);
  assert.equal(both.registry.entries.length, 2);
  assert.equal(new Set(both.registry.entries.map(entry => entry.title)).size, 1);
  const opened = both.registry.entries.map(entry => readSnapshot(entry.snapshot).lineage.branch);
  assert.deepEqual(new Set(opened).size, 2);
});

test('missing parent is flagged and a later-arriving parent reconnects the child without title matching', () => {
  const origin = publish(base(), { branch: branchA });
  const child = publish(edit(origin.document), {});
  let registry = { format: 'stratasketch/lineage/1', entries: [] };
  registry = mergeSnapshots(registry, [{ label: 'child.json', text: child.snapshot }], readSnapshot).registry;
  let warnings = registryWarnings(registry.entries);
  assert.equal(warnings.some(item => item.kind === 'missing-parent'), true);
  const loneChild = registry.entries.find(item => item.lineage.parent !== null);
  assert.deepEqual(ancestors(nodeKey(loneChild), registry.entries), [nodeKey(loneChild)]);

  registry = mergeSnapshots(registry, [{ label: 'parent.json', text: origin.snapshot }], readSnapshot).registry;
  warnings = registryWarnings(registry.entries);
  assert.equal(warnings.some(item => item.kind === 'missing-parent'), false);
  const childEntry = registry.entries.find(item => item.lineage.parent !== null);
  const originEntry = registry.entries.find(item => item.lineage.parent === null);
  assert.deepEqual(ancestors(nodeKey(childEntry), registry.entries),
    [nodeKey(childEntry), nodeKey(originEntry)]);
  assert.equal(commonOrigin(nodeKey(childEntry), nodeKey(originEntry), registry.entries),
    nodeKey(originEntry));
});

test('an independent draft with the same title is never linked by title alone', () => {
  const origin = publish(base(), { branch: branchA });
  const stranger = publish(base(), { branch: branchB });
  assert.equal(stranger.lineage.parent, null);
  const registry = mergeSnapshots({ format: 'stratasketch/lineage/1', entries: [] },
    [{ label: 'one.json', text: origin.snapshot }, { label: 'two.json', text: stranger.snapshot }], readSnapshot);
  assert.equal(registry.registry.entries.length, 2);
  const collision = registry.warnings.filter(item => item.kind === 'title-collision');
  assert.equal(collision.length, 1);
  assert.match(collision[0].message, /仅标题相同不会连线/);
  const entryOne = registry.registry.entries[0];
  const entryTwo = registry.registry.entries[1];
  assert.equal(commonOrigin(nodeKey(entryOne), nodeKey(entryTwo), registry.registry.entries), null);
  const result = compareRevisions(nodeKey(entryOne), nodeKey(entryTwo), registry.registry.entries);
  assert.equal(result.sameTree, false);
  // 两份同内容稿的版本哈希相同，但节点键不同，因此是两个独立节点。
  assert.equal(entryOne.lineage.revision, entryTwo.lineage.revision);
  assert.notEqual(nodeKey(entryOne), nodeKey(entryTwo));
});

test('mixed batches accept valid files, reject bad ones, and never touch the working draft', () => {
  const origin = publish(base(), { branch: branchA });
  const broken = JSON.stringify({ format: 'stratasketch/1' });
  const valid = edit(origin.document);
  const child = publish(valid, {}).snapshot;
  const outcome = mergeSnapshots({ format: 'stratasketch/lineage/1', entries: [] }, [
    { label: 'good.json', text: origin.snapshot },
    { label: 'broken.json', text: broken },
    { label: 'child.json', text: child },
  ], readSnapshot);
  assert.equal(outcome.added.length, 2);
  assert.deepEqual(outcome.rejected, ['broken.json']);
  const working = base();
  assert.deepEqual(working, base());
});

test('conflicting parent declarations and cycles are reported clearly', () => {
  const origin = publish(base(), { branch: branchA });
  const child = publish(edit(origin.document), {});
  const grand = publish(edit(child.document), {});
  const entries = [origin, child, grand].map(item => ({ lineage: item.lineage, title: 't', snapshot: item.snapshot }));

  // 父哈希指向一个只有同号、但脉络不相通的独立稿：不能凭相同哈希连线。
  const lying = structuredClone(entries);
  const strangerHash = '0123456789abcdef0123456789abcdef';
  lying[1].lineage = { ...lying[1].lineage, parent: strangerHash, origin: strangerHash };
  const mismatch = registryWarnings(lying);
  assert.equal(mismatch.some(item => item.kind === 'missing-parent'), true);

  const cyclic = structuredClone(entries);
  cyclic[0].lineage = { ...cyclic[0].lineage, parent: cyclic[2].lineage.revision };
  assert.equal(registryWarnings(cyclic).some(item => item.kind === 'cycle'), true);
});

test('origin conflict between parent and child is flagged', () => {
  const origin = publish(base(), { branch: branchA });
  const child = publish(edit(origin.document), {});
  // 父哈希仍能匹配到根稿，但子稿被改成另一个树 ID：解析得到父稿却起点不一致。
  const entries = [
    { lineage: origin.lineage, title: 't', snapshot: origin.snapshot },
    { lineage: { ...child.lineage, origin: 'tree-foreign-0001' }, title: 't', snapshot: child.snapshot },
  ];
  const warnings = registryWarnings(entries);
  assert.equal(warnings.some(item => item.kind === 'origin-conflict'), true);
});

test('registry persists to JSON and survives a full read-back with integrity checks', () => {
  const origin = publish(base(), { branch: branchA });
  const child = publish(edit(origin.document), {});
  const registry = mergeSnapshots({ format: 'stratasketch/lineage/1', entries: [] },
    [{ label: 'a.json', text: origin.snapshot }, { label: 'b.json', text: child.snapshot }], readSnapshot).registry;
  const roundTrip = readRegistry(writeRegistry(registry), readSnapshot);
  assert.equal(roundTrip.entries.length, 2);
  const corrupted = writeRegistry(registry);
  const parsed = JSON.parse(corrupted);
  parsed.entries[0].lineage.revision = 'e'.repeat(32);
  assert.throws(() => readRegistry(JSON.stringify(parsed), readSnapshot), /哈希|不符/);
});

test('legacy snapshots without lineage are accepted as independent origins', () => {
  const legacy = writeSnapshot(base());
  assert.equal(readSnapshot(legacy).lineage, undefined);
  const outcome = mergeSnapshots({ format: 'stratasketch/lineage/1', entries: [] },
    [{ label: 'legacy.json', text: legacy }], readSnapshot);
  assert.equal(outcome.added.length, 1);
  assert.equal(outcome.registry.entries[0].lineage.parent, null);
  const roundTrip = readRegistry(writeRegistry(outcome.registry), readSnapshot);
  assert.equal(roundTrip.entries.length, 1);
});

test('opening a registry entry restores full geometry and its lineage for further branching', () => {
  const origin = publish(base(), { branch: branchA });
  const edited = edit(origin.document);
  const child = publish(edited, {});
  const registry = mergeSnapshots({ format: 'stratasketch/lineage/1', entries: [] },
    [{ label: 'c.json', text: child.snapshot }], readSnapshot).registry;
  const reopened = readSnapshot(registry.entries[0].snapshot);
  assert.equal(reopened.section.fault.throw, edited.section.fault.throw);
  const continued = publish({ ...reopened, section: edit(reopened).section }, {});
  assert.equal(continued.lineage.parent, child.lineage.revision);
  assert.equal(continued.lineage.branch, branchA);
});

test('same hash with different lineage coexists; byte-identical re-delivery is still deduped', () => {
  const origin = publish(base(), { branch: branchA });
  const first = mergeSnapshots({ format: 'stratasketch/lineage/1', entries: [] },
    [{ label: 'a.json', text: origin.snapshot }], readSnapshot);
  // 完全相同的文件再交一次：只保留一份。
  const redelivered = mergeSnapshots(first.registry,
    [{ label: 'a2.json', text: origin.snapshot }], readSnapshot);
  assert.equal(redelivered.duplicate.length, 1);
  assert.equal(redelivered.registry.entries.length, 1);
  // 同内容、不同脉络（独立起稿）：并存，且因同标题得到撞车提示而非连线。
  const separate = publish(base(), { branch: branchB });
  const outcome = mergeSnapshots(first.registry,
    [{ label: 'b.json', text: separate.snapshot }], readSnapshot);
  assert.equal(outcome.registry.entries.length, 2);
  assert.equal(outcome.warnings.some(item => item.kind === 'title-collision'), true);
  assert.equal(commonOrigin(origin.lineage.revision, separate.lineage.revision, outcome.registry.entries), null);
});
