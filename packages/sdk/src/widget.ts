import { PlinthClient, type PlinthCurrency, type PrePaymentQuote, type PublicCheckoutData } from "./client";

export interface MountCheckoutOptions {
  apiUrl: string;
  paymentIntentId: string;
  defaultNetwork?: string;
  defaultPayCurrency?: PlinthCurrency;
  slippageBps?: number;
  theme?: "light" | "dark";
  onQuote?: (quote: PrePaymentQuote) => void;
  onError?: (err: Error) => void;
}

export interface MountedCheckout {
  refresh(): Promise<void>;
  destroy(): void;
}

/**
 * Framework-agnostic drop-in Plinth Checkout widget with live EURC -> USDC pre-payment quotes.
 * Uses strict textContent rendering (no innerHTML) to prevent XSS in host merchant pages.
 */
export function mountPlinthCheckout(container: HTMLElement, opts: MountCheckoutOptions): MountedCheckout {
  const client = new PlinthClient({ baseUrl: opts.apiUrl });
  let selectedCurrency: PlinthCurrency = opts.defaultPayCurrency ?? "USDC";
  let selectedNetwork = opts.defaultNetwork ?? "";
  let destroyed = false;

  const isDark = opts.theme === "dark";
  const card = document.createElement("div");
  card.setAttribute("data-plinth-checkout", opts.paymentIntentId);
  Object.assign(card.style, {
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    maxWidth: "420px",
    borderRadius: "16px",
    padding: "20px",
    border: isDark ? "1px solid #27272a" : "1px solid #e4e4e7",
    background: isDark ? "#09090b" : "#ffffff",
    color: isDark ? "#fafafa" : "#09090b",
    boxShadow: "0 8px 24px rgba(0, 0, 0, 0.08)",
  });

  const header = document.createElement("div");
  Object.assign(header.style, { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px" });

  const title = document.createElement("div");
  title.textContent = "Pay with Plinth";
  Object.assign(title.style, { fontWeight: "600", fontSize: "16px" });

  const toggleRow = document.createElement("div");
  Object.assign(toggleRow.style, { display: "flex", gap: "6px" });

  const makePill = (currency: PlinthCurrency) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = currency;
    Object.assign(btn.style, {
      borderRadius: "999px",
      padding: "4px 12px",
      fontSize: "12px",
      fontWeight: "600",
      cursor: "pointer",
      border: "1px solid #d4d4d8",
    });
    btn.addEventListener("click", () => {
      selectedCurrency = currency;
      void refresh();
    });
    return btn;
  };

  const usdcBtn = makePill("USDC");
  const eurcBtn = makePill("EURC");
  toggleRow.append(usdcBtn, eurcBtn);
  header.append(title, toggleRow);

  const amountEl = document.createElement("div");
  Object.assign(amountEl.style, { fontSize: "28px", fontWeight: "700", marginBottom: "6px" });

  const quoteMeta = document.createElement("div");
  Object.assign(quoteMeta.style, { fontSize: "12px", opacity: "0.75", marginBottom: "14px" });

  const addressBox = document.createElement("div");
  Object.assign(addressBox.style, {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: "12px",
    wordBreak: "break-all",
    padding: "10px 12px",
    borderRadius: "10px",
    background: isDark ? "#18181b" : "#f4f4f5",
    marginBottom: "12px",
  });

  const statusLine = document.createElement("div");
  Object.assign(statusLine.style, { fontSize: "12px", opacity: "0.8" });

  card.append(header, amountEl, quoteMeta, addressBox, statusLine);
  container.replaceChildren(card);

  const paintPills = () => {
    for (const [btn, cur] of [
      [usdcBtn, "USDC"],
      [eurcBtn, "EURC"],
    ] as const) {
      const active = selectedCurrency === cur;
      btn.style.background = active ? (isDark ? "#fafafa" : "#09090b") : "transparent";
      btn.style.color = active ? (isDark ? "#09090b" : "#fafafa") : isDark ? "#fafafa" : "#09090b";
    }
  };

  let checkoutData: PublicCheckoutData | null = null;

  const refresh = async () => {
    if (destroyed) return;
    paintPills();
    statusLine.textContent = "Fetching live quote...";
    try {
      if (!checkoutData) {
        checkoutData = await client.getPublicCheckout(opts.paymentIntentId);
        selectedNetwork = selectedNetwork || checkoutData.networks[0]?.network || "";
      }
      const net = checkoutData.networks.find((n) => n.network === selectedNetwork) ?? checkoutData.networks[0];
      if (!net) throw new Error("No operational network available for this checkout");

      const quote = await client.getPrePaymentQuote(opts.paymentIntentId, {
        network: net.network,
        pay_currency: selectedCurrency,
        slippage_bps: opts.slippageBps ?? 50,
      });
      if (destroyed) return;

      amountEl.textContent = `${quote.pay_amount} ${quote.pay_currency}`;
      quoteMeta.textContent =
        quote.route_kind === "ARC_SWAP"
          ? `Settles ${quote.settle_amount} ${quote.settle_currency} • Rate 1 ${quote.pay_currency} = ${quote.rate} ${quote.settle_currency} (max ${(quote.slippage_bps / 100).toFixed(2)}% slippage)`
          : `Direct settlement on ${quote.network} • Exact ${quote.settle_amount} ${quote.settle_currency}`;
      addressBox.textContent = net.address ?? net.vault_address ?? "Connect wallet to pay";
      statusLine.textContent = `Quote expires at ${new Date(quote.expires_at).toLocaleTimeString()}`;
      opts.onQuote?.(quote);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      statusLine.textContent = error.message;
      opts.onError?.(error);
    }
  };

  void refresh();
  return {
    refresh,
    destroy: () => {
      destroyed = true;
      card.remove();
    },
  };
}
