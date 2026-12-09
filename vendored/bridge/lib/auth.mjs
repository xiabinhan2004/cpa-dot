// In-memory JWT metadata only. Authentication files and refresh are owned by the host.
export function decodeJwtPayload(jwt) {
  if (!jwt || typeof jwt !== "string") return null
  const parts = jwt.split(".")
  if (parts.length < 2) return null
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4)
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
  } catch {
    return null
  }
}

export function sanitizeUpstreamAccountId(raw) {
  const v = String(raw || "").trim()
  if (!v || v.includes("@") || /\s/.test(v) || v === "codex-local" || v === "codex-imported") return ""
  return v
}

export function extractTokenMeta(accessToken, idToken, explicitAccountId = "") {
  const accessPayload = decodeJwtPayload(accessToken) || {}
  const idPayload = decodeJwtPayload(idToken) || {}
  const authClaim = accessPayload["https://api.openai.com/auth"] || idPayload["https://api.openai.com/auth"] || {}
  const profileClaim = accessPayload["https://api.openai.com/profile"] || idPayload["https://api.openai.com/profile"] || {}
  const jwtAccountId = sanitizeUpstreamAccountId(authClaim.chatgpt_account_id || accessPayload.account_id || idPayload.account_id || "")
  const accountId = jwtAccountId || sanitizeUpstreamAccountId(explicitAccountId)
  const email = profileClaim.email || idPayload.email || accessPayload.email || ""
  const plan = authClaim.chatgpt_plan_type || authClaim.plan_type || ""
  const expSec = Number(accessPayload.exp)
  const expires = Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : 0
  const userId = authClaim.chatgpt_user_id || authClaim.user_id || idPayload.sub || accessPayload.sub || ""
  const isFedramp = authClaim.chatgpt_account_is_fedramp === true
  return { accountId, email, plan, expires, userId, isFedramp }
}
