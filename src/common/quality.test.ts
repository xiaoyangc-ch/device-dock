import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyQualityMode,
  createAdaptiveState,
  decideAutoQuality,
  effectiveQuality,
} from './quality'

test('投屏画质：自动模式从最高档开始', () => {
  const next = applyQualityMode(
    { bitRate: 1, maxSize: 1, maxFps: 1, qualityMode: 'custom' },
    'auto',
  )
  assert.equal(next.bitRate, 8_000_000)
  assert.equal(effectiveQuality(next, 0).level, 0)
})

test('投屏画质：连续丢帧两秒后自动降档', () => {
  let state = { ...createAdaptiveState(), cooldownMs: 0 }
  const sample = {
    elapsedMs: 1000,
    fps: 12,
    renderedFrames: 12,
    skippedFrames: 8,
    targetFps: 30,
    bufferedChunks: 0,
  }
  let decision = decideAutoQuality(state, sample)
  assert.equal(decision.direction, null)
  state = decision.state
  decision = decideAutoQuality(state, sample)
  assert.equal(decision.direction, 'down')
  assert.equal(decision.state.level, 1)
})

test('投屏画质：降档后稳定二十秒自动恢复', () => {
  let state = {
    ...createAdaptiveState(1),
    cooldownMs: 0,
  }
  const healthy = {
    elapsedMs: 1000,
    fps: 29,
    renderedFrames: 29,
    skippedFrames: 0,
    targetFps: 30,
    bufferedChunks: 0,
  }
  let decision
  for (let i = 0; i < 20; i++) {
    decision = decideAutoQuality(state, healthy)
    state = decision.state
    if (i < 19) assert.equal(decision.direction, null)
  }
  assert.equal(decision?.direction, 'up')
  assert.equal(decision?.state.level, 0)
})

test('投屏画质：静态画面低帧率但没有丢帧时不降档', () => {
  let state = { ...createAdaptiveState(), cooldownMs: 0 }
  let decision
  for (let i = 0; i < 30; i++) {
    decision = decideAutoQuality(state, {
      elapsedMs: 1000,
      fps: 2,
      renderedFrames: 2,
      skippedFrames: 0,
      targetFps: 30,
      bufferedChunks: 0,
    })
    state = decision.state
  }
  assert.equal(decision?.direction, null)
  assert.equal(state.level, 0)
})
