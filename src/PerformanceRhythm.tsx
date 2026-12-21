import { useEffect, useRef } from 'react'

const BANDS = 17
const BARS = BANDS * 2 - 1

/** Draw a rounded rectangle path cleanly across Chromium and Canvas 2D contexts. */
function roundedBar(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.lineTo(x + w - rad, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad)
  ctx.lineTo(x + w, y + h - rad)
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h)
  ctx.lineTo(x + rad, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad)
  ctx.lineTo(x, y + rad)
  ctx.quadraticCurveTo(x, y, x + rad, y)
  ctx.closePath()
}

/** Compute log-spaced FFT bin boundaries covering 55 Hz to 7.5 kHz for symmetric rhythm bars. */
function bandRanges(sampleRate: number, binCount: number) {
  const fMin = 55, fMax = Math.min(7500, sampleRate * 0.45)
  const ratio = fMax / fMin
  const ranges: [number, number][] = []
  let prev = 1
  for (let b = 0; b < BANDS; b++) {
    const fHi = fMin * Math.pow(ratio, (b + 1) / BANDS)
    const hi = Math.max(prev + 1, Math.min(binCount, Math.round((fHi * binCount * 2) / sampleRate)))
    ranges.push([prev, hi])
    prev = hi
  }
  return ranges
}

/** Render a live, center-symmetric dusk-ember beating histogram driven by Web Audio FFT and transient beat punch. */
export function PerformanceRhythm({ analyser, playing, volume, time, bpm, groove = false }: {
  analyser?: AnalyserNode
  playing: boolean
  volume: number
  time: number
  bpm: number
  groove?: boolean
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const playingRef = useRef(playing); playingRef.current = playing
  const volumeRef = useRef(volume); volumeRef.current = volume
  const timeRef = useRef(time); timeRef.current = time
  const bpmRef = useRef(bpm); bpmRef.current = bpm
  const analyserRef = useRef(analyser); analyserRef.current = analyser

  const stateRef = useRef({
    db: new Float32Array(512),
    raw: new Float32Array(BANDS),
    prevRaw: new Float32Array(BANDS),
    levels: new Float32Array(BANDS),
    peaks: new Float32Array(BANDS),
    peakHold: new Float32Array(BANDS),
    peakVel: new Float32Array(BANDS),
    punch: 0,
    width: 360,
    height: 36,
    dpr: 1,
    frame: 0,
    lastTs: 0,
    ranges: null as [number, number][] | null,
    rangesKey: '',
  })

  useEffect(() => {
    const wrap = wrapRef.current
    const canvas = canvasRef.current
    if (!wrap || !canvas) return
    const st = stateRef.current
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

    /** Sync backing canvas dimensions to container CSS size and device pixel ratio. */
    function resize() {
      const rect = wrap!.getBoundingClientRect()
      if (rect.width < 4 || rect.height < 4) return
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      st.width = rect.width
      st.height = rect.height
      st.dpr = dpr
      canvas!.width = Math.round(rect.width * dpr)
      canvas!.height = Math.round(rect.height * dpr)
    }

    /** Advance rhythm physics and paint one frame onto the 2D canvas. */
    function draw(now: number) {
      st.frame = 0
      const dt = st.lastTs ? Math.min(0.05, Math.max(0.004, (now - st.lastTs) / 1000)) : 0.016
      st.lastTs = now

      const isPlaying = playingRef.current
      const vol = volumeRef.current
      const t = timeRef.current
      const node = analyserRef.current
      let punchTarget = 0

      if (isPlaying && t < 0) {
        // Count-in before band entry: pulse center bars in lockstep with the four-beat click.
        const beat = 60 / Math.max(40, bpmRef.current || 120)
        const elapsed = ((4 * beat + t) % beat + beat) % beat
        const pulse = Math.exp(-elapsed / Math.max(0.055, beat * 0.22))
        punchTarget = pulse * 0.72
        for (let b = 0; b < BANDS; b++) {
          st.raw[b] = b < 7 ? pulse * Math.max(0, 1 - b / 7) * 0.85 : 0
        }
      } else if (isPlaying && node && vol > 0.01) {
        const bins = node.frequencyBinCount
        if (st.db.length !== bins) st.db = new Float32Array(bins)
        const sr = node.context.sampleRate || 44100
        const key = sr + ':' + bins
        if (!st.ranges || st.rangesKey !== key) {
          st.ranges = bandRanges(sr, bins)
          st.rangesKey = key
        }
        node.getFloatFrequencyData(st.db)
        const gainCompDb = -20 * Math.log10(Math.max(0.15, vol))
        let lowFlux = 0
        for (let b = 0; b < BANDS; b++) {
          const [lo, hi] = st.ranges[b]!
          let peakDb = -120, sumDb = 0, count = 0
          for (let i = lo; i < hi; i++) {
            const v = st.db[i]!
            if (Number.isFinite(v)) {
              if (v > peakDb) peakDb = v
              sumDb += v
              count++
            }
          }
          const avgDb = count ? 0.65 * peakDb + 0.35 * (sumDb / count) : -120
          const norm = Math.max(0, Math.min(1, (avgDb + gainCompDb + 80) / 66))
          const tilted = Math.min(1, norm * (1 + 0.38 * (b / (BANDS - 1))))
          const flux = Math.max(0, tilted - st.prevRaw[b]!)
          st.prevRaw[b] = tilted
          if (b < 6) lowFlux += flux
          st.raw[b] = tilted
        }
        punchTarget = Math.min(1, (lowFlux / 6) * 2.4)
      } else {
        for (let b = 0; b < BANDS; b++) {
          st.raw[b] = 0
          st.prevRaw[b] *= Math.exp(-dt / 0.08)
        }
      }

      const punchTau = punchTarget > st.punch ? 0.012 : 0.14
      st.punch += (punchTarget - st.punch) * (1 - Math.exp(-dt / punchTau))

      const attackTau = reduced ? 0.38 : 0.014
      const releaseTau = reduced ? 0.44 : 0.175
      let activeEnergy = st.punch

      for (let b = 0; b < BANDS; b++) {
        const taper = 1 - 0.26 * Math.pow(b / (BANDS - 1), 1.5)
        const flux = Math.max(0, st.raw[b]! - st.levels[b]!)
        const rawDrive = isPlaying
          ? Math.min(1, (0.58 * st.raw[b]! + (reduced ? 0 : 1.38 * flux + 0.22 * st.punch * (1 - b / 20))) * taper)
          : 0
        const target = Math.pow(rawDrive, 1.22)
        const tau = target > st.levels[b]! ? attackTau : releaseTau
        st.levels[b] = st.levels[b]! + (target - st.levels[b]!) * (1 - Math.exp(-dt / tau))
        if (st.levels[b]! > activeEnergy) activeEnergy = st.levels[b]!

        if (reduced) {
          st.peaks[b] = 0
        } else if (st.levels[b]! >= st.peaks[b]!) {
          st.peaks[b] = st.levels[b]!
          st.peakHold[b] = 0.065
          st.peakVel[b] = 0
        } else if (st.peakHold[b]! > 0) {
          st.peakHold[b] = Math.max(0, st.peakHold[b]! - dt)
        } else {
          st.peakVel[b] = st.peakVel[b]! + 1.9 * dt
          st.peaks[b] = Math.max(0, st.peaks[b]! - st.peakVel[b]! * dt)
        }
        if (st.peaks[b]! > activeEnergy) activeEnergy = st.peaks[b]!
      }

      const ctx = canvas!.getContext('2d')
      if (ctx) {
        const w = st.width, h = st.height
        ctx.save()
        ctx.scale(st.dpr, st.dpr)
        ctx.clearRect(0, 0, w, h)

        const horizonY = Math.round(h * 0.76)
        const maxUp = Math.max(4, horizonY - 5)

        // Soft warm ember glow behind center bass anchor when drums punch.
        if (st.punch > 0.02 || activeEnergy > 0.04) {
          const glowStrength = Math.min(1, st.punch * 0.85 + activeEnergy * 0.35)
          const rad = Math.min(w * 0.44, h * 1.5)
          const aura = ctx.createRadialGradient(w / 2, horizonY, 2, w / 2, horizonY, rad)
          aura.addColorStop(0, `rgba(255, 191, 150, ${(0.22 * glowStrength).toFixed(3)})`)
          aura.addColorStop(0.55, `rgba(255, 130, 108, ${(0.09 * glowStrength).toFixed(3)})`)
          aura.addColorStop(1, 'rgba(200, 93, 108, 0)')
          ctx.fillStyle = aura
          ctx.fillRect(0, 0, w, h)
        }

        const gap = Math.max(2, Math.round(w / 105))
        const barW = Math.max(2.5, Math.min(7, (w - gap * (BARS - 1)) / BARS))
        const totalW = BARS * barW + (BARS - 1) * gap
        const startX = (w - totalW) / 2

        const barGrad = ctx.createLinearGradient(0, horizonY, 0, 3)
        barGrad.addColorStop(0, 'rgba(200, 93, 108, 0.86)')
        barGrad.addColorStop(0.52, 'rgba(255, 141, 109, 0.94)')
        barGrad.addColorStop(1, 'rgba(255, 217, 176, 0.98)')

        const refGrad = ctx.createLinearGradient(0, horizonY + 1, 0, h)
        refGrad.addColorStop(0, 'rgba(255, 158, 122, 0.22)')
        refGrad.addColorStop(1, 'rgba(200, 93, 108, 0)')

        const center = BANDS - 1
        for (let i = 0; i < BARS; i++) {
          const b = Math.abs(i - center)
          const lv = st.levels[b]!
          const pk = st.peaks[b]!
          if (lv < 0.004 && pk < 0.015) continue
          const x = startX + i * (barW + gap)
          const barH = Math.max(1.5, lv * maxUp)
          ctx.fillStyle = barGrad
          roundedBar(ctx, x, horizonY - barH, barW, barH, barW * 0.5)
          ctx.fill()

          if (!reduced && pk > 0.045) {
            const capH = 2.5
            const capY = Math.max(1, horizonY - Math.max(barH + 1.5, pk * maxUp) - capH)
            const alpha = Math.min(0.95, Math.max(0.18, pk * 1.2))
            if (b <= 5 && pk > 0.35) {
              ctx.fillStyle = `rgba(255, 191, 150, ${(0.24 * alpha).toFixed(3)})`
              roundedBar(ctx, x - 1.5, capY - 1.5, barW + 3, capH + 3, 3)
              ctx.fill()
            }
            ctx.fillStyle = `rgba(255, 232, 198, ${alpha.toFixed(3)})`
            roundedBar(ctx, x, capY, barW, capH, 1.25)
            ctx.fill()
          }

          const refH = Math.min(h - horizonY - 2, barH * 0.28)
          if (refH > 1) {
            ctx.fillStyle = refGrad
            roundedBar(ctx, x, horizonY + 1.5, barW, refH, barW * 0.4)
            ctx.fill()
          }
        }
        ctx.restore()
      }

      if (playingRef.current || activeEnergy > 0.004) {
        st.frame = requestAnimationFrame(draw)
      } else {
        st.lastTs = 0
        const ctxClear = canvas!.getContext('2d')
        ctxClear?.clearRect(0, 0, canvas!.width, canvas!.height)
      }
    }

    resize()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      resize()
      if (!st.frame && (playingRef.current || st.punch > 0.004)) st.frame = requestAnimationFrame(draw)
    }) : undefined
    observer?.observe(wrap)

    if (playing || st.punch > 0.004 || st.levels.some(v => v > 0.004)) {
      st.lastTs = 0
      st.frame = requestAnimationFrame(draw)
    }

    return () => {
      observer?.disconnect()
      if (st.frame) {
        cancelAnimationFrame(st.frame)
        st.frame = 0
      }
    }
  }, [playing, analyser])

  return (
    <div ref={wrapRef} className="performance-rhythm" data-groove={groove ? '' : undefined} aria-hidden="true">
      <canvas ref={canvasRef} className="performance-rhythm__canvas" />
    </div>
  )
}
