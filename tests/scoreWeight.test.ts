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
} from '@/utils/scoreWeight';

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
    { play_count: 100, like_count: 10, danmaku_count: 0 },
    { play_count: 300, like_count: 5, danmaku_count: 7 },
    { play_count: 'bad' as any, like_count: -1, danmaku_count: 2 },
  ]);
  assert.equal(scale.play, 300);
  assert.equal(scale.like, 10);
  assert.equal(scale.danmaku, 7);
  // 空输入 → 全 0
  assert.deepEqual(buildMetricScale([]), { play: 0, like: 0, danmaku: 0 });
}

function testTopOfEveryMetricGetsFullPopularity() {
  const scale = { play: 1000, like: 500, danmaku: 100 };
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
  const scale = { play: 1000, like: 500, danmaku: 100 };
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
  const scale = { play: 1000, like: 500, danmaku: 100 };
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
    { play: 0, like: 0, danmaku: 0 },
  );
  assert.equal(r.popularityPart, 0);
  // 函数内保留一位小数：0.7 × 7 = 4.9
  assert.equal(r.total, 4.9);
}

function testMissingScoreCountsAsZero() {
  const r = computeGlobalScore(
    { play_count: 0, like_count: 0, danmaku_count: 0 },
    DEFAULT_SCORE_WEIGHTS,
    { play: 100, like: 100, danmaku: 100 },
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
    { play: 98765, like: 4321, danmaku: 999 },
  );
  assert.equal(r.total, Math.round(r.total * 10) / 10);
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
