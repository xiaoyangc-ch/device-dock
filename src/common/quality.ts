export type QualityMode =
  | 'auto'
  | 'smooth'
  | 'balanced'
  | 'high'
  | 'original'
  | 'custom'

export interface QualitySettings {
  bitRate: number
  maxSize: number
  maxFps: number
  qualityMode?: QualityMode
}

export interface AutoQualityLevel {
  bitRate: number
  maxSize: number
  maxFps: number
}

// 从高到低排列。自动模式在当前档位持续丢帧时向后降档，稳定后逐档恢复。
export const AUTO_QUALITY_LEVELS: AutoQualityLevel[] = [
  { bitRate: 8_000_000, maxSize: 1280, maxFps: 30 },
  { bitRate: 5_000_000, maxSize: 1280, maxFps: 30 },
  { bitRate: 3_500_000, maxSize: 960, maxFps: 24 },
  { bitRate: 2_000_000, maxSize: 720, maxFps: 20 },
  { bitRate: 1_200_000, maxSize: 720, maxFps: 15 },
]

export const QUALITY_PRESETS: Record<
  Exclude<QualityMode, 'auto' | 'custom'>,
  AutoQualityLevel
> = {
  smooth: { bitRate: 2_000_000, maxSize: 720, maxFps: 24 },
  balanced: { bitRate: 8_000_000, maxSize: 1280, maxFps: 30 },
  high: { bitRate: 12_000_000, maxSize: 1920, maxFps: 30 },
  original: { bitRate: 16_000_000, maxSize: 0, maxFps: 60 },
}

export const QUALITY_MODE_LABELS: Record<QualityMode, string> = {
  auto: '自动（卡顿降档，稳定恢复）',
  smooth: '流畅（720p / 2 Mbps）',
  balanced: '标准（1280 / 8 Mbps）',
  high: '高清（1920 / 12 Mbps）',
  original: '原始画质',
  custom: '自定义',
}

export function normalizeQualityMode(value: unknown): QualityMode {
  return value === 'auto' ||
    value === 'smooth' ||
    value === 'balanced' ||
    value === 'high' ||
    value === 'original' ||
    value === 'custom'
    ? value
    : 'custom'
}

export function applyQualityMode(
  current: QualitySettings,
  mode: QualityMode,
): QualitySettings {
  if (mode === 'auto') {
    return {
      ...current,
      ...AUTO_QUALITY_LEVELS[0],
      qualityMode: mode,
    }
  }
  if (mode === 'custom') return { ...current, qualityMode: mode }
  return { ...current, ...QUALITY_PRESETS[mode], qualityMode: mode }
}

export function effectiveQuality(
  settings: QualitySettings,
  autoLevel: number,
): AutoQualityLevel & { mode: QualityMode; level: number } {
  const mode = normalizeQualityMode(settings.qualityMode)
  if (mode === 'auto') {
    const level = Math.max(
      0,
      Math.min(AUTO_QUALITY_LEVELS.length - 1, autoLevel),
    )
    return { ...AUTO_QUALITY_LEVELS[level], mode, level }
  }
  return {
    bitRate: settings.bitRate,
    maxSize: settings.maxSize,
    maxFps: settings.maxFps,
    mode,
    level: 0,
  }
}

export interface AdaptiveState {
  level: number
  badSamples: number
  goodSamples: number
  cooldownMs: number
}

export interface AdaptiveSample {
  elapsedMs: number
  fps: number
  renderedFrames: number
  skippedFrames: number
  targetFps: number
  bufferedChunks: number
}

export interface AdaptiveDecision {
  state: AdaptiveState
  direction: 'up' | 'down' | null
}

export function createAdaptiveState(level = 0): AdaptiveState {
  return { level, badSamples: 0, goodSamples: 0, cooldownMs: 8000 }
}

/**
 * 只有“有画面且在持续丢帧”才降档；静态页面帧率低但没有丢帧，不会误判。
 * 降档需连续 2 秒异常，升档需连续 20 秒健康，并带冷却避免反复重连。
 */
export function decideAutoQuality(
  current: AdaptiveState,
  sample: AdaptiveSample,
): AdaptiveDecision {
  const { level } = current
  let { badSamples, goodSamples, cooldownMs } = current
  cooldownMs = Math.max(0, cooldownMs - sample.elapsedMs)

  const totalFrames = sample.renderedFrames + sample.skippedFrames
  const skipRatio = totalFrames ? sample.skippedFrames / totalFrames : 0
  const frameCongested =
    sample.skippedFrames >= 4 &&
    (skipRatio >= 0.12 || sample.fps < sample.targetFps * 0.6)
  const congested = frameCongested || sample.bufferedChunks >= 6
  const healthy =
    sample.skippedFrames <= 1 &&
    sample.fps >= Math.max(5, sample.targetFps * 0.4) &&
    sample.bufferedChunks <= 1

  if (congested) {
    badSamples++
    goodSamples = 0
  } else if (healthy) {
    goodSamples++
    badSamples = 0
  } else {
    badSamples = 0
    goodSamples = 0
  }

  if (cooldownMs > 0) {
    return {
      state: { level, badSamples, goodSamples, cooldownMs },
      direction: null,
    }
  }

  if (badSamples >= 2 && level < AUTO_QUALITY_LEVELS.length - 1) {
    return {
      state: {
        level: level + 1,
        badSamples: 0,
        goodSamples: 0,
        cooldownMs: 15000,
      },
      direction: 'down',
    }
  }
  if (goodSamples >= 20 && level > 0) {
    return {
      state: {
        level: level - 1,
        badSamples: 0,
        goodSamples: 0,
        cooldownMs: 20000,
      },
      direction: 'up',
    }
  }
  return {
    state: { level, badSamples, goodSamples, cooldownMs },
    direction: null,
  }
}
