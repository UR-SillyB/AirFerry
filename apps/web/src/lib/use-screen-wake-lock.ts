/**
 * Screen Wake Lock helper for the sender play page and the receiver.
 *
 * A long optical transfer that loses its display mid-stream is lost work:
 * the OS blanking the screen (or the device dimming to save power) stalls
 * the QR stream / camera pipeline with no error anywhere. While `active`
 * we hold a "screen" wake lock, re-acquire it when the tab returns from
 * background (browsers drop wake locks automatically while hidden), and
 * report the hidden state so the page can show a "keep this tab visible"
 * reminder. Best-effort everywhere: engines without navigator.wakeLock
 * (or policy-blocked) simply report unavailability.
 */
import { useEffect, useRef, useState } from "react"

interface WakeLockSentinelLike {
  release(): Promise<void> | void
  addEventListener?(type: "release", listener: () => void): void
  released?: boolean
}

export interface ScreenWakeLockState {
  /** True while document.visibilityState === "hidden". */
  pageHidden: boolean
  /** True when the engine refused/never granted a wake lock. */
  wakeLockUnavailable: boolean
}

export function useScreenWakeLock(active: boolean): ScreenWakeLockState {
  const [pageHidden, setPageHidden] = useState<boolean>(
    () => typeof document !== "undefined" && document.visibilityState === "hidden"
  )
  const [wakeLockUnavailable, setWakeLockUnavailable] = useState(false)
  const lockRef = useRef<WakeLockSentinelLike | null>(null)

  useEffect(() => {
    if (typeof document === "undefined") return undefined
    let cancelled = false

    const request = async (): Promise<void> => {
      const wakeLock = (navigator as { wakeLock?: { request?: (t: string) => Promise<WakeLockSentinelLike> } }).wakeLock
      if (typeof wakeLock?.request !== "function") {
        setWakeLockUnavailable(true)
        return
      }
      try {
        const sentinel = await wakeLock.request("screen")
        if (cancelled) {
          try {
            await sentinel.release()
          } catch {
            /* already released */
          }
          return
        }
        lockRef.current = sentinel
        sentinel.addEventListener?.("release", () => {
          if (lockRef.current === sentinel) lockRef.current = null
        })
      } catch {
        // Permission denied by policy, low-power mode, or hidden-tab
        // restriction — reception/plays still work, just without the
        // keep-awake guarantee.
        setWakeLockUnavailable(true)
      }
    }

    const release = (): void => {
      const sentinel = lockRef.current
      lockRef.current = null
      if (sentinel) {
        try {
          void sentinel.release()
        } catch {
          /* already released */
        }
      }
    }

    if (!active) {
      release()
      return undefined
    }

    const onVisibility = (): void => {
      const hidden = document.visibilityState === "hidden"
      setPageHidden(hidden)
      // The browser auto-releases wake locks while hidden; re-acquire on
      // return so the lock survives a tab switch round-trip.
      if (!hidden) void request()
    }

    void request()
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      cancelled = true
      document.removeEventListener("visibilitychange", onVisibility)
      release()
    }
  }, [active])

  return { pageHidden, wakeLockUnavailable }
}