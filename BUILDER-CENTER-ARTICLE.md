# Building QuoteLens on AWS Amplify Gen 2: Exact-Cent Quoting, Margin Guardrails, and Tamper-Evident Client Approvals

**Tags:** `#commercial-potential` `#AWSAmplifyCompetition` `aws-amplify` `serverless` `web-development`

- **Live AWS Amplify App:** `[LIVE_AMPLIFY_URL]`
- **YouTube Demo (< 3 min):** `[YOUTUBE_DEMO_URL]`
- **Open-Source MIT Repository:** `[GITHUB_REPO_URL]`

---

## 1. Overview and the Real Commercial Problem

Independent agencies, boutique engineering studios, and technical contractors sell custom work every day, yet most still assemble `$10,000` to `$60,000` proposals inside fragile spreadsheets and static PDFs. When I mapped how small service businesses actually lose money between initial scoping and final invoice collection, three concrete failure points appeared repeatedly:

1. **Invisible margin decay during scoping:** Studios mix hourly engineering roles with fixed-fee QA or advisory deliverables. Without live internal cost rates sitting side-by-side with client prices (and kept strictly private from the client), a quick discount or an underestimated design sprint quietly drags gross margin below the studio's sustainability floor.
2. **Floating-point rounding and milestone deposit drift:** Splitting an invoice into `40% / 30% / 30%` or equal thirds in naive JavaScript floats routinely creates `$0.01` discrepancies where milestone installments fail to sum to the contract total. Even a one-cent mismatch triggers bookkeeping delays and erodes client confidence.
3. **Post-approval scope ambiguity:** Once a PDF quote is emailed, neither side has a lightweight, cryptographic fingerprint tying a client's "Approved" reply to the exact deliverables, contingency buffer, and payment schedule they saw.

**QuoteLens v1.1** solves all three problems as an original, commercial-grade **Scope, Margin, Deposit-Milestone, and Shareable Client Approval Workbench** built for AWS Amplify Hosting with an Amplify Gen 2 backend foundation. Studio owners can build mixed hourly-and-fixed scopes, model transparent contingency buffers and break-even overrun hours, verify exact-cent deposit schedules, generate a client-safe `#quote=...` approval link that strips private studio costs, record client decisions checked against a SHA-256 checksum of the quote (the approval stays in the browser that recorded it), and export hardened RFC-4180 CSV, Markdown SOW, and canonical JSON files.

---

## 2. The "Aha" Moment

My breakthrough while designing QuoteLens was realizing that **commercial trust and developer ergonomics share the same root primitive: deterministic canonical state**.

Initially, I thought tamper-evident client approvals would require a heavy PDF signing pipeline or forced client logins—both of which kill conversion rates for small agencies trying to close a `$12,000` sprint quickly. Then came the "aha" moment: if every financial calculation runs strictly in **safe-integer cents and basis points (`BigInt` half-up arithmetic)**, and we serialize only the client-binding commercial fields (deliverables, contingency buffer, pre-tax discount, tax rate, and exact-cent milestones—explicitly excluding internal studio cost rates and mutable approval history) with lexicographically sorted keys, then a single **SHA-256 Scope Lock digest** proves mathematical equivalence across every browser, device, and database record.

That single insight unlocked three capabilities at once:
- **Zero-cost, zero-login client review links (`#quote=<base64url>`):** A client opens the Amplify URL, inspects a clean proposal with private studio costs stripped out, and signs an `APPROVED` or `CHANGES_REQUESTED` receipt bound to the exact 64-character SHA-256 hash.
- **Instant tamper detection (out-of-band receipt check):** Because a share link is self-contained, tamper-evidence holds when the studio retains the signed hash out of band—compare the hash shown in your approval receipt against any reopened link or revised quote. If a single deliverable description or `$0.01` rate changes after approval, QuoteLens recomputes the canonical hash in real time and immediately surfaces a `SCOPE CHANGED AFTER APPROVAL` warning requiring re-approval.
- **Exact-cent milestone conservation:** Instead of rounding each milestone independently, QuoteLens computes integer floors via `BigInt` and deterministically allocates any sub-cent remainder to the final active milestone—mathematically guaranteeing `sum(milestones) === totalCents` with zero `1¢` drift on every currency and split.

---

## 3. Builder Community Tip: Ship a Dual-Mode Amplify Adapter for Zero-Friction Evaluation

One practical pattern I strongly recommend to every AWS Amplify Gen 2 builder is pairing your real `amplify/auth/resource.ts` and `amplify/data/resource.ts` backend with a **dual-mode persistence adapter** (`src/engine/amplify-adapter.mjs`).

Here is why it matters in practice:
- In `amplify/auth/resource.ts` and `amplify/data/resource.ts`, Amplify Gen 2 defines Amazon Cognito email authentication and AWS AppSync + Amazon DynamoDB tables (`Quote`, `ScopeItem`, `Milestone`, and `ApprovalRecord`) with strict owner-only privacy (`allow.owner()`) on all models containing internal studio cost rates or client emails, while `ApprovalRecord` supports client submissions and studio visibility via `ownerDefinedIn('quoteOwner')` and authenticated read.
- For the live zero-dependency static deployment on Amplify Hosting, shipping a tracked default `public/amplify_outputs.json` (`{"mode":"LOCAL_DEMO","data":null}`) lets the frontend probe `./amplify_outputs.json` with `HTTP 200` (zero `404` console noise) and run in full local-first mode (`localStorage` plus `#quote=...` SHA-256 links) with zero sign-up friction. The adapter (`createQuoteStore({ amplifyOutputs, amplifyClient })`) is already schema-tested against `Quote`, `ScopeItem`, `Milestone`, and `ApprovalRecord`, making a bundled `aws-amplify` cloud-auth sync UI the clean next milestone without rewriting any core engine logic.

---

## 4. Lessons Learned

Building QuoteLens to a production bar reinforced four concrete engineering lessons:

1. **Never trust floating-point math for invoicing:** Even simple inputs like `$19.99` or `8.25%` tax accumulate binary representation drift in standard IEEE-754 numbers. Parsing decimal inputs via string scaling into exact integer cents and basis points eliminated an entire class of rounding bugs, and writing real **source-code mutation tests** (deliberately breaking remainder allocation, discount-before-tax ordering, and hash verification in memory to prove the test suite catches every defect) gave far higher confidence than standard happy-path tests alone.
2. **Treat CSV and Markdown exports as security boundaries:** Agencies open exported quotes directly in Excel and Google Sheets. Neutralizing formula-injection operators (`=`, `+`, `-`, `@`, tab, and carriage return) *even when disguised behind ASCII spaces, Unicode separators, zero-width format characters, or DEL/C1 control codes*—while keeping exact negative currency cells (`-$100.00`) clean—and sanitizing newlines in Markdown headings prevented spreadsheet and document injection edge cases.
3. **Zero `innerHTML` + strict CSP keeps security simple:** Constructing the entire interactive UI via `document.createElement` and `textContent` under a strict Content Security Policy eliminated DOM XSS vectors without adding a heavyweight framework bundle.
4. **Pricing psychology belongs in the product UX:** Separating an explicit **Scope Contingency Buffer** from base deliverables and anchoring **Deposit / Midpoint / Final** milestones to tangible delivery triggers reduces client sticker shock and payment disputes—directly increasing commercial adoption potential for SMB studios.

---

## 5. `$0.00/mo` AWS Free Tier Cost Breakdown

QuoteLens is architected from day one to stay within the **AWS Free Tier** (or negligible pay-per-use `< $1/mo` at demo traffic) with zero idle compute servers:

| AWS Service | Usage in QuoteLens | Free Tier Allowance | Estimated Monthly Cost |
|---|---|---|---|
| **AWS Amplify Hosting** | Global HTTPS hosting + CI/CD (`amplify.yml`) | 1,000 build min/mo, 15 GB served/mo, 5 GB storage (12-mo Free Tier) | `$0.00` |
| **Amazon Cognito** | Studio owner email sign-in (`amplify/auth/resource.ts`) | 10,000 Monthly Active Users (MAUs) — Essentials/Lite tier | `$0.00` |
| **AWS AppSync** | Managed GraphQL API (`amplify/data/resource.ts`) | 250,000 query/mutation ops/mo (12-mo Free Tier) | `$0.00` |
| **Amazon DynamoDB** | Owner-scoped `Quote`, `ScopeItem`, `Milestone` & `ApprovalRecord` storage | 25 GB Always Free storage (on-demand capacity; `< $1/mo` at demo traffic) | `$0.00` |
| **Total Monthly Spend** | Complete QuoteLens serverless stack | Zero paid tiers or idle EC2 instances | **`$0.00/mo`** |

---

## 6. AI Coding Tools & Verification Disclosure

In line with the **AWS Amplify Your Ideas Competition** guidelines, QuoteLens was designed and implemented using AI-assisted coding workflows and verified end-to-end with automated Node tests, source-code mutation killers, and headless Chrome checks against the built `dist/` artifact. `[AGENT_TOOLKIT_PROOF]` — owner to confirm **AWS Agent Toolkit** + **AWS Amplify skill** installation and capture verification proof before publishing this submission.
