/**
 * 投屏窗口：工具栏 + 画面 + 信号源/设置弹窗。
 *
 * 连接与解码在 cast/session，输入绑定在 cast/input，录制在 cast/recorder。
 * 这个文件只做状态编排和界面。
 */
import { useEffect, useRef, useState } from 'react'
import getUrlParam from 'licia/getUrlParam'
import download from 'licia/download'
import fullscreen from 'licia/fullscreen'
import dateFormat from 'licia/dateFormat'
import LunaModal from 'luna-modal'
import LunaToolbar, {
  LunaToolbarSeparator,
  LunaToolbarSpace,
} from 'luna-toolbar/react'
import ToolbarIcon from 'share/renderer/components/ToolbarIcon'
import { LoadingBar } from 'share/renderer/components/loading'
import { t } from 'common/util'
import { AndroidKeyCode } from '@yume-chan/scrcpy'
import Style from './App.module.scss'
import {
  AudioUnavailableError,
  CastConfig,
  CastSession,
  SessionState,
} from './cast/session'
import { bindKeyboard, bindPointer, hasNonAscii } from './cast/input'
import { ScreenRecorder } from './cast/recorder'
import {
  QUALITY_MODE_LABELS,
  QualityMode,
  applyQualityMode,
  createAdaptiveState,
  decideAutoQuality,
  effectiveQuality,
  normalizeQualityMode,
} from 'common/quality'

const DEFAULT_CONFIG: CastConfig = {
  bitRate: 8000000,
  maxSize: 1280,
  maxFps: 30,
  codec: 'h264',
  displayId: 0,
  audio: false,
  audioMuted: false,
  recordingDirectory: '',
  showStats: false,
  qualityMode: 'auto',
}

interface CastStats {
  fps: number
  bitrate: number
  skippedPerSecond: number
  bufferedChunks: number
  width: number
  height: number
  bitRate: number
  maxFps: number
  qualityMode: QualityMode
  autoLevel: number
  audioBitrate: number
  audioBufferMs: number
  audioMuted: boolean
}

const MAX_RETRY_DELAY = 10000
const STABLE_RESET_MS = 10000
const QUIET_RETRY_WINDOW = 10000
const TOAST_TTL = 3000

export default function App() {
  const deviceId = getUrlParam('device') || ''
  const deviceName = getUrlParam('name') || deviceId

  const screenRef = useRef<HTMLDivElement>(null)
  const sessionRef = useRef<CastSession | null>(null)
  const recorderRef = useRef<ScreenRecorder | null>(null)
  const videosRef = useRef<HTMLVideoElement[]>([])
  const unbindRef = useRef<Array<() => void>>([])
  const imeRef = useRef('')
  const configRef = useRef<CastConfig>(DEFAULT_CONFIG)
  const deviceSdkRef = useRef(0)
  const startedAtRef = useRef(0)
  const retryCountRef = useRef(0)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stableTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const adaptiveRef = useRef(createAdaptiveState())
  const qualitySwitchRef = useRef<{ bitRate: number; maxFps: number } | null>(
    null,
  )
  const preserveFrameRef = useRef(false)
  // 设备不支持 HEVC 时只自动回退一次，避免用户故意选 H.265 时被无声改掉
  const h265FallbackRef = useRef(false)

  const [state, setState] = useState<SessionState>('connecting')
  const [error, setError] = useState('')
  const [pin, setPin] = useState(false)
  const [config, setConfig] = useState<CastConfig>(DEFAULT_CONFIG)
  const [deviceSdk, setDeviceSdk] = useState(0)
  const [deviceAndroid, setDeviceAndroid] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [displaysOpen, setDisplaysOpen] = useState(false)
  const [displays, setDisplays] = useState<{ id: number; name: string }[]>([])
  const [toast, setToast] = useState('')
  const [recording, setRecording] = useState(false)
  const [recordingPaused, setRecordingPaused] = useState(false)
  const [recordingElapsed, setRecordingElapsed] = useState(0)
  const [recordingBytes, setRecordingBytes] = useState(0)
  const [audioMuted, setAudioMuted] = useState(false)
  const [switchNotice, setSwitchNotice] = useState<{
    bitRate: number
    maxFps: number
  } | null>(null)
  const [generation, setGeneration] = useState(0)
  const [stats, setStats] = useState<CastStats | null>(null)

  function audioUnavailableMessage() {
    const sdk = deviceSdkRef.current
    if (sdk === 30) {
      return 'Android 11 音频捕获失败：请先解锁设备屏幕，再重新开启音频'
    }
    if (sdk > 30) {
      return '设备未提供内部音频捕获通道，可能被厂商系统禁用'
    }
    return '当前设备不支持内部音频捕获，需要 Android 11 及以上系统'
  }

  function showToast(message: string) {
    setToast(message)
  }

  // toast 统一在这里自动消失，调用方不用各自 setTimeout
  useEffect(() => {
    if (!toast) return

    const timer = setTimeout(() => setToast(''), TOAST_TTL)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    const address = deviceId.includes(':') ? deviceId : ''
    preload.setTitle(address ? `${deviceName} (${address})` : deviceName)
  }, [deviceName, deviceId])

  useEffect(() => {
    main
      .getInputMethod(deviceId)
      .then((ime) => {
        imeRef.current = ime
      })
      .catch(() => {})
  }, [deviceId])

  // 窗口被直接销毁时 React 不一定走 unmount：beforeunload 兜一层，
  // 否则设备端会留一个没人用的 server 进程
  useEffect(() => {
    const stop = () => {
      main.stopWebCast(deviceId).catch(() => {})
    }
    window.addEventListener('beforeunload', stop)

    return () => {
      window.removeEventListener('beforeunload', stop)
      recorderRef.current?.dispose()
      recorderRef.current = null
    }
  }, [deviceId])

  useEffect(() => {
    let cancelled = false
    let unbindKeys: (() => void) | null = null
    let metricsTimer: ReturnType<typeof setInterval> | null = null
    let adapting = false

    async function boot() {
      // 设置是异步读出来的：开局用默认值会「设置里写 16M，实际跑 8M」
      try {
        const stored = (await main.getScreencastStore(
          'deviceCast',
        )) as CastConfig | null
        if (stored?.bitRate) {
          configRef.current = {
            ...DEFAULT_CONFIG,
            ...stored,
            // 每次打开都从主屏开始；副屏仅作当前会话手动选择，避免旧 HDMI 配置导致黑屏。
            displayId: 0,
            // 老版本没有画质模式：保留原手动参数，不偷偷改成自动
            qualityMode: normalizeQualityMode(stored.qualityMode),
          }
          setConfig(configRef.current)
          setAudioMuted(!!configRef.current.audioMuted)
          if (stored.displayId) {
            main
              .setScreencastStore('deviceCast', configRef.current)
              .catch(() => undefined)
          }
        }
      } catch {
        // 读不到就用默认值
      }
      if (cancelled) return

      // 内部音频捕获是 Android 11（API 30）才开放的能力；扬声器能响不代表系统允许录音。
      try {
        const devices = await main.getDevices()
        const current = devices.find((item) => item.id === deviceId)
        const sdk = Number(current?.sdkVersion) || 0
        deviceSdkRef.current = sdk
        setDeviceSdk(sdk)
        setDeviceAndroid(current?.androidVersion || '')
        if (sdk > 0 && sdk < 30 && configRef.current.audio) {
          const next = { ...configRef.current, audio: false }
          configRef.current = next
          setConfig(next)
          main.setScreencastStore('deviceCast', next).catch(() => undefined)
          showToast('当前 Android 版本不支持内部音频转发，已关闭音频')
        }
      } catch {
        // 读不到版本时仍允许尝试，后续失败会给出厂商限制提示
      }
      if (cancelled) return

      startedAtRef.current = Date.now()
      setError('')
      setStats(null)
      setState('connecting')

      // 旧会话只清本地资源：设备端 server 由新会话 start() 统一停，
      // 否则旧会话的异步清理可能把刚起来的这一路踢掉
      sessionRef.current?.disposeLocal()
      const keepLastFrame =
        !!qualitySwitchRef.current || preserveFrameRef.current
      if (keepLastFrame) {
        for (const video of videosRef.current) {
          video.classList.add(Style.castVideoPrevious)
        }
      } else {
        for (const video of videosRef.current) video.remove()
        videosRef.current = []
      }

      const session: CastSession = new CastSession(deviceId, {
        onState: (next, detail) => {
          if (cancelled) return

          setState(next)
          if (next === 'live') {
            setError('')
            qualitySwitchRef.current = null
            preserveFrameRef.current = false
            setSwitchNotice(null)
            const current = session.videoEl
            for (const video of videosRef.current) {
              if (video !== current) video.remove()
            }
            videosRef.current = current ? [current] : []
            if (stableTimerRef.current) clearTimeout(stableTimerRef.current)
            stableTimerRef.current = setTimeout(() => {
              stableTimerRef.current = null
              retryCountRef.current = 0
            }, STABLE_RESET_MS)
          }
          if (next === 'failed') {
            const message = detail || '投屏连接中断'
            setError(message)
            handleStartFailure(new Error(message))
          }
        },
        onToast: (message) => {
          if (!cancelled) showToast(message)
        },
        onAudioUnavailable: () => {
          if (cancelled) return
          applyConfig({ ...configRef.current, audio: false })
          showToast(audioUnavailableMessage())
        },
        onSize: () => {},
        onClipboard: (text) => {
          // 设备端复制的文本回传到 PC 剪贴板
          main.writeClipboard(text).catch(() => undefined)
          if (!cancelled) showToast('已同步设备剪贴板')
        },
        onVideo: (element) => {
          if (cancelled) return

          element.className = Style.castVideo
          element.tabIndex = 0
          screenRef.current?.appendChild(element)
          videosRef.current.push(element)

          unbindRef.current.push(
            bindPointer(element, {
              control: session.control,
              getSize: () => session.size,
              getIme: () => imeRef.current,
              onToast: showToast,
              readClipboard: () => main.readClipboard(),
            }),
          )
        },
      })

      sessionRef.current = session
      unbindKeys = bindKeyboard({
        control: session.control,
        getSize: () => session.size,
        getIme: () => imeRef.current,
        onToast: showToast,
        readClipboard: () => main.readClipboard(),
      })

      recorderRef.current = new ScreenRecorder(
        deviceId,
        () => session.videoEl,
        {
          onState: (active, paused) => {
            if (cancelled) return
            setRecording(active)
            setRecordingPaused(paused)
            if (!active) {
              setRecordingElapsed(0)
              setRecordingBytes(0)
            }
          },
          onStats: ({ elapsedMs, bytes }) => {
            if (cancelled) return
            setRecordingElapsed(elapsedMs)
            setRecordingBytes(bytes)
          },
          onToast: showToast,
        },
      )

      const quality = effectiveQuality(configRef.current, adaptiveRef.current.level)
      const sessionConfig = {
        ...configRef.current,
        bitRate: quality.bitRate,
        maxSize: quality.maxSize,
        maxFps: quality.maxFps,
      }
      try {
        await session.start(sessionConfig)
        if (cancelled) return

        metricsTimer = setInterval(() => {
          if (cancelled || session.currentState !== 'live' || adapting) return
          const metrics = session.readMetrics()
          const size = session.size
          setStats({
            ...metrics,
            width: size.width,
            height: size.height,
            bitRate: quality.bitRate,
            maxFps: quality.maxFps,
            qualityMode: quality.mode,
            autoLevel: quality.level,
          })
          if (quality.mode !== 'auto') return
          const decision = decideAutoQuality(adaptiveRef.current, {
            elapsedMs: 1000,
            fps: metrics.fps,
            renderedFrames: Math.round(metrics.fps),
            skippedFrames: Math.round(metrics.skippedPerSecond),
            targetFps: quality.maxFps,
            bufferedChunks: metrics.bufferedChunks,
          })
          adaptiveRef.current = decision.state
          if (!decision.direction) return
          adapting = true
          const next = effectiveQuality(configRef.current, decision.state.level)
          qualitySwitchRef.current = {
            bitRate: next.bitRate,
            maxFps: next.maxFps,
          }
          setSwitchNotice(qualitySwitchRef.current)
          showToast(
            decision.direction === 'down'
              ? `检测到卡顿，自动降到 ${next.bitRate / 1_000_000} Mbps / ${next.maxFps} FPS`
              : `画面已稳定，自动恢复到 ${next.bitRate / 1_000_000} Mbps / ${next.maxFps} FPS`,
          )
          setGeneration((value) => value + 1)
        }, 1000)
      } catch (e: any) {
        if (!cancelled) handleStartFailure(e)
      }
    }

    boot()

    return () => {
      cancelled = true
      if (metricsTimer) {
        clearInterval(metricsTimer)
        metricsTimer = null
      }
      if (stableTimerRef.current) {
        clearTimeout(stableTimerRef.current)
        stableTimerRef.current = null
      }
      unbindKeys?.()

      for (const unbind of unbindRef.current) unbind()
      unbindRef.current = []

      // 只清本地；设备端 server 交给下一轮 start() 或 beforeunload
      sessionRef.current?.disposeLocal()
      sessionRef.current = null
    }
    // generation 变化 = 用户重连 / 切信号源 / 改设置
  }, [deviceId, generation])

  /** 启动失败：先自动重试，再考虑 H.265 回退，最后才展示错误。 */
  function handleStartFailure(e: any) {
    const message = String(e?.message || e)

    // 音频 socket 失败后不能直接跳过去连 control，否则 control 会接到音频通道。
    // 关掉音频并重启会话，优先保证画面可用。
    if (e instanceof AudioUnavailableError && configRef.current.audio) {
      applyConfig({ ...configRef.current, audio: false })
      showToast(audioUnavailableMessage())
      setGeneration((value) => value + 1)
      return
    }

    // rk3399 这类设备没有可用 HEVC 编码器：server 打印
    // "Could not create default video encoder for h265" 后退出，
    // 前端只能看到流提前结束，不自动回退会一直死循环
    if (configRef.current.codec === 'h265' && !h265FallbackRef.current) {
      h265FallbackRef.current = true
      applyConfig({ ...configRef.current, codec: 'h264' })
      showToast('该设备不支持 H.265 编码，已自动切回 H.264')
      setGeneration((value) => value + 1)
      return
    }

    // 网络抖动、设备重启、ADB 服务恢复都按指数退避持续重连；稳定 10 秒后才清零计数。
    retryCountRef.current += 1
    const delay = Math.min(
      1000 * 2 ** Math.max(0, retryCountRef.current - 1),
      MAX_RETRY_DELAY,
    )
    const quiet = Date.now() - startedAtRef.current < QUIET_RETRY_WINDOW
    if (!quiet || retryCountRef.current > 1) {
      showToast(
        `连接中断（${message}），${Math.round(delay / 1000)} 秒后第 ${retryCountRef.current} 次重连…`,
      )
    }
    preserveFrameRef.current = videosRef.current.length > 0
    setSwitchNotice(null)
    setError('')
    setState('connecting')
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null
      setGeneration((value) => value + 1)
    }, delay)
  }

  useEffect(() => {
    return () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
      if (stableTimerRef.current) clearTimeout(stableTimerRef.current)
    }
  }, [])

  function restartSession() {
    adaptiveRef.current = createAdaptiveState()
    qualitySwitchRef.current = null
    preserveFrameRef.current = false
    setSwitchNotice(null)
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    retryCountRef.current = 0
    setError('')
    setState('connecting')
    setGeneration((value) => value + 1)
  }

  function applyConfig(next: CastConfig) {
    configRef.current = next
    setConfig(next)
    main.setScreencastStore('deviceCast', next)
  }

  function startRecording() {
    const cfg = configRef.current
    recorderRef.current?.start({
      fps: cfg.maxFps,
      bitRate: cfg.bitRate,
      directory: cfg.recordingDirectory,
    })
  }

  function toggleRecordingPause() {
    const recorder = recorderRef.current
    if (!recorder) return
    if (recorder.isPaused) recorder.resume()
    else recorder.pause()
  }

  function toggleAudioMuted() {
    const next = !configRef.current.audioMuted
    applyConfig({ ...configRef.current, audioMuted: next })
    setAudioMuted(next)
    sessionRef.current?.setAudioMuted(next)
  }

  function saveSettings(next: CastConfig) {
    if (deviceSdkRef.current > 0 && deviceSdkRef.current < 30) {
      next = { ...next, audio: false }
    }
    // 用户重新选 H.265 就再给一次机会（可能换了设备或分辨率）
    if (next.codec === 'h265') h265FallbackRef.current = false
    adaptiveRef.current = createAdaptiveState()

    applyConfig(next)
    setSettingsOpen(false)
    restartSession()
  }

  function chooseDisplay(displayId: number) {
    applyConfig({ ...configRef.current, displayId })
    setDisplaysOpen(false)
    restartSession()
  }

  async function openDisplays() {
    setDisplaysOpen(true)
    try {
      setDisplays(await main.getWebCastDisplays(deviceId))
    } catch {
      showToast('读取信号源失败')
    }
  }

  // 按钮回调里现取会话：渲染时闭包里的 control 在重连后会失效
  function pressKey(keyCode: number) {
    return () => sessionRef.current?.control.key(keyCode)
  }

  function sendCommand(type: number) {
    sessionRef.current?.control.command(type)
  }

  function setScreenPower(mode: number) {
    sessionRef.current?.control.screenPower(mode)
  }

  async function injectTextInput() {
    const text = await LunaModal.prompt(t('inputText'), '')
    if (!text) return

    const control = sessionRef.current?.control
    if (!control) return

    if (hasNonAscii(text)) {
      control.paste(text)
      showToast('已通过剪贴板粘贴（含非 ASCII 字符）')
    } else {
      control.text(text)
    }
  }

  function toggleFullscreen() {
    const element = screenRef.current
    if (element) fullscreen.toggle(element)
  }

  function captureScreenshot() {
    const video = sessionRef.current?.videoEl
    if (!video) return

    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth || video.clientWidth
    canvas.height = video.videoHeight || video.clientHeight

    const context = canvas.getContext('2d')
    if (!context) return

    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    canvas.toBlob((blob) => {
      if (blob) {
        download(
          blob,
          `screenshot-${dateFormat('yyyymmddHHMM')}.png`,
          'image/png',
        )
      }
    }, 'image/png')
  }

  async function onDropFiles(e: React.DragEvent) {
    e.preventDefault()

    for (const file of Array.from(e.dataTransfer.files || [])) {
      if (!file.name.toLowerCase().endsWith('.apk')) continue

      const filePath = preload.getPathForFile(file)
      if (!filePath) continue

      showToast(`正在安装 ${file.name}…`)
      const result = await main.installWebCastApk(deviceId, filePath)
      showToast(
        result.ok ? `${file.name} 安装完成` : `安装失败：${result.message}`,
      )
    }
  }

  const loading = state === 'connecting'

  return (
    <div
      className={Style.castShell}
      onDrop={onDropFiles}
      onDragOver={(e) => e.preventDefault()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <LunaToolbar className={Style.castToolbar}>
        <ToolbarIcon
          icon="power"
          title={t('power')}
          onClick={pressKey(AndroidKeyCode.Power)}
        />
        <ToolbarIcon
          icon="volume"
          title={t('volumeUp')}
          onClick={pressKey(AndroidKeyCode.VolumeUp)}
        />
        <ToolbarIcon
          icon="volume-down"
          title={t('volumeDown')}
          onClick={pressKey(AndroidKeyCode.VolumeDown)}
        />
        <ToolbarIcon
          icon="volume"
          title={audioMuted ? '恢复电脑端投屏声音' : '静音电脑端投屏声音'}
          state={audioMuted ? 'hover' : ''}
          onClick={toggleAudioMuted}
        />
        <LunaToolbarSeparator />
        <ToolbarIcon
          icon="back"
          title={t('back')}
          onClick={pressKey(AndroidKeyCode.AndroidBack)}
        />
        <ToolbarIcon
          icon="circle"
          title={t('home')}
          onClick={pressKey(AndroidKeyCode.AndroidHome)}
        />
        <ToolbarIcon
          icon="square"
          title={t('appSwitch')}
          onClick={pressKey(AndroidKeyCode.AndroidAppSwitch)}
        />
        <ToolbarIcon
          icon="text"
          title={t('inputText')}
          onClick={injectTextInput}
        />
        <LunaToolbarSeparator />
        <ToolbarIcon icon="grid" title="信号源" onClick={openDisplays} />
        <ToolbarIcon icon="refresh" title="重启投屏" onClick={restartSession} />
        <ToolbarIcon
          icon="screen-off"
          title={t('screenOff')}
          onClick={() => setScreenPower(0)}
        />
        <ToolbarIcon
          icon="screen-on"
          title={t('screenOn')}
          onClick={() => setScreenPower(2)}
        />
        <ToolbarIcon
          icon="rotate-left"
          title="旋转屏幕"
          onClick={() => sendCommand(11)}
        />
        <ToolbarIcon
          icon="expand"
          title="通知面板"
          onClick={() => sendCommand(5)}
        />
        <ToolbarIcon
          icon="collapse"
          title="收起面板"
          onClick={() => sendCommand(7)}
        />
        <ToolbarIcon
          icon="camera"
          title={t('screenshot')}
          onClick={captureScreenshot}
        />
        <ToolbarIcon
          icon="video-recorder"
          title={recording ? '停止录制' : '开始录制'}
          state={recording ? 'hover' : ''}
          onClick={() =>
            recording
              ? recorderRef.current?.stop()
              : startRecording()
          }
        />
        {recording && (
          <ToolbarIcon
            icon="pause"
            title={recordingPaused ? '继续录制' : '暂停录制'}
            state={recordingPaused ? 'hover' : ''}
            onClick={toggleRecordingPause}
          />
        )}
        <LunaToolbarSeparator />
        <ToolbarIcon
          icon="pin"
          title={t('alwaysOnTop')}
          state={pin ? 'hover' : ''}
          onClick={() => {
            const next = !pin
            setPin(next)
            main.webCastOnTop(deviceId, next)
          }}
        />
        <ToolbarIcon
          icon="fullscreen"
          title={t('fullscreen')}
          onClick={toggleFullscreen}
        />
        <LunaToolbarSpace />
        <ToolbarIcon
          icon="setting"
          title={t('settings')}
          onClick={() => setSettingsOpen(true)}
        />
      </LunaToolbar>

      <div ref={screenRef} className={Style.castStage}>
        {loading && !switchNotice && (
          <div className={Style.castLoading}>
            <LoadingBar />
          </div>
        )}
        {switchNotice && state === 'connecting' && (
          <div className={Style.castSwitchNotice}>
            正在切换画质：{(switchNotice.bitRate / 1_000_000).toFixed(1)} Mbps
            / {switchNotice.maxFps} FPS
          </div>
        )}
        {recording && (
          <div
            className={
              Style.castRecordingBadge +
              (recordingPaused ? ' ' + Style.castRecordingPaused : '')
            }
          >
            <i />
            {recordingPaused ? '已暂停' : '录制中'}{' '}
            {String(Math.floor(recordingElapsed / 60000)).padStart(2, '0')}:
            {String(Math.floor((recordingElapsed % 60000) / 1000)).padStart(
              2,
              '0',
            )}{' '}
            · {(recordingBytes / 1024 / 1024).toFixed(1)} MB
          </div>
        )}
        {error && (
          <div className={Style.castError}>
            <div className={Style.castErrorMessage}>{error}</div>
            <button className={Style.castRetry} onClick={restartSession}>
              重新连接
            </button>
          </div>
        )}
        {config.showStats && stats && !error && (
          <div className={Style.castStats}>
            <span className={Style.castQualityBadge}>
              {stats.qualityMode === 'auto'
                ? `自动 ${stats.autoLevel + 1}/5`
                : stats.qualityMode === 'smooth'
                  ? '流畅'
                  : stats.qualityMode === 'balanced'
                    ? '标准'
                    : stats.qualityMode === 'high'
                      ? '高清'
                      : stats.qualityMode === 'original'
                        ? '原始'
                        : '自定义'}
            </span>
            <span>{stats.fps.toFixed(0)} FPS</span>
            <span>{(stats.bitrate / 1_000_000).toFixed(1)} Mbps</span>
            <span>
              {stats.width}×{stats.height}
            </span>
            <span>丢帧 {stats.skippedPerSecond.toFixed(1)}/s</span>
            <span>缓冲 {stats.bufferedChunks}</span>
            {stats.audioBitrate > 0 && (
              <span>
                音频 {stats.audioBitrate < 1000 ? '<1' : Math.round(stats.audioBitrate / 1000)} kbps
                {' '}· 缓冲 {Math.round(stats.audioBufferMs)} ms
                {stats.audioMuted ? ' · 静音' : ''}
              </span>
            )}
          </div>
        )}
      </div>

      {toast && <div className={Style.castToast}>{toast}</div>}

      {displaysOpen && (
        <div
          className={Style.castOverlay}
          onClick={() => setDisplaysOpen(false)}
        >
          <div
            className={Style.castDialog}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={Style.castDialogTitle}>信号源</div>
            <div className={Style.castDialogHint}>
              副屏（HDMI）只有在设备端有内容输出时才有画面，否则是黑屏；可随时切回主屏。
            </div>
            {displays.map((item) => {
              const current = config.displayId === item.id
              return (
                <button
                  key={item.id}
                  className={Style.castDisplayOption}
                  disabled={current}
                  onClick={() => chooseDisplay(item.id)}
                >
                  {item.name}
                  {current ? '（当前）' : ''}
                </button>
              )
            })}
            <div className={Style.castDialogActions}>
              <button onClick={() => setDisplaysOpen(false)}>关闭</button>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && (
        <SettingsDialog
          value={config}
          deviceSdk={deviceSdk}
          deviceAndroid={deviceAndroid}
          onCancel={() => setSettingsOpen(false)}
          onSave={saveSettings}
          onReboot={() => {
            // 「重启设备」放设置里：工具栏上误点会把门店机重启
            if (
              !window.confirm(
                `确定要重启「${deviceName}」吗？重启期间投屏会中断。`,
              )
            ) {
              return
            }

            setSettingsOpen(false)
            main
              .rebootDevice(deviceId)
              .then(() => showToast('已发送重启命令'))
              .catch(() => showToast('重启失败：设备可能已离线'))
          }}
        />
      )}
    </div>
  )
}

function SettingsDialog(props: {
  value: CastConfig
  deviceSdk: number
  deviceAndroid: string
  onCancel: () => void
  onSave: (value: CastConfig) => void
  onReboot: () => void
}) {
  const [draft, setDraft] = useState<CastConfig>(props.value)
  const mode = normalizeQualityMode(draft.qualityMode)
  const manualDisabled = mode !== 'custom'
  const audioUnsupported = props.deviceSdk > 0 && props.deviceSdk < 30
  const audioHint = audioUnsupported
    ? `当前 ${
        props.deviceAndroid ? `Android ${props.deviceAndroid}` : `API ${props.deviceSdk}`
      } 不支持内部音频捕获；仅 Android 11 及以上可用。`
    : props.deviceSdk === 30
      ? 'Android 11 请先解锁设备屏幕再开启音频，启动时可能短暂显示系统提示。'
      : props.deviceSdk > 30
        ? 'Android 12+ 标准支持；若仍失败，通常是厂商系统禁用了内部音频捕获。'
        : '内部音频转发需要 Android 11 及以上；设备不支持时只保留画面。'

  async function chooseRecordingDirectory() {
    try {
      const result = await main.showOpenDialog({
        title: '选择录制保存目录',
        properties: ['openDirectory', 'createDirectory'],
      })
      const directory = result.filePaths?.[0]
      if (!result.canceled && directory) {
        setDraft({ ...draft, recordingDirectory: directory })
      }
    } catch {
      // 取消或对话框失败时保留当前目录
    }
  }

  return (
    <div className={Style.castOverlay} onClick={props.onCancel}>
      <div className={Style.castDialog} onClick={(e) => e.stopPropagation()}>
        <div className={Style.castDialogTitle}>投屏设置</div>
        <label className={Style.castField}>
          <span>画质模式</span>
          <select
            value={mode}
            onChange={(e) =>
              setDraft(
                applyQualityMode(
                  draft,
                  e.target.value as QualityMode,
                ) as CastConfig,
              )
            }
          >
            {(Object.keys(QUALITY_MODE_LABELS) as QualityMode[]).map((key) => (
              <option key={key} value={key}>
                {QUALITY_MODE_LABELS[key]}
              </option>
            ))}
          </select>
        </label>
        <div className={Style.castFieldHint}>
          {mode === 'auto'
            ? '持续丢帧会降档并重连，稳定 20 秒后自动恢复；无需手调码率。'
            : '预设模式会锁定画质参数；选择「自定义」后手动调整。'}
        </div>
        <label className={Style.castField}>
          <span>性能状态条</span>
          <select
            value={draft.showStats ? 'on' : 'off'}
            onChange={(e) =>
              setDraft({ ...draft, showStats: e.target.value === 'on' })
            }
          >
            <option value="off">关闭</option>
            <option value="on">显示 FPS / 码率 / 丢帧</option>
          </select>
        </label>
        <div className={Style.castFieldHint}>
          默认关闭，避免状态条遮挡投屏画面；需要排查卡顿时再打开
        </div>
        <label className={Style.castField}>
          <span>码率</span>
          <select
            disabled={manualDisabled}
            value={draft.bitRate}
            onChange={(e) =>
              setDraft({ ...draft, bitRate: Number(e.target.value) })
            }
          >
            {[
              4000000, 8000000, 12000000, 16000000, 24000000, 32000000,
              50000000,
            ].map((value) => (
              <option key={value} value={value}>
                {value / 1000000} Mbps
              </option>
            ))}
          </select>
        </label>
        <label className={Style.castField}>
          <span>最大尺寸</span>
          <select
            disabled={manualDisabled}
            value={draft.maxSize}
            onChange={(e) =>
              setDraft({ ...draft, maxSize: Number(e.target.value) })
            }
          >
            <option value={720}>720</option>
            <option value={1280}>1280</option>
            <option value={1920}>1920</option>
            <option value={0}>原始分辨率</option>
          </select>
        </label>
        <label className={Style.castField}>
          <span>编码</span>
          <select
            value={draft.codec || 'h264'}
            onChange={(e) =>
              setDraft({ ...draft, codec: e.target.value as 'h264' | 'h265' })
            }
          >
            <option value="h264">H.264</option>
            <option value="h265">H.265（省带宽，需设备支持 HEVC 编码）</option>
          </select>
        </label>
        <div className={Style.castFieldHint}>
          设备不支持 HEVC 编码时自动回退 H.264
        </div>
        <label className={Style.castField}>
          <span>帧率</span>
          <select
            disabled={manualDisabled}
            value={draft.maxFps}
            onChange={(e) =>
              setDraft({ ...draft, maxFps: Number(e.target.value) })
            }
          >
            <option value={15}>15 FPS</option>
            <option value={30}>30 FPS</option>
            <option value={60}>60 FPS</option>
          </select>
        </label>
        <label className={Style.castField}>
          <span>音频</span>
          <select
            disabled={audioUnsupported}
            value={!audioUnsupported && draft.audio ? 'on' : 'off'}
            onChange={(e) =>
              setDraft({ ...draft, audio: e.target.value === 'on' })
            }
          >
            <option value="off">关闭</option>
            <option value="on">转发设备声音（实验）</option>
          </select>
        </label>
        <div className={Style.castFieldHint}>{audioHint}</div>
        <label className={Style.castField}>
          <span>录制目录</span>
          <button
            type="button"
            className={Style.castPathButton}
            title={draft.recordingDirectory || '默认录制目录'}
            onClick={chooseRecordingDirectory}
          >
            {draft.recordingDirectory || '默认目录'}
          </button>
        </label>
        <div className={Style.castFieldHint}>
          留空时保存到应用数据目录的 recordings 文件夹
        </div>
        <div className={Style.castDialogActions}>
          <button className={Style.castReboot} onClick={props.onReboot}>
            重启设备
          </button>
          <button onClick={props.onCancel}>取消</button>
          <button
            className={Style.castPrimary}
            onClick={() => props.onSave(draft)}
          >
            保存并重连
          </button>
        </div>
      </div>
    </div>
  )
}
