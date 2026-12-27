import { readFileSync, existsSync } from "node:fs";
import { cpus } from "node:os";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { IdolConfig, IdolStageConfig, StageConfig, resetRand } from "gakumas-engine";
import { Stages, SkillCards, PItems, PIdols, Idols, Customizations } from "gakumas-data";
import { createSimulation } from "@/simulator";
import { loadoutToSearchParams } from "gakumas-loadout";
import { loadoutFromQuery, silenceConsole } from "../tests/lib.mjs";

const CUSTOM_STAGES_URL = new URL("./custom-stages.json", import.meta.url);
function loadCustomStageMap() {
  const map = new Map();
  if (!existsSync(CUSTOM_STAGES_URL)) return map;
  try {
    const parsed = JSON.parse(readFileSync(CUSTOM_STAGES_URL, "utf8"));
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const st of list) {
      if (!st || !Number.isFinite(Number(st.id))) continue;
      map.set(Number(st.id), { ...st, id: Number(st.id) });
    }
  } catch (e) {
    if (isMainThread) console.warn("  [警告] custom-stages.json の読み込みに失敗しました: " + e.message);
  }
  return map;
}
const customStageMap = loadCustomStageMap();
function getStageById(stageId) {
  const id = Number(stageId);
  if (!Number.isFinite(id)) return null;
  return customStageMap.get(id) || Stages.getById(id);
}

// 1回分のシミュレーション実行（ワーカー・メイン共通）
async function evaluateLocal(loadout, runs, seed = 1) {
  const restore = silenceConsole();
  try {
    resetRand(seed);
    const config = new IdolStageConfig(
      new IdolConfig(loadout),
      new StageConfig(getStageById(loadout.stageId)),
      loadout.enterPercents
    );
    const sim = createSimulation(config, null, "HeuristicStrategy");
    await sim.run(runs);
    const res = sim.result();
    const sorted = [...res.scores].sort((a, b) => a - b);
    return {
      avg: Math.round(res.averageScore),
      p20: Math.round(sorted[Math.floor(sorted.length * 0.2)]),
      p90: Math.round(sorted[Math.floor(sorted.length * 0.9)]),
    };
  } finally {
    restore();
  }
}

// ワーカースレッド側の処理
if (!isMainThread) {
  parentPort.on("message", async (msg) => {
    const { id, loadout, runs, seed = 1 } = msg;
    try {
      const result = await evaluateLocal(loadout, runs, seed);
      parentPort.postMessage({ id, result });
    } catch (err) {
      parentPort.postMessage({ id, error: err?.message || String(err) });
    }
  });
} else {
  // ============================================================================
  // メインスレッド処理
  // ============================================================================

  class EvalPool {
    constructor(workerCount) {
      this.workerCount = Math.max(1, workerCount);
      this.workers = [];
      this.idle = [];
      this.queue = [];
      this.pending = new Map();
      this.nextId = 1;

      if (this.workerCount > 1) {
        const scriptUrl = new URL(import.meta.url);
        for (let i = 0; i < this.workerCount; i++) {
          const worker = new Worker(scriptUrl, { execArgv: process.execArgv });
          worker.on("message", ({ id, result, error }) => {
            const job = this.pending.get(id);
            this.pending.delete(id);
            this.idle.push(worker);
            this._drain();
            if (job) {
              if (error) job.reject(new Error(error));
              else job.resolve(result);
            }
          });
          worker.on("error", (err) => console.error("  [Worker Error]", err));
          this.workers.push(worker);
          this.idle.push(worker);
        }
      }
    }

    _drain() {
      while (this.idle.length > 0 && this.queue.length > 0) {
        const worker = this.idle.pop();
        const task = this.queue.shift();
        this.pending.set(task.id, { resolve: task.resolve, reject: task.reject });
        worker.postMessage({ id: task.id, loadout: task.loadout, runs: task.runs, seed: task.seed });
      }
    }

    evaluate(loadout, runs, seed = 1) {
      if (this.workers.length === 0) return evaluateLocal(loadout, runs, seed);
      return new Promise((resolve, reject) => {
        const id = this.nextId++;
        this.queue.push({ id, loadout, runs, seed, resolve, reject });
        this._drain();
      });
    }

    evaluateBatch(tasks) {
      if (!tasks || tasks.length === 0) return Promise.resolve([]);
      return Promise.all(tasks.map((t) => this.evaluate(t.loadout, t.runs, t.seed ?? 1)));
    }

    async destroy() {
      await Promise.all(this.workers.map((w) => w.terminate()));
      this.workers = [];
      this.idle = [];
    }
  }

  // キャラごとの得意属性順 [流1, 流2, 流3]
  const IDOL_AFFINITY = {
    花海咲季: ["vi", "da", "vo"],
    月村手毬: ["vo", "da", "vi"],
    藤田ことね: ["da", "vi", "vo"],
    雨夜燕: ["da", "vo", "vi"],
    有村麻央: ["vo", "vi", "da"],
    葛城リーリヤ: ["vi", "da", "vo"],
    倉本千奈: ["da", "vi", "vo"],
    紫雲清夏: ["da", "vi", "vo"],
    篠澤広: ["vo", "da", "vi"],
    十王星南: ["vi", "vo", "da"],
    秦谷美鈴: ["vo", "vi", "da"],
    花海佑芽: ["da", "vo", "vi"],
    姫崎莉波: ["vi", "da", "vo"],
    氷渡香名江: ["vi", "vo", "da"],
  };

  const PRELIM_PATTERNS = 5;
  const DEFAULT_FAST_MARGIN = 1.0;
  const DOUBLE_CHECK_SEED_OFFSET = 50000;
  const FINAL_EVAL_SEED = 99991;

  const allCards = SkillCards.getAll();
  const allItems = PItems.getAll();
  const allCustoms = Customizations.getAll();
  const cardById = new Map(allCards.map((c) => [c.id, c]));
  const itemById = new Map(allItems.map((p) => [p.id, p]));
  const idolById = new Map(Idols.getAll().map((i) => [i.id, i]));
  const customById = new Map(allCustoms.map((c) => [String(c.id), c]));

  let evalPool = null;
  const evaluate = (loadout, runs, seed = 1) => evalPool.evaluate(loadout, runs, seed);
  const evaluateBatch = (tasks) => evalPool.evaluateBatch(tasks);

  function createSeededRng(seed) {
    let a = seed >>> 0;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const randPick = (arr, rng = Math.random) => arr[Math.floor(rng() * arr.length)];
  const isSupportCard = (card) => card?.sourceType === "support";

  function countSupportCards(cards, excludeSlot = -1) {
    let count = 0;
    for (let i = 0; i < cards.length; i++) {
      if (i !== excludeSlot && isSupportCard(cardById.get(cards[i]))) count++;
    }
    return count;
  }

  const DEFAULT_CUSTOM_MAX_OVERRIDES = {
    シュプレヒコール: 1,
    存在感: 1,
    大胆不敵: 1,
    一発勝負: 1,
  };

  function loadCustomMaxMap(configOverrides = {}) {
    let fileOverrides = {};
    if (existsSync("my-optimizer/custom-max.json")) {
      try {
        fileOverrides = JSON.parse(readFileSync("my-optimizer/custom-max.json", "utf8"));
      } catch (e) {
        console.warn(`  [警告] custom-max.json の読み込みに失敗しました: ${e.message}`);
      }
    }
    return { ...DEFAULT_CUSTOM_MAX_OVERRIDES, ...fileOverrides, ...configOverrides };
  }

  function getMaxCustomForCard(card, customMaxMap = DEFAULT_CUSTOM_MAX_OVERRIDES) {
    if (!card) return 0;
    const baseName = String(card.name || "").replace(/\+$/, "");
    if (customMaxMap[card.name] !== undefined) return customMaxMap[card.name];
    if (customMaxMap[baseName] !== undefined) return customMaxMap[baseName];
    if (card.rarity === "R") return 3;
    if (card.rarity === "SR") return 2;
    return 1;
  }

  function generateCustomCombinations(card, customMaxMap = DEFAULT_CUSTOM_MAX_OVERRIDES, maxCombos = 24) {
    const combos = [{}];
    const avail = (card?.availableCustomizations || []).map(String);
    const cardMax = getMaxCustomForCard(card, customMaxMap);
    if (avail.length === 0 || cardMax <= 0) return combos;

    const dfs = (idx, remaining, current) => {
      if (combos.length >= maxCombos) return;
      if (idx >= avail.length || remaining <= 0) {
        if (Object.keys(current).length > 0) combos.push({ ...current });
        return;
      }
      const cid = avail[idx];
      const limit = Math.min(remaining, customById.get(cid)?.max ?? 1);
      dfs(idx + 1, remaining, current);
      for (let cnt = 1; cnt <= limit; cnt++) {
        current[cid] = cnt;
        dfs(idx + 1, remaining - cnt, current);
      }
      delete current[cid];
    };

    dfs(0, cardMax, {});
    return combos;
  }

  function isSameCustomObj(a = {}, b = {}) {
    const keysA = Object.keys(a).filter((k) => a[k] > 0);
    const keysB = Object.keys(b).filter((k) => b[k] > 0);
    return keysA.length === keysB.length && keysA.every((k) => a[k] === b[k]);
  }

  function loadOwnedSet(onlyOwned) {
    if (!onlyOwned || !existsSync("my-optimizer/owned.json")) return null;
    return new Set(JSON.parse(readFileSync("my-optimizer/owned.json", "utf8")).map(String));
  }

  function loadTemplates() {
    if (!existsSync("my-optimizer/templates.json")) return {};
    return JSON.parse(readFileSync("my-optimizer/templates.json", "utf8"));
  }

  function parseCardSpec(spec, plan) {
    const match = String(spec).trim().match(/^(.+?)(?:\((.+)\))?$/);
    const cardName = match ? match[1].trim() : String(spec).trim();
    const customStr = match?.[2]?.trim() || "";

    const card =
      allCards.find((c) => c.name === cardName && (c.plan === plan || c.plan === "free")) ||
      allCards.find((c) => c.name === cardName);

    if (!card) {
      console.warn(`  [警告] テンプレのカードが見つかりません: "${cardName}"`);
      return null;
    }

    const customs = {};
    if (customStr) {
      const availIds = (card.availableCustomizations || []).map(String);
      for (const part of customStr.split(",").map((s) => s.trim()).filter(Boolean)) {
        const m = part.match(/^(.+?)(?:x(\d+))$/);
        const cName = m ? m[1].trim() : part;
        const count = m ? Number(m[2]) : 1;
        const cid = availIds.find((id) => customById.get(id)?.name === cName);
        if (cid) customs[cid] = (customs[cid] || 0) + count;
        else console.warn(`  [警告] "${cardName}" にカスタム "${cName}" が見つかりません`);
      }
    }

    return { cardId: card.id, customs };
  }

  function buildStateFromTemplate(tpl, plan, cardPool, itemPool, rng, maxSupportCards = 1) {
    const items = [];
    let itemGuard = 0;
    while (items.length < 4 && itemPool.length > 0 && itemGuard++ < 200) {
      const pick = randPick(itemPool, rng);
      if (!items.includes(pick.id)) items.push(pick.id);
    }

    const cards = [];
    const customs = [];
    let totalSupport = 0;

    const fillGroup = (specs, targetLen) => {
      cards.push(cardPool[0].id);
      customs.push({});
      let hasSupport = false;

      for (const spec of (specs || []).slice(0, 5)) {
        const parsed = parseCardSpec(spec, plan);
        if (parsed) {
          if (isSupportCard(cardById.get(parsed.cardId))) {
            hasSupport = true;
            totalSupport++;
          }
          cards.push(parsed.cardId);
          customs.push(parsed.customs);
        }
      }

      let guard = 0;
      while (cards.length < targetLen && cardPool.length > 0 && guard++ < 500) {
        const pick = randPick(cardPool, rng);
        if (pick.unique && cards.includes(pick.id)) continue;
        if (isSupportCard(pick) && (hasSupport || totalSupport >= maxSupportCards)) continue;
        if (isSupportCard(pick)) {
          hasSupport = true;
          totalSupport++;
        }
        cards.push(pick.id);
        customs.push({});
      }
      while (cards.length < targetLen && cardPool.length > 0) {
        const pick =
          cardPool.find(
            (c) =>
              !(c.unique && cards.includes(c.id)) &&
              (!isSupportCard(c) || (!hasSupport && totalSupport < maxSupportCards))
          ) || cardPool[0];
        if (isSupportCard(pick)) {
          hasSupport = true;
          totalSupport++;
        }
        cards.push(pick.id);
        customs.push({});
      }
    };

    fillGroup(tpl.main, 6);
    fillGroup(tpl.sub, 12);

    return { items, cards, customs };
  }

  async function pickBestCandidate(
    baseLoadout,
    candidates,
    currentScore,
    fastRuns,
    confirmRuns,
    confirmTopK,
    seed = 1,
    fastMargin = DEFAULT_FAST_MARGIN,
    currentState = null
  ) {
    if (!candidates || candidates.length === 0) return null;

    const useConfirm = confirmRuns > fastRuns;
    const fastTasks = candidates.map((c) => ({
      loadout: toLoadout(baseLoadout, c.state),
      runs: fastRuns,
      seed,
    }));
    const evalCurrentFast = useConfirm && Boolean(currentState);
    if (evalCurrentFast) {
      fastTasks.push({ loadout: toLoadout(baseLoadout, currentState), runs: fastRuns, seed });
    }

    const fastResults = await evaluateBatch(fastTasks);
    const fastBaseScore = evalCurrentFast ? fastResults[candidates.length].avg : currentScore;
    const fastThreshold = useConfirm ? fastBaseScore * fastMargin : currentScore;

    const passed = [];
    for (let i = 0; i < candidates.length; i++) {
      const fastScore = fastResults[i].avg;
      if (fastScore > fastThreshold) passed.push({ candidate: candidates[i], fastScore });
    }
    if (passed.length === 0) return null;

    passed.sort((a, b) => b.fastScore - a.fastScore);
    if (!useConfirm) return { candidate: passed[0].candidate, score: passed[0].fastScore };

    const topK = passed.slice(0, Math.max(1, confirmTopK));
    const confirmResults = await evaluateBatch(
      topK.map((p) => ({ loadout: toLoadout(baseLoadout, p.candidate.state), runs: confirmRuns, seed }))
    );

    let best = null;
    let bestScore = currentScore;
    for (let i = 0; i < topK.length; i++) {
      if (confirmResults[i].avg > bestScore) {
        bestScore = confirmResults[i].avg;
        best = topK[i].candidate;
      }
    }
    if (!best) return null;

    if (currentState) {
      const verifySeed = seed + DOUBLE_CHECK_SEED_OFFSET;
      const [curVerify, candVerify] = await evaluateBatch([
        { loadout: toLoadout(baseLoadout, currentState), runs: confirmRuns, seed: verifySeed },
        { loadout: toLoadout(baseLoadout, best.state), runs: confirmRuns, seed: verifySeed },
      ]);

      const currentCombinedAvg = (currentScore + curVerify.avg) / 2;
      const candCombinedAvg = (bestScore + candVerify.avg) / 2;
      if (candVerify.avg <= curVerify.avg || candCombinedAvg <= currentCombinedAvg) return null;

      return { candidate: best, score: Math.round(candCombinedAvg) };
    }

    return { candidate: best, score: bestScore };
  }

  async function optimizeItemsOnly(
    baseLoadout,
    state,
    itemPool,
    fastRuns,
    confirmRuns = fastRuns,
    itemStart = 1,
    silent = true,
    confirmTopK = 3,
    fastMargin = DEFAULT_FAST_MARGIN
  ) {
    let current = structuredClone(state);
    const baseEvalRuns = confirmRuns > fastRuns ? confirmRuns : fastRuns;
    let stepSeed = 6001;
    let currentScore = 0;

    for (let slot = itemStart; slot < Math.min(4, current.items.length); slot++) {
      stepSeed++;
      currentScore = (await evaluate(toLoadout(baseLoadout, current), baseEvalRuns, stepSeed)).avg;

      const candidates = [];
      for (const cand of itemPool) {
        if (cand.id === current.items[slot] || current.items.includes(cand.id)) continue;
        const next = structuredClone(current);
        next.items[slot] = cand.id;
        candidates.push({ id: cand.id, state: next });
      }

      const best = await pickBestCandidate(
        baseLoadout,
        candidates,
        currentScore,
        fastRuns,
        confirmRuns,
        confirmTopK,
        stepSeed,
        fastMargin,
        current
      );
      if (best) {
        currentScore = best.score;
        current.items[slot] = best.candidate.id;
      }
    }

    if (!silent) console.log(`  [最終Pアイテム再最適化完了] 暫定平均スコア: ${currentScore}`);
    return current;
  }

  function getGroupCost(cards, slot) {
    const start = slot < 6 ? 0 : 6;
    let total = 0;
    for (let i = start; i < start + 6; i++) {
      const c = cardById.get(cards[i]);
      if (c && c.sourceType !== "pIdol") total += c.contestPower || 0;
    }
    return total;
  }

  let activeMaxCost = 858;
  const COST_RELAX_BUFFER = 180;

  function isCostAllowed(curCards, nextCards, slot, maxCost) {
    if (!maxCost) return true;
    const nextCost = getGroupCost(nextCards, slot);
    if (nextCost <= maxCost) return true;
    return nextCost < getGroupCost(curCards, slot);
  }

  function hasAnyCustom(customObj) {
    return Object.values(customObj || {}).reduce((a, b) => a + b, 0) > 0;
  }

  function isSameState(a, b) {
    if (!a || !b) return false;
    if (a.items.length !== b.items.length || a.cards.length !== b.cards.length) return false;
    for (let i = 0; i < a.items.length; i++) {
      if (a.items[i] !== b.items[i]) return false;
    }
    for (let i = 0; i < a.cards.length; i++) {
      if (a.cards[i] !== b.cards[i]) return false;
      if (!isSameCustomObj(a.customs[i], b.customs[i])) return false;
    }
    return true;
  }

  function isWithinMaxCost(state) {
    if (!activeMaxCost) return true;
    return getGroupCost(state.cards, 0) <= activeMaxCost && getGroupCost(state.cards, 6) <= activeMaxCost;
  }

  async function verifyOrRollback(baseLoadout, beforeState, afterState, verifyRuns, seed, label) {
    if (isSameState(beforeState, afterState)) return afterState;
    if (!isWithinMaxCost(beforeState) && isWithinMaxCost(afterState)) return afterState;
    const [beforeRes, afterRes] = await evaluateBatch([
      { loadout: toLoadout(baseLoadout, beforeState), runs: verifyRuns, seed },
      { loadout: toLoadout(baseLoadout, afterState), runs: verifyRuns, seed },
    ]);
    const minGain = Math.round(beforeRes.avg * 0.002);
    if (afterRes.avg <= beforeRes.avg + minGain) {
      console.log("  [検算ロールバック:" + label + "] " + beforeRes.avg + " -> " + afterRes.avg + " (有意な改善なし/必要+" + (minGain + 1) + "のため破棄)");
      return beforeState;
    }
    console.log("  [検算OK:" + label + "] " + beforeRes.avg + " -> " + afterRes.avg + " (+" + (afterRes.avg - beforeRes.avg) + ")");
    return afterState;
  }

  async function compressGroupCost(
    baseLoadout,
    state,
    hasOwnCard,
    cardPool,
    maxSupportCards,
    maxCost,
    fastRuns,
    confirmRuns,
    confirmTopK,
    seedBase,
    silent = false
  ) {
    if (!maxCost) return { state, changed: false };
    let current = structuredClone(state);
    let changed = false;
    let seed = seedBase;

    const groups = [
      { name: "メイン", start: 0, slots: hasOwnCard ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5] },
      { name: "サブ", start: 6, slots: hasOwnCard ? [7, 8, 9, 10, 11] : [6, 7, 8, 9, 10, 11] },
    ];

    for (const group of groups) {
      let guard = 0;
      while (getGroupCost(current.cards, group.start) > maxCost && guard++ < 6) {
        const curCost = getGroupCost(current.cards, group.start);
        const collectCandidates = (targetSlots) => {
          const withinLimit = [];
          const reduced = [];
          for (const slot of targetSlots) {
            const groupAlreadyHasSupport = hasSupportCardInGroup(current.cards, slot);
            const otherSupportCount = countSupportCards(current.cards, slot);
            for (const cand of cardPool) {
              if (cand.id === current.cards[slot]) continue;
              if (cand.unique && current.cards.some((id, idx) => idx !== slot && id === cand.id)) continue;
              if (isSupportCard(cand) && (groupAlreadyHasSupport || otherSupportCount >= maxSupportCards)) continue;

              const next = structuredClone(current);
              next.cards[slot] = cand.id;
              next.customs[slot] = {};
              const nextCost = getGroupCost(next.cards, group.start);
              if (nextCost >= curCost) continue;

              const entry = { slot, cardId: cand.id, nextCost, state: next };
              if (nextCost <= maxCost) withinLimit.push(entry);
              else reduced.push(entry);
            }
          }
          return withinLimit.length > 0 ? withinLimit : reduced;
        };

        const uncustomizedGroupSlots = group.slots.filter((s) => !hasAnyCustom(current.customs[s]));
        let pool = uncustomizedGroupSlots.length > 0 ? collectCandidates(uncustomizedGroupSlots) : [];
        if (pool.length === 0) pool = collectCandidates(group.slots);
        if (pool.length === 0) break;

        seed++;
        const fastRes = await evaluateBatch(
          pool.map((c) => ({ loadout: toLoadout(baseLoadout, c.state), runs: fastRuns, seed }))
        );
        const ranked = pool
          .map((c, i) => ({ cand: c, avg: fastRes[i].avg }))
          .sort((a, b) => b.avg - a.avg)
          .slice(0, Math.max(confirmTopK, 4));

        let best = ranked[0];
        if (confirmRuns > fastRuns && ranked.length > 1) {
          const confRes = await evaluateBatch(
            ranked.map((r) => ({ loadout: toLoadout(baseLoadout, r.cand.state), runs: confirmRuns, seed }))
          );
          let bestIdx = 0;
          for (let i = 1; i < confRes.length; i++) {
            if (confRes[i].avg > confRes[bestIdx].avg) bestIdx = i;
          }
          best = { cand: ranked[bestIdx].cand, avg: confRes[bestIdx].avg };
        }

        if (!silent) {
          const beforeName = cardById.get(current.cards[best.cand.slot])?.name || current.cards[best.cand.slot];
          const afterName = cardById.get(best.cand.cardId)?.name || best.cand.cardId;
          console.log("  [コスト圧縮:" + group.name + "] " + beforeName + " -> " + afterName + " (" + curCost + " -> " + best.cand.nextCost + " / 暫定: " + best.avg + ")");
        }
        current = best.cand.state;
        changed = true;
      }
    }

    return { state: current, changed };
  }

  async function refineUncustomizedCards(
    baseLoadout,
    state,
    hasOwnCard,
    cardPool,
    fastRuns,
    confirmRuns = fastRuns,
    confirmTopK = 3,
    fastMargin = DEFAULT_FAST_MARGIN
  ) {
    let current = structuredClone(state);
    const baseEvalRuns = confirmRuns > fastRuns ? confirmRuns : fastRuns;
    const normalPool = cardPool.filter((c) => !isSupportCard(c));
    let stepSeed = 5001;
    let improvedCount = 0;

    for (let slot = 0; slot < 12; slot++) {
      if (hasOwnCard && (slot === 0 || slot === 6)) continue;
      if (isSupportCard(cardById.get(current.cards[slot]))) continue;
      const customCnt = Object.values(current.customs[slot] || {}).reduce((a, b) => a + b, 0);
      if (customCnt > 0) continue;

      stepSeed++;
      const currentScore = (await evaluate(toLoadout(baseLoadout, current), baseEvalRuns, stepSeed)).avg;

      const candidates = [];
      for (const cand of normalPool) {
        if (cand.id === current.cards[slot]) continue;
        if (cand.unique && current.cards.some((id, idx) => idx !== slot && id === cand.id)) continue;

        const next = structuredClone(current);
        next.cards[slot] = cand.id;
        next.customs[slot] = {};
        if (!isCostAllowed(current.cards, next.cards, slot, activeMaxCost)) continue;
        candidates.push({ id: cand.id, state: next });
      }

      const best = await pickBestCandidate(
        baseLoadout,
        candidates,
        currentScore,
        fastRuns,
        confirmRuns,
        confirmTopK,
        stepSeed,
        fastMargin,
        current
      );
      if (best) {
        current.cards[slot] = best.candidate.id;
        current.customs[slot] = {};
        improvedCount++;
      }
    }

    if (improvedCount > 0) {
      console.log("  [仕上げ再探索] 無カスタム枠を" + improvedCount + "箇所改善");
    }
    return current;
  }

  async function optimizeSupportCardsWithCustoms(
    baseLoadout,
    state,
    cardPool,
    fastRuns,
    customMaxMap = DEFAULT_CUSTOM_MAX_OVERRIDES,
    confirmRuns = fastRuns,
    confirmTopK = 3,
    fastMargin = DEFAULT_FAST_MARGIN,
    maxSupportCards = 1
  ) {
    if (maxSupportCards <= 0) return state;
    const supportPool = cardPool.filter((c) => isSupportCard(c));
    if (supportPool.length === 0) return state;

    let current = structuredClone(state);
    const baseEvalRuns = confirmRuns > fastRuns ? confirmRuns : fastRuns;
    let stepSeed = 4001;
    let currentScore = 0;

    const groups = [
      [1, 2, 3, 4, 5],
      [7, 8, 9, 10, 11],
    ];

    for (const slots of groups) {
      stepSeed++;
      currentScore = (await evaluate(toLoadout(baseLoadout, current), baseEvalRuns, stepSeed)).avg;

      const existingSupportSlot = slots.find((s) => isSupportCard(cardById.get(current.cards[s])));
      let targetSlots;
      if (existingSupportSlot !== undefined) {
        targetSlots = [existingSupportSlot];
      } else {
        if (countSupportCards(current.cards) >= maxSupportCards) continue;
        const uncustomizedSlots = slots.filter((s) => !hasAnyCustom(current.customs[s]));
        if (uncustomizedSlots.length === 0) continue;
        targetSlots = uncustomizedSlots;
      }

      const candidates = [];
      for (const slot of targetSlots) {
        for (const cand of supportPool) {
          if (cand.unique && current.cards.some((id, idx) => idx !== slot && id === cand.id)) continue;
          for (const customObj of generateCustomCombinations(cand, customMaxMap)) {
            if (cand.id === current.cards[slot] && isSameCustomObj(customObj, current.customs[slot])) continue;
            const next = structuredClone(current);
            next.cards[slot] = cand.id;
            next.customs[slot] = { ...customObj };
            if (!isCostAllowed(current.cards, next.cards, slot, activeMaxCost)) continue;
            candidates.push({ slot, cardId: cand.id, customObj, state: next });
          }
        }
      }

      const best = await pickBestCandidate(
        baseLoadout,
        candidates,
        currentScore,
        Math.max(fastRuns, 60),
        confirmRuns,
        Math.max(confirmTopK, 3),
        stepSeed,
        fastMargin,
        current
      );
      if (best) {
        const { slot, cardId, customObj } = best.candidate;
        current.cards[slot] = cardId;
        current.customs[slot] = { ...customObj };
        currentScore = best.score;
      }
    }

    console.log(`  [サポカ再最適化完了] 暫定平均スコア: ${currentScore}`);
    return current;
  }

  function getStageAffinity(stage) {
    const c = stage?.criteria || stage?.turnCounts;
    if (!c) return ["vo", "da", "vi"];
    return [
      { key: "vo", val: c.vocal ?? 0 },
      { key: "da", val: c.dance ?? 0 },
      { key: "vi", val: c.visual ?? 0 },
    ]
      .sort((a, b) => b.val - a.val)
      .map((x) => x.key);
  }

  function buildParamsForIdol(idolName, baseParams, paramMode, stage) {
    if (paramMode === "fixed") return [...baseParams];
    let order = ["vo", "da", "vi"];
    if (paramMode === "stage") order = getStageAffinity(stage);
    else if (paramMode === "idol") order = IDOL_AFFINITY[(idolName || "").replace(/\s+/g, "")] || ["vo", "da", "vi"];
    const mapped = {};
    mapped[order[0]] = baseParams[0];
    mapped[order[1]] = baseParams[1];
    mapped[order[2]] = baseParams[2];
    return [mapped.vo, mapped.da, mapped.vi, baseParams[3]];
  }

  function withIdolParams(baseLoadout, idolName, baseParams, paramMode, stage) {
    const clone = structuredClone(baseLoadout);
    clone.params = buildParamsForIdol(idolName, baseParams, paramMode, stage);
    return clone;
  }

  function getOwnAssets(pIdol) {
    let ownCards = allCards.filter((c) => c.pIdolId === pIdol.id && c.upgraded);
    if (ownCards.length === 0) ownCards = allCards.filter((c) => c.pIdolId === pIdol.id);
    const ownItem =
      allItems.find((p) => p.pIdolId === pIdol.id && !p.upgraded) ||
      allItems.find((p) => p.pIdolId === pIdol.id);
    return { ownCard: ownCards[0] || null, ownCards, ownItem };
  }

  function getSubOwnCards(mainPIdol, ownedSet) {
    const name = idolById.get(mainPIdol.idolId)?.name || "";
    const subPIdols = PIdols.getAll().filter((p) => {
      if (p.idolId !== mainPIdol.idolId || p.plan !== mainPIdol.plan || !p.title) return false;
      if (p.id === mainPIdol.id) return true;
      if (p.rarity === "SSR" && ownedSet) {
        return ownedSet.has(String(p.id)) || ownedSet.has(`${name}【${p.title}】`);
      }
      return p.rarity === "SSR" || p.rarity === "SR" || p.rarity === "R";
    });

    const subCards = [];
    for (const sp of subPIdols) {
      let cards = allCards.filter((c) => c.pIdolId === sp.id && c.upgraded);
      if (cards.length === 0) cards = allCards.filter((c) => c.pIdolId === sp.id);
      for (const c of cards) {
        if (!subCards.some((x) => x.id === c.id)) subCards.push(c);
      }
    }
    return subCards;
  }

  function buildPlanPools(plan, includeR) {
    const allowedRarities = includeR ? ["SSR", "SR", "R"] : ["SSR", "SR"];
    const cardPool = allCards.filter(
      (c) =>
        (c.plan === plan || c.plan === "free") &&
        c.upgraded === true &&
        c.pIdolId === null &&
        c.sourceType !== "default" &&
        c.sourceType !== "pIdol" &&
        allowedRarities.includes(c.rarity)
    );
    const itemPool = allItems.filter(
      (p) =>
        p.mode === "stage" &&
        p.sourceType === "support" &&
        (p.plan === plan || p.plan === "free") &&
        p.pIdolId === null &&
        p.rarity !== "N" &&
        !p.upgraded
    );
    return { cardPool, itemPool };
  }

  function hasSupportCardInGroup(cards, slot) {
    const start = slot < 6 ? 0 : 6;
    for (let i = start; i < start + 6; i++) {
      if (i !== slot && isSupportCard(cardById.get(cards[i]))) return true;
    }
    return false;
  }

  function createInitialState(ownCard, subOwnCard, ownItem, cardPool, itemPool, rng = Math.random, maxSupportCards = 1) {
    const items = ownItem ? [ownItem.id] : [];
    let itemGuard = 0;
    while (items.length < 4 && itemPool.length > 0 && itemGuard++ < 200) {
      const pick = randPick(itemPool, rng);
      if (!items.includes(pick.id)) items.push(pick.id);
    }

    const cards = [];
    let totalSupport = 0;
    const fillGroup = (firstCard, targetLen) => {
      if (firstCard) cards.push(firstCard.id);
      let hasSupport = false;
      let guard = 0;
      while (cards.length < targetLen && cardPool.length > 0 && guard++ < 500) {
        const pick = randPick(cardPool, rng);
        if (pick.unique && cards.includes(pick.id)) continue;
        if (isSupportCard(pick) && (hasSupport || totalSupport >= maxSupportCards)) continue;
        if (isSupportCard(pick)) {
          hasSupport = true;
          totalSupport++;
        }
        cards.push(pick.id);
      }
      while (cards.length < targetLen && cardPool.length > 0) cards.push(cardPool[0].id);
    };

    fillGroup(ownCard, 6);
    fillGroup(subOwnCard || ownCard, 12);

    return { items, cards, customs: Array.from({ length: 12 }, () => ({})) };
  }

  function toLoadout(baseLoadout, state) {
    const clone = structuredClone(baseLoadout);
    clone.pItemIds = state.items;
    clone.skillCardIdGroups = [state.cards.slice(0, 6), state.cards.slice(6, 12)];
    clone.customizationGroups = [state.customs.slice(0, 6), state.customs.slice(6, 12)];
    return clone;
  }

  async function optimizeDeck(
    baseLoadout,
    state,
    hasOwnCard,
    hasOwnItem,
    cardPool,
    itemPool,
    subCardPool,
    passes,
    fastRuns,
    silent = false,
    confirmRuns = fastRuns,
    confirmTopK = 3,
    fastMargin = DEFAULT_FAST_MARGIN,
    maxSupportCards = 1
  ) {
    let current = structuredClone(state);
    const baseEvalRuns = confirmRuns > fastRuns ? confirmRuns : fastRuns;
    let stepSeed = 101;
    let currentScore = 0;

    for (let pass = 1; pass <= passes; pass++) {
      let improved = false;

      const itemStart = hasOwnItem ? 1 : 0;
      for (let slot = itemStart; slot < Math.min(4, current.items.length); slot++) {
        stepSeed++;
        currentScore = (await evaluate(toLoadout(baseLoadout, current), baseEvalRuns, stepSeed)).avg;

        const candidates = [];
        for (const cand of itemPool) {
          if (cand.id === current.items[slot] || current.items.includes(cand.id)) continue;
          const next = structuredClone(current);
          next.items[slot] = cand.id;
          candidates.push({ id: cand.id, state: next });
        }

        const best = await pickBestCandidate(
          baseLoadout,
          candidates,
          currentScore,
          fastRuns,
          confirmRuns,
          confirmTopK,
          stepSeed,
          fastMargin,
          current
        );
        if (best) {
          currentScore = best.score;
          current.items[slot] = best.candidate.id;
          improved = true;
        }
      }

      for (let slot = 0; slot < 12; slot++) {
        if (hasOwnCard && slot === 0) continue;
        if (!(hasOwnCard && slot === 6) && hasAnyCustom(current.customs[slot])) continue;

        if (hasOwnCard && slot === 6) {
          if (!subCardPool || subCardPool.length <= 1) continue;
          stepSeed++;
          currentScore = (await evaluate(toLoadout(baseLoadout, current), baseEvalRuns, stepSeed)).avg;

          const candidates = [];
          for (const cand of subCardPool) {
            if (cand.id === current.cards[slot]) continue;
            const next = structuredClone(current);
            next.cards[slot] = cand.id;
            next.customs[slot] = {};
            candidates.push({ id: cand.id, state: next });
          }

          const best = await pickBestCandidate(
            baseLoadout,
            candidates,
            currentScore,
            fastRuns,
            confirmRuns,
            confirmTopK,
            stepSeed,
            fastMargin,
            current
          );
          if (best) {
            currentScore = best.score;
            current.cards[slot] = best.candidate.id;
            current.customs[slot] = {};
            improved = true;
          }
          continue;
        }

        stepSeed++;
        currentScore = (await evaluate(toLoadout(baseLoadout, current), baseEvalRuns, stepSeed)).avg;

        const groupAlreadyHasSupport = hasSupportCardInGroup(current.cards, slot);
        const otherSupportCount = countSupportCards(current.cards, slot);
        const candidates = [];
        for (const cand of cardPool) {
          if (cand.id === current.cards[slot]) continue;
          if (cand.unique && current.cards.some((id, idx) => idx !== slot && id === cand.id)) continue;
          if (isSupportCard(cand) && (groupAlreadyHasSupport || otherSupportCount >= maxSupportCards)) continue;

          const next = structuredClone(current);
          next.cards[slot] = cand.id;
          next.customs[slot] = {};
          const relaxedLimit = activeMaxCost ? activeMaxCost + COST_RELAX_BUFFER : 0;
          if (!isCostAllowed(current.cards, next.cards, slot, relaxedLimit)) continue;
          candidates.push({ id: cand.id, state: next });
        }

        const best = await pickBestCandidate(
          baseLoadout,
          candidates,
          currentScore,
          fastRuns,
          confirmRuns,
          confirmTopK,
          stepSeed,
          fastMargin,
          current
        );
        if (best) {
          currentScore = best.score;
          current.cards[slot] = best.candidate.id;
          current.customs[slot] = {};
          improved = true;
        }
      }

      const compressed = await compressGroupCost(
        baseLoadout,
        current,
        hasOwnCard,
        cardPool,
        maxSupportCards,
        activeMaxCost,
        fastRuns,
        confirmRuns,
        confirmTopK,
        stepSeed + 500,
        silent
      );
      if (compressed.changed) {
        current = compressed.state;
        stepSeed++;
        currentScore = (await evaluate(toLoadout(baseLoadout, current), baseEvalRuns, stepSeed)).avg;
        improved = true;
      }

      if (!silent) console.log("  [デッキ第" + pass + "周] 暫定平均スコア: " + currentScore + " (コスト: メイン" + getGroupCost(current.cards, 0) + " / サブ" + getGroupCost(current.cards, 6) + ")");
      if (!improved) break;
    }

    return current;
  }

  async function optimizeCustomizations(
    baseLoadout,
    state,
    maxNormalCards,
    fastRuns,
    customMaxMap = DEFAULT_CUSTOM_MAX_OVERRIDES,
    confirmRuns = fastRuns,
    confirmTopK = 3,
    fastMargin = DEFAULT_FAST_MARGIN
  ) {
    if (maxNormalCards <= 0) return state;

    let current = structuredClone(state);
    const baseEvalRuns = confirmRuns > fastRuns ? confirmRuns : fastRuns;
    let stepSeed = 2001;
    let currentScore = 0;

    const groups = [
      [0, 1, 2, 3, 4, 5],
      [6, 7, 8, 9, 10, 11],
    ];

    for (const slots of groups) {
      for (let step = 0; step < 12; step++) {
        stepSeed++;
        currentScore = (await evaluate(toLoadout(baseLoadout, current), baseEvalRuns, stepSeed)).avg;

        let customizedNormalCount = 0;
        for (const slot of slots) {
          const card = cardById.get(current.cards[slot]);
          const cnt = Object.values(current.customs[slot]).reduce((a, b) => a + b, 0);
          if (cnt > 0 && !isSupportCard(card)) customizedNormalCount++;
        }

        const candidates = [];
        for (const slot of slots) {
          const card = cardById.get(current.cards[slot]);
          const avail = card?.availableCustomizations || [];
          if (avail.length === 0) continue;

          const existingCount = Object.values(current.customs[slot]).reduce((a, b) => a + b, 0);
          const remaining = getMaxCustomForCard(card, customMaxMap) - existingCount;
          if (remaining <= 0) continue;
          if (!isSupportCard(card) && existingCount === 0 && customizedNormalCount >= maxNormalCards) continue;

          for (const cid of avail) {
            const curCount = current.customs[slot][cid] || 0;
            const addLimit = Math.min(remaining, (customById.get(String(cid))?.max ?? 1) - curCount);
            for (let add = 1; add <= addLimit; add++) {
              const next = structuredClone(current);
              next.customs[slot][cid] = curCount + add;
              candidates.push({ slot, cid, add, state: next });
            }
          }
        }

        const best = await pickBestCandidate(
          baseLoadout,
          candidates,
          currentScore,
          fastRuns,
          confirmRuns,
          confirmTopK,
          stepSeed,
          fastMargin,
          current
        );

        if (best) {
          const { slot, cid, add } = best.candidate;
          current.customs[slot][cid] = (current.customs[slot][cid] || 0) + add;
          currentScore = best.score;
        } else {
          break;
        }
      }
    }

    console.log(`  [カスタム最適化完了] 暫定平均スコア: ${currentScore}`);
    return current;
  }

  function formatCardWithCustom(cardId, customObj) {
    const name = cardById.get(cardId)?.name || `Card#${cardId}`;
    const entries = Object.entries(customObj || {}).filter(([, v]) => v > 0);
    if (entries.length === 0) return name;
    const cText = entries
      .map(([cid, cnt]) => {
        const cName = customById.get(String(cid))?.name || `C#${cid}`;
        return cnt > 1 ? `${cName}x${cnt}` : cName;
      })
      .join(",");
    return `${name}(${cText})`;
  }

  function getSubIdolLabel(subCardId, mainPIdol) {
    const card = cardById.get(subCardId);
    if (!card?.pIdolId) return "なし";
    if (card.pIdolId === mainPIdol.id) return `メインと同じ(${card.name})`;
    const sp = PIdols.getById(card.pIdolId);
    if (!sp) return "不明";
    return `${idolById.get(sp.idolId)?.name || ""}【${sp.title}】`;
  }

  async function selectTopSSR(stage, baseLoadout, topN, includeR, ownedSet, baseParams, paramMode, maxSupportCards = 1) {
    const stagePlan = stage?.plan && stage.plan !== "free" ? stage.plan : null;

    const candidates = PIdols.getAll().filter((p) => {
      const name = idolById.get(p.idolId)?.name || "";
      const isPlayableSSR =
        p.rarity === "SSR" && p.title && !name.includes("亜紗里") && (!stagePlan || p.plan === stagePlan);
      if (!isPlayableSSR) return false;
      if (!ownedSet) return true;
      return ownedSet.has(String(p.id)) || ownedSet.has(`${name}【${p.title}】`);
    });

    console.log(`\n=== 予選開始 [${ownedSet ? "所持SSRのみ" : "全SSR"}]: 対象 ${candidates.length}人から上位${topN}人を自動選出 ===`);
    if (candidates.length === 0) {
      console.log("  対象キャラが0人です。owned.json やステージ設定を確認してください。");
      return [];
    }

    const userTemplates = loadTemplates();
    const planTemplates = new Map();

    for (const plan of [...new Set(candidates.map((p) => p.plan))]) {
      const { cardPool, itemPool } = buildPlanPools(plan, includeR);
      const definedList = userTemplates[plan];

      if (Array.isArray(definedList) && definedList.length > 0) {
        console.log(`  [${plan}] templates.json の下地 ${definedList.length}パターンを読み込み、最適Pアイテムを探索中...`);
        const templates = [];
        for (let i = 0; i < definedList.length; i++) {
          const tpl = definedList[i];
          const rng = createSeededRng((i + 1) * 1000 + stage.id);
          const rawState = buildStateFromTemplate(tpl, plan, cardPool, itemPool, rng, maxSupportCards);
          const optState = await optimizeItemsOnly(baseLoadout, rawState, itemPool, 50);
          templates.push({ name: tpl.name || `テンプレ${i + 1}`, state: optState });
        }
        planTemplates.set(plan, templates);
      } else {
        console.log(`  [${plan}] テンプレ未登録のため ${PRELIM_PATTERNS}パターン自動生成中...`);
        const templates = [];
        for (let seed = 1; seed <= PRELIM_PATTERNS; seed++) {
          const rng = createSeededRng(seed * 1000 + stage.id);
          const init = createInitialState(null, null, null, cardPool, itemPool, rng, maxSupportCards);
          const template = await optimizeDeck(
            baseLoadout,
            init,
            false,
            false,
            cardPool,
            itemPool,
            [],
            1,
            15,
            true,
            15,
            3,
            DEFAULT_FAST_MARGIN,
            maxSupportCards
          );
          templates.push({ name: `自動#${seed}`, state: template });
        }
        planTemplates.set(plan, templates);
      }
    }

    const prelim = [];
    for (const pIdol of candidates) {
      const idolName = idolById.get(pIdol.idolId)?.name || "";
      const idolLoadout = withIdolParams(baseLoadout, idolName, baseParams, paramMode, stage);
      const templates = planTemplates.get(pIdol.plan);
      const { ownCards, ownItem } = getOwnAssets(pIdol);
      const ownCardCandidates = ownCards.length > 0 ? ownCards : [null];
      const subCards = getSubOwnCards(pIdol, ownedSet);

      const evalEntries = [];
      for (const ownCard of ownCardCandidates) {
        for (const subCard of subCards.length > 0 ? subCards : [ownCard]) {
          for (const { name: tplName, state: template } of templates) {
            const state = structuredClone(template);
            if (ownItem) state.items[0] = ownItem.id;
            if (ownCard) state.cards[0] = ownCard.id;
            if (subCard) state.cards[6] = subCard.id;
            const label = ownCards.length > 1 && ownCard ? `${tplName} / ${ownCard.name}` : tplName;
            evalEntries.push({ state, tplName: label, loadout: toLoadout(idolLoadout, state), runs: 250, seed: 1 });
          }
        }
      }

      const results = await evaluateBatch(evalEntries);
      let bestIdx = 0;
      for (let i = 1; i < results.length; i++) {
        if (results[i].avg > results[bestIdx].avg) bestIdx = i;
      }

      prelim.push({
        pIdol,
        score: results[bestIdx].avg,
        initState: evalEntries[bestIdx].state,
        tplName: evalEntries[bestIdx].tplName,
      });
    }

    prelim.sort((a, b) => b.score - a.score);
    const winners = prelim.slice(0, topN);

    console.log(`\n=== 予選突破 上位${winners.length}キャラ ===`);
    winners.forEach((w, i) => {
      const name = idolById.get(w.pIdol.idolId)?.name || `Idol#${w.pIdol.idolId}`;
      console.log(`  ${i + 1}位: ${name}【${w.pIdol.title}】(${w.pIdol.plan} / ${w.tplName}) 予選スコア: ${w.score}`);
    });

    return winners;
  }

  // デッキ→カスタム→サポカ→最終Pアイテム→最終評価→表示用レコード生成の共通パイプライン
  async function runPipeline({
    idolLoadout,
    startState,
    pIdol,
    displayLabel,
    hasOwnCard,
    hasOwnItem,
    cardPool,
    itemPool,
    subCardPool,
    opts,
  }) {
    const verifyRuns = Math.min(opts.finalRuns || 500, Math.max((opts.confirmRuns || 200) * 2, 600));
    const deckOptRaw = await optimizeDeck(
      idolLoadout,
      startState,
      hasOwnCard,
      hasOwnItem,
      cardPool,
      itemPool,
      subCardPool,
      opts.passes,
      opts.fastRuns,
      false,
      opts.confirmRuns,
      opts.confirmTopK,
      opts.fastMargin,
      opts.maxSupportCards
    );
    const deckOpt = await verifyOrRollback(idolLoadout, startState, deckOptRaw, verifyRuns, 7001, "デッキ探索");
    const customOptRaw = await optimizeCustomizations(
      idolLoadout,
      deckOpt,
      opts.maxCustomCards,
      opts.fastRuns,
      opts.customMaxMap,
      opts.confirmRuns,
      opts.confirmTopK,
      opts.fastMargin
    );
    const customOpt = await verifyOrRollback(idolLoadout, deckOpt, customOptRaw, verifyRuns, 7002, "カスタム最適化");
    const supportOptRaw = await optimizeSupportCardsWithCustoms(
      idolLoadout,
      customOpt,
      cardPool,
      opts.fastRuns,
      opts.customMaxMap,
      opts.confirmRuns,
      opts.confirmTopK,
      opts.fastMargin,
      opts.maxSupportCards
    );
    const supportOpt = await verifyOrRollback(idolLoadout, customOpt, supportOptRaw, verifyRuns, 7003, "サポカ再最適化");
    const refinedOptRaw = await refineUncustomizedCards(
      idolLoadout,
      supportOpt,
      hasOwnCard,
      cardPool,
      opts.fastRuns,
      opts.confirmRuns,
      opts.confirmTopK,
      opts.fastMargin
    );
    const refinedOpt = await verifyOrRollback(idolLoadout, supportOpt, refinedOptRaw, verifyRuns, 7004, "仕上げ再探索");
    const fullOptRaw = await optimizeItemsOnly(
      idolLoadout,
      refinedOpt,
      itemPool,
      Math.max(opts.fastRuns, 60),
      Math.max(opts.confirmRuns, 200),
      hasOwnItem ? 1 : 0,
      false,
      Math.max(opts.confirmTopK, 3),
      opts.fastMargin
    );
    let fullOpt = await verifyOrRollback(idolLoadout, refinedOpt, fullOptRaw, verifyRuns, 7005, "最終Pアイテム");

    const stageSnapshots = [
      { label: "初期構成", state: startState },
      { label: "デッキ探索", state: deckOpt },
      { label: "カスタム最適化", state: customOpt },
      { label: "サポカ再最適化", state: supportOpt },
      { label: "仕上げ再探索", state: refinedOpt },
      { label: "最終Pアイテム", state: fullOpt },
    ];
    const uniqueSnapshots = [];
    for (const snap of stageSnapshots) {
      if (!isWithinMaxCost(snap.state)) continue;
      if (!uniqueSnapshots.some((u) => isSameState(u.state, snap.state))) uniqueSnapshots.push(snap);
    }
    if (uniqueSnapshots.length === 0) uniqueSnapshots.push({ label: "最終Pアイテム", state: fullOpt });
    const snapResults = await evaluateBatch(uniqueSnapshots.map((s) => ({ loadout: toLoadout(idolLoadout, s.state), runs: opts.finalRuns, seed: FINAL_EVAL_SEED })));
    let bestSnapIdx = 0;
    for (let i = 1; i < snapResults.length; i++) {
      if (snapResults[i].avg > snapResults[bestSnapIdx].avg) bestSnapIdx = i;
    }
    const chosenSnap = uniqueSnapshots[bestSnapIdx];
    const finalStats = snapResults[bestSnapIdx];
    if (!isSameState(chosenSnap.state, fullOpt)) {
      const fullIdx = uniqueSnapshots.findIndex((s) => isSameState(s.state, fullOpt));
      const fullAvg = fullIdx >= 0 ? snapResults[fullIdx].avg : "?";
      console.log("  [最終選抜] 最終状態より「" + chosenSnap.label + "」が優秀なため採用 (" + fullAvg + " -> " + finalStats.avg + ")");
      fullOpt = chosenSnap.state;
    }
    const finalLoadout = toLoadout(idolLoadout, fullOpt);
    const [vo, da, vi] = idolLoadout.params;

    return {
      state: fullOpt,
      record: {
        キャラ: displayLabel,
        サブ衣装: getSubIdolLabel(fullOpt.cards[6], pIdol),
        ステ: `${vo}/${da}/${vi}`,
        平均スコア: finalStats.avg,
        下振れ20: finalStats.p20,
        上振れ90: finalStats.p90,
        最適Pアイテム: fullOpt.items.map((id) => itemById.get(id)?.name).join(", "),
        メイン: fullOpt.cards
          .slice(0, 6)
          .map((id, i) => formatCardWithCustom(id, fullOpt.customs[i]))
          .join(", "),
        サブ: fullOpt.cards
          .slice(6, 12)
          .map((id, i) => formatCardWithCustom(id, fullOpt.customs[i + 6]))
          .join(", "),
        URL: `https://gktools.ris.moe/ja/simulator/?${loadoutToSearchParams(finalLoadout).toString()}`,
      },
    };
  }

  async function runForStage(stageId, stageLabel, cfg) {
    const stage = getStageById(stageId);
    if (!stage) {
      console.warn(`ステージID ${stageId} が見つかりません。スキップします。`);
      return null;
    }

    const paramMode = cfg.paramMode || "fixed";
    const ownedSet = loadOwnedSet(cfg.onlyOwned);
    console.log("\n########################################################");
    console.log(`  ${stageLabel} (ID: ${stageId} / プラン: ${stage.plan || "free"} / ステ割当: ${paramMode})`);
    console.log("########################################################");

    const baseLoadout = loadoutFromQuery(
      `stage=${stageId}&support_bonus=${cfg.supportBonus}&params=${cfg.params.join("-")}`
    );
    const summary = [];

    const opts = {
      passes: cfg.search?.passes ?? 2,
      fastRuns: cfg.search?.fastRuns ?? 20,
      confirmRuns: cfg.search?.confirmRuns ?? 150,
      confirmTopK: cfg.search?.confirmTopK ?? 3,
      fastMargin: cfg.search?.fastMargin ?? DEFAULT_FAST_MARGIN,
      finalRuns: cfg.search?.finalRuns ?? 500,
      includeR: cfg.search?.includeR ?? false,
      maxCustomCards: cfg.search?.maxCustomPerCard ?? 2,
      maxSupportCards: cfg.search?.maxSupportCards ?? 1,
      customMaxMap: loadCustomMaxMap(cfg.customMaxOverrides || {}),
    };

    activeMaxCost = cfg.maxCost ?? 858;
    if (stage.plan === "anomaly") {
      opts.passes = cfg.search?.anomalyPasses ?? 1;
      opts.confirmRuns = Math.min(opts.confirmRuns, cfg.search?.anomalyConfirmRuns ?? 120);
      opts.confirmTopK = Math.min(opts.confirmTopK, cfg.search?.anomalyConfirmTopK ?? 3);
      console.log("  [アノマリー調整] passes=" + opts.passes + " / confirmRuns=" + opts.confirmRuns + " / confirmTopK=" + opts.confirmTopK + " / maxCost=" + activeMaxCost);
    }

    const targetEntries =
      cfg.pIdolIds === "auto"
        ? await selectTopSSR(
            stage,
            baseLoadout,
            cfg.onlyOwned ? (cfg.autoTopNOwned ?? 5) : (cfg.autoTopNAll ?? 8),
            opts.includeR,
            ownedSet,
            cfg.params,
            paramMode,
            opts.maxSupportCards
          )
        : cfg.pIdolIds.map((id) => ({ pIdol: PIdols.getById(id), initState: null })).filter((e) => e.pIdol);

    for (const { pIdol, initState: presetState } of targetEntries) {
      const idolName = idolById.get(pIdol.idolId)?.name || `Idol#${pIdol.idolId}`;
      const label = `${idolName}【${pIdol.title}】(${pIdol.plan})`;
      const idolLoadout = withIdolParams(baseLoadout, idolName, cfg.params, paramMode, stage);
      const [vo, da, vi] = idolLoadout.params;

      const { ownCard, ownCards, ownItem } = getOwnAssets(pIdol);
      const subCardPool = getSubOwnCards(pIdol, ownedSet);
      const { cardPool, itemPool } = buildPlanPools(pIdol.plan, opts.includeR);
      console.log(
        `\n▶ 本選ガチ探索: ${label} [Vo:${vo} / Da:${da} / Vi:${vi}] (サブ候補: ${subCardPool.length}種 / サポカ上限: ${opts.maxSupportCards}枚)`
      );

      let startState = presetState;
      if (!startState) {
        const baseInit = createInitialState(
          ownCard,
          subCardPool[0] || ownCard,
          ownItem,
          cardPool,
          itemPool,
          createSeededRng(pIdol.id),
          opts.maxSupportCards
        );
        if (ownCards.length >= 2) {
          const initEntries = [];
          for (const oc of ownCards) {
            for (const sc of subCardPool.length > 0 ? subCardPool : ownCards) {
              const cand = structuredClone(baseInit);
              cand.cards[0] = oc.id;
              cand.cards[6] = sc.id;
              initEntries.push({ state: cand, loadout: toLoadout(idolLoadout, cand), runs: 150, seed: 1 });
            }
          }
          const initResults = await evaluateBatch(initEntries);
          let bestIdx = 0;
          for (let i = 1; i < initResults.length; i++) {
            if (initResults[i].avg > initResults[bestIdx].avg) bestIdx = i;
          }
          startState = initEntries[bestIdx].state;
        } else {
          startState = baseInit;
        }
      }

      const mainRes = await runPipeline({
        idolLoadout,
        startState,
        pIdol,
        displayLabel: label,
        hasOwnCard: !!ownCard,
        hasOwnItem: !!ownItem,
        cardPool,
        itemPool,
        subCardPool,
        opts,
      });
      summary.push(mainRes.record);

      if (ownCards.length >= 2) {
        const isAlreadyBothOwn =
          cardById.get(mainRes.state.cards[0])?.pIdolId === pIdol.id &&
          cardById.get(mainRes.state.cards[6])?.pIdolId === pIdol.id &&
          mainRes.state.cards[0] !== mainRes.state.cards[6];

        if (!isAlreadyBothOwn) {
          console.log(`  ↳ 両面ガラクタロード版も追加探索: ${label}`);
          const makePair = (a, b) => {
            const st = structuredClone(startState);
            st.cards[0] = a.id;
            st.customs[0] = {};
            st.cards[6] = b.id;
            st.customs[6] = {};
            return st;
          };
          const pairA = makePair(ownCards[0], ownCards[1]);
          const pairB = makePair(ownCards[1], ownCards[0]);
          const [resA, resB] = await evaluateBatch([
            { loadout: toLoadout(idolLoadout, pairA), runs: 200, seed: 1 },
            { loadout: toLoadout(idolLoadout, pairB), runs: 200, seed: 1 },
          ]);

          const bothRes = await runPipeline({
            idolLoadout,
            startState: resB.avg > resA.avg ? pairB : pairA,
            pIdol,
            displayLabel: `${label} [両面]`,
            hasOwnCard: true,
            hasOwnItem: !!ownItem,
            cardPool,
            itemPool,
            subCardPool: [],
            opts,
          });
          summary.push(bothRes.record);
        }
      }
    }

    summary.sort((a, b) => b.平均スコア - a.平均スコア);

    console.log(`\n========================================================`);
    console.log(`  ★ ${stageLabel} (ID:${stageId}) 最適編成ランキング`);
    console.log(`========================================================`);
    console.table(
      summary.map((s) => ({
        キャラ: s.キャラ,
        サブ衣装: s.サブ衣装,
        "Vo/Da/Vi": s.ステ,
        平均スコア: s.平均スコア,
        "下振れ(20%)": s.下振れ20,
        "上振れ(90%)": s.上振れ90,
        最適Pアイテム: s.最適Pアイテム,
      }))
    );

    console.log(`\n--- ${stageLabel} の最適デッキ＆カスタム詳細 ---`);
    summary.forEach((s, i) => {
      console.log(`\n[${i + 1}位] ${s.キャラ} [Vo/Da/Vi: ${s.ステ}] (平均: ${s.平均スコア} / 下振れ: ${s.下振れ20})`);
      console.log(`  サブ衣装 : ${s.サブ衣装}`);
      console.log(`  Pアイテム: ${s.最適Pアイテム}`);
      console.log(`  メイン   : [${s.メイン}]`);
      console.log(`  サブ     : [${s.サブ}]`);
      console.log(`  URL      : ${s.URL}`);
    });

    return { stageLabel, stageId, top: summary[0] || null };
  }

  // エントリーポイント
  const cfg = JSON.parse(readFileSync("my-optimizer/auto-config.json", "utf8"));
  const [argStage, argMode, argParamMode] = process.argv.slice(2);

  if (argMode === "all") cfg.onlyOwned = false;
  else if (argMode === "owned") cfg.onlyOwned = true;
  if (argParamMode === "idol" || argParamMode === "stage" || argParamMode === "fixed") {
    cfg.paramMode = argParamMode;
  }

  const stageIds = cfg.stageIds || (cfg.stageId ? [cfg.stageId] : []);
  const rawTarget = argStage ?? cfg.targetStage ?? "all";
  const target = rawTarget === "all" ? "all" : Number(rawTarget);

  const runList =
    target === "all"
      ? stageIds.map((id, idx) => ({ id, label: `ステージ${idx + 1}` }))
      : typeof target === "number" && target >= 1 && target <= stageIds.length
        ? [{ id: stageIds[target - 1], label: `ステージ${target}` }]
        : [{ id: Number(target), label: `ステージ(ID:${target})` }];

  const workerCount = Math.max(1, Math.min(cfg.search?.workers ?? cpus().length, 20));
  evalPool = new EvalPool(workerCount);
  console.log(`[並列実行] ワーカー数: ${workerCount} / 上位再確認(confirmTopK): ${cfg.search?.confirmTopK ?? 3}`);

  try {
    const allStageTops = [];
    for (const item of runList) {
      const res = await runForStage(item.id, item.label, cfg);
      if (res) allStageTops.push(res);
    }

    if (allStageTops.length > 1) {
      console.log("\n========================================================");
      console.log("  ★ 全ステージ 1位まとめ");
      console.log("========================================================");
      console.table(
        allStageTops.map((r) => ({
          ステージ: `${r.stageLabel} (ID:${r.stageId})`,
          "1位キャラ": r.top ? r.top.キャラ : "なし",
          サブ衣装: r.top ? r.top.サブ衣装 : "-",
          平均スコア: r.top ? r.top.平均スコア : 0,
          "下振れ(20%)": r.top ? r.top.下振れ20 : 0,
        }))
      );
    }
  } finally {
    await evalPool.destroy();
  }
}