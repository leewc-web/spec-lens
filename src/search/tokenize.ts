const HANGUL = /[가-힣]+/g
const WORD = /[A-Za-z][A-Za-z0-9]*/g

/**
 * Tokens shared by code and Korean questions:
 * - identifiers split on camelCase / snake_case ("DeliveryOrderStatus" → delivery, order, status)
 *   plus the whole identifier, so an exact-name query still ranks first
 * - Korean runs as character bigrams ("주문상태는" → 주문, 문상, 상태, 태는), which avoids needing
 *   a morphological analyzer for particles like 은/는/의
 */
export function tokenize(text: string): string[] {
  const out: string[] = []
  for (const ident of text.match(WORD) ?? []) {
    const parts = ident.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
    if (parts.length > 1) out.push(ident.toLowerCase())
    for (const p of parts) if (p.length > 1) out.push(p.toLowerCase())
  }
  for (const run of text.match(HANGUL) ?? []) {
    if (run.length === 1) out.push(run)
    for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2))
  }
  return out
}
