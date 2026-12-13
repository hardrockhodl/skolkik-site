// Uppslag mot Google Play Developer API när en Google-notis kommer. Notisen bär bara köpets token, så
// erbjudande, produkt, land och utgång hämtas med purchases.subscriptionsv2.get. Token används bara i
// anropet och sparas aldrig. Kräver hemligheten GOOGLE_SA_KEY (servicekontots JSON-nyckel); utan den
// görs inget uppslag och Google-prenumerationer får erbjudandet "okänd".

export interface PlayLookup {
  productId: string | null;
  offer: string | null;
  storefront: string | null;
  expiresAt: number | null;
  autoRenew: boolean | null;
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
}

interface SubscriptionPurchaseV2 {
  regionCode?: string;
  lineItems?: {
    productId?: string;
    expiryTime?: string;
    autoRenewingPlan?: { autoRenewEnabled?: boolean };
    offerDetails?: { basePlanId?: string; offerId?: string };
    offerPhase?: { freeTrial?: unknown; introductoryPrice?: unknown; basePrice?: unknown; prorationPeriod?: unknown };
    signupPromotion?: { oneTimeCode?: unknown; vanityCode?: unknown };
  }[];
}

const TIMEOUT_MS = 5000;
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const b64url = (bytes: ArrayBuffer | Uint8Array | string) => {
  const u8 = typeof bytes === "string" ? new TextEncoder().encode(bytes) : new Uint8Array(bytes);
  let s = "";
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

let cachedToken: { email: string; token: string; exp: number } | null = null;

async function importKey(pem: string): Promise<CryptoKey> {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

/** OAuth-token för servicekontot (JWT bearer). Cachas i isolatet tills två minuter före utgång. */
async function accessToken(sa: ServiceAccount, fetchImpl: typeof fetch, now = Date.now()): Promise<string> {
  const sec = Math.floor(now / 1000);
  if (cachedToken && cachedToken.email === sa.client_email && cachedToken.exp - 120 > sec) return cachedToken.token;
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: "https://oauth2.googleapis.com/token", iat: sec, exp: sec + 3600 }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await importKey(sa.private_key), new TextEncoder().encode(`${head}.${body}`));
  const r = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${body}.${b64url(sig)}` }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const j = (await r.json()) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!r.ok || !j.access_token) throw new Error(`Google OAuth ${r.status}: ${j.error_description ?? j.error ?? "inget token"}`);
  cachedToken = { email: sa.client_email, token: j.access_token, exp: sec + (j.expires_in ?? 3600) };
  return j.access_token;
}

/**
 * Samma namn som Apples offerOf(): kod, gratisperiod, intropris, ordinarie. Fasen avgör: ordinarie pris är ordinarie
 * även om köpet en gång gjordes med kampanjkod (signupPromotion står kvar på köpet för alltid), och kod gäller bara
 * så länge erbjudandefasen pågår. Saknas fasen blir det null (okänd).
 */
export function offerOfLineItem(item: NonNullable<SubscriptionPurchaseV2["lineItems"]>[number] | undefined): string | null {
  const p = item?.offerPhase;
  if (!p) return null;
  if (p.basePrice || p.prorationPeriod) return "ordinarie";
  if (p.freeTrial || p.introductoryPrice) {
    if (item?.signupPromotion?.oneTimeCode || item?.signupPromotion?.vanityCode) return "kod";
    return p.freeTrial ? "gratisperiod" : "intropris";
  }
  return null;
}

/**
 * Slår upp köpet. Returnerar null när hemligheten saknas eller anropet misslyckas; händelsen sparas ändå,
 * bara utan erbjudande. Vid förnyelse utan känt erbjudande rensar index.ts en lagrad gratisperiod
 * (clearTrialOffer), eftersom en förnyelse är en debitering.
 */
export async function lookupPlaySubscription(
  saJson: string | undefined,
  packageName: string,
  purchaseToken: string,
  fetchImpl: typeof fetch = (...a) => fetch(...a),
): Promise<PlayLookup | null> {
  if (!saJson) return null;
  try {
    const sa = JSON.parse(saJson) as ServiceAccount;
    if (!sa.client_email || !sa.private_key) throw new Error("GOOGLE_SA_KEY saknar client_email eller private_key");
    const token = await accessToken(sa, fetchImpl);
    const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`;
    const r = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) throw new Error(`subscriptionsv2 ${r.status}`);
    const p = (await r.json()) as SubscriptionPurchaseV2;
    const item = p.lineItems?.[0];
    const expires = item?.expiryTime ? Date.parse(item.expiryTime) : NaN;
    return {
      productId: item?.productId ?? null,
      offer: offerOfLineItem(item),
      storefront: p.regionCode ?? null,
      expiresAt: Number.isFinite(expires) ? expires : null,
      autoRenew: item?.autoRenewingPlan?.autoRenewEnabled ?? null,
    };
  } catch (e) {
    // Aldrig token i loggen: bara felet.
    console.warn(`play-uppslag misslyckades: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
