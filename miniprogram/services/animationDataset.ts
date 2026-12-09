import Taro from '@tarojs/taro';
import { Animation } from '@/types';
import { CloudService } from './cloud';
import { ListResult } from './cloudListAdapter';
import { fuzzyScore } from '@/utils/fuzzy';
import {
  computeGlobalScore,
  normalizeWeights,
  parseWeights,
  buildMetricScale,
  MetricScale,
  ScoreWeights,
  DEFAULT_SCORE_WEIGHTS,
  DEFAULT_GROWTH_MIX,
  SCORE_WEIGHTS_STORAGE_KEY,
  trendScoreOf,
} from '@/utils/scoreWeight';

const DATASET_STORAGE_KEY = 'animations_dataset_payload_v1';
const DATASET_VERSION_STORAGE_KEY = 'animations_dataset_version_v1';
const DATASET_UPDATED_AT_STORAGE_KEY = 'animations_dataset_updated_at_v1';

/** 后台静默同步发现数据更新时触发，页面订阅后刷新 */
export const EVENT_DATASET_UPDATED = 'animation_dataset_updated';

/** 用户调整评分权重后触发，页面订阅后重新排序/刷新角标 */
export const EVENT_SCORE_WEIGHTS_CHANGED = 'animation_score_weights_changed';

/**
 * 全局评分 = RATING_WEIGHT × 打分(WR) + POPULARITY_WEIGHT × 热度
 * 热度由 play/like/danmaku 按用户权重合成；权重只存本地，不改服务端数据。
 * 权重是当前用户的个人偏好，会作用于他在全站看到的所有评分：
 * 列表/搜索卡片角标、首页与搜索的「评分」排序、评分榜、详情页综合评分。
 */
const GLOBAL_SCORE_PRECISION = 1;

export interface AnimationSnapshot {
  bvid: string;
  title: string;
  original_title?: string;
  up_name: string;
  cover: string;
  duration: number;
  play_count: number;
  danmaku_count: number;
  like_count: number;
  /** 日增（条/天），服务端差分算出；老快照没有 */
  play_growth?: number;
  like_growth?: number;
  danmaku_growth?: number;
  score?: number;
  publish_time: string;
  tag?: string;
  tags?: string[];
}

type DatasetListSort =
  | 'publish_time'
  | 'play_count_asc'
  | 'play_count_desc'
  | 'danmaku_count_asc'
  | 'danmaku_count_desc'
  | 'duration_asc'
  | 'duration_desc'
  | 'score_asc'
  | 'score_desc'
  | 'global_score_desc'
  | 'global_score_asc'
  | 'trend_desc';

/** 按全局评分排序的比较器；需要 scale、权重与日增占比 */
function compareByGlobalScore(
  a: AnimationSnapshot,
  b: AnimationSnapshot,
  scale: MetricScale,
  weights: ScoreWeights,
  direction: 'asc' | 'desc' = 'desc',
  growthMixPct: number = DEFAULT_GROWTH_MIX * 100,
) {
  const diff =
    computeGlobalScore(b, weights, scale, growthMixPct).total -
    computeGlobalScore(a, weights, scale, growthMixPct).total;
  return direction === 'desc' ? diff : -diff;
}

/** 是否为全局评分排序 */
function isGlobalScoreSort(sortBy: DatasetListSort | undefined): sortBy is 'global_score_desc' | 'global_score_asc' {
  return sortBy === 'global_score_desc' || sortBy === 'global_score_asc';
}

function normalizeString(value: unknown) {
  return String(value || '').trim();
}

function toSafeNumber(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normalizeTagList(tag: unknown) {
  if (Array.isArray(tag)) {
    return tag.map((item) => normalizeString(item)).filter(Boolean);
  }
  return normalizeString(tag)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeSnapshotItem(item: any): AnimationSnapshot | null {
  if (!item || typeof item !== 'object') return null;
  const bvid = normalizeString(item.bvid);
  if (!bvid) return null;
  const tags = normalizeTagList(item.tags?.length ? item.tags : item.tag);
  const score = Number(item.score);
  return {
    bvid,
    title: normalizeString(item.title),
    original_title: normalizeString(item.original_title),
    up_name: normalizeString(item.up_name),
    cover: normalizeString(item.cover),
    duration: toSafeNumber(item.duration),
    play_count: toSafeNumber(item.play_count),
    danmaku_count: toSafeNumber(item.danmaku_count),
    like_count: toSafeNumber(item.like_count),
    publish_time: normalizeString(item.publish_time),
    tag: tags.join(','),
    tags,
    ...(Number.isFinite(score) ? { score } : {}),
    // 日增：只在服务端快照带了且非 0 时透传，保持对象形状稳定
    ...pickGrowth(item),
  };
}

/** 提取三项日增；全为 0 / 缺失时返回空对象 */
function pickGrowth(item: any): Partial<Pick<AnimationSnapshot, 'play_growth' | 'like_growth' | 'danmaku_growth'>> {
  const g = {
    play_growth: toSafeNumber(item.play_growth),
    like_growth: toSafeNumber(item.like_growth),
    danmaku_growth: toSafeNumber(item.danmaku_growth),
  };
  if (g.play_growth <= 0 && g.like_growth <= 0 && g.danmaku_growth <= 0) return {};
  return g;
}

function toAnimation(item: AnimationSnapshot, globalScore?: number, popularityPart?: number): Animation {
  return {
    _id: item.bvid,
    bvid: item.bvid,
    title: item.title,
    original_title: item.original_title || '',
    url: '',
    up_name: item.up_name,
    cover: item.cover,
    duration: item.duration,
    play_count: item.play_count,
    danmaku_count: item.danmaku_count,
    like_count: item.like_count,
    publish_time: item.publish_time,
    update_time: item.publish_time,
    tag: item.tag || '',
    tags: Array.isArray(item.tags) ? item.tags : normalizeTagList(item.tag),
    ...(typeof item.score === 'number' ? { score: item.score } : {}),
    ...pickGrowth(item),
    ...(typeof globalScore === 'number' ? { globalScore, popularityPart } : {}),
  };
}

/**
 * 首页「最热」：只按趋势分（近期日增）倒序，分数相同按发布时间倒序。
 * 没有日增数据的条目由调用方过滤掉（trendScoreOf 为 0 不进热度榜）。
 */
function compareByTrend(a: AnimationSnapshot, b: AnimationSnapshot, scale: MetricScale): number {
  const diff = trendScoreOf(b, scale) - trendScoreOf(a, scale);
  if (diff !== 0) return diff;
  return new Date(b.publish_time).getTime() - new Date(a.publish_time).getTime();
}

function compareBySort(a: AnimationSnapshot, b: AnimationSnapshot, sortBy: DatasetListSort) {
  switch (sortBy) {
    case 'play_count_asc':
      return a.play_count - b.play_count;
    case 'play_count_desc':
      return b.play_count - a.play_count;
    case 'danmaku_count_asc':
      return a.danmaku_count - b.danmaku_count;
    case 'danmaku_count_desc':
      return b.danmaku_count - a.danmaku_count;
    case 'duration_asc':
      return a.duration - b.duration;
    case 'duration_desc':
      return b.duration - a.duration;
    case 'score_asc':
      return (a.score ?? 0) - (b.score ?? 0);
    case 'score_desc':
      return (b.score ?? 0) - (a.score ?? 0);
    case 'global_score_desc':
    case 'global_score_asc':
      // 真正的比较在 listPage/searchPage 中用 compareByGlobalScore 完成，这里兜底按 score
      return (b.score ?? 0) - (a.score ?? 0);
    case 'publish_time':
    default:
      return new Date(b.publish_time).getTime() - new Date(a.publish_time).getTime();
  }
}

function matchListCategory(item: AnimationSnapshot, category: string) {
  const q = normalizeString(category).toLowerCase();
  if (!q) return true;
  const tags = normalizeTagList(item.tags?.length ? item.tags : item.tag).map((tag) => tag.toLowerCase());
  if (tags.some((tag) => tag.includes(q))) return true;
  return normalizeString(item.original_title).toLowerCase().includes(q);
}

function hasSearchCategory(item: AnimationSnapshot, category: string) {
  const target = normalizeString(category);
  if (!target) return true;
  return normalizeTagList(item.tags?.length ? item.tags : item.tag).includes(target);
}

function buildSearchScore(item: AnimationSnapshot, keyword: string) {
  const titleScore = fuzzyScore(item.title || '', keyword);
  const upScore = fuzzyScore(item.up_name || '', keyword);
  const tagScore = normalizeTagList(item.tags?.length ? item.tags : item.tag).reduce((max, tag) => {
    const score = fuzzyScore(tag, keyword);
    return score > max ? score : max;
  }, 0);
  return Math.max(titleScore * 2, upScore, tagScore);
}

class AnimationDatasetServiceImpl {
  private list: AnimationSnapshot[] = [];
  private version = '';
  private ready = false;
  private bootstrapPromise: Promise<void> | null = null;
  /** 后台静默同步串行锁，防止并发多次同步 */
  private syncing = false;
  /** 用户自定义权重（本地存储） */
  private weights: ScoreWeights = { ...DEFAULT_SCORE_WEIGHTS };
  private weightsLoaded = false;
  /** 全局评分缓存：key=bvid → 评分结果；scale / weights 变化时整体重建 */
  private globalScoreMap = new Map<string, { total: number; popularityPart: number }>();
  private globalScoreScale: MetricScale = { play: 0, like: 0, danmaku: 0, playGrowth: 0, likeGrowth: 0, danmakuGrowth: 0 };
  private globalScoreDirty = true;

  /** 读取本地权重；非法/缺失时用默认值（惰性，只读一次） */
  private ensureWeightsLoaded() {
    if (this.weightsLoaded) return;
    this.weightsLoaded = true;
    try {
      this.weights = parseWeights(Taro.getStorageSync(SCORE_WEIGHTS_STORAGE_KEY));
    } catch (err) {
      console.warn('[AnimationDataset] 读取评分权重失败', err);
      this.weights = { ...DEFAULT_SCORE_WEIGHTS };
    }
  }

  /** 当前权重（归一化后，三项之和为 100） */
  getWeights(): ScoreWeights {
    this.ensureWeightsLoaded();
    return { ...this.weights };
  }

  /**
   * 保存用户权重并持久化；归一化后写入，清空评分缓存并广播事件。
   * 返回归一化后的权重（UI 可直接回显）。
   */
  setWeights(next: Partial<ScoreWeights>): ScoreWeights {
    this.ensureWeightsLoaded();
    const normalized = normalizeWeights({ ...this.weights, ...next });
    this.weights = normalized;
    this.globalScoreDirty = true;
    try {
      Taro.setStorageSync(SCORE_WEIGHTS_STORAGE_KEY, normalized);
    } catch (err) {
      console.warn('[AnimationDataset] 保存评分权重失败', err);
    }
    Taro.eventCenter.trigger(EVENT_SCORE_WEIGHTS_CHANGED);
    return { ...normalized };
  }

  /** 重置为默认权重 */
  resetWeights(): ScoreWeights {
    return this.setWeights({ ...DEFAULT_SCORE_WEIGHTS });
  }

  /** 惰性重建全局评分缓存（数据集、权重变化时） */
  private rebuildGlobalScores() {
    this.ensureWeightsLoaded();
    if (!this.globalScoreDirty) return;
    this.globalScoreDirty = false;
    this.globalScoreScale = buildMetricScale(this.list);
    this.globalScoreMap.clear();
    this.list.forEach((item) => {
      const r = computeGlobalScore(item, this.weights, this.globalScoreScale);
      this.globalScoreMap.set(item.bvid, { total: r.total, popularityPart: r.popularityPart });
    });
  }

  /** 供评分 tab 展示分数构成（不暴露内部缓存） */
  getScoreBreakdown(bvid: string) {
    this.ensureWeightsLoaded();
    this.rebuildGlobalScores();
    return this.globalScoreMap.get(bvid) || null;
  }

  /** 归一化基准（供 UI 解释「相对全站最大值」） */
  getScoreScale(): MetricScale {
    this.rebuildGlobalScores();
    return { ...this.globalScoreScale };
  }

  private readLocalList() {
    try {
      const raw = Taro.getStorageSync(DATASET_STORAGE_KEY);
      if (!Array.isArray(raw)) return [];
      return raw.map((item) => normalizeSnapshotItem(item)).filter(Boolean) as AnimationSnapshot[];
    } catch (err) {
      console.warn('[AnimationDataset] 读取本地缓存失败', err);
      return [];
    }
  }

  private readLocalVersion() {
    try {
      return normalizeString(Taro.getStorageSync(DATASET_VERSION_STORAGE_KEY));
    } catch (err) {
      console.warn('[AnimationDataset] 读取本地版本失败', err);
      return '';
    }
  }

  private persist(list: AnimationSnapshot[], version: string) {
    this.list = list;
    this.version = version;
    // 数据集变化 → 归一化基准可能变化，全局评分需重算
    this.globalScoreDirty = true;
    Taro.setStorageSync(DATASET_STORAGE_KEY, list);
    Taro.setStorageSync(DATASET_VERSION_STORAGE_KEY, version);
    Taro.setStorageSync(DATASET_UPDATED_AT_STORAGE_KEY, Date.now());
  }

  private async fetchRemoteVersion() {
    const res = await CloudService.callFunction('animationsVersion');
    return normalizeString((res as any)?.result?.version);
  }

  private async fetchRemoteSnapshot() {
    const result = await CloudService.callCloudSafe(
      'listAnimations',
      { action: 'snapshot' },
      { timeoutMs: 60_000 },
    );
    if (!result) {
      return null;
    }
    const data = Array.isArray(result?.data) ? result.data : [];
    return data.map((item) => normalizeSnapshotItem(item)).filter(Boolean) as AnimationSnapshot[];
  }

  private async doBootstrap() {
    const localList = this.readLocalList();
    const localVersion = this.readLocalVersion();
    if (localList.length > 0) {
      this.list = localList;
      this.version = localVersion;
    }

    // 有本地缓存 → 立即就绪，首屏直接用本地数据；后台静默同步
    if (localList.length > 0) {
      this.ready = true;
      void this.backgroundSync();
      return;
    }

    // 无本地缓存 → 必须等远程，保持原逻辑
    try {
      const remoteVersion = await this.fetchRemoteVersion();
      const remoteList = await this.fetchRemoteSnapshot();
      if (remoteList) {
        this.persist(remoteList, remoteVersion || '');
      } else {
        this.list = [];
        this.version = remoteVersion || '';
      }
    } catch (err) {
      console.warn('[AnimationDataset] 启动同步失败，回退本地缓存', err);
      this.list = [];
      this.version = '';
    } finally {
      this.ready = true;
    }
  }

  /**
   * 后台静默同步：对比远程版本号，不一致则拉取新快照并通知页面刷新。
   * 仅在有本地缓存提前 ready 后由 doBootstrap 启动，不阻塞首屏。
   * 串行锁：syncing 防止并发多次同步。
   */
  private async backgroundSync() {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const localVersion = this.version;
      const remoteVersion = await this.fetchRemoteVersion();
      // 版本为空或一致 → 无需更新，静默结束（不通知）
      if (!remoteVersion || remoteVersion === localVersion) {
        return;
      }
      const remoteList = await this.fetchRemoteSnapshot();
      if (remoteList) {
        this.persist(remoteList, remoteVersion);
        // 通知页面：数据已更新，需要刷新
        Taro.eventCenter.trigger(EVENT_DATASET_UPDATED);
      }
    } catch (err) {
      console.warn('[AnimationDataset] 后台静默同步失败', err);
    } finally {
      this.syncing = false;
    }
  }

  async bootstrap(force = false) {
    if (this.ready && !force) return;
    if (this.bootstrapPromise && !force) return this.bootstrapPromise;
    this.ready = false;
    this.bootstrapPromise = this.doBootstrap();
    this.bootstrapPromise.then(() => {
      this.bootstrapPromise = null;
    }, () => {
      this.bootstrapPromise = null;
    });
    return this.bootstrapPromise;
  }

  async ensureReady() {
    if (this.ready) return;
    await this.bootstrap();
  }

  async listPage(
    page = 0,
    pageSize = 20,
    sortBy: DatasetListSort = 'publish_time',
    category = '',
  ): Promise<ListResult<Animation>> {
    await this.ensureReady();
    this.rebuildGlobalScores();
    const weights = this.weights;
    const scale = this.globalScoreScale;
    const filtered = this.list
      .filter((item) => matchListCategory(item, category))
      // 「最热」只展示有日增数据的条目，不用发布时间兜底
      .filter((item) => sortBy !== 'trend_desc' || trendScoreOf(item, scale) > 0)
      .sort((a, b) => {
        if (sortBy === 'trend_desc') return compareByTrend(a, b, scale);
        if (isGlobalScoreSort(sortBy)) {
          return compareByGlobalScore(a, b, scale, weights, sortBy === 'global_score_asc' ? 'asc' : 'desc');
        }
        return compareBySort(a, b, sortBy);
      });
    const start = page * pageSize;
    const sliced = filtered.slice(start, start + pageSize).map((item) => this.toAnimationWithScore(item));
    return { list: sliced, total: filtered.length };
  }

  /**
   * 热度榜：只按三项日增（播放 0.5 / 点赞 0.3 / 弹幕 0.2）排名，不看存量与打分。
   * 没有日增数据的条目不上榜（当前快照约 216 条有增量）。
   */
  async trendingPage(
    page = 0,
    pageSize = 20,
    category = '',
  ): Promise<ListResult<Animation>> {
    await this.ensureReady();
    this.rebuildGlobalScores();
    const scale = this.globalScoreScale;
    const filtered = this.list
      .filter((item) => matchListCategory(item, category))
      .filter((item) => trendScoreOf(item, scale) > 0)
      .sort((a, b) => trendScoreOf(b, scale) - trendScoreOf(a, scale));
    const start = page * pageSize;
    const sliced = filtered.slice(start, start + pageSize).map((item) => this.toAnimationWithScore(item));
    return { list: sliced, total: filtered.length };
  }

  /** 把缓存中的全局评分挂到 Animation 上（卡片角标 / 排行榜用） */
  private toAnimationWithScore(item: AnimationSnapshot): Animation {
    const cached = this.globalScoreMap.get(item.bvid);
    if (!cached) return toAnimation(item);
    return toAnimation(item, cached.total, cached.popularityPart);
  }

  async searchPage(
    keyword: string,
    page = 0,
    pageSize = 20,
    category = '',
    sortBy?: DatasetListSort,
  ): Promise<ListResult<Animation>> {
    const trimmedKeyword = normalizeString(keyword);
    if (!trimmedKeyword) {
      return { list: [], total: 0 };
    }

    await this.ensureReady();
    this.rebuildGlobalScores();
    const weights = this.weights;
    const scale = this.globalScoreScale;
    const scored = this.list
      .filter((item) => hasSearchCategory(item, category))
      .map((item) => ({ item, score: buildSearchScore(item, trimmedKeyword) }))
      .filter((entry) => entry.score > 0);

    // 有 sortBy 时按指定字段排序，否则保持 fuzzyScore 相关度排序
    if (isGlobalScoreSort(sortBy)) {
      scored.sort((a, b) => compareByGlobalScore(a.item, b.item, scale, weights, sortBy === 'global_score_asc' ? 'asc' : 'desc'));
    } else if (sortBy) {
      scored.sort((a, b) => compareBySort(a.item, b.item, sortBy));
    } else {
      scored.sort((a, b) => b.score - a.score);
    }

    const start = page * pageSize;
    const list = scored.slice(start, start + pageSize).map((entry) => this.toAnimationWithScore(entry.item));
    return { list, total: scored.length };
  }

  async getByBvid(bvid: string): Promise<Animation | null> {
    const targetBvid = normalizeString(bvid);
    if (!targetBvid) return null;
    await this.ensureReady();
    this.rebuildGlobalScores();
    const found = this.list.find((item) => item.bvid === targetBvid);
    return found ? this.toAnimationWithScore(found) : null;
  }

  async getMapByBvids(bvids: string[]): Promise<Map<string, Animation>> {
    await this.ensureReady();
    this.rebuildGlobalScores();
    const targetSet = new Set(bvids.map((item) => normalizeString(item)).filter(Boolean));
    const map = new Map<string, Animation>();
    if (targetSet.size === 0) {
      return map;
    }
    this.list.forEach((item) => {
      if (targetSet.has(item.bvid)) {
        map.set(item.bvid, this.toAnimationWithScore(item));
      }
    });
    return map;
  }

  /**
   * 全局评分排行榜（评分 tab 专用）：按 global_score 倒序分页。
   * 与 listPage 区别：默认只返回有打分或热度的动画，支持按分类过滤。
   */
  async rankingPage(
    page = 0,
    pageSize = 20,
    category = '',
    options: { includeZero?: boolean } = {},
  ): Promise<ListResult<Animation>> {
    await this.ensureReady();
    this.rebuildGlobalScores();
    const weights = this.weights;
    const scale = this.globalScoreScale;
    const includeZero = options.includeZero !== false;
    const filtered = this.list
      .filter((item) => matchListCategory(item, category))
      .filter((item) => {
        if (includeZero) return true;
        return (this.globalScoreMap.get(item.bvid)?.total || 0) > 0;
      })
      .sort((a, b) => compareByGlobalScore(a, b, scale, weights, 'desc'));
    const start = page * pageSize;
    const sliced = filtered.slice(start, start + pageSize).map((item) => this.toAnimationWithScore(item));
    return { list: sliced, total: filtered.length };
  }

  getVersion() {
    return this.version;
  }
}

export const AnimationDatasetService = new AnimationDatasetServiceImpl();
