/**
 * 投屏录制：把 video 每帧画到 canvas，MediaRecorder 出 webm 分片，
 * 分片按序写进主进程的临时文件，停止后再封装成完整 webm。
 *
 * 分片必须串行落盘并在 stop 前等写完：否则最后一包可能在会话删掉之后才到，
 * 文件会缺 Duration/Cues，播放器打不开。
 */
export interface RecorderHooks {
  onState: (recording: boolean, paused: boolean) => void
  onStats?: (stats: { elapsedMs: number; bytes: number }) => void
  onToast: (message: string) => void
}

const FRAME_RATE = 30

function pickMimeType() {
  return MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
    ? 'video/webm;codecs=vp9'
    : 'video/webm'
}

export class ScreenRecorder {
  private recorder: MediaRecorder | null = null
  private stream: MediaStream | null = null
  private rafId = 0
  private starting = false
  private sessionId = ''
  private paused = false
  private paintFn: (() => void) | null = null
  private startedAt = 0
  private elapsedBeforePause = 0
  private bytes = 0
  private statsTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly deviceId: string,
    private readonly getVideo: () => HTMLVideoElement | null,
    private readonly hooks: RecorderHooks,
  ) {}

  get active() {
    return !!this.recorder && this.recorder.state !== 'inactive'
  }

  get isPaused() {
    return this.paused
  }

  elapsedMs() {
    if (!this.startedAt) return this.elapsedBeforePause
    return this.elapsedBeforePause + (this.paused ? 0 : Date.now() - this.startedAt)
  }

  async start(options: { fps: number; bitRate: number; directory?: string }) {
    if (this.recorder || this.starting) return

    const video = this.getVideo()
    if (!video) return

    this.starting = true
    this.paused = false
    this.startedAt = 0
    this.elapsedBeforePause = 0
    this.bytes = 0
    let stopped = false
    let recorder: MediaRecorder | null = null
    try {
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth || 1280
      canvas.height = video.videoHeight || 720

      const context = canvas.getContext('2d')
      if (!context) throw new Error('无法创建录制画布')

      const paint = () => {
        if (stopped) return

        // 重连/换信号源后 video 元素会被替换：每帧重新取，别录死在旧画面上
        const current = this.getVideo()
        if (current?.videoWidth) {
          context.drawImage(current, 0, 0, canvas.width, canvas.height)
        }
        this.rafId = requestAnimationFrame(paint)
      }
      this.paintFn = paint
      paint()

      const frameRate = Math.max(15, Math.min(60, Math.round(options.fps || FRAME_RATE)))
      const stream = canvas.captureStream(frameRate)
      this.stream = stream
      recorder = new MediaRecorder(stream, {
        mimeType: pickMimeType(),
        videoBitsPerSecond: Math.max(1_000_000, options.bitRate || 8_000_000),
      })

      // 分片串行写：并行 IPC 会乱序，webm 头部时间戳就乱了
      let writeChain: Promise<unknown> = Promise.resolve()
      let writeError: Error | null = null

      recorder.ondataavailable = (e) => {
        if (!e.data.size || !this.sessionId) return
        this.bytes += e.data.size

        const id = this.sessionId
        writeChain = writeChain
          .then(() => e.data.arrayBuffer())
          .then((buffer) => main.recordingChunk(id, new Uint8Array(buffer)))
          .catch((error) => {
            writeError =
              error instanceof Error ? error : new Error(String(error))
          })
      }

      recorder.onstop = async () => {
        stopped = true
        this.stopStatsTimer()
        if (this.recorder === recorder) this.recorder = null
        this.stopPaint()
        this.stopStream()

        try {
          await writeChain
        } catch {
          // 写盘失败也继续收尾，至少能拿到已写部分
        }

        let saved = ''
        let stopError = ''
        try {
          const result = await main.recordingStop(this.sessionId)
          saved = result.path
          if (!result.ok) stopError = result.error || '录制文件未能完整收尾'
        } catch (error) {
          stopError = error instanceof Error ? error.message : String(error)
        }
        this.sessionId = ''

        this.paused = false
        this.paintFn = null
        this.hooks.onState(false, false)
        const error = writeError || stopError
        if (error) {
          this.hooks.onToast(
            `录制失败：${error instanceof Error ? error.message : error}`,
          )
        } else {
          this.hooks.onToast(saved ? `录制已保存：${saved}` : '录制已停止')
        }
      }

      const result = await main.recordingStart(this.deviceId, {
        directory: options.directory,
      })
      this.sessionId = result.id
      recorder.start(1000)
      this.recorder = recorder
      this.startedAt = Date.now()
      this.statsTimer = setInterval(() => {
        this.hooks.onStats?.({
          elapsedMs: this.elapsedMs(),
          bytes: this.bytes,
        })
      }, 1000)
      this.hooks.onStats?.({ elapsedMs: 0, bytes: 0 })
      this.hooks.onState(true, false)
      this.hooks.onToast('开始录制')
    } catch (error) {
      stopped = true
      this.stopStatsTimer()
      this.stopPaint()
      try {
        if (recorder && recorder.state !== 'inactive') recorder.stop()
      } catch {
        // 构造或启动失败的 MediaRecorder 可能没有有效状态
      }
      this.stopStream()
      // recordingStart 已建文件句柄：rec.start 抛错时必须收掉，否则临时文件一直挂着
      if (this.sessionId) {
        main.recordingStop(this.sessionId).catch(() => undefined)
        this.sessionId = ''
      }
      this.paused = false
      this.paintFn = null
      this.hooks.onState(false, false)
      this.hooks.onToast(
        `录制启动失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    } finally {
      this.starting = false
    }
  }

  stop() {
    this.recorder?.stop()
    this.recorder = null
  }

  pause() {
    if (!this.recorder || this.paused || this.recorder.state !== 'recording') return
    this.elapsedBeforePause += Date.now() - this.startedAt
    this.startedAt = 0
    this.paused = true
    this.recorder.pause()
    this.stopPaint()
    this.hooks.onState(true, true)
    this.hooks.onStats?.({ elapsedMs: this.elapsedBeforePause, bytes: this.bytes })
  }

  resume() {
    if (!this.recorder || !this.paused || this.recorder.state !== 'paused') return
    this.paused = false
    this.startedAt = Date.now()
    this.recorder.resume()
    const paint = this.paintFn
    if (paint) paint()
    this.hooks.onState(true, false)
  }

  /** 窗口销毁时兜底：不带提示，避免在已卸载的界面里 setState。 */
  dispose() {
    this.stopStatsTimer()
    this.paused = false
    this.startedAt = 0
    this.stopPaint()
    try {
      this.recorder?.stop()
    } catch {
      // ignore
    }
    this.recorder = null
    this.stopStream()
  }

  private stopStatsTimer() {
    if (this.statsTimer) {
      clearInterval(this.statsTimer)
      this.statsTimer = null
    }
  }

  private stopPaint() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
  }

  private stopStream() {
    this.stream?.getTracks().forEach((track) => track.stop())
    this.stream = null
  }
}
