/** Postgres 23505: riga rifiutata da un vincolo o indice univoco. */
export function isUniqueViolation(error: { code?: string } | null | undefined): boolean {
  return error?.code === "23505";
}
