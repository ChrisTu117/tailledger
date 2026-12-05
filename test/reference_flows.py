"""Independent reference for src/solana.js walletFlows().

walletFlows() works from balance snapshots (pre/post lamports and token
balances). This script works from the other direction: it walks every parsed
instruction (top level and inner) and adds up the SOL and token transfers that
cross the boundary between the wallet "self" (the wallet plus the token
accounts it owns) and everyone else. Two methods, one answer, or the test fails.

Usage: python3 -I test/reference_flows.py test/fixtures/tx_*.json > test/fixtures/reference_flows.json
"""
import json
import sys

WSOL = "So11111111111111111111111111111111111111112"


def flows(wallet, tx):
    meta = tx["meta"]
    msg = tx["transaction"]["message"]
    keys = [k["pubkey"] if isinstance(k, dict) else k for k in msg["accountKeys"]]

    acct_mint = {}
    self_accts = {wallet}
    for b in (meta.get("preTokenBalances") or []) + (meta.get("postTokenBalances") or []):
        acct_mint[keys[b["accountIndex"]]] = b["mint"]
        if b.get("owner") == wallet:
            self_accts.add(keys[b["accountIndex"]])

    ixs = list(msg.get("instructions") or [])
    for inner in meta.get("innerInstructions") or []:
        ixs += inner["instructions"]

    # Associated token accounts created for this wallet are "self" too.
    for ix in ixs:
        p = ix.get("parsed")
        if isinstance(p, dict) and ix.get("program") == "spl-associated-token-account":
            info = p.get("info", {})
            if info.get("wallet") == wallet:
                self_accts.add(info["account"])
                acct_mint[info["account"]] = info.get("mint")

    sol = 0
    tokens = {}
    for ix in ixs:
        p = ix.get("parsed")
        if not isinstance(p, dict):
            continue
        prog, kind, info = ix.get("program"), p.get("type"), p.get("info", {})
        if prog == "system" and kind in ("transfer", "transferWithSeed"):
            src, dst, lam = info["source"], info["destination"], int(info["lamports"])
        elif prog == "system" and kind in ("createAccount", "createAccountWithSeed"):
            src, dst, lam = info["source"], info["newAccount"], int(info["lamports"])
        elif prog in ("spl-token", "spl-token-2022") and kind in ("transfer", "transferChecked"):
            src, dst = info["source"], info["destination"]
            amt = int(info["tokenAmount"]["amount"] if "tokenAmount" in info else info["amount"])
            mint = info.get("mint") or acct_mint.get(src) or acct_mint.get(dst)
            s_in, d_in = src in self_accts, dst in self_accts
            if s_in == d_in:
                continue
            sign = -1 if s_in else 1
            if mint == WSOL:
                sol += sign * amt
            else:
                tokens[mint] = tokens.get(mint, 0) + sign * amt
            continue
        elif prog in ("spl-token", "spl-token-2022") and kind in ("mintTo", "mintToChecked", "burn", "burnChecked"):
            acct = info["account"]
            if acct in self_accts:
                amt = int(info["tokenAmount"]["amount"] if "tokenAmount" in info else info["amount"])
                mint = info.get("mint") or acct_mint.get(acct)
                tokens[mint] = tokens.get(mint, 0) + (amt if kind.startswith("mint") else -amt)
            continue
        else:
            continue
        s_in, d_in = src in self_accts, dst in self_accts
        if s_in == d_in:
            continue
        sol += -lam if s_in else lam

    return {"signature": tx["transaction"]["signatures"][0], "wallet": wallet,
            "sol_lamports": str(sol),
            "tokens": {m: str(v) for m, v in sorted(tokens.items()) if v != 0}}


out = {}
for path in sys.argv[1:]:
    d = json.load(open(path))
    out[path.split("/")[-1]] = flows(d["wallet"], d["tx"])
print(json.dumps(out, indent=1))
