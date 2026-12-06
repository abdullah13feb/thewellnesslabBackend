const cache = new Map<string, { city: string; country: string }>();

export async function lookupIp(ip: string): Promise<{ city: string; country: string }> {
  if (!ip || ip === "::1" || ip === "127.0.0.1") return { city: "", country: "" };

  const cached = cache.get(ip);
  if (cached) return cached;

  try {
    const res = await fetch(`http://ip-api.com/json/${ip}?fields=city,country`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { city: "", country: "" };
    const data = await res.json() as any;
    const result = { city: data.city || "", country: data.country || "" };
    cache.set(ip, result);
    if (cache.size > 5000) cache.clear();
    return result;
  } catch {
    return { city: "", country: "" };
  }
}
