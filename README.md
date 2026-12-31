# QuoteLens v1.1

**Scope, Margin, Deposit-Milestone & Tamper-Evident Client Approval Workbench for Agencies, Contractors, and Technical Studios**

Built for the **AWS Amplify Your Ideas Competition** (`#commercial-potential` · `#AWSAmplifyCompetition`) on the **AWS Amplify Gen 2 Free Tier (`$0.00/mo`)**.

---

## Why QuoteLens?

Small agencies, independent contractors, and engineering studios routinely quote `$5,000–$75,000` engagements in ad-hoc spreadsheets. Three recurring failure modes erode studio profitability and trigger client disputes:

1. **Silent Margin Erosion:** Mixing hourly roles and fixed deliverables without live internal-cost guardrails hides unprofitable work until mid-sprint.
2. **Rounding & Deposit Drift:** Floating-point percentage splits (`40% / 30% / 30%` or thirds) produce `$0.01` invoice mismatches that undermine client trust and break accounting reconciliation.
3. **Unverifiable Scope Changes:** Emailing static PDFs leaves no clear record of which scope version a client approved when change requests arrive weeks later.

**QuoteLens** solves all three in a fast, zero-dependency web workbench with an AWS Amplify Hosting + Gen 2 backend definition (`Cognito` + `AppSync` + `DynamoDB`) and an instant zero-login Local Demo mode so clients and reviewers can test every workflow immediately.

---

## Architecture

```text
+-------------------------------------------------------------------------+
|  Browser Studio UI (public/index.html, public/styles.css, public/app.mjs)|
|  - Strict CSP, 0 innerHTML, 0 external CDNs, Dark/Light accessible UI   |
|  - 4 Tabs: Scope & Margin | Milestones | Client Approval | Export       |
+------------------------------------+------------------------------------+
                                     |
                                     v
+-------------------------------------------------------------------------+
|  Zero-Dependency Core Engine (src/engine/)                              |
|  - quote-math.mjs      : Exact BigInt integer-cent & basis-point math   |
|  - share-codec.mjs     : Canonical JSON, SHA-256 Scope Lock, #quote=... |
|                          RFC-4180 CSV (formula-neutralized), Markdown   |
|  - amplify-adapter.mjs : Dual-mode store (Amplify Cloud <-> Local Demo) |
|  - templates.mjs       : 3 realistic synthetic SMB studio templates     |
+------------------+-----------------------------------+------------------+
                   |                                   |
    (amplify_outputs.json present)          (local / static preview)
                   v                                   v
+------------------------------------+   +--------------------------------+
|  AWS Amplify Gen 2 Backend         |   |  Zero-Auth Browser Persistence |
|  - amplify/auth/resource.ts        |   |  - localStorage + #quote=...   |
|    (Cognito Email Sign-In)         |   |    tamper-evident URL hash     |
|  - amplify/data/resource.ts        |   |  - Full functionality with     |
|    (AppSync + DynamoDB: Quote,     |   |    zero sign-up friction       |
|     ScopeItem, Milestone,          |   +--------------------------------+
|     ApprovalRecord)                |
|  - amplify/backend.ts + amplify.yml|
+------------------------------------+
```

---

## Key Capabilities

- **Exact Integer-Cent Financial Engine (`src/engine/quote-math.mjs`):** All currency values use safe-integer cents, all rates use basis points (`10000 bps = 100.00%`), and all hours use integer tenths. Uses `BigInt` half-up rounding with deterministic remainder allocation so milestone sums always equal `totalCents` with `0¢` drift.
- **Explicit Tax & Discount Ordering:** Pre-tax discounts apply cleanly before sales tax; gross margin is computed on ex-tax net revenue so pass-through tax never inflates studio profit.
- **Tamper-Evident Client Approval Links (`src/engine/share-codec.mjs`):** Encodes a client-safe quote snapshot (stripping private internal cost rates and whitelisting approval fields) plus a canonical **SHA-256 Scope Lock** into `#quote=<base64url>`. Because the studio keeps the recorded hash out of band in its approval receipt, compare the hash shown in your approval receipt against any reopened link—editing even `$0.01` after approval triggers an immediate tamper alert.
- **Hardened Exports:** Strict RFC-4180 CSV (`CRLF` endings, Unicode-aware formula-injection neutralization across ASCII/Unicode spaces, zero-width characters, and C1/DEL controls while preserving exact negative currency cells), heading-safe client-ready Markdown SOW, and canonical JSON snapshot. All three leave out internal costs and margin; tick **Add my internal costs and margin** to get your own copy, named `…-INTERNAL`.
- **Dual-Mode Persistence Adapter (`src/engine/amplify-adapter.mjs`):** Ships in instant local-first mode (`localStorage` + `#quote=...` links) on Amplify Hosting with zero login friction, while providing a schema-valid AWS Amplify Gen 2 Data adapter (`Quote`, `ScopeItem`, `Milestone`, `ApprovalRecord`) ready to bind a bundled `aws-amplify` Data client (`amplifyClient`) + Cognito sign-in UI in the next cloud-sync milestone.

---

## `$0.00/mo` AWS Amplify Free Tier Cost Breakdown

| AWS Service | Role in QuoteLens | AWS Free Tier Allowance | Est. Monthly Cost |
|---|---|---|---:|
| **AWS Amplify Hosting** | Static web delivery + CI/CD (`amplify.yml`) | 1,000 build min/mo, 15 GB served/mo, 5 GB stored (12-mo Free Tier) | `$0.00` |
| **Amazon Cognito** | Studio owner email authentication (`amplify/auth/resource.ts`) | 10,000 Monthly Active Users (MAUs) — Essentials/Lite tier | `$0.00` |
| **AWS AppSync** | GraphQL Data API (`amplify/data/resource.ts`) | 250,000 query/mutation ops/mo (12-mo Free Tier) | `$0.00` |
| **Amazon DynamoDB** | Owner-scoped Quote, ScopeItem, Milestone & ApprovalRecord tables | 25 GB Always Free storage (on-demand capacity; `< $1/mo` at demo traffic) | `$0.00` |
| **Total** | Full-stack QuoteLens deployment | Within AWS Free Tier or negligible pay-per-use at demo traffic | **`$0.00/mo`** |

---

## Local Quickstart & Verification (Zero `npm install` Required)

Requires **Node.js 20+** only.

```bash
# 1. Run full unit, contract, and source-mutation test suite
node --test test/*.test.mjs

# 2. Build the static Amplify Hosting dist/ bundle
node scripts/build-static.mjs

# 3. Launch local preview server on 127.0.0.1:4173
node scripts/serve-local.mjs

# 4. Run automated headless Chrome E2E verification (macOS Chrome; elsewhere set QUOTELENS_CHROME)
node scripts/verify-chrome.mjs
```

---

## 1-Click Deployment to AWS Amplify Console (Free Tier)

1. Push this MIT-licensed repository to a public GitHub repository.
2. Open the **AWS Amplify Console** -> **Create new app** -> **GitHub**.
3. Select this repository and branch (`main`). Amplify automatically detects `amplify.yml` and the `amplify/` Gen 2 backend directory.
4. Deploy on the **AWS Amplify Free Tier**:
   - **Amplify Gen 2 Fullstack Build (default `amplify.yml`):** Installs locked dependencies via `npm ci`, deploys Cognito + AppSync + DynamoDB via `npx ampx pipeline-deploy` (type-checked with `amplify/tsconfig.json`), writes `amplify_outputs.json`, and runs `node scripts/build-static.mjs` to publish `dist/`.
   - **Static Hosting Alternative (e.g., GitHub Pages or static-only Amplify app without the `backend:` block):** Running `node scripts/build-static.mjs` publishes `dist/` with the tracked `public/amplify_outputs.json` (`LOCAL_DEMO`) so reviewers can test all 4 tabs immediately over HTTPS with zero `404` console noise.
5. Verify the live `https://<branch>.<app-id>.amplifyapp.com` URL returns `HTTP 200`.

### AWS Agent Toolkit + Amplify Skill Verification (Competition Requirement #1)

Before submitting on `builder.aws.com`:
1. Install the **AWS Agent Toolkit** and enable the **AWS Amplify skill** in your IDE/CLI session.
2. Run the Amplify Gen 2 validation/deployment check with the skill enabled and capture a screenshot or terminal excerpt for your Builder Center submission.

---

## AI-Assisted Development Disclosure

QuoteLens v1.1 was engineered using AI coding assistance alongside AWS Amplify Gen 2 architecture patterns and verified with automated unit tests, real source-code mutation killers, and headless Chrome end-to-end checks. All included sample quotes and client organizations are 100% synthetic (`.example` domains).

---

## License

Released under the [MIT License](./LICENSE).
