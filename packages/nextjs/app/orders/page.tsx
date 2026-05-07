"use client";

import { useEffect, useMemo, useState } from "react";
import { Address } from "@scaffold-ui/components";
import { readContract, writeContract as wagmiWriteContract } from "@wagmi/core";
import type { NextPage } from "next";
import {
  Address as AddressType,
  formatEther,
  maxUint256,
  parseEther,
  recoverTypedDataAddress,
  zeroAddress,
} from "viem";
import { useAccount, useChainId, useWalletClient } from "wagmi";
import deployedContracts from "~~/contracts/deployedContracts";
import { useScaffoldEventHistory } from "~~/hooks/scaffold-eth";
import { wagmiConfig } from "~~/services/web3/wagmiConfig";
import { notification } from "~~/utils/scaffold-eth";

const TAB_ADDR = deployedContracts[31337].TABcoin.address as AddressType;

// 0x ExchangeProxy on Base mainnet (canonical 0x v4 deployment).
// Same address on our local Base fork because we inherit Base state.
const ZRX_EXCHANGE_PROXY = "0xdef1c0ded9bec7f1a1670819833240f027b25eff" as AddressType;

const LIMIT_ORDER_TYPES = {
  LimitOrder: [
    { name: "makerToken", type: "address" },
    { name: "takerToken", type: "address" },
    { name: "makerAmount", type: "uint128" },
    { name: "takerAmount", type: "uint128" },
    { name: "takerTokenFeeAmount", type: "uint128" },
    { name: "maker", type: "address" },
    { name: "taker", type: "address" },
    { name: "sender", type: "address" },
    { name: "feeRecipient", type: "address" },
    { name: "pool", type: "bytes32" },
    { name: "expiry", type: "uint64" },
    { name: "salt", type: "uint256" },
  ],
} as const;

const POOL_ZERO = ("0x" + "00".repeat(32)) as `0x${string}`;

const ERC20_ABI = [
  {
    name: "approve",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    name: "allowance",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "balanceOf",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

const FILL_LIMIT_ORDER_ABI = [
  {
    name: "fillLimitOrder",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "order",
        type: "tuple",
        components: [
          { name: "makerToken", type: "address" },
          { name: "takerToken", type: "address" },
          { name: "makerAmount", type: "uint128" },
          { name: "takerAmount", type: "uint128" },
          { name: "takerTokenFeeAmount", type: "uint128" },
          { name: "maker", type: "address" },
          { name: "taker", type: "address" },
          { name: "sender", type: "address" },
          { name: "feeRecipient", type: "address" },
          { name: "pool", type: "bytes32" },
          { name: "expiry", type: "uint64" },
          { name: "salt", type: "uint256" },
        ],
      },
      {
        name: "signature",
        type: "tuple",
        components: [
          { name: "signatureType", type: "uint8" },
          { name: "v", type: "uint8" },
          { name: "r", type: "bytes32" },
          { name: "s", type: "bytes32" },
        ],
      },
      { name: "takerTokenFillAmount", type: "uint128" },
    ],
    outputs: [
      { name: "takerTokenFilledAmount", type: "uint128" },
      { name: "makerTokenFilledAmount", type: "uint128" },
    ],
  },
] as const;

const LOCAL_CHAIN_ID = 31337;

const ensureErc20Approval = async (token: AddressType, owner: AddressType, spender: AddressType, needed: bigint) => {
  const current = (await readContract(wagmiConfig, {
    address: token,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: [owner, spender],
    chainId: LOCAL_CHAIN_ID,
  })) as bigint;
  console.log("[0x] allowance", { token, owner, spender, current: current.toString(), needed: needed.toString() });
  if (current >= needed) return;
  console.log("[0x] sending approve…");
  const hash = await wagmiWriteContract(wagmiConfig, {
    address: token,
    abi: ERC20_ABI,
    functionName: "approve",
    args: [spender, maxUint256],
    chainId: LOCAL_CHAIN_ID,
    // Explicit cap — viem/wagmi otherwise auto-estimates above Base L2's 16.7M tx gas cap and reverts.
    gas: 200_000n,
  });
  console.log("[0x] approve tx", hash);
};

type WrapperEvent = {
  args: {
    collateral: AddressType;
    conditionId: `0x${string}`;
    indexSet: bigint;
    positionId: bigint;
    wrapper: AddressType;
  };
};

type CsvOrder = Record<string, string>;

const OrdersPage: NextPage = () => {
  const { address: maker } = useAccount();
  const chainId = useChainId();
  const { data: walletClient } = useWalletClient();

  // Don't pass fromBlock — hook auto-uses `deployedOnBlock` from deployedContracts.ts.
  // Forcing fromBlock=0 would scan from Base mainnet genesis (millions of blocks) and never resolve.
  const { data: wrapperEvents } = useScaffoldEventHistory({
    contractName: "PositionWrapperFactory",
    eventName: "WrapperCreated",
    watch: true,
  });

  const wrappers = useMemo(() => {
    const list = ((wrapperEvents ?? []) as unknown as WrapperEvent[]).map(e => e.args).filter(Boolean);
    const seen = new Set<string>();
    return list.filter(w => {
      if (seen.has(w.wrapper)) return false;
      seen.add(w.wrapper);
      return true;
    });
  }, [wrapperEvents]);

  return (
    <div className="container mx-auto p-6 max-w-5xl">
      <h1 className="text-3xl font-bold mb-2">0x v4 Limit Orders</h1>
      <p className="text-sm opacity-70 mb-1">
        Podepiš 0x v4 LimitOrder (EIP-712) pro prodej wrapped pozice za TABcoin. Žádný on-chain fill — orders se
        ukládají do CSV (<code>data/orders.csv</code>).
      </p>
      <p className="text-xs opacity-60 mb-6">
        Pozn.: Domain.verifyingContract = 0x ExchangeProxy na Base ({ZRX_EXCHANGE_PROXY}). Existuje i na lokálním forku.
      </p>

      <SignOrderForm maker={maker} chainId={chainId} walletClient={walletClient} wrappers={wrappers} />

      <h2 className="text-2xl font-bold mt-10 mb-4">Uložené orders (CSV)</h2>
      <OrdersTable />
    </div>
  );
};

export default OrdersPage;

const SignOrderForm = ({
  maker,
  chainId,
  walletClient,
  wrappers,
}: {
  maker?: AddressType;
  chainId: number;
  walletClient: ReturnType<typeof useWalletClient>["data"];
  wrappers: WrapperEvent["args"][];
}) => {
  const [makerTokenAddr, setMakerTokenAddr] = useState<AddressType | "">("");
  const [makerAmount, setMakerAmount] = useState("");
  const [takerAmount, setTakerAmount] = useState("");
  const [taker, setTaker] = useState<AddressType>(zeroAddress);
  const [expiryHours, setExpiryHours] = useState(24);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const onSign = async () => {
    if (!walletClient || !maker) return notification.error("Připoj wallet");
    if (!makerTokenAddr) return notification.error("Zvol wrapped pozici");
    if (!makerAmount || !takerAmount) return notification.error("Zadej amounty");

    // Source of truth for the signing account is the wallet itself, not useAccount().
    // (useAccount could be stale relative to MetaMask's currently-selected account.)
    const signingAccount = (walletClient as unknown as { account?: { address: AddressType } }).account?.address;
    if (!signingAccount) return notification.error("Wallet account není dostupný");
    if (signingAccount.toLowerCase() !== maker.toLowerCase()) {
      return notification.error(
        `MetaMask aktuálně používá ${signingAccount}, ale UI vidí ${maker}. Sjednoť účet a zkus znovu.`,
      );
    }
    setBusy(true);
    try {
      const expiry = BigInt(Math.floor(Date.now() / 1000) + expiryHours * 3600);
      const salt = BigInt(
        "0x" + crypto.getRandomValues(new Uint8Array(16)).reduce((a, b) => a + b.toString(16).padStart(2, "0"), ""),
      );
      // Coerce empty taker input to zeroAddress (= "anyone can fill").
      const takerNorm: AddressType = taker && /^0x[0-9a-fA-F]{40}$/.test(taker) ? taker : zeroAddress;
      const order = {
        makerToken: makerTokenAddr,
        takerToken: TAB_ADDR,
        makerAmount: parseEther(makerAmount),
        takerAmount: parseEther(takerAmount),
        takerTokenFeeAmount: 0n,
        maker: signingAccount,
        taker: takerNorm,
        sender: zeroAddress as AddressType,
        feeRecipient: zeroAddress as AddressType,
        pool: POOL_ZERO,
        expiry,
        salt,
      };
      // walletClient typing from wagmi can collapse to `{}`; cast to a minimal interface so signTypedData is callable.
      type SigningClient = {
        signTypedData: (a: {
          account?: AddressType;
          domain: { name: string; version: string; chainId: number; verifyingContract: AddressType };
          types: typeof LIMIT_ORDER_TYPES;
          primaryType: "LimitOrder";
          message: typeof order;
        }) => Promise<`0x${string}`>;
      };
      const domain = {
        name: "ZeroEx",
        version: "1.0.0",
        chainId,
        verifyingContract: ZRX_EXCHANGE_PROXY,
      };
      const signature = await (walletClient as unknown as SigningClient).signTypedData({
        account: signingAccount,
        domain,
        types: LIMIT_ORDER_TYPES,
        primaryType: "LimitOrder",
        message: order,
      });
      // Sanity check — recover the signer client-side and abort if it doesn't match maker.
      // This catches MetaMask account-mismatch (burner-vs-imported) BEFORE we save a useless order.
      const recovered = await recoverTypedDataAddress({
        domain,
        types: LIMIT_ORDER_TYPES,
        primaryType: "LimitOrder",
        message: order,
        signature,
      });
      if (recovered.toLowerCase() !== signingAccount.toLowerCase()) {
        throw new Error(`Signature recovered to ${recovered} but signer was ${signingAccount}. Order zahozen.`);
      }
      const sig = splitSig(signature);
      const payload = {
        maker: order.maker,
        taker: order.taker,
        makerToken: order.makerToken,
        takerToken: order.takerToken,
        makerAmount: order.makerAmount.toString(),
        takerAmount: order.takerAmount.toString(),
        expiry: order.expiry.toString(),
        salt: order.salt.toString(),
        chainId: String(chainId),
        verifyingContract: ZRX_EXCHANGE_PROXY,
        pool: order.pool,
        signatureType: "2", // EIP712
        signatureV: String(sig.v),
        signatureR: sig.r,
        signatureS: sig.s,
        note,
      };
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`API ${res.status}`);
      notification.success("Order signed & saved to CSV");
      setMakerAmount("");
      setTakerAmount("");
      setNote("");
    } catch (e: unknown) {
      notification.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card bg-base-100 shadow-xl">
      <div className="card-body">
        <h2 className="card-title">Podepsat nový order</h2>
        <div className="text-xs opacity-60 mb-2">
          Maker: {maker ? <Address address={maker} /> : "—"} · chainId: {chainId}
        </div>

        <label className="label">Wrapped position to sell</label>
        <select
          className="select select-bordered"
          value={makerTokenAddr}
          onChange={e => setMakerTokenAddr(e.target.value as AddressType)}
        >
          <option value="">— vyber —</option>
          {wrappers.length === 0 && <option disabled>Žádný wrapper zatím — vytvoř ho na záložce Markets</option>}
          {wrappers.map(w => (
            <option key={w.wrapper} value={w.wrapper}>
              {`${w.wrapper.slice(0, 10)}… · cond ${w.conditionId.slice(0, 10)}… · indexSet ${w.indexSet.toString()}`}
            </option>
          ))}
        </select>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 mt-2">
          <div>
            <label className="label">Maker amount (wPos)</label>
            <input
              className="input input-bordered w-full"
              value={makerAmount}
              onChange={e => setMakerAmount(e.target.value)}
              placeholder="10"
            />
          </div>
          <div>
            <label className="label">Taker amount (TAB)</label>
            <input
              className="input input-bordered w-full"
              value={takerAmount}
              onChange={e => setTakerAmount(e.target.value)}
              placeholder="6"
            />
            <div className="text-xs opacity-60 mt-1">
              Cena:{" "}
              {makerAmount && takerAmount
                ? `${(Number(takerAmount) / Number(makerAmount)).toFixed(4)} TAB / wPos`
                : "—"}
            </div>
          </div>
          <div>
            <label className="label">Specific taker (0x0 = anyone)</label>
            <input
              className="input input-bordered w-full"
              value={taker}
              onChange={e => setTaker(e.target.value as AddressType)}
            />
          </div>
          <div>
            <label className="label">Expiry (hours)</label>
            <input
              type="number"
              className="input input-bordered w-full"
              min={1}
              value={expiryHours}
              onChange={e => setExpiryHours(Number(e.target.value || 0))}
            />
          </div>
        </div>

        <label className="label">Note (optional)</label>
        <input className="input input-bordered" value={note} onChange={e => setNote(e.target.value)} />

        <div className="card-actions justify-end mt-4 gap-2">
          <button
            className="btn btn-secondary"
            disabled={busy || !maker || !makerTokenAddr}
            onClick={async () => {
              if (!maker || !makerTokenAddr) return;
              setBusy(true);
              try {
                await ensureErc20Approval(makerTokenAddr, maker, ZRX_EXCHANGE_PROXY, maxUint256);
                notification.success("wPos token schválen pro 0x ExchangeProxy");
              } catch (e: unknown) {
                notification.error(e instanceof Error ? e.message : String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            Approve wPos to 0x
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={onSign}>
            {busy ? "Signing…" : "Sign & save"}
          </button>
        </div>
        <p className="text-xs opacity-60 mt-2">
          Než order taker fillne, musí mít maker schválen tenhle wPos token na 0x ExchangeProxy. Klikni &bdquo;Approve
          wPos to 0x&ldquo; jednou pro každý wPos token, který chceš obchodovat.
        </p>
      </div>
    </div>
  );
};

const OrdersTable = () => {
  const { address: filler } = useAccount();
  const [orders, setOrders] = useState<CsvOrder[]>([]);
  const [loading, setLoading] = useState(false);
  const [filling, setFilling] = useState<string | null>(null);

  const refresh = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/orders");
      const j = await res.json();
      setOrders(j.orders ?? []);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    refresh();
  }, []);

  const onCopy = (o: CsvOrder) => {
    navigator.clipboard.writeText(JSON.stringify(o, null, 2));
    notification.success("JSON skopírován");
  };

  const onDelete = async (id: string) => {
    const res = await fetch(`/api/orders?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (res.ok) {
      notification.success("Smazáno");
      refresh();
    }
  };

  const onFill = async (o: CsvOrder) => {
    if (!filler) return notification.error("Připoj wallet");
    if (filler.toLowerCase() === o.maker?.toLowerCase()) {
      return notification.error("Nemůžeš fillnout vlastní order");
    }
    setFilling(o.id);
    try {
      const order = {
        makerToken: o.makerToken as AddressType,
        takerToken: o.takerToken as AddressType,
        makerAmount: BigInt(o.makerAmount),
        takerAmount: BigInt(o.takerAmount),
        takerTokenFeeAmount: 0n,
        maker: o.maker as AddressType,
        taker: o.taker as AddressType,
        sender: zeroAddress as AddressType,
        feeRecipient: zeroAddress as AddressType,
        pool: o.pool as `0x${string}`,
        expiry: BigInt(o.expiry),
        salt: BigInt(o.salt),
      };
      const signature = {
        signatureType: Number(o.signatureType),
        v: Number(o.signatureV),
        r: o.signatureR as `0x${string}`,
        s: o.signatureS as `0x${string}`,
      };
      const fillAmount = order.takerAmount;

      // Approve TAB → 0x ExchangeProxy if needed.
      console.log("[0x] fillOrder start", { order, signature, fillAmount: fillAmount.toString() });
      await ensureErc20Approval(order.takerToken, filler, ZRX_EXCHANGE_PROXY, fillAmount);

      console.log("[0x] sending fillLimitOrder…");
      const hash = await wagmiWriteContract(wagmiConfig, {
        address: ZRX_EXCHANGE_PROXY,
        abi: FILL_LIMIT_ORDER_ABI,
        functionName: "fillLimitOrder",
        args: [order, signature, fillAmount],
        chainId: LOCAL_CHAIN_ID,
        // Stay under Base L2's 16.7M tx gas cap. fillLimitOrder typically uses ~250k.
        gas: 1_000_000n,
      });
      console.log("[0x] fill tx", hash);
      notification.success("Order filled");
    } catch (e: unknown) {
      console.error("[0x] fill error", e);
      notification.error(e instanceof Error ? e.message : String(e));
    } finally {
      setFilling(null);
    }
  };

  return (
    <div>
      <button className="btn btn-sm btn-ghost mb-2" onClick={refresh}>
        {loading ? "Loading…" : "Refresh"}
      </button>
      {orders.length === 0 ? (
        <div className="alert">Žádné orders.</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="table table-zebra table-xs">
            <thead>
              <tr>
                <th>created</th>
                <th>maker</th>
                <th>makerToken / amount</th>
                <th>takerToken / amount</th>
                <th>expiry</th>
                <th>actions</th>
              </tr>
            </thead>
            <tbody>
              {orders.map(o => (
                <tr key={o.id}>
                  <td>{o.createdAt}</td>
                  <td>
                    <code className="text-[10px]">{o.maker?.slice(0, 10)}…</code>
                  </td>
                  <td>
                    <div>
                      <code className="text-[10px]">{o.makerToken?.slice(0, 10)}…</code>
                    </div>
                    <div>{safeFormatEther(o.makerAmount)}</div>
                  </td>
                  <td>
                    <div>
                      <code className="text-[10px]">{o.takerToken?.slice(0, 10)}…</code>
                    </div>
                    <div>{safeFormatEther(o.takerAmount)}</div>
                  </td>
                  <td>{o.expiry ? new Date(Number(o.expiry) * 1000).toLocaleString() : "—"}</td>
                  <td>
                    <div className="flex gap-1 flex-wrap">
                      <button className="btn btn-xs btn-success" disabled={filling === o.id} onClick={() => onFill(o)}>
                        {filling === o.id ? "Filling…" : "Fill"}
                      </button>
                      <button className="btn btn-xs" onClick={() => onCopy(o)}>
                        Copy
                      </button>
                      <button className="btn btn-xs btn-error" onClick={() => onDelete(o.id)}>
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

const safeFormatEther = (v?: string): string => {
  if (!v) return "—";
  try {
    return formatEther(BigInt(v));
  } catch {
    return v;
  }
};

const splitSig = (sig: `0x${string}`) => {
  const stripped = sig.startsWith("0x") ? sig.slice(2) : sig;
  const r = "0x" + stripped.slice(0, 64);
  const s = "0x" + stripped.slice(64, 128);
  const v = parseInt(stripped.slice(128, 130), 16);
  return { r, s, v };
};
