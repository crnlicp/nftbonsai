import { useEffect, useRef, useState } from "react";
import { useAuthContext } from "../components/AuthProvider";
import { backendActor, icrc7Actor } from "../lib/actors";
import { MysteryPot } from "../components/MysteryPot";
import { BonsaiSvg } from "../components/BonsaiSvg";
import { GrowingPixelBonsai } from "../components/GrowingBonsai";
import { growth, parseCanonicalSvg, type Growth } from "../lib/growth";
import { nftImageUrl } from "../lib/env";
import { bonsaiDescription } from "../lib/render";
import type { NftPublic, Purchase } from "../lib/idl";
import { Method, type PaymentError } from "../bindings/market";
import { canisterEnv } from "../lib/env";
import { ICP_FEE, TOKEN_FEE, approveIcp, approveToken, balanceOf, formatIcp, ledgerMessage, tokenBalance, tokenMessage } from "../lib/ledger";
import { LUCKY_ODDS, TOKEN_LUCKY_ODDS, tierName, tierOf } from "../lib/tiers";
import { PricePicker, formatAmount, type PriceUnit } from "../components/PricePicker";
import { BALANCE_POLL_MS, startPolling } from "../lib/polling";
import { Principal } from "@icp-sdk/core/principal";
import { soonLogoUrl, soonTokenUrl } from "../lib/soon";

type Pricing = Awaited<ReturnType<Awaited<ReturnType<typeof backendActor>>["pricing"]>>;
type PayWith = "icp" | "token" | "card";
const E8S = 100_000_000n;
const DEFAULT_SYMBOL = "BONSAI";


function anchorsFor(pricing: Pricing, method: PayWith): number[] {
  return pricing.tiers.map((t) => Number(method === "icp" ? t.icp : method === "token" ? t.token : t.eur));
}
function unitFor(method: PayWith, symbol: string): PriceUnit {
  if (method === "card") return { code: "EUR", prefix: "€", step: 1 };
  if (method === "token") return { code: symbol, step: 100 };
  return { code: "ICP", step: 1 };
}

function paymentMessage(error: PaymentError): string {
  switch (error.__kind__) {
    case "unauthorized": return "Sign in with Internet Identity";
    case "forbidden": return "Controller access required";
    case "rejected": return error.rejected;
  }
}
function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function unitOf(p: Purchase, symbol: string): string {
  return p.method === Method.token ? symbol : "ICP";
}
function amountOf(p: Purchase, symbol: string): string {
  return p.method !== Method.paw && p.amountE8s !== undefined ? `${formatIcp(p.amountE8s)} ${unitOf(p, symbol)}` : `€${p.amountEur.toString()}`;
}
function label(p: Purchase, symbol: string): string {
  if (p.fulfillment === "minted") return p.lucky ? "Minted · lucky bloom" : "Minted";
  if (p.method !== Method.paw && p.fulfillment === "closed") return `${unitOf(p, symbol)} payment failed`;
  if (p.method !== Method.paw && p.fulfillment === "awaiting") return `Collecting ${unitOf(p, symbol)} payment`;
  if (p.fulfillment === "minting") return "Payment received - minting";
  if (p.fulfillment === "paid") return "Payment received - NFT pending";
  if (p.fulfillment === "review") return "Reconciliation required";
  if (p.paymentStatus === "partially_paid") return "Partially paid - complete payment";
  if (p.paymentStatus === "high_risk") return "Provider review required";
  if (p.fulfillment === "closed") return `Payment ${p.paymentStatus}`;
  if (p.paymentStatus === "confirming") return "Confirming payment";
  return p.fulfillment === "creating" ? "Creating checkout" : "Awaiting payment";
}

// Purchases seen before minting, per principal; each grows once when it first appears minted (also after Paw's return redirect).
const awaitingKey = (principal: string) => `bonsai:awaiting-growth:${principal}`;
function readAwaiting(principal: string): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(awaitingKey(principal)) ?? "[]") as string[]); }
  catch { return new Set(); }
}
function writeAwaiting(principal: string, ids: Set<string>) {
  try { localStorage.setItem(awaitingKey(principal), JSON.stringify([...ids])); } catch { /* storage unavailable: no growth replay */ }
}
const inProgress = (p: Purchase) => p.nftId === undefined && p.fulfillment !== "closed";

export function Mint() {
  const { isAuthenticated, isLoading, signIn, identity, error: authError } = useAuthContext();
  const [amount, setAmount] = useState<number>();
  const [payWith, setPayWith] = useState<PayWith>("icp");
  const [pricing, setPricing] = useState<Pricing>();
  const [balanceTick, setBalanceTick] = useState(0);
  const [cardReady, setCardReady] = useState(true);
  const [walletBalance, setWalletBalance] = useState<bigint>();
  const [stage, setStage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [selected, setSelected] = useState<string | null>();
  const [minted, setMinted] = useState<NftPublic | null>(null);
  const [mintedGrowth, setMintedGrowth] = useState<Growth | null>(null);
  const [growingId, setGrowingId] = useState<string | null>(null);
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const [mode, setMode] = useState("Loading checkout configuration");
  const record = purchases.find((p) => p.id === selected);
  const potRef = useRef<HTMLElement>(null);
  const scrolledFor = useRef<string>();
  // Lock the payment form while a call runs or the selected purchase still waits for payment or minting.
  const waiting = !!record && ["creating", "awaiting", "paid", "minting"].includes(record.fulfillment);
  const locked = busy || waiting;
  // The backend allows one unpaid card checkout at a time; point to it instead of letting a new one fail.
  const openCheckout = purchases.find((p) => p.method === Method.paw && p.fulfillment === "awaiting");
  const cardBlocked = payWith === "card" && !!openCheckout && !waiting;
  // Mirrors the backend's 10 s per-purchase limit on manual status checks.
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!record || ["minted", "closed"].includes(record.fulfillment)) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [record?.id, record?.fulfillment, record?.updatedAt]);
  const checkIn = record ? Math.max(0, Math.ceil((Number(record.updatedAt / 1_000_000n) + 10_000 - now) / 1000)) : 0;
  const paymentDone = !!record && ["paid", "minting", "minted"].includes(record.fulfillment);

  // On mobile the payment card sits above the pot, so bring the pot into view once payment lands.
  useEffect(() => {
    if (!paymentDone || !record || scrolledFor.current === record.id) return;
    scrolledFor.current = record.id;
    if (window.matchMedia("(max-width: 767px)").matches) potRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [paymentDone, record?.id]);

  useEffect(() => {
    setPurchases([]);
    setSelected(undefined);
    setMinted(null);
    setGrowingId(null);
    if (!identity) return;
    const principal = identity.getPrincipal().toText();
    let cancelled = false;
    let infoLoaded = false;
    // Poll fast only while a purchase is in flight; otherwise every 30 s, and never in a hidden tab.
    const tick = async (): Promise<number> => {
      try {
        const actor = await backendActor(identity);
        const [first, info] = await Promise.all([actor.getMyPurchases(), infoLoaded ? null : actor.paymentInfo()]);
        let list = first;
        if (cancelled) return 30_000;
        // The canister's background check can stall on mainnet; while the page is open, ask for a fresh
        // Paw status every 20 s so an expired or paid checkout shows up (and unblocks) without a manual click.
        const stale = first.filter((p) => p.method === Method.paw && ["awaiting", "paid", "minting"].includes(p.fulfillment)
          && Date.now() >= Number(p.updatedAt / 1_000_000n) + 20_000);
        if (stale.length) {
          // One at a time: each check holds a large cycle deposit in the canister while it runs.
          for (const p of stale) await actor.refreshPurchase(p.id).catch(() => undefined);
          if (cancelled) return 30_000;
          list = await actor.getMyPurchases();
        }
        setPurchases(list);
        const awaiting = readAwaiting(principal);
        const ready = list.filter((p) => p.nftId !== undefined && awaiting.has(p.id));
        const known = new Set(list.map((p) => p.id));
        writeAwaiting(principal, new Set([
          ...[...awaiting].filter((id) => known.has(id) && !ready.some((p) => p.id === id)),
          ...list.filter(inProgress).map((p) => p.id),
        ]));
        if (ready.length) {
          setSelected(ready[0].id);
          setGrowingId(ready[0].id);
        } else {
          // Open on a fresh mint, or on an unfinished purchase so it can be resumed; past bonsai stay in the list.
          setSelected((current) => current === undefined ? (list.find(inProgress)?.id ?? null) : current);
        }
        if (info) {
          infoLoaded = true;
          setMode(info.mock ? "Local mock - card payments are simulated" : info.sandbox ? "Sandbox - hosted checkout is not payable" : "Live checkout");
          setCardReady(info.mock || info.configured);
        }
        return list.some(inProgress) ? 4000 : 30_000;
      } catch (e) {
        if (!cancelled) setError(`Could not refresh purchases: ${message(e)}`);
        return 15_000;
      }
    };
    const stop = startPolling(tick);
    return () => { cancelled = true; stop(); };
  }, [identity]);

  useEffect(() => {
    let cancelled = false;
    void backendActor(identity).then((a) => a.pricing()).then((p) => {
      if (cancelled) return;
      setPricing(p);
      // Start on the Grove tier in the default unit; later reloads keep the buyer's choice.
      setAmount((current) => current ?? anchorsFor(p, "icp")[1]);
    })
      .catch((e: unknown) => { if (!cancelled) setError(`Could not load prices: ${message(e)}`); });
    return () => { cancelled = true; };
  }, [identity]);

  const token = pricing?.token;
  const symbol = token?.symbol ?? DEFAULT_SYMBOL;
  const tokenLedger = token?.ledger.toText();
  const market = token?.market.toText();

  // Switching method keeps the chosen tier and jumps to its anchor in the new unit.
  function choose(method: PayWith) {
    if (method === payWith) return;
    if (pricing && amount !== undefined) {
      const tier = tierOf(amount, anchorsFor(pricing, payWith));
      setAmount(anchorsFor(pricing, method)[tier]);
    }
    setPayWith(method);
  }
  useEffect(() => { if (!cardReady && payWith === "card") choose("icp"); }, [cardReady]);
  useEffect(() => { if (pricing && !token && payWith === "token") choose("icp"); }, [pricing, token]);

  useEffect(() => {
    setWalletBalance(undefined);
    if (!identity || payWith === "card" || (payWith === "token" && !tokenLedger)) return;
    let cancelled = false;
    const stop = startPolling(async () => {
      const b = payWith === "icp" ? await balanceOf(identity) : await tokenBalance(identity, Principal.fromText(tokenLedger!));
      if (!cancelled) setWalletBalance(b);
      return BALANCE_POLL_MS;
    });
    return () => { cancelled = true; stop(); };
  }, [identity, payWith, balanceTick, tokenLedger]);

  useEffect(() => {
    setMinted(null);
    setMintedGrowth(null);
    const id = record?.nftId;
    if (id === undefined) return;
    const grow = record?.id === growingId;
    let cancelled = false;
    void icrc7Actor(identity).then((actor) => Promise.all([actor.getNft(id), grow ? actor.getArtwork(id).catch(() => null) : null])).then(([nft, art]) => {
      if (cancelled) return;
      if (!nft) throw new Error("Minted token is not available");
      try {
        // Growth layers come from the stored artwork; the certified image is the final frame.
        if (art) setMintedGrowth(growth(parseCanonicalSvg(art.svg), art.silhouette, art.traits));
      } catch {
        setMintedGrowth(null);
      }
      setMinted(nft);
    }).catch((e: unknown) => { if (!cancelled) setError(`NFT lookup failed: ${message(e)}`); });
    return () => { cancelled = true; };
  }, [record?.nftId, record?.id, growingId, identity, lookupAttempt]);

  const anchors = pricing ? anchorsFor(pricing, payWith) : [];
  const unit = unitFor(payWith, symbol);
  const tier = pricing && amount !== undefined ? tierOf(amount, anchors) : 1;
  const fee = payWith === "token" ? TOKEN_FEE : ICP_FEE;
  const e8s = amount !== undefined ? BigInt(amount) * E8S : undefined;
  const needed = e8s !== undefined ? e8s + 2n * fee : undefined;
  const lowBalance = payWith !== "card" && walletBalance !== undefined && needed !== undefined && walletBalance < needed;
  const ready = pricing !== undefined && amount !== undefined;

  async function create() {
    if (!identity || amount === undefined || e8s === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const actor = await backendActor(identity);
      const backend = Principal.fromText(canisterEnv()["PUBLIC_CANISTER_ID:market"]!);
      if (payWith === "icp") {
        setStage("Approving ICP…");
        try { await approveIcp(identity, backend, e8s + ICP_FEE); } catch (e) { throw new Error(ledgerMessage(e)); }
        setStage("Paying and planting…");
      } else if (payWith === "token") {
        if (!tokenLedger) throw new Error(`${symbol} payments are not enabled yet`);
        setStage(`Approving ${symbol}…`);
        try { await approveToken(identity, Principal.fromText(tokenLedger), backend, e8s + TOKEN_FEE); } catch (e) { throw new Error(tokenMessage(e, symbol)); }
        setStage("Paying and planting…");
      }
      const result = payWith === "icp" ? await actor.buyWithIcp(BigInt(amount))
        : payWith === "token" ? await actor.buyWithToken(BigInt(amount))
        : await actor.createPurchase(BigInt(amount));
      if (result.__kind__ === "err") {
        const saved = await actor.getMyPurchases();
        // Only jump to a purchase this attempt created; otherwise the panel would show an older order.
        const created = saved.find((p) => !purchases.some((known) => known.id === p.id));
        setPurchases(saved);
        if (created) setSelected(created.id);
        throw new Error(paymentMessage(result.err));
      }
      const principal = identity.getPrincipal().toText();
      const awaiting = readAwaiting(principal);
      if (result.ok.nftId === undefined) awaiting.add(result.ok.id);
      else awaiting.delete(result.ok.id);
      writeAwaiting(principal, awaiting);
      setPurchases((list) => [result.ok, ...list.filter((p) => p.id !== result.ok.id)]);
      setSelected(result.ok.id);
      setGrowingId(result.ok.nftId === undefined ? null : result.ok.id);
      // Same-tab redirect: a popup opened after an await is blocked; Paw returns to /mint when done.
      if (payWith === "card" && result.ok.checkoutUrl) window.location.assign(result.ok.checkoutUrl);
    } catch (e) { setError(message(e)); }
    finally {
      setBusy(false);
      setStage(undefined);
      if (payWith !== "card") setBalanceTick((n) => n + 1);
    }
  }

  async function refresh() {
    if (!record || !identity) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await (await backendActor(identity)).refreshPurchase(record.id);
      if (result.__kind__ === "err") throw new Error(paymentMessage(result.err));
      setPurchases((list) => list.map((p) => p.id === result.ok.id ? result.ok : p));
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }

  if (!isAuthenticated) return (
    <div className="glass mx-auto max-w-md p-8 text-center">
      <h2 className="mb-3 font-display text-2xl">Sign in to mint</h2>
      <p className="mb-6">Internet Identity links your bonsai to your principal. No seed phrase needed.</p>
      <button onClick={signIn} disabled={isLoading} className="btn-primary mx-auto">Sign in with Internet Identity</button>
      {authError && <p role="alert" className="mt-4 text-red-200">{authError}</p>}
    </div>
  );

  return (
    <div className="grid gap-8 md:grid-cols-[1fr_380px]">
      <section ref={potRef} className="glass-strong flex min-h-[480px] scroll-mt-24 flex-col items-center justify-center p-6">
        {minted ? <div className="w-full max-w-[340px] text-center">
          <h2 className="mb-3">Your bonsai #{minted.id.toString()}</h2>
          {mintedGrowth && growingId === record?.id
            ? <GrowingPixelBonsai key={minted.id.toString()} growth={mintedGrowth} image={nftImageUrl(minted.id)} alt={bonsaiDescription(minted.traits)} />
            : <BonsaiSvg nftId={minted.id} alt={bonsaiDescription(minted.traits)} />}
          {record?.lucky && <p className="mt-3 inline-block rounded-full bg-amber-300/20 px-3 py-1 text-sm text-amber-200">
            Lucky bloom · grew as {tierName(record.artTier)}</p>}
          <p className="mt-3 text-sm text-slate-300">{bonsaiDescription(minted.traits)}</p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button className="btn-ghost" onClick={() => { setSelected(null); setGrowingId(null); }}>Mint another bonsai</button>
            <a href="/my-nfts" className="btn-ghost">View my collection</a>
          </div>
        </div> : <MysteryPot tier={record && record.nftId === undefined && record.fulfillment !== "closed" ? Number(record.tier) : tier}
          brewing={busy || !!record && !["minted", "closed", "review"].includes(record.fulfillment)} />}
      </section>
      <section className="order-first space-y-5 md:order-none">
        <div className="glass p-6">
          <h1 className="font-display text-2xl">Mint your bonsai</h1>
          <p className="my-3 text-sm text-slate-300">{mode}</p>
          <div className="mb-5 grid grid-cols-3 gap-1 rounded-2xl bg-white/5 p-1" role="radiogroup" aria-label="Pay with">
            {([
              { id: "icp", title: "ICP", note: "wallet", enabled: true },
              { id: "token", title: `$${symbol}`, note: token ? "2× luck" : "soon", enabled: !!token },
              { id: "card", title: "Card", note: "via Paw", enabled: cardReady },
            ] as const).map((o) => (
              <button key={o.id} type="button" role="radio" aria-checked={payWith === o.id} disabled={!o.enabled || locked}
                data-testid={`pay-${o.id}`} onClick={() => choose(o.id)}
                className={`rounded-xl px-2 py-2 text-center transition disabled:cursor-not-allowed disabled:opacity-40 ${payWith === o.id
                  ? "bg-white/15 text-slate-50 shadow-inner ring-1 ring-white/25" : "text-slate-300 hover:bg-white/10"}`}>
                <span className="flex items-center justify-center gap-1.5 font-semibold">
                  {o.id === "icp" && <span aria-hidden className="grid h-4 w-4 place-items-center rounded-full bg-white"><img src="/icp-logo.svg" alt="" className="w-[70%]" /></span>}
                  {o.id === "token" && market && <img src={soonLogoUrl(market)} alt="" className="h-4 w-4 rounded-full" onError={(e) => { e.currentTarget.hidden = true; }} />}
                  {o.title}
                </span>
                <span className={`block text-[11px] ${o.id === "token" && token ? "text-amber-200" : "text-slate-400"}`}>{o.note}</span>
              </button>
            ))}
          </div>
          {ready
            ? <PricePicker key={payWith} anchors={anchors} value={amount} onChange={setAmount} unit={unit} disabled={locked} />
            : <p className="text-sm text-slate-400">Loading prices…</p>}
          <p className="mt-2 text-xs text-slate-400">
            {payWith === "token" ? <><span className="text-amber-200">{TOKEN_LUCKY_ODDS}</span> bonsai paid in ${symbol} bloom one tier higher (double luck).</>
              : <>{LUCKY_ODDS} bonsai bloom one tier higher.</>}
          </p>
          {payWith !== "card" && <p className="my-3 text-sm text-slate-300" data-testid="wallet-balance">
            Wallet: {walletBalance === undefined ? "…" : `${formatIcp(walletBalance)} ${payWith === "token" ? symbol : "ICP"}`}
            {lowBalance && (payWith === "token" && market
              ? <> · <a href={soonTokenUrl(market)} target="_blank" rel="noopener noreferrer" className="underline">get ${symbol} on Soon ↗</a></>
              : <> · <a href="/wallet" className="underline">top up</a></>)}
          </p>}
          {cardBlocked && <p className="mb-3 text-sm text-amber-200">
            Checkout {openCheckout.id} is still open. Pay it or wait until it expires to start a new card purchase.{" "}
            <button type="button" className="underline" onClick={() => { setSelected(openCheckout.id); setGrowingId(null); }}>Show it</button>
          </p>}
          <button disabled={locked || cardBlocked || !ready || lowBalance || (payWith === "card" && !cardReady) || (payWith === "token" && !token)} onClick={create}
            className={`btn-primary w-full justify-center ${payWith === "card" ? "mt-4" : ""}`}>
            {busy ? (stage ?? "Working…") : waiting ? "Waiting for payment…" : !ready ? "Loading…" : payWith === "card"
              ? `Pay ${formatAmount(amount, unit)} by card` : `Pay ${formatAmount(amount, unit)}`}
          </button>
          {payWith === "card" && <p className="mt-3 text-xs text-slate-400">Card via PawPayments (USDC checkout). Card fees extra.</p>}
          {payWith === "icp" && <p className="mt-3 text-xs text-slate-400">Approve + payment fees {formatIcp(2n * ICP_FEE, 8)} ICP.</p>}
          {payWith === "token" && <p className="mt-3 text-xs text-slate-400">
            Approve + payment fees {formatIcp(2n * TOKEN_FEE, 8)} {symbol}. ${symbol} is a community token built on Soon
            {market && <> (<a href={soonTokenUrl(market)} target="_blank" rel="noopener noreferrer" className="underline">trade on Soon ↗</a>)</>};
            ICPBonsai is not affiliated with Soon. Token prices move; nothing here is a promise of value.
          </p>}
          {error && <p role="alert" className="mt-4 text-sm text-red-200">{error}</p>}
        </div>
        {record && <div className="glass space-y-3 p-5">
          <h2 className="font-semibold" aria-live="polite">{label(record, symbol)}</h2>
          <p className="text-sm">{record.id} · {tierName(record.tier)} · {amountOf(record, symbol)}</p>
          {record.lastError && <p role="alert" className="text-sm text-amber-200">{record.lastError}</p>}
          {record.checkoutUrl && record.fulfillment !== "minted" && record.fulfillment !== "closed" &&
            <a href={record.checkoutUrl} target="_blank" rel="noopener noreferrer" className="btn-primary justify-center">Open / reopen secure checkout</a>}
          {!["minted", "closed"].includes(record.fulfillment) &&
            <button onClick={refresh} disabled={busy || checkIn > 0} className="btn-ghost">
              {checkIn > 0 ? `Check status again in ${checkIn}s` : "Check status / retry fulfillment"}</button>}
          {record.nftId !== undefined && !minted &&
            <button onClick={() => setLookupAttempt((n) => n + 1)} className="btn-ghost">Retry NFT lookup</button>}
          {waiting && !busy && <button onClick={() => { setSelected(null); setGrowingId(null); }} className="btn-ghost">Start a new purchase</button>}
          {record.method === Method.paw && <p className="text-xs text-slate-400">You can safely leave this page. Do not pay a second invoice to retry minting.</p>}
        </div>}
        {purchases.length > 0 && <div className="glass p-5">
          <h2 className="mb-2 font-semibold">Your purchases</h2>
          <ul className="max-h-72 space-y-2 overflow-auto">{purchases.map((p) =>
            <li key={p.id}><button data-purchase-id={p.id} onClick={() => { setSelected(p.id); setGrowingId(null); }} className="text-left text-sm underline">{tierName(p.tier)} · {label(p, symbol)}</button></li>)}</ul>
        </div>}
      </section>
    </div>
  );
}
