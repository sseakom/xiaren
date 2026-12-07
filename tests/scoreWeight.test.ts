import assert from 'assert';
import { test } from 'vitest';
import {
  computeGlobalScore,
  buildMetricScale,
  normalizeWeights,
  parseWeights,
  ratingPartOf,
  DEFAULT_SCORE_WEIGHTS,
  RATING_WEIGHT,
  POPULARITY_WEIGHT,
  STOCK_MIX,
  DEFAULT_GROWTH_MIX,
  normalizeGrowthMix,
  blendMetric,
  MetricScale,
} from '@/utils/scoreWeight';

/** 老快照（无 growth 字段）的 scale 字面量，补齐新增的日增基准为 0 */
const legacyScale = (play: number, like: number, danmaku: number): MetricScale => ({
  play, like, danmaku, playGrowth: 0, likeGrowth: 0, danmakuGrowth: 0,
});

// 全局评分权重算法单测（纯函数，无 Taro 依赖）

function testNormalizeWeightsScalesToHundred() {
  const w = normalizeWeights({ play: 2, like: 1, danmaku: 1 });
  assert.equal(w.play, 50);
  assert.equal(w.like, 25);
  assert.equal(w.danmaku, 25);
}

function testNormalizeWeightsClampsAndFallsBack() {
  // 负数/NaN → 该项回退默认值，再整体归一化到 100：play=40 like=30 danmaku=10 → 50/37.5/12.5
  const w = normalizeWeights({ play: -1, like: NaN, danmaku: 10 });
  assert.equal(w.play, 50);
  assert.equal(w.like, 37.5);
  assert.equal(w.danmaku, 12.5);
  assert.equal(w.play + w.like + w.danmaku, 100);
  // 超过 100 的值被 clamp 到 100
  const clamped = normalizeWeights({ play: 500, like: 0, danmaku: 0 });
  assert.equal(clamped.play, 100);
  assert.equal(clamped.like, 0);
  // 全 0 → 回退默认
  const zero = normalizeWeights({ play: 0, like: 0, danmaku: 0 });
  assert.deepEqual(zero, DEFAULT_SCORE_WEIGHTS);
  // null/undefined → 默认
  assert.deepEqual(normalizeWeights(null), DEFAULT_SCORE_WEIGHTS);
  assert.deepEqual(normalizeWeights(undefined), DEFAULT_SCORE_WEIGHTS);
}

function testParseWeightsRejectsGarbage() {
  assert.deepEqual(parseWeights(null), DEFAULT_SCORE_WEIGHTS);
  assert.deepEqual(parseWeights('abc'), DEFAULT_SCORE_WEIGHTS);
  assert.deepEqual(parseWeights({ play: 'x', like: 1, danmaku: 1 }), DEFAULT_SCORE_WEIGHTS);
  assert.deepEqual(parseWeights({ play: '50', like: '50', danmaku: '0' }), { play: 50, like: 50, danmaku: 0 });
}

function testBuildMetricScaleUsesMax() {
  const scale = buildMetricScale([
    { play_count: 100, like_count: 10, danmaku_count: 0, play_growth: 5, like_growth: 1, danmaku_growth: 0 },
    { play_count: 300, like_count: 5, danmaku_count: 7, play_growth: 20, like_growth: 3, danmaku_growth: 9 },
    { play_count: 'bad' as any, like_count: -1, danmaku_count: 2 },
  ]);
  assert.equal(scale.play, 300);
  assert.equal(scale.like, 10);
  assert.equal(scale.danmaku, 7);
  // 日增基准独立取 max
  assert.equal(scale.playGrowth, 20);
  assert.equal(scale.likeGrowth, 3);
  assert.equal(scale.danmakuGrowth, 9);
  // 空输入 → 全 0
  assert.deepEqual(buildMetricScale([]), { play: 0, like: 0, danmaku: 0, playGrowth: 0, likeGrowth: 0, danmakuGrowth: 0 });
}

function testTopOfEveryMetricGetsFullPopularity() {
  const scale = legacyScale(1000, 500, 100);
  const r = computeGlobalScore(
    { play_count: 1000, like_count: 500, danmaku_count: 100, score: 8 },
    DEFAULT_SCORE_WEIGHTS,
    scale,
  );
  // 三项都为 top1 → 热度满分 10；总分 = 0.7×8 + 0.3×10 = 8.6
  assert.equal(r.popularityPart, 10);
  assert.equal(r.total, 8.6);
  assert.equal(Math.round(RATING_WEIGHT * 10), 7);
  assert.equal(Math.round(POPULARITY_WEIGHT * 10), 3);
}

function testWeightsChangeRanking() {
  const scale = legacyScale(1000, 500, 100);
  const a = { play_count: 1000, like_count: 0, danmaku_count: 0, score: 5 };
  const b = { play_count: 0, like_count: 500, danmaku_count: 0, score: 5 };
  // 只看播放 → a 胜；只看点赞 → b 胜
  const playOnly = computeGlobalScore(a, { play: 100, like: 0, danmaku: 0 }, scale);
  const aPlay = playOnly.total;
  const bPlay = computeGlobalScore(b, { play: 100, like: 0, danmaku: 0 }, scale).total;
  assert.ok(aPlay > bPlay, `play-only: a=${aPlay} b=${bPlay}`);
  const aLike = computeGlobalScore(a, { play: 0, like: 100, danmaku: 0 }, scale).total;
  const bLike = computeGlobalScore(b, { play: 0, like: 100, danmaku: 0 }, scale).total;
  assert.ok(bLike > aLike, `like-only: a=${aLike} b=${bLike}`);
}

function testWeightsActuallyShiftScore() {
  // 同一视频，调高弹幕权重后弹幕贡献应上升、播放贡献应下降
  const scale = legacyScale(1000, 500, 100);
  const item = { play_count: 1000, like_count: 0, danmaku_count: 100, score: 5 };
  const heavyPlay = computeGlobalScore(item, { play: 90, like: 0, danmaku: 10 }, scale);
  const heavyDanmaku = computeGlobalScore(item, { play: 10, like: 0, danmaku: 90 }, scale);
  assert.ok(heavyDanmaku.contributions.danmaku > heavyPlay.contributions.danmaku);
  assert.ok(heavyPlay.contributions.play > heavyDanmaku.contributions.play);
  // 两者总分都落在合法区间
  [heavyPlay.total, heavyDanmaku.total].forEach((t) => {
    assert.ok(t >= 0 && t <= 10, `total=${t}`);
  });
}

function testZeroScaleYieldsZeroPopularity() {
  const r = computeGlobalScore(
    { play_count: 10, like_count: 10, danmaku_count: 10, score: 7 },
    DEFAULT_SCORE_WEIGHTS,
    legacyScale(0, 0, 0),
  );
  assert.equal(r.popularityPart, 0);
  // 函数内保留一位小数：0.7 × 7 = 4.9
  assert.equal(r.total, 4.9);
}

function testMissingScoreCountsAsZero() {
  const r = computeGlobalScore(
    { play_count: 0, like_count: 0, danmaku_count: 0 },
    DEFAULT_SCORE_WEIGHTS,
    legacyScale(100, 100, 100),
  );
  assert.equal(r.ratingPart, 0);
  assert.equal(r.total, 0);
  assert.equal(ratingPartOf(undefined), 0);
  assert.equal(ratingPartOf('x'), 0);
  assert.equal(ratingPartOf(12), 10); // clamp 到 10
}

function testTotalIsOneDecimal() {
  const r = computeGlobalScore(
    { play_count: 123, like_count: 45, danmaku_count: 6, score: 6.37 },
    { play: 41, like: 32, danmaku: 27 },
    legacyScale(98765, 4321, 999),
  );
  assert.equal(r.total, Math.round(r.total * 10) / 10);
}

// ---------- 日增（growth）混合 ----------

function testGrowthBlendsWithStock() {
  // 存量相同、日增不同 → 日增高的热度更高
  const scale = buildMetricScale([
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 100, like_growth: 0, danmaku_growth: 0 },
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 0, like_growth: 0, danmaku_growth: 0 },
  ]);
  const hot = computeGlobalScore(
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 100, score: 5 },
    { play: 100, like: 0, danmaku: 0 }, scale,
  );
  const cold = computeGlobalScore(
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 0, score: 5 },
    { play: 100, like: 0, danmaku: 0 }, scale,
  );
  // 存量都是 top1 → norm = STOCK_MIX × 1 + (1 - STOCK_MIX) × {1|0}
  assert.equal(hot.popularityPart, 10);
  assert.equal(cold.popularityPart, Math.round(STOCK_MIX * 100) / 10);
  assert.ok(hot.total > cold.total, `hot=${hot.total} cold=${cold.total}`);
}

function testGrowthLetsRisingOutrankBigger() {
  // B 存量是 A 的 2 倍，但 A 日增是 B 的 10 倍 → A 热度应更高（log 压缩 + 混合）
  const scale = buildMetricScale([
    { play_count: 2000000, like_count: 0, danmaku_count: 0, play_growth: 100, like_growth: 0, danmaku_growth: 0 },
    { play_count: 1000000, like_count: 0, danmaku_count: 0, play_growth: 10000, like_growth: 0, danmaku_growth: 0 },
  ]);
  const rising = computeGlobalScore(
    { play_count: 1000000, like_count: 0, danmaku_count: 0, play_growth: 10000, score: 5 },
    { play: 100, like: 0, danmaku: 0 }, scale,
  );
  const bigButCold = computeGlobalScore(
    { play_count: 2000000, like_count: 0, danmaku_count: 0, play_growth: 100, like_growth: 0, danmaku_growth: 0 },
    { play: 100, like: 0, danmaku: 0 }, scale,
  );
  assert.ok(rising.popularityPart > bigButCold.popularityPart,
    `rising=${rising.popularityPart} bigButCold=${bigButCold.popularityPart}`);
}

function testNoGrowthDataFallsBackToStockOnly() {
  // 快照里没有任何 growth 字段 → growthMax 全 0 → 不砍半，退化成纯存量
  const items = [
    { play_count: 1000, like_count: 0, danmaku_count: 0, score: 5 },
    { play_count: 500, like_count: 0, danmaku_count: 0, score: 5 },
  ];
  const scale = buildMetricScale(items);
  assert.equal(scale.playGrowth, 0);
  const r = computeGlobalScore(items[0], { play: 100, like: 0, danmaku: 0 }, scale);
  assert.equal(r.popularityPart, 10); // 存量 top1 → 满分，而非 STOCK_MIX × 10
}

function testPartialGrowthDataDoesNotPenalizeColdVideos() {
  // 只有部分视频有 growth（其余从未被刷新过）：有 growth 但为 0 的视频，日增侧归一化为 0，这是「合法的 0 增长」；
  // 完全没有 growth 字段的视频，日增侧也按 0 —— 两者应得到相同的热度，不能因为「没字段」反而更高
  const withZero = { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 0, like_growth: 0, danmaku_growth: 0, score: 5 };
  const noField = { play_count: 1000, like_count: 0, danmaku_count: 0, score: 5 };
  const scale = buildMetricScale([
    withZero,
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 50, like_growth: 0, danmaku_growth: 0 },
  ]);
  const a = computeGlobalScore(withZero, { play: 100, like: 0, danmaku: 0 }, scale);
  const b = computeGlobalScore(noField, { play: 100, like: 0, danmaku: 0 }, scale);
  assert.equal(a.popularityPart, b.popularityPart);
}

test('normalizeWeights 按总和缩放到 100', testNormalizeWeightsScalesToHundred);
test('normalizeWeights 非法值回退默认', testNormalizeWeightsClampsAndFallsBack);
test('parseWeights 拒绝垃圾数据', testParseWeightsRejectsGarbage);
test('buildMetricScale 取各项最大值', testBuildMetricScaleUsesMax);
test('三项都 top1 → 热度满分', testTopOfEveryMetricGetsFullPopularity);
test('权重变化会改变排序', testWeightsChangeRanking);
test('权重变化会实际移动分数', testWeightsActuallyShiftScore);
test('scale 全 0 → 热度 0', testZeroScaleYieldsZeroPopularity);
test('缺失打分按 0 计', testMissingScoreCountsAsZero);
test('总分保留一位小数', testTotalIsOneDecimal);
test('日增与存量按 STOCK_MIX 混合', testGrowthBlendsWithStock);
test('高日增可反超更大存量', testGrowthLetsRisingOutrankBigger);
test('无 growth 数据时退化为纯存量', testNoGrowthDataFallsBackToStockOnly);
test('growth=0 与无 growth 字段热度一致', testPartialGrowthDataDoesNotPenalizeColdVideos);

// ===== 日增占比（growthMix）可调 =====

function testGrowthMixZeroIsStockOnly() {
  // growthMix = 0 → 完全忽略日增，两条存量相同的视频热度一致
  const scale = buildMetricScale([
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 100, like_growth: 0, danmaku_growth: 0 },
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 0, like_growth: 0, danmaku_growth: 0 },
  ]);
  const hot = computeGlobalScore(
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 100, score: 5 },
    { play: 100, like: 0, danmaku: 0 }, scale, 0,
  );
  const cold = computeGlobalScore(
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 0, score: 5 },
    { play: 100, like: 0, danmaku: 0 }, scale, 0,
  );
  assert.equal(hot.popularityPart, 10);
  assert.equal(cold.popularityPart, 10);
}

function testGrowthMixHundredIgnoresStock() {
  // growthMix = 100 → 完全看增速：存量很大但增速为 0 的，热度为 0
  const scale = buildMetricScale([
    { play_count: 2000000, like_count: 0, danmaku_count: 0, play_growth: 100, like_growth: 0, danmaku_growth: 0 },
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 10000, like_growth: 0, danmaku_growth: 0 },
  ]);
  const bigButCold = computeGlobalScore(
    { play_count: 2000000, like_count: 0, danmaku_count: 0, play_growth: 100, score: 5 },
    { play: 100, like: 0, danmaku: 0 }, scale, 100,
  );
  assert.equal(bigButCold.popularityPart, Number((10 * Math.log1p(100) / Math.log1p(10000)).toFixed(1)));
  const topRising = computeGlobalScore(
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 10000, score: 5 },
    { play: 100, like: 0, danmaku: 0 }, scale, 100,
  );
  assert.equal(topRising.popularityPart, 10);
}

function testGrowthMixChangesRanking() {
  // 同一批数据：看存量时 A 前，看增速时 B 前
  const a = { play_count: 2000000, like_count: 0, danmaku_count: 0, play_growth: 100, score: 5 };
  const b = { play_count: 1000000, like_count: 0, danmaku_count: 0, play_growth: 10000, score: 5 };
  const scale = buildMetricScale([a, b]);
  const w = { play: 100, like: 0, danmaku: 0 };
  const stockOnly = computeGlobalScore(a, w, scale, 0).total - computeGlobalScore(b, w, scale, 0).total;
  const growthOnly = computeGlobalScore(a, w, scale, 100).total - computeGlobalScore(b, w, scale, 100).total;
  assert.ok(stockOnly > 0, `看存量时 A 应更高，diff=${stockOnly}`);
  assert.ok(growthOnly < 0, `看增速时 B 应更高，diff=${growthOnly}`);
}

function testGrowthMixDefaultMatchesLegacy() {
  // 不传 growthMix 与显式传 50 结果一致（向后兼容）
  const item = { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 100, score: 5 };
  const scale = buildMetricScale([
    item,
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 0, like_growth: 0, danmaku_growth: 0 },
  ]);
  const implicit = computeGlobalScore(item, { play: 100, like: 0, danmaku: 0 }, scale);
  const explicit = computeGlobalScore(item, { play: 100, like: 0, danmaku: 0 }, scale, DEFAULT_GROWTH_MIX * 100);
  assert.equal(implicit.popularityPart, explicit.popularityPart);
}

function testGrowthMixOutOfRangeIsClamped() {
  const item = { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 100, score: 5 };
  const scale = buildMetricScale([
    item,
    { play_count: 1000, like_count: 0, danmaku_count: 0, play_growth: 0, like_growth: 0, danmaku_growth: 0 },
  ]);
  const w = { play: 100, like: 0, danmaku: 0 };
  const over = computeGlobalScore(item, w, scale, 999);
  const full = computeGlobalScore(item, w, scale, 100);
  const under = computeGlobalScore(item, w, scale, -5);
  const zero = computeGlobalScore(item, w, scale, 0);
  assert.equal(over.popularityPart, full.popularityPart);
  assert.equal(under.popularityPart, zero.popularityPart);
}

function testGrowthMixNoGrowthDataStillStockOnly() {
  // 没有任何 growth 字段时，无论 growthMix 多大都退化为纯存量（不砍半）
  const items = [
    { play_count: 1000, like_count: 0, danmaku_count: 0, score: 5 },
    { play_count: 500, like_count: 0, danmaku_count: 0, score: 5 },
  ];
  const scale = buildMetricScale(items);
  const r0 = computeGlobalScore(items[0], { play: 100, like: 0, danmaku: 0 }, scale, 0);
  const r100 = computeGlobalScore(items[0], { play: 100, like: 0, danmaku: 0 }, scale, 100);
  assert.equal(r0.popularityPart, 10);
  assert.equal(r100.popularityPart, 10);
}

function testNormalizeGrowthMix() {
  assert.equal(normalizeGrowthMix(undefined), DEFAULT_GROWTH_MIX);
  assert.equal(normalizeGrowthMix('abc'), DEFAULT_GROWTH_MIX);
  assert.equal(normalizeGrowthMix(null), DEFAULT_GROWTH_MIX);
  assert.equal(normalizeGrowthMix(''), DEFAULT_GROWTH_MIX); // Taro storage 空值
  assert.equal(normalizeGrowthMix('30'), 0.3);
  assert.equal(normalizeGrowthMix(150), 1);
  assert.equal(normalizeGrowthMix(-1), 0);
}

function testBlendMetricMix() {
  // 直接验证 blendMetric 线性混合
  const s = blendMetric(100, 100, 0, 100, 0.25);
  assert.equal(s, 0.75);
  const g = blendMetric(0, 100, 100, 100, 0.25);
  assert.equal(g, 0.25);
}

test('growthMix=0 → 纯存量', testGrowthMixZeroIsStockOnly);
test('growthMix=100 → 纯日增', testGrowthMixHundredIgnoresStock);
test('growthMix 会改变排序', testGrowthMixChangesRanking);
test('不传 growthMix 与 50 一致（向后兼容）', testGrowthMixDefaultMatchesLegacy);
test('growthMix 越界被收敛', testGrowthMixOutOfRangeIsClamped);
test('无 growth 数据时 growthMix 无效、仍为纯存量', testGrowthMixNoGrowthDataStillStockOnly);
test('normalizeGrowthMix 收敛与回退', testNormalizeGrowthMix);
test('blendMetric 线性混合', testBlendMetricMix);

// ===== 趋势分（趋势榜）=====

import { trendScoreOf, TREND_WEIGHTS } from '@/utils/scoreWeight';

const trendScale: MetricScale = {
  play: 1000, like: 100, danmaku: 50,
  playGrowth: 200, likeGrowth: 20, danmakuGrowth: 10,
};

test('trendScoreOf: 按播放0.5/点赞0.3/弹幕0.2 归一化加权', () => {
  // 播放日增 100/200=0.5, 点赞 10/20=0.5, 弹幕 5/10=0.5 → 0.5
  assert.strictEqual(
    trendScoreOf({ play_count: 0, like_count: 0, danmaku_count: 0, play_growth: 100, like_growth: 10, danmaku_growth: 5 }, trendScale),
    0.5,
  );
  // 只涨播放：200/200=1 → 0.5
  assert.strictEqual(
    trendScoreOf({ play_count: 0, like_count: 0, danmaku_count: 0, play_growth: 200, like_growth: 0, danmaku_growth: 0 }, trendScale),
    TREND_WEIGHTS.play,
  );
});

test('trendScoreOf: 没有日增数据为 0，不上榜', () => {
  assert.strictEqual(trendScoreOf({ play_count: 99999, like_count: 999, danmaku_count: 99 }, trendScale), 0);
  assert.strictEqual(trendScoreOf({ play_count: 1, like_count: 1, danmaku_count: 1, play_growth: 0, like_growth: 0, danmaku_growth: 0 }, trendScale), 0);
});

test('trendScoreOf: 全库无日增基准（老快照）时安全返回 0', () => {
  const emptyScale = { play: 1, like: 1, danmaku: 1, playGrowth: 0, likeGrowth: 0, danmakuGrowth: 0 };
  assert.strictEqual(trendScoreOf({ play_count: 1, like_count: 1, danmaku_count: 1, play_growth: 999, like_growth: 999, danmaku_growth: 999 }, emptyScale), 0);
});
