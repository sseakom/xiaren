// 全局评分权重工具（纯函数，无 Taro 依赖，可直接被单测 import）
//
// 背景：animations.score 是服务端离线维护的「用户打分」贝叶斯综合分（0-10）。
// 播放量 / 点赞 / 弹幕 原本只是展示字段，不参与评分。
// 本模块让用户自定义三项热度指标的权重，与打分合成一个「全局评分」，
// 用于「评分」tab 排行榜与卡片角标。所有计算在前端快照上实时完成，不改服务端 WR。
//
// 2026-12 起服务端快照新增 play_growth / like_growth / danmaku_growth（日增），
// 每项指标 = 存量归一化 × (1 - growthMix) + 日增归一化 × growthMix，growthMix 固定 50%
// （原「增速占比」滑块已于 2026-12-07 移除，综合评分里存量与增速各半）。
// 用户权重同时作用于存量与日增，「看播放」就是既看累计播放也看播放增速。
// 老快照没有 growth 字段时日增部分为 0，退化为纯存量逻辑。

/** 日增（增速）在每项指标中的占比（0-1）；存量占其余。固定值，不再对用户开放调节 */
export const DEFAULT_GROWTH_MIX = 0.5;
/** 兼容旧引用：历史代码里的 STOCK_MIX 即「存量占比」= 1 - DEFAULT_GROWTH_MIX */
export const STOCK_MIX = 1 - DEFAULT_GROWTH_MIX;

export type MetricKey = 'play' | 'like' | 'danmaku';
export type MetricField = 'play_count' | 'like_count' | 'danmaku_count';
export type GrowthField = 'play_growth' | 'like_growth' | 'danmaku_growth';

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

/** 热度指标快照（计算全局评分只需要这几个字段；*_growth 可选，老快照没有） */
export interface MetricSource {
  play_count: number;
  like_count: number;
  danmaku_count: number;
  play_growth?: number;
  like_growth?: number;
  danmaku_growth?: number;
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

/** 三项指标的归一化基准（存量与日增各取全量快照中的最大值） */
export interface MetricScale {
  play: number;
  like: number;
  danmaku: number;
  /** 日增基准；快照里没有任何 growth 字段时全为 0（此时退化为纯存量） */
  playGrowth: number;
  likeGrowth: number;
  danmakuGrowth: number;
}

const GROWTH_FIELD_OF: Record<MetricKey, GrowthField> = {
  play: 'play_growth',
  like: 'like_growth',
  danmaku: 'danmaku_growth',
};

/**
 * 由一批动画计算归一化基准：每项取该指标在样本中的最大值（> 0 才生效）。
 * 用 max 而非 sum/avg，保证归一化后 ∈ [0,1]，且 top1 恰好为 1。
 * 存量与日增分别取 max，互不影响。
 */
export function buildMetricScale(items: MetricSource[]): MetricScale {
  const scale: MetricScale = { play: 0, like: 0, danmaku: 0, playGrowth: 0, likeGrowth: 0, danmakuGrowth: 0 };
  (items || []).forEach((item) => {
    if (!item) return;
    scale.play = Math.max(scale.play, toSafeNumber(item.play_count));
    scale.like = Math.max(scale.like, toSafeNumber(item.like_count));
    scale.danmaku = Math.max(scale.danmaku, toSafeNumber(item.danmaku_count));
    scale.playGrowth = Math.max(scale.playGrowth, toSafeNumber(item.play_growth));
    scale.likeGrowth = Math.max(scale.likeGrowth, toSafeNumber(item.like_growth));
    scale.danmakuGrowth = Math.max(scale.danmakuGrowth, toSafeNumber(item.danmaku_growth));
  });
  return scale;
}

/** 单项归一化：max<=0 时恒为 0；用 log 压缩长尾，避免头部视频独占分值 */
function normalizeMetric(value: number, max: number): number {
  if (!(max > 0) || !(value > 0)) return 0;
  // log(1 + v) / log(1 + max) ∈ [0, 1]，对长尾分布更友好
  return Math.log1p(value) / Math.log1p(max);
}

/**
 * 单项指标合成：存量 × (1 - growthMix) + 日增 × growthMix。
 * 任一侧基准为 0（老快照 / 从未被刷新过）时，把全部权重给另一侧，
 * 避免「有存量但没日增」的视频被硬砍 growthMix 那一份。
 * growthMix 为 0 时等价于纯存量，为 1 时等价于纯日增。
 */
export function blendMetric(
  stock: number,
  stockMax: number,
  growth: number,
  growthMax: number,
  growthMix: number = DEFAULT_GROWTH_MIX,
): number {
  const s = normalizeMetric(stock, stockMax);
  const g = normalizeMetric(growth, growthMax);
  if (!(growthMax > 0)) return s; // 快照里没有日增数据 → 纯存量
  if (!(stockMax > 0)) return g; // 理论上不会发生，兜底
  return (1 - growthMix) * s + growthMix * g;
}

/** 把 0-100 的整数百分比收敛为合法的 growthMix（0-1）；缺失 / 空串 / null / 非数字回退默认 */
export function normalizeGrowthMix(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_GROWTH_MIX;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_GROWTH_MIX;
  return Math.min(100, Math.max(0, n)) / 100;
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
 *   norm_i = (1 - growthMix) × 存量归一化 + growthMix × 日增归一化
 * 用户权重只影响热度部分的内部配比；打分与热度的 7:3 大盘比例固定，保证社区评分仍是主导。
 * @param item       动画快照（需 play_count/like_count/danmaku_count/score；*_growth 可选）
 * @param weights    用户权重（未归一化也可以，内部会归一化）
 * @param scale      由 buildMetricScale 得到的归一化基准（含存量与日增）
 * @param growthMix  日增占比（0-100）；缺省用 DEFAULT_GROWTH_MIX × 100
 */
export function computeGlobalScore(
  item: MetricSource & { score?: number },
  weights: ScoreWeights,
  scale: MetricScale,
  growthMixPct: number = DEFAULT_GROWTH_MIX * 100,
): GlobalScoreResult {
  const w = normalizeWeights(weights);
  const growthMix = normalizeGrowthMix(growthMixPct);
  const stock = (k: MetricKey) => toSafeNumber(item?.[`${k}_count` as MetricField]);
  const growth = (k: MetricKey) => toSafeNumber(item?.[GROWTH_FIELD_OF[k]]);
  const stockMax = (k: MetricKey) => scale[k];
  const growthMax = (k: MetricKey) => scale[`${k}Growth` as `${MetricKey}Growth`];
  const normalized: Record<MetricKey, number> = {
    play: blendMetric(stock('play'), stockMax('play'), growth('play'), growthMax('play'), growthMix),
    like: blendMetric(stock('like'), stockMax('like'), growth('like'), growthMax('like'), growthMix),
    danmaku: blendMetric(stock('danmaku'), stockMax('danmaku'), growth('danmaku'), growthMax('danmaku'), growthMix),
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

/** 趋势分里三项日增的固定权重（播放 0.5 / 点赞 0.3 / 弹幕 0.2），不受用户权重影响 */
export const TREND_WEIGHTS: Record<MetricKey, number> = { play: 0.5, like: 0.3, danmaku: 0.2 };

/**
 * 趋势分（0-1）：三项日增分别除以全库日增最大值归一化，再按 TREND_WEIGHTS 加权。
 * 只看「近期涨了多少」，不看累计存量与打分；没有日增数据（老快照 / 未刷新过）为 0。
 * 用于评分 tab 的「热度榜」。
 */
export function trendScoreOf(item: MetricSource, scale: MetricScale): number {
  const ratio = (v: number | undefined, max: number) => (max > 0 ? Math.max(0, toSafeNumber(v)) / max : 0);
  const play = ratio(item?.play_growth, scale.playGrowth);
  const like = ratio(item?.like_growth, scale.likeGrowth);
  const danmaku = ratio(item?.danmaku_growth, scale.danmakuGrowth);
  return TREND_WEIGHTS.play * play + TREND_WEIGHTS.like * like + TREND_WEIGHTS.danmaku * danmaku;
}
