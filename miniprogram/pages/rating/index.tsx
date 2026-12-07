import React, { useState, useCallback, useMemo, useEffect } from 'react';
import { View, Text, Slider } from '@tarojs/components';
import Taro, { useShareAppMessage, useReachBottom } from '@tarojs/taro';
import { Animation } from '@/types';
import { AnimationService } from '@/services/business';
import { EVENT_SCORE_WEIGHTS_CHANGED, EVENT_DATASET_UPDATED } from '@/services/animationDataset';
import {
  ScoreWeights,
  MetricKey,
  METRIC_META,
  RATING_WEIGHT,
  POPULARITY_WEIGHT,
  DEFAULT_GROWTH_MIX,
  GROWTH_MIX_MIN,
  GROWTH_MIX_MAX,
} from '@/utils/scoreWeight';
import { goDetail } from '@/utils/nav';
import { usePagination } from '@/hooks/usePagination';
import { toastError } from '@/utils/error';
import AppIcon from '@/components/AppIcon';
import Skeleton from '@/components/Skeleton';
import EmptyState from '@/components/EmptyState';
import CategoryFilter from '@/components/CategoryFilter';
import AnimCard from '@/components/AnimCard';
import LoadMoreFooter from '@/components/LoadMoreFooter';
import styles from './index.module.scss';

const PAGE_SIZE = 20;
/** 只有前三名展示奖牌样式 */
const MEDAL_RANKS = 3;

/** 权重预设：一键切换常见偏好 */
const PRESETS: { label: string; weights: ScoreWeights }[] = [
  { label: '均衡', weights: { play: 34, like: 33, danmaku: 33 } },
  { label: '看播放', weights: { play: 70, like: 15, danmaku: 15 } },
  { label: '看点赞', weights: { play: 15, like: 70, danmaku: 15 } },
  { label: '看弹幕', weights: { play: 15, like: 15, danmaku: 70 } },
];

/** 日增占比的状态文案：0 = 只看存量，100 = 只看增速 */
function growthMixLabel(pct: number): string {
  if (pct <= 10) return '只看存量';
  if (pct >= 90) return '只看增速';
  if (pct >= 60) return '偏增速';
  if (pct <= 40) return '偏存量';
  return '存量增速均衡';
}

function medalOf(rank: number): string {
  if (rank === 1) return '🥇';
  if (rank === 2) return '🥈';
  if (rank === 3) return '🥉';
  return String(rank);
}

const RatingPage: React.FC = () => {
  const [weights, setWeights] = useState<ScoreWeights>(() => ({ play: 34, like: 33, danmaku: 33 }));
  /** 日增占比（0-100）：热度里「增速」相对「存量」的比重 */
  const [growthMix, setGrowthMix] = useState<number>(DEFAULT_GROWTH_MIX * 100);
  const [category, setCategory] = useState('');
  /** 滑块拖动中：禁止列表重排，松手后再应用 */
  const [dragging, setDragging] = useState(false);

  const { list, loading, loadingMore, hasMore, load, handleLoadMore } = usePagination<Animation>(
    async (p) => {
      const res = await AnimationService.ranking(p, PAGE_SIZE, category);
      return { list: res.list || [], total: res.total };
    },
    [category],
    (err) => toastError('[Rating]', err),
  );

  useShareAppMessage(() => ({
    title: '来虾仁世界看看动画评分榜',
    path: '/pages/rating/index',
  }));

  // 首次进入读取本地权重
  useEffect(() => {
    setWeights(AnimationService.getScoreWeights());
    setGrowthMix(AnimationService.getGrowthMix());
  }, []);

  // 权重变化 → 列表按新全局评分重排；数据集后台更新也刷新
  useEffect(() => {
    const onWeights = () => {
      if (!loading && list.length > 0) void load(0, true);
    };
    const onDataset = () => {
      if (!loading && list.length > 0) void load(0, true);
    };
    Taro.eventCenter.on(EVENT_SCORE_WEIGHTS_CHANGED, onWeights);
    Taro.eventCenter.on(EVENT_DATASET_UPDATED, onDataset);
    return () => {
      Taro.eventCenter.off(EVENT_SCORE_WEIGHTS_CHANGED, onWeights);
      Taro.eventCenter.off(EVENT_DATASET_UPDATED, onDataset);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, list.length]);

  useReachBottom(() => {
    void handleLoadMore();
  });

  /** 滑块拖动：只更新本地预览，不落盘、不触发重排 */
  const onSlide = useCallback((key: MetricKey, value: number) => {
    setDragging(true);
    setWeights((prev: ScoreWeights) => ({ ...prev, [key]: value }));
  }, []);

  /**
   * 松手应用：以当前滑块值为准，其余两项按原比例分摊剩余权重，保证三项之和为 100。
   * 这样用户拖「播放」不会让点赞/弹幕的比例关系失真。
   */
  const onSlideEnd = useCallback((key: MetricKey, value: number) => {
    setDragging(false);
    setWeights((prev: ScoreWeights) => {
      const others = (['play', 'like', 'danmaku'] as MetricKey[]).filter((k) => k !== key);
      const prevOthersSum = others.reduce((s, k) => s + prev[k], 0) || 1;
      const remain = Math.max(0, 100 - value);
      const next = { ...prev, [key]: value };
      others.forEach((k) => {
        next[k] = Math.round((remain * prev[k]) / prevOthersSum * 100) / 100;
      });
      AnimationService.setScoreWeights(next);
      return next;
    });
  }, []);

  /** 日增滑块拖动中：只预览 */
  const onGrowthSlide = useCallback((value: number) => {
    setDragging(true);
    setGrowthMix(value);
  }, []);

  /** 日增滑块松手：落盘并触发重排 */
  const onGrowthSlideEnd = useCallback((value: number) => {
    setDragging(false);
    setGrowthMix(AnimationService.setGrowthMix(value));
  }, []);

  const onPreset = useCallback((preset: ScoreWeights) => {
    setWeights(AnimationService.setScoreWeights(preset));
  }, []);

  const onReset = useCallback(() => {
    setWeights(AnimationService.resetScoreWeights());
    setGrowthMix(AnimationService.getGrowthMix());
  }, []);

  const onSwitchCategory = useCallback((cat: string) => {
    setCategory(cat);
  }, []);

  // 权重面板（weights 变化时重建）
  const weightPanel = useMemo(() => (
    <View className={styles.weightCard}>
      <View className={styles.weightHeader}>
        <View className={styles.weightTitleWrap}>
          <Text className={styles.weightTitle}>评分权重</Text>
          <Text className={styles.weightDesc}>
            全局评分 = {Math.round(RATING_WEIGHT * 100)}% 打分 + {Math.round(POPULARITY_WEIGHT * 100)}% 热度
          </Text>
        </View>
        <Text className={styles.weightReset} onClick={onReset}>重置</Text>
      </View>

      <View className={styles.presetRow}>
        {PRESETS.map((preset) => {
          const active = (Object.keys(preset.weights) as MetricKey[]).every(
            (k) => Math.round(weights[k]) === preset.weights[k],
          );
          return (
            <Text
              key={preset.label}
              className={`${styles.presetTag} ${active ? styles.presetTagActive : ''}`}
              onClick={() => onPreset(preset.weights)}
            >
              {preset.label}
            </Text>
          );
        })}
      </View>

      {METRIC_META.map((metric) => (
        <View key={metric.key} className={styles.sliderRow}>
          <View className={styles.sliderLabel}>
            <Text className={styles.sliderName}>{metric.label}</Text>
            <Text className={`${styles.sliderValue} ${dragging ? styles.sliderValueActive : ''}`}>
              {Math.round(weights[metric.key])}%
            </Text>
          </View>
          <Slider
            className={styles.slider}
            min={0}
            max={90}
            step={1}
            value={weights[metric.key]}
            activeColor="#28b894"
            backgroundColor="#eeeeee"
            block-size={20}
            block-color="#28b894"
            // Taro Slider：onChanging = 拖动中（预览），onChange = 松手后（应用并落盘）
            onChanging={(e) => onSlide(metric.key, Number(e.detail.value))}
            onChange={(e) => onSlideEnd(metric.key, Number(e.detail.value))}
          />
        </View>
      ))}

      <View className={styles.growthDivider} />

      <View className={styles.sliderRow}>
        <View className={styles.sliderLabel}>
          <View className={styles.sliderNameWrap}>
            <Text className={styles.sliderName}>热度趋势</Text>
            <Text className={styles.sliderHint}>日增占比</Text>
          </View>
          <Text className={`${styles.sliderValue} ${dragging ? styles.sliderValueActive : ''}`}>
            {growthMixLabel(growthMix)} · {Math.round(growthMix)}%
          </Text>
        </View>
        <Slider
          className={styles.slider}
          min={GROWTH_MIX_MIN}
          max={GROWTH_MIX_MAX}
          step={1}
          value={Math.round(growthMix)}
          activeColor="#28b894"
          backgroundColor="#eeeeee"
          block-size={20}
          block-color="#28b894"
          onChanging={(e: { detail: { value: number } }) => onGrowthSlide(Number(e.detail.value))}
          onChange={(e: { detail: { value: number } }) => onGrowthSlideEnd(Number(e.detail.value))}
        />
        <View className={styles.growthScale}>
          <Text className={styles.growthScaleText}>只看累计存量</Text>
          <Text className={styles.growthScaleText}>只看近期增速</Text>
        </View>
      </View>

      <Text className={styles.weightTip}>
        热度 = 播放量·点赞·弹幕按上述比例合成，每项再按「存量 / 日增」混合；权重会影响你在全站看到的所有评分（首页、搜索、详情同步生效），只保存在本机。
      </Text>
    </View>
  ), [weights, growthMix, dragging, onSlide, onSlideEnd, onGrowthSlide, onGrowthSlideEnd, onPreset, onReset]);

  return (
    <View className={styles.pageRating}>
      {weightPanel}

      <View className={styles.toolbar}>
        <Text className={styles.toolbarTitle}>评分榜</Text>
        <View className={styles.toolbarRight}>
          <CategoryFilter value={category} onChange={onSwitchCategory} />
        </View>
      </View>

      <Skeleton type="card" loading={loading}>
        {list.length > 0 ? (
          <View className={styles.rankList}>
            {list.map((item, idx) => {
              const rank = idx + 1;
              const globalScore = typeof item.globalScore === 'number' ? item.globalScore : 0;
              return (
                <View key={item.bvid} className={styles.rankItem}>
                  <View className={`${styles.rankBadge} ${rank <= MEDAL_RANKS ? styles.rankBadgeTop : ''}`}>
                    <Text className={styles.rankBadgeText}>{medalOf(rank)}</Text>
                    <Text className={styles.rankScore}>{globalScore.toFixed(1)}</Text>
                  </View>
                  <View className={styles.rankCard}>
                    <AnimCard item={item} onClick={goDetail} />
                  </View>
                </View>
              );
            })}
            <LoadMoreFooter hasMore={hasMore} loading={loadingMore} />
          </View>
        ) : (
          !loading && (
            <EmptyState
              icon={<AppIcon name="rating" size="100rpx" />}
              title="暂无评分数据"
              description="换个分类看看"
            />
          )
        )}
      </Skeleton>
    </View>
  );
};

export default RatingPage;
