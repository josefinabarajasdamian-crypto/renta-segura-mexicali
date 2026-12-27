// Agrupa ráfagas: ejecuta fn una vez cuando pasan waitMs sin nuevas llamadas.
export function debounce(fn: () => void, waitMs: number): { call: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    call: () => {
      clearTimeout(timer)
      timer = setTimeout(fn, waitMs)
    },
    cancel: () => clearTimeout(timer),
  }
}
