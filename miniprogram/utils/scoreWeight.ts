// 全局评分权重工具（纯函数，无 Taro 依赖，可直接被单测 import）
//
// 背景：animations.score 是服务端离线维护的「用户打分」贝叶斯综合分（0-10）。
// 播放量 / 点赞 / 弹幕 原本只是展示字段，不参与评分。
// 本模块让用户自定义三项热度指标的权重，与打分合成一个「全局评分」，
// 用于「评分」tab 排行榜与卡片角标。所有计算在前端快照上实时完成，不改服务端 WR。

export type MetricKey = 'play' | 'like' | 'danmaku';
export type MetricField = 'play_count' | 'like_count' | 'danmaku_count';

/** 三项热度指标权重（0-100），用户自定义，存储时会归一化为总和 100 */
export interface ScoreWeights {
  play: number;
  like: number;
  danmaku: number;
}

/** 默认权重：播放略高，点赞与弹幕持平 */
export const DEFAULT_SCORE_WEIGHTS: ScoreWeights = {
  play: 40,
  like: 30,
  danmaku: 30,
};

/** 权重存储 key（Taro storage） */
export const SCORE_WEIGHTS_STORAGE_KEY = 'score_weights';

/** 三项指标的可读配置（评分 tab 的权重面板用） */
export const METRIC_META: { key: MetricKey; label: string; field: MetricField }[] = [
  { key: 'play', label: '播放量', field: 'play_count' },
  { key: 'like', label: '点赞', field: 'like_count' },
  { key: 'danmaku', label: '弹幕', field: 'danmaku_count' },
];

/** 热度指标快照（计算全局评分只需要这三个字段） */
export interface MetricSource {
  play_count: number;
  like_count: number;
  danmaku_count: number;
}

/** 全局评分结果 */
export interface GlobalScoreResult {
  /** 全局评分（0-10），一位小数 */
  total: number;
  /** 用户打分部分（0-10），无打分时为 0 */
  ratingPart: number;
  /** 热度部分（0-10），按用户权重合成 */
  popularityPart: number;
  /** 三项指标归一化后的值（0-1），用于解释分数构成 */
  normalized: Record<MetricKey, number>;
  /** 各项对热度的实际贡献（0-1） */
  contributions: Record<MetricKey, number>;
}

function toSafeNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function toFixed(n: number, digits: number): number {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

/**
 * 归一化权重：clamp 到 0-100 并按总和缩放到 100；非法输入回退默认值；
 * 三项全为 0 时回退默认值（避免全部权重为 0 导致热度恒为 0）。
 */
export function normalizeWeights(input: Partial<ScoreWeights> | null | undefined): ScoreWeights {
  const pick = (v: unknown, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, 100) : fallback;
  };
  const raw = {
    play: pick(input?.play, DEFAULT_SCORE_WEIGHTS.play),
    like: pick(input?.like, DEFAULT_SCORE_WEIGHTS.like),
    danmaku: pick(input?.danmaku, DEFAULT_SCORE_WEIGHTS.danmaku),
  };
  const sum = raw.play + raw.like + raw.danmaku;
  if (sum <= 0) return { ...DEFAULT_SCORE_WEIGHTS };
  const scale = 100 / sum;
  return {
    play: toFixed(raw.play * scale, 2),
    like: toFixed(raw.like * scale, 2),
    danmaku: toFixed(raw.danmaku * scale, 2),
  };
}

/** 解析存储中的权重；非法/缺失时返回默认值 */
export function parseWeights(raw: unknown): ScoreWeights {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SCORE_WEIGHTS };
  const obj = raw as Record<string, unknown>;
  if (
    !Number.isFinite(Number(obj.play)) ||
    !Number.isFinite(Number(obj.like)) ||
    !Number.isFinite(Number(obj.danmaku))
  ) {
    return { ...DEFAULT_SCORE_WEIGHTS };
  }
  return normalizeWeights({
    play: Number(obj.play),
    like: Number(obj.like),
    danmaku: Number(obj.danmaku),
  });
}

/** 三项指标的归一化基准（取全量快照中的最大值） */
export interface MetricScale {
  play: number;
  like: number;
  danmaku: number;
}

/**
 * 由一批动画计算归一化基准：每项取该指标在样本中的最大值（> 0 才生效）。
 * 用 max 而非 sum/avg，保证归一化后 ∈ [0,1]，且 top1 恰好为 1。
 */
export function buildMetricScale(items: MetricSource[]): MetricScale {
  const scale: MetricScale = { play: 0, like: 0, danmaku: 0 };
  (items || []).forEach((item) => {
    if (!item) return;
    scale.play = Math.max(scale.play, toSafeNumber(item.play_count));
    scale.like = Math.max(scale.like, toSafeNumber(item.like_count));
    scale.danmaku = Math.max(scale.danmaku, toSafeNumber(item.danmaku_count));
  });
  return scale;
}

/** 单项归一化：max<=0 时恒为 0；用 log 压缩长尾，避免头部视频独占分值 */
function normalizeMetric(value: number, max: number): number {
  if (!(max > 0) || !(value > 0)) return 0;
  // log(1 + v) / log(1 + max) ∈ [0, 1]，对长尾分布更友好
  return Math.log1p(value) / Math.log1p(max);
}

/** 打分部分（0-10）：缺分/非法按 0 处理 */
export function ratingPartOf(score: unknown): number {
  const n = Number(score);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, 10);
}

/**
 * 计算全局评分：
 *   global = 0.7 × 打分(WR, 0-10) + 0.3 × 热度(0-10)
 *   热度   = 10 × Σ w_i × norm_i      （w_i 为归一化后的权重，Σw = 1）
 * 用户权重只影响热度部分的内部配比；打分与热度的 7:3 大盘比例固定，保证社区评分仍是主导。
 * @param item      动画快照（需 play_count/like_count/danmaku_count/score）
 * @param weights   用户权重（未归一化也可以，内部会归一化）
 * @param scale     由 buildMetricScale 得到的归一化基准
 */
export function computeGlobalScore(
  item: MetricSource & { score?: number },
  weights: ScoreWeights,
  scale: MetricScale,
): GlobalScoreResult {
  const w = normalizeWeights(weights);
  const normalized: Record<MetricKey, number> = {
    play: normalizeMetric(toSafeNumber(item?.play_count), scale.play),
    like: normalizeMetric(toSafeNumber(item?.like_count), scale.like),
    danmaku: normalizeMetric(toSafeNumber(item?.danmaku_count), scale.danmaku),
  };
  const contributions: Record<MetricKey, number> = {
    play: (w.play / 100) * normalized.play,
    like: (w.like / 100) * normalized.like,
    danmaku: (w.danmaku / 100) * normalized.danmaku,
  };
  const popularityPart = 10 * (contributions.play + contributions.like + contributions.danmaku);
  const ratingPart = ratingPartOf(item?.score);
  const total = RATING_WEIGHT * ratingPart + POPULARITY_WEIGHT * popularityPart;
  return {
    total: toFixed(total, 1),
    ratingPart: toFixed(ratingPart, 1),
    popularityPart: toFixed(popularityPart, 1),
    normalized,
    contributions,
  };
}

/** 打分在全局评分中的占比 */
export const RATING_WEIGHT = 0.7;
/** 热度在全局评分中的占比 */
export const POPULARITY_WEIGHT = 0.3;
