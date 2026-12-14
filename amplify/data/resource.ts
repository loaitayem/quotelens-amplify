import { type ClientSchema, a, defineData } from '@aws-amplify/backend';

/**
 * QuoteLens Amplify Gen 2 Data Schema
 *
 * Security model:
 * - Studio owners (Cognito User Pool) have exclusive owner-scoped CRUD over Quotes,
 *   ScopeItems (including private cost rates), and Milestones — public API keys can
 *   NEVER list or read private studio cost/margin fields or harvest shareTokens.
 * - Client-facing proposals are distributed via cost-stripped `#quote=...` SHA-256 links
 *   (or a future custom cost-free query projection).
 * - ApprovalRecord receipts allow public API-key client submission while remaining
 *   readable by the studio via ownerDefinedIn('quoteOwner') and authenticated read.
 */
const schema = a.schema({
  Quote: a
    .model({
      quoteCode: a.string().required(),
      title: a.string().required(),
      clientName: a.string().required(),
      clientEmail: a.email(),
      currency: a.string().required(),
      contingencyBps: a.integer().required(),
      discountCents: a.integer().required(),
      taxBps: a.integer().required(),
      targetMarginBps: a.integer().required(),
      subtotalCents: a.integer().required(),
      totalCents: a.integer().required(),
      grossMarginBps: a.integer().required(),
      scopeHash: a.string().required(),
      shareToken: a.string().required(),
      status: a.enum(['DRAFT', 'SHARED', 'APPROVED', 'CHANGES_REQUESTED']),
      items: a.hasMany('ScopeItem', 'quoteId'),
      milestones: a.hasMany('Milestone', 'quoteId'),
      approvals: a.hasMany('ApprovalRecord', 'quoteId'),
    })
    .secondaryIndexes((index) => [index('shareToken')])
    .authorization((allow) => [
      allow.owner(),
    ]),

  ScopeItem: a
    .model({
      quoteId: a.id().required(),
      quote: a.belongsTo('Quote', 'quoteId'),
      name: a.string().required(),
      category: a.string().required(),
      pricingMode: a.enum(['HOURLY', 'FIXED']),
      hoursTenths: a.integer().required(),
      billRateCents: a.integer().required(),
      costRateCents: a.integer().required(),
      fixedBillCents: a.integer().required(),
      fixedCostCents: a.integer().required(),
      sortOrder: a.integer().required(),
    })
    .authorization((allow) => [
      allow.owner(),
    ]),

  Milestone: a
    .model({
      quoteId: a.id().required(),
      quote: a.belongsTo('Quote', 'quoteId'),
      label: a.string().required(),
      dueTrigger: a.string().required(),
      percentBps: a.integer().required(),
      amountCents: a.integer().required(),
      sortOrder: a.integer().required(),
    })
    .authorization((allow) => [
      allow.owner(),
    ]),

  ApprovalRecord: a
    .model({
      quoteId: a.id().required(),
      quote: a.belongsTo('Quote', 'quoteId'),
      quoteOwner: a.string(),
      decision: a.enum(['APPROVED', 'CHANGES_REQUESTED']),
      reviewerName: a.string().required(),
      reviewerEmail: a.email(),
      note: a.string(),
      scopeHash: a.string().required(),
      decidedAtIso: a.datetime().required(),
    })
    .authorization((allow) => [
      allow.ownerDefinedIn('quoteOwner'),
      allow.authenticated().to(['read']),
      allow.publicApiKey().to(['read', 'create']),
    ]),
});

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool',
    apiKeyAuthorizationMode: {
      expiresInDays: 365,
    },
  },
});
