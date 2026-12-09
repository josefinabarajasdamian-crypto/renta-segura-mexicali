// Aprobar una publicación importada es un UPDATE protegido por RLS. Cuando la
// política no permite el cambio (usuario que no es operador, o el registro ya
// no existe), Postgres/PostgREST responde éxito con 0 filas: sin esta
// comprobación la app mostraba "publicada" aunque no se hubiera publicado nada.

export function ensureUpdated(rows: readonly unknown[] | null | undefined, what: string): void {
  if (!rows || rows.length === 0) {
    throw new Error(
      `No se pudo publicar ${what}: sin permiso de operador o el registro ya no existe. Recarga la página e inicia sesión con la cuenta de operador.`,
    )
  }
}
