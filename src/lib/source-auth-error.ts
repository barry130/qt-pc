export class SourceAuthExpiredError extends Error {
  readonly code = "AUTH_EXPIRED";

  constructor(readonly source: string) {
    super("登录已失效，请重新登录后再试。");
    this.name = "SourceAuthExpiredError";
  }
}

export function isSourceAuthExpiredError(source: string, error: unknown): boolean {
  if (error instanceof SourceAuthExpiredError) return error.source === source;
  if (error !== null && typeof error === "object" &&
    "code" in error && error.code === "AUTH_EXPIRED") return true;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\b(?:ACCOUNT_(?:RECOMMENDATIONS_)?AUTH_EXPIRED|auth-expired)\b/.test(message) ||
    /(?:登录态|登录状态|登录凭据|Cookie|凭据)(?:已|已经)?(?:失效|过期)/i.test(message) ||
    (source === "qq" && /账户歌单同步失败[^\n]*\bcode\s*=\s*4000\b/.test(message));
}
