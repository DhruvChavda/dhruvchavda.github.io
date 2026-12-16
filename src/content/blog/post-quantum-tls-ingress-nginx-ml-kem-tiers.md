---
title: "One Slash From Post-Quantum: ML-KEM on ingress-nginx Behind Cloudflare"
description: "Our origin listed ML-KEM first and still negotiated X25519 every time. In OpenSSL 3.5 one character decides it, and nginx logs the result as 0x11ec."
pubDate: 2026-12-16
category: ["Kubernetes", "Cloud", "DevOps"]
tags: ["post-quantum", "tls", "ml-kem", "openssl", "ingress-nginx", "cloudflare", "kubernetes", "security"]
draft: false
---

## TL;DR ⚡

- **Goal:** make the hop from Cloudflare to our Kubernetes origin post-quantum. The hop from browsers to Cloudflare already was.
- **Step 1:** upgrade ingress-nginx to a build with **OpenSSL 3.5** (v1.14.5 for us). Older controllers can't negotiate ML-KEM at all.
- **The trap:** the obvious setting, `ssl-ecdh-curve: "X25519MLKEM768:X25519:prime256v1"`, lists ML-KEM first and still negotiated **classical X25519 on every connection**.
- **Why:** Cloudflare offers ML-KEM but sends an X25519 key share first. In OpenSSL 3.5 a `:`-separated list is a single priority tier, and within a tier the server takes whichever group the client already sent a key share for.
- **Fix:** `X25519MLKEM768/X25519:prime256v1`. The `/` puts ML-KEM in a tier of its own, so the server asks for an ML-KEM key share. Staging went from 0% to ~100% ML-KEM in one rollout.
- **Verification gotcha:** nginx logs the group as **`0x11ec`**, not `X25519MLKEM768`. Grep for the name and you'll find nothing.

---

## Why the Origin Hop Matters 🔐

The threat is "harvest now, decrypt later": someone records encrypted traffic today and decrypts it once a large enough quantum computer exists. The defence is a post-quantum key exchange. The one deployed everywhere right now is **X25519MLKEM768**, a hybrid of classical X25519 and ML-KEM-768 (NIST FIPS 203). An attacker has to break both halves to recover the session key.

Our traffic takes two TLS hops:

```text
Browser / app ──TLS──▶ Cloudflare ──TLS──▶ AWS NLB (TCP passthrough) ──▶ ingress-nginx on EKS ──▶ pods
              hop 1                hop 2
```

Hop 1 was already post-quantum on every one of our domains. Major browsers offer ML-KEM, and so does Cloudflare's edge. You can check any site in one command with OpenSSL 3.5 or newer:

```bash
openssl s_client -connect www.example.com:443 -groups X25519MLKEM768 -brief </dev/null 2>&1 | grep group
# Negotiated TLS1.3 group: X25519MLKEM768
```

Hop 2 is ours. The NLBs only pass TCP through, so TLS from Cloudflare terminates at ingress-nginx, and our controller (v1.12) was built on OpenSSL 3.3, which has no ML-KEM. Every request was post-quantum for the first half of its trip and classical for the second, and the second half crosses the public internet too.

## Step 1: An ingress-nginx Built on OpenSSL 3.5 ⬆️

ML-KEM in TLS needs OpenSSL 3.5 or newer. Check what your controller is built with:

```bash
kubectl exec -n ingress-nginx deploy/ingress-nginx-controller -- nginx -V 2>&1 | grep -i openssl
```

For ingress-nginx that means **v1.14.5 or v1.15.1**: both final releases are built on Alpine 3.23 with OpenSSL 3.5. We went to 1.14.5. The 1.15 line also changes template quoting, admission overlap checks and PROXY-protocol handling, which is more churn than we wanted in a security upgrade.

One caveat: ingress-nginx was archived upstream in March 2026, so there won't be more security fixes. This upgrade is a stopgap, and the long-term move is to the Gateway API.

## Step 2: The Obvious Config (That Didn't Work) 🤦

The ticket said this, and it's what I first applied on staging:

```yaml
controller:
  config:
    ssl-ecdh-curve: "X25519MLKEM768:X25519:prime256v1"
    ssl-protocols: "TLSv1.3"
```

ML-KEM first, classical fallbacks after: that's how every curve list I'd ever written worked, most preferred first. TLS 1.3 only, because the public load balancers accept nothing but Cloudflare's IP ranges, and Cloudflare speaks TLS 1.3 to origins.

I had also added the negotiated protocol and group to the access log (more on that below), so the result showed up within a minute. Here are the staging origin logs in two-minute windows:

| Window (UTC) | Config | X25519 | X25519MLKEM768 |
|---|---|---|---|
| 06:16–06:18 | flat list | 624 | 0 |
| 06:18–06:20 | rolling out the fix | 1,169 | 137 |
| 06:20–06:22 | tiered list | 5 | 2,837 |
| 06:22–06:30 | tiered list | 0–9 | ~2,300–2,800 per window |

Under the flat list, **every** connection from Cloudflare used classical X25519, even though both sides supported ML-KEM and ML-KEM was first in our list. One character fixed it.

## Why: Key Shares, Tiers and HelloRetryRequest 🤝

TLS 1.3 tries to finish the key exchange in a single round trip. The client's first message (ClientHello) carries two lists:

- **`supported_groups`**: every key-exchange group the client can do.
- **`key_share`**: actual public keys for a *guess* at which group the server will pick. Usually only one or two, because ML-KEM key shares are big (about 1.2 KB for X25519MLKEM768).

If the server picks a group the client already sent a key share for, it replies with a ServerHello and the handshake continues. If it wants a group the client supports but didn't send a share for, it replies with a **HelloRetryRequest** (HRR), meaning "send me a key share for this one instead". That costs one extra round trip.

Cloudflare's connections to origins, in the default `supported` mode, list X25519MLKEM768 in `supported_groups` but send an **X25519** key share first. That's a reasonable default: many origins can't do ML-KEM yet, and the OpenSSL documentation itself warns that the larger ClientHello can break on badly behaved firewalls. But it means the decision is **entirely the origin's**. If the origin is happy with the X25519 share, the hop stays classical.

So how does OpenSSL 3.5 decide? The `SSL_CTX_set1_groups_list` man page spells it out. Simplified:

```text
for each tier in the server's list, in order:
    client sent a key share for a group here?  → use it      (ServerHello)
    client supports a group here?              → request it  (HelloRetryRequest)
```

**`:` separates groups within a tier, and `/` separates tiers.** A tier means "these are equally good, so pick whichever avoids a round trip". That's exactly what you don't want when one of them is post-quantum and the others aren't:

| Server list | Tiers | Client: X25519 key share, supports ML-KEM | Result |
|---|---|---|---|
| `X25519MLKEM768:X25519:prime256v1` | one: {ML-KEM, X25519, P-256} | X25519 is in the tier and already has a key share | **X25519**, classical |
| `X25519MLKEM768/X25519:prime256v1` | 1: {ML-KEM}, 2: {X25519, P-256} | tier 1 has no key share, but the client supports ML-KEM → HRR | **X25519MLKEM768** |

In a flat list, your order only matters between groups the client *didn't* send a key share for. This holds with or without server cipher preference: in both modes, OpenSSL looks for a key-share match inside the tier before it considers a retry.

## Reproduce It in 30 Seconds 🧪

You don't need a cluster to see this. With OpenSSL 3.5 or newer locally (I used 3.6.2), create a throwaway certificate, start a server with each list, and connect with a client that behaves like Cloudflare's default: it supports ML-KEM but only sends an X25519 key share. In the client's `-groups`, a `*` marks the groups it sends key shares for.

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout key.pem -out cert.pem -days 1 -subj /CN=localhost

# Terminal 1: the server, with the flat list
openssl s_server -accept 8443 -cert cert.pem -key key.pem -tls1_3 \
  -groups 'X25519MLKEM768:X25519:prime256v1'

# Terminal 2: supports ML-KEM, but sends only an X25519 key share
openssl s_client -connect 127.0.0.1:8443 -brief \
  -groups '*X25519:X25519MLKEM768' </dev/null 2>&1 | grep -E 'group|Temp Key'
```

Run it once per server list:

```text
# server -groups X25519MLKEM768:X25519:prime256v1     (flat)
Peer Temp Key: X25519, 253 bits

# server -groups X25519MLKEM768/X25519:prime256v1     (tiered)
Negotiated TLS1.3 group: X25519MLKEM768
```

Swap `-brief` for `-msg` and count the ServerHello messages: one with the flat list, two with the tiered list. The first of the two is the HelloRetryRequest, which TLS 1.3 sends as a special ServerHello.

One more experiment worth doing: start the server with **no `-groups` at all**. On 3.6.2 it also ends on X25519MLKEM768 through an HRR, because OpenSSL's built-in default already puts ML-KEM in a tier of its own. ingress-nginx's default for `ssl-ecdh-curve` is `auto`, which leaves the list to OpenSSL. So the trap only bites when you spell the list out yourself, the way our ticket did. Whichever you choose, test your exact build with the commands above.

## Proving It in Production 📊

The browser can't tell you anything about hop 2. Only the origin knows what Cloudflare negotiated with it. nginx exposes `$ssl_protocol` and `$ssl_curve`, so we appended them to ingress-nginx's default log format:

```yaml
controller:
  config:
    log-format-upstream: >-
      $remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent
      "$http_referer" "$http_user_agent" $request_length $request_time
      [$proxy_upstream_name] [$proxy_alternative_upstream_name] $upstream_addr
      $upstream_response_length $upstream_response_time $upstream_status
      $req_id $ssl_protocol $ssl_curve
```

Now the catch. If you search the logs for `X25519MLKEM768`, you'll find nothing. The end of a log line looks like this:

```text
... 200 4c1f0e9a2b7d4e61a8f3c5d7e9b1a2c3 TLSv1.3 0x11ec
```

nginx asks OpenSSL for the negotiated group's internal ID (its NID). The ML-KEM groups are implemented in OpenSSL's provider layer and have no NID, so OpenSSL returns the group's raw IANA code point flagged as "unknown", and nginx prints it in hex. **`0x11ec` is 4588, the IANA code point for X25519MLKEM768.** The related hybrids are `0x11eb` (SecP256r1MLKEM768) and `0x11ed` (SecP384r1MLKEM1024). Classical groups like X25519 still print by name, because they have NIDs.

With that in mind, this LogQL query counts requests by group:

```logql
sum by (curve) (
  count_over_time(
    {namespace="ingress-nginx", app="ingress-nginx"}
      | regexp `TLSv1\.[23] (?P<curve>\S+)$` [15m]
  )
)
```

Production, one 15-minute window after the rollout:

| Controller | Clients | X25519MLKEM768 (`0x11ec`) | X25519 | P-256 (TLS 1.2) |
|---|---|---|---|---|
| Public | Cloudflare only | **~100%** | 0 | 0 |
| Internal | services inside the VPC | ~93% | ~7% | <0.1% |

These are requests, not handshakes. A kept-alive connection logs the same group on every request it carries, which is fine for a "did it work" check.

The internal 7% are clients that don't offer ML-KEM at all, so no server setting can help them. An inventory of our service images found most of them on Debian bookworm/bullseye or Alpine 3.17, with OpenSSL 3.0 or older, which can't do ML-KEM. Rebuilding those on newer base images is the next, slower job.

## What the Fix Costs 🐢

With Cloudflare in `supported` mode, every **new** connection to the origin now takes a HelloRetryRequest: one extra round trip between Cloudflare and AWS. It's paid per connection, not per request, and Cloudflare reuses origin connections.

To avoid it entirely, switch the zone's origin post-quantum setting from `supported` to **`preferred`**. Cloudflare then sends an ML-KEM key share up front, and the tiered list becomes a safety net instead of the mechanism.

Two related points while you're on this hop:

- **Key exchange isn't authentication.** If your Cloudflare SSL mode is Full rather than **Full (strict)**, Cloudflare doesn't validate the origin certificate at all. The hop is then encrypted, post-quantum even, but not authenticated. Fix that too.
- **TLS 1.3-only is only safe on the origin** if nothing but your CDN can reach it. We kept TLS 1.2 on the internal controllers until we know every caller handles 1.3.

## Checklist ✅

1. **Check OpenSSL in your ingress controller:** `nginx -V`. ML-KEM needs 3.5+. For ingress-nginx that's v1.14.5 or v1.15.1.
2. **If you set `ssl-ecdh-curve`, give ML-KEM its own tier:** `X25519MLKEM768/X25519:prime256v1`. A flat `:` list silently lets X25519 win.
3. **Reproduce locally** with `openssl s_client -groups '*X25519:X25519MLKEM768'`, a client that supports ML-KEM but doesn't lead with it.
4. **Log `$ssl_protocol $ssl_curve`** and count **`0x11ec`**, not the name.
5. **Consider Cloudflare's origin PQ `preferred`** to skip the extra round trip.
6. **Use Full (strict)** so the origin hop is authenticated as well as encrypted.
7. **Plan the move off ingress-nginx.** It's archived, and this is the last OpenSSL upgrade it will get.

The whole fix was one character, changing `:` to `/`. Finding it took logs that recorded what was actually negotiated, rather than trusting the order of a list.
